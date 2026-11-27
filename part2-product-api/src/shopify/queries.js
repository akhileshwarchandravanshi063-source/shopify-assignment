/**
 * Every GraphQL document the service sends to the Admin API (version 2026-10).
 * Kept in one file so reviewers can audit operations and scopes in one place.
 *
 * Scope map:
 *   PRODUCTS_LIST, PRODUCT_GET ............ read_products (+ read_inventory for inventoryQuantity)
 *   PRODUCT_CREATE, PRODUCT_UPDATE ........ write_products
 *   VARIANTS_BULK_CREATE / _UPDATE ........ write_products
 *   VARIANT_LOOKUP ........................ read_products
 *   LOCATIONS ............................. read_locations
 *   INVENTORY_ACTIVATE / SET / ADJUST ..... write_inventory
 *   WEBHOOK_SUBSCRIPTION_CREATE ........... (no extra scope; topic requires read_products)
 *   METAFIELD_DEFINITION_CREATE, METAFIELDS_SET (scripts only) ... write_products
 */

const VARIANT_FIELDS = /* GraphQL */ `
  id
  title
  sku
  price
  compareAtPrice
  inventoryQuantity
  selectedOptions { name value }
  inventoryItem { id tracked }
`;

const PRODUCT_FIELDS = /* GraphQL */ `
  id
  title
  handle
  description
  descriptionHtml
  status
  vendor
  productType
  tags
  createdAt
  updatedAt
  priceRangeV2 {
    minVariantPrice { amount currencyCode }
    maxVariantPrice { amount currencyCode }
  }
  variants(first: 100) {
    nodes { ${VARIANT_FIELDS} }
    pageInfo { hasNextPage }
  }
`;

export const PRODUCTS_LIST = /* GraphQL */ `
  query ProductsList($first: Int, $last: Int, $after: String, $before: String, $query: String) {
    products(first: $first, last: $last, after: $after, before: $before, query: $query, sortKey: UPDATED_AT, reverse: true) {
      nodes { ${PRODUCT_FIELDS} }
      pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
    }
  }
`;

export const PRODUCT_GET = /* GraphQL */ `
  query ProductGet($id: ID!) {
    product(id: $id) { ${PRODUCT_FIELDS} }
  }
`;

export const PRODUCT_CREATE = /* GraphQL */ `
  mutation ProductCreate($product: ProductCreateInput!) {
    productCreate(product: $product) {
      product {
        id
        options { id name optionValues { id name } }
        variants(first: 1) { nodes { id inventoryItem { id } } }
      }
      userErrors { field message }
    }
  }
`;

export const PRODUCT_UPDATE = /* GraphQL */ `
  mutation ProductUpdate($product: ProductUpdateInput!) {
    productUpdate(product: $product) {
      product { id updatedAt }
      userErrors { field message }
    }
  }
`;

export const VARIANTS_BULK_CREATE = /* GraphQL */ `
  mutation VariantsBulkCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!, $strategy: ProductVariantsBulkCreateStrategy) {
    productVariantsBulkCreate(productId: $productId, variants: $variants, strategy: $strategy) {
      productVariants { id title sku selectedOptions { name value } inventoryItem { id } }
      userErrors { field message }
    }
  }
`;

export const VARIANTS_BULK_UPDATE = /* GraphQL */ `
  mutation VariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id price compareAtPrice inventoryItem { id } }
      userErrors { field message }
    }
  }
`;

export const VARIANT_LOOKUP = /* GraphQL */ `
  query VariantLookup($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on ProductVariant {
        id
        product { id }
        inventoryItem { id tracked }
      }
    }
  }
`;

export const LOCATIONS = /* GraphQL */ `
  query Locations {
    locations(first: 10, query: "active:true") {
      nodes { id name isActive }
    }
  }
`;

/** Ensures an inventory item is stocked at a location (creates the InventoryLevel). */
export const INVENTORY_ACTIVATE = /* GraphQL */ `
  mutation InventoryActivate($inventoryItemId: ID!, $locationId: ID!, $idempotencyKey: String!) {
    inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId) @idempotent(key: $idempotencyKey) {
      inventoryLevel { id }
      userErrors { field message }
    }
  }
`;

/** Absolute "set to N" – with optional compare-and-swap via changeFromQuantity. */
export const INVENTORY_SET = /* GraphQL */ `
  mutation InventorySet($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
      inventoryAdjustmentGroup {
        reason
        referenceDocumentUri
        changes { name delta quantityAfterChange item { id } location { id } }
      }
      userErrors { code field message }
    }
  }
`;

/** Relative "+/- N" adjustment. */
export const INVENTORY_ADJUST = /* GraphQL */ `
  mutation InventoryAdjust($input: InventoryAdjustQuantitiesInput!, $idempotencyKey: String!) {
    inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
      inventoryAdjustmentGroup {
        reason
        referenceDocumentUri
        changes { name delta quantityAfterChange item { id } location { id } }
      }
      userErrors { code field message }
    }
  }
`;

export const WEBHOOK_SUBSCRIPTION_CREATE = /* GraphQL */ `
  mutation WebhookCreate($topic: WebhookSubscriptionTopic!, $uri: String!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: { uri: $uri, format: JSON }) {
      webhookSubscription { id topic uri }
      userErrors { field message }
    }
  }
`;

export const METAFIELD_DEFINITION_CREATE = /* GraphQL */ `
  mutation DefinitionCreate($definition: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $definition) {
      createdDefinition { id namespace key ownerType }
      userErrors { field message code }
    }
  }
`;

export const METAFIELDS_SET = /* GraphQL */ `
  mutation MetafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { id namespace key value owner { ... on Product { id } ... on Collection { id } } }
      userErrors { field message code }
    }
  }
`;
