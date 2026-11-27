import { createHash } from 'node:crypto';
import * as Q from '../shopify/queries.js';
import { ShopifyUserError, HttpError } from '../lib/errors.js';

/**
 * Inventory is owned by InventoryItem × Location (InventoryLevel), not by the
 * product or variant. Quantities change only through:
 *   - inventoryActivate        – stock an item at a location (creates the level)
 *   - inventorySetQuantities   – set "available" to an absolute value
 *   - inventoryAdjustQuantities – apply a +/- delta
 *
 * API-version notes (2026-10):
 *   - Since 2026-04 these mutations REQUIRE @idempotent(key:). We derive the key
 *     from the request's key + the change, so a retried request (by our client
 *     or by the API caller re-sending the same Idempotency-Key) reuses the same
 *     key and Shopify applies the change at most once.
 *   - Since 2026-04 `changeFromQuantity` is REQUIRED on set/adjust inputs. We send
 *     the caller's `expectedQuantity` for compare-and-swap, or explicit null to
 *     opt out (documented behaviour).
 */
export function createInventoryService({ shopify, logger, defaultLocationId }) {
  let cachedLocationId = defaultLocationId || null;

  async function resolveLocation(locationId) {
    if (locationId) return locationId;
    if (cachedLocationId) return cachedLocationId;
    const data = await shopify.request(Q.LOCATIONS, {}, { operation: 'locations' });
    const first = data.locations.nodes.find((l) => l.isActive);
    if (!first) throw new HttpError(422, 'NO_LOCATION', 'Store has no active location for inventory');
    cachedLocationId = first.id;
    logger.info('inventory.default_location', { locationId: first.id });
    return first.id;
  }

  const keyFor = (requestKey, ...parts) =>
    createHash('sha256').update([requestKey, ...parts].join('|')).digest('hex').slice(0, 64);

  async function activate(inventoryItemId, locationId, requestKey) {
    const res = await shopify.request(
      Q.INVENTORY_ACTIVATE,
      { inventoryItemId, locationId, idempotencyKey: keyFor(requestKey, 'activate', inventoryItemId, locationId) },
      { operation: 'inventoryActivate', idempotent: true },
    );
    const errors = res.inventoryActivate.userErrors;
    // Already stocked at the location is fine – that's the state we want.
    const fatal = errors.filter((e) => !/already/i.test(e.message));
    if (fatal.length) throw new ShopifyUserError('inventoryActivate', fatal);
  }

  /** Used right after creating variants. */
  async function setInitialQuantities(plan, { requestKey, reference }) {
    const quantities = [];
    for (const p of plan) {
      const locationId = await resolveLocation(p.locationId);
      // Brand-new item with no other writers: opt out of compare-and-swap explicitly.
      quantities.push({ inventoryItemId: p.inventoryItemId, locationId, quantity: p.quantity, changeFromQuantity: null });
    }
    try {
      await set(quantities, { requestKey, reference });
    } catch (err) {
      // New tracked variants are normally stocked at the default location already.
      // For any other location Shopify rejects the set until the item is
      // activated there – activate, then retry once.
      const notStocked = err instanceof ShopifyUserError &&
        err.details.userErrors.some((e) => /stock|activ|location/i.test(`${e.code ?? ''} ${e.message}`));
      if (!notStocked) throw err;
      logger.info('inventory.activating_before_set', { count: quantities.length });
      for (const q of quantities) await activate(q.inventoryItemId, q.locationId, requestKey);
      await set(quantities, { requestKey: `${requestKey}:after-activate`, reference });
    }
  }

  async function set(quantities, { requestKey, reference }) {
    const res = await shopify.request(
      Q.INVENTORY_SET,
      {
        input: { name: 'available', reason: 'correction', referenceDocumentUri: `product-api://${reference}`, quantities },
        idempotencyKey: keyFor(requestKey, 'set', JSON.stringify(quantities)),
      },
      { operation: 'inventorySetQuantities', idempotent: true },
    );
    if (res.inventorySetQuantities.userErrors.length) {
      throw new ShopifyUserError('inventorySetQuantities', res.inventorySetQuantities.userErrors, {
        hint: res.inventorySetQuantities.userErrors.some((e) => /change_from|compare/i.test(`${e.code} ${e.message}`))
          ? 'expectedQuantity did not match the current quantity – re-read and retry'
          : undefined,
      });
    }
    return res.inventorySetQuantities.inventoryAdjustmentGroup;
  }

  async function adjust(changes, { requestKey, reference }) {
    const res = await shopify.request(
      Q.INVENTORY_ADJUST,
      {
        input: { name: 'available', reason: 'correction', referenceDocumentUri: `product-api://${reference}`, changes },
        idempotencyKey: keyFor(requestKey, 'adjust', JSON.stringify(changes)),
      },
      { operation: 'inventoryAdjustQuantities', idempotent: true },
    );
    if (res.inventoryAdjustQuantities.userErrors.length) {
      throw new ShopifyUserError('inventoryAdjustQuantities', res.inventoryAdjustQuantities.userErrors);
    }
    return res.inventoryAdjustQuantities.inventoryAdjustmentGroup;
  }

  /** Used by PUT: mix of absolute sets and deltas. */
  async function applyChanges(changes, { requestKey, reference }) {
    const applied = [];
    const sets = [];
    const deltas = [];
    for (const c of changes) {
      const locationId = await resolveLocation(c.locationId);
      const changeFromQuantity = c.expectedQuantity ?? null;
      if (c.quantity !== undefined) sets.push({ inventoryItemId: c.inventoryItemId, locationId, quantity: c.quantity, changeFromQuantity });
      else deltas.push({ inventoryItemId: c.inventoryItemId, locationId, delta: c.delta, changeFromQuantity });
    }
    if (sets.length) {
      await set(sets, { requestKey, reference });
      applied.push(`inventorySetQuantities(${sets.length})`);
    }
    if (deltas.length) {
      await adjust(deltas, { requestKey, reference });
      applied.push(`inventoryAdjustQuantities(${deltas.length})`);
    }
    return applied;
  }

  return { setInitialQuantities, applyChanges, resolveLocation };
}
