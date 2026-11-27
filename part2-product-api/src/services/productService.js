import * as Q from '../shopify/queries.js';
import { NotFoundError, ShopifyUserError, HttpError } from '../lib/errors.js';
import { createInventoryService } from './inventoryService.js';

/**
 * Product orchestration over the Admin GraphQL API.
 *
 * Shopify splits a "product" across several resources, and no single mutation
 * is transactional across them:
 *   Product ──< ProductVariant ── InventoryItem ──< InventoryLevel >── Location
 * So create/update run as ordered steps. If a later step fails, the response
 * says which steps already succeeded (`completedSteps`) and includes the
 * product id, instead of pretending nothing happened.
 */
export function createProductService({ shopify, logger, defaultLocationId }) {
  const inventory = createInventoryService({ shopify, logger, defaultLocationId });

  function assertNoUserErrors(operation, payload, context) {
    const userErrors = payload?.userErrors ?? [];
    if (userErrors.length) throw new ShopifyUserError(operation, userErrors, context);
  }

  function toDto(p) {
    return {
      id: p.id,
      legacyId: p.id.split('/').pop(),
      title: p.title,
      handle: p.handle,
      description: p.description,
      descriptionHtml: p.descriptionHtml,
      status: p.status,
      vendor: p.vendor,
      productType: p.productType,
      tags: p.tags,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      priceRange: {
        min: p.priceRangeV2?.minVariantPrice,
        max: p.priceRangeV2?.maxVariantPrice,
      },
      variants: p.variants.nodes.map((v) => ({
        id: v.id,
        title: v.title,
        sku: v.sku,
        price: v.price,
        compareAtPrice: v.compareAtPrice,
        inventoryQuantity: v.inventoryQuantity,
        inventoryItemId: v.inventoryItem?.id,
        tracked: v.inventoryItem?.tracked,
        options: Object.fromEntries(v.selectedOptions.map((o) => [o.name, o.value])),
      })),
      variantsTruncated: p.variants.pageInfo.hasNextPage,
    };
  }

  /** Shopify search syntax; values are quoted and escaped to avoid query injection. */
  function buildSearchQuery({ status, q }) {
    const parts = [];
    if (status.length) parts.push(`(${status.map((s) => `status:${s.toLowerCase()}`).join(' OR ')})`);
    if (q) parts.push(`(title:"${q.replace(/["\\]/g, '\\$&')}*" OR sku:"${q.replace(/["\\]/g, '\\$&')}")`);
    return parts.join(' AND ') || undefined;
  }

  async function list({ limit, after, before, status, q }) {
    const variables = before
      ? { last: limit, before, query: buildSearchQuery({ status, q }) }
      : { first: limit, after, query: buildSearchQuery({ status, q }) };
    const data = await shopify.request(Q.PRODUCTS_LIST, variables, { operation: 'products.list' });
    const { nodes, pageInfo } = data.products;
    return {
      data: nodes.map(toDto),
      pageInfo: {
        hasNextPage: pageInfo.hasNextPage,
        hasPreviousPage: pageInfo.hasPreviousPage,
        nextCursor: pageInfo.hasNextPage ? pageInfo.endCursor : null,
        previousCursor: pageInfo.hasPreviousPage ? pageInfo.startCursor : null,
      },
      filters: { status, q: q ?? null, limit },
    };
  }

  async function get(id) {
    const data = await shopify.request(Q.PRODUCT_GET, { id }, { operation: 'product.get' });
    if (!data.product) throw new NotFoundError(`Product ${id} not found`);
    return toDto(data.product);
  }

  async function create(input, { requestKey }) {
    const steps = [];
    const variants = input.variants ?? [{ price: '0.00' }];
    const optionNames = variants[0].options ? Object.keys(variants[0].options) : [];

    // 1) Product (+ option definitions). Not idempotent -> client is NOT retried on ambiguous failures.
    const productInput = {
      title: input.title,
      descriptionHtml: input.description,
      vendor: input.vendor,
      productType: input.productType,
      tags: input.tags,
      status: input.status ?? 'DRAFT',
    };
    if (optionNames.length) {
      productInput.productOptions = optionNames.map((name) => ({
        name,
        values: [...new Set(variants.map((v) => v.options[name]))].map((value) => ({ name: value })),
      }));
    }
    const created = await shopify.request(Q.PRODUCT_CREATE, { product: productInput }, { operation: 'productCreate', idempotent: false });
    assertNoUserErrors('productCreate', created.productCreate);
    const product = created.productCreate.product;
    steps.push('productCreate');

    const fail = async (err) => {
      // Product exists now – say so, so the caller can fix up rather than re-create.
      err.details = { ...(err.details || {}), productId: product.id, completedSteps: [...steps] };
      err.productCreated = true;
      throw err;
    };

    // 2) Variants. Shopify auto-creates one "standalone" variant.
    let createdVariants;
    try {
      if (optionNames.length) {
        const res = await shopify.request(
          Q.VARIANTS_BULK_CREATE,
          {
            productId: product.id,
            strategy: 'REMOVE_STANDALONE_VARIANT',
            variants: variants.map((v) => ({
              optionValues: optionNames.map((name) => ({ optionName: name, name: v.options[name] })),
              price: v.price,
              compareAtPrice: v.compareAtPrice ?? null,
              inventoryItem: { sku: v.sku, tracked: true },
            })),
          },
          // Not naturally idempotent (would add variants twice) -> no blind retries.
          { operation: 'productVariantsBulkCreate', idempotent: false },
        );
        assertNoUserErrors('productVariantsBulkCreate', res.productVariantsBulkCreate);
        createdVariants = res.productVariantsBulkCreate.productVariants;
        steps.push('productVariantsBulkCreate');
      } else {
        const defaultVariant = product.variants.nodes[0];
        const v = variants[0];
        const res = await shopify.request(
          Q.VARIANTS_BULK_UPDATE,
          {
            productId: product.id,
            variants: [{ id: defaultVariant.id, price: v.price, compareAtPrice: v.compareAtPrice ?? null, inventoryItem: { sku: v.sku, tracked: true } }],
          },
          { operation: 'productVariantsBulkUpdate', idempotent: true },
        );
        assertNoUserErrors('productVariantsBulkUpdate', res.productVariantsBulkUpdate);
        createdVariants = res.productVariantsBulkUpdate.productVariants;
        steps.push('productVariantsBulkUpdate(default variant)');
      }
    } catch (err) {
      return fail(err);
    }

    // 3) Inventory, through the inventory APIs (never via product/variant fields).
    try {
      const plan = [];
      variants.forEach((v, i) => {
        const entries = v.inventory ?? (v.inventoryQuantity !== undefined ? [{ quantity: v.inventoryQuantity }] : []);
        for (const e of entries) {
          plan.push({ inventoryItemId: createdVariants[i].inventoryItem.id, locationId: e.locationId, quantity: e.quantity });
        }
      });
      if (plan.length) {
        await inventory.setInitialQuantities(plan, { requestKey, reference: `create/${product.id.split('/').pop()}` });
        steps.push('inventoryActivate + inventorySetQuantities');
      }
    } catch (err) {
      return fail(err);
    }

    const result = await get(product.id);
    return { product: result, completedSteps: steps };
  }

  async function update(id, input, { requestKey }) {
    const steps = [];
    const productFields = ['title', 'description', 'vendor', 'productType', 'tags', 'status'].filter((k) => input[k] !== undefined);

    // Validate ownership of every variant up front, before mutating anything.
    const variantIds = [...new Set([...(input.variants ?? []).map((v) => v.id), ...(input.inventory ?? []).map((u) => u.variantId)])];
    let variantIndex = new Map();
    if (variantIds.length) {
      const data = await shopify.request(Q.VARIANT_LOOKUP, { ids: variantIds }, { operation: 'variants.lookup' });
      variantIndex = new Map(data.nodes.filter(Boolean).map((n) => [n.id, n]));
      const bad = variantIds.filter((vid) => variantIndex.get(vid)?.product?.id !== id);
      if (bad.length) {
        throw new HttpError(422, 'VARIANT_NOT_IN_PRODUCT', 'Some variants do not exist or belong to another product', { variantIds: bad });
      }
    } else {
      // Still confirm the product exists so we return 404 rather than a userError.
      await get(id);
    }

    const wrap = (err) => {
      err.details = { ...(err.details || {}), productId: id, completedSteps: [...steps] };
      throw err;
    };

    try {
      if (productFields.length) {
        const product = { id };
        for (const k of productFields) product[k === 'description' ? 'descriptionHtml' : k] = input[k];
        const res = await shopify.request(Q.PRODUCT_UPDATE, { product }, { operation: 'productUpdate', idempotent: true });
        if (!res.productUpdate.product && !res.productUpdate.userErrors.length) throw new NotFoundError(`Product ${id} not found`);
        assertNoUserErrors('productUpdate', res.productUpdate);
        steps.push(`productUpdate(${productFields.join(',')})`);
      }

      if (input.variants?.length) {
        const res = await shopify.request(
          Q.VARIANTS_BULK_UPDATE,
          { productId: id, variants: input.variants.map((v) => ({ id: v.id, price: v.price, compareAtPrice: v.compareAtPrice })) },
          { operation: 'productVariantsBulkUpdate', idempotent: true },
        );
        assertNoUserErrors('productVariantsBulkUpdate', res.productVariantsBulkUpdate);
        steps.push('productVariantsBulkUpdate(prices)');
      }

      if (input.inventory?.length) {
        const changes = input.inventory.map((u) => {
          const variant = variantIndex.get(u.variantId);
          if (!variant.inventoryItem?.tracked) {
            throw new HttpError(422, 'INVENTORY_NOT_TRACKED', `Inventory is not tracked for ${u.variantId}; enable tracking first`);
          }
          return { ...u, inventoryItemId: variant.inventoryItem.id };
        });
        const applied = await inventory.applyChanges(changes, { requestKey, reference: `update/${id.split('/').pop()}` });
        steps.push(...applied);
      }
    } catch (err) {
      wrap(err);
    }

    return { product: await get(id), completedSteps: steps };
  }

  return { list, get, create, update };
}
