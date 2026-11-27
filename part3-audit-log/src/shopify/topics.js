/**
 * Webhook topics the MVP subscribes to, with the access scope each needs.
 * (GraphQL enum name -> delivery topic string.)
 */
export const SUBSCRIBED_TOPICS = [
  { enum: 'PRODUCTS_CREATE', topic: 'products/create', scope: 'read_products' },
  { enum: 'PRODUCTS_UPDATE', topic: 'products/update', scope: 'read_products' },
  { enum: 'PRODUCTS_DELETE', topic: 'products/delete', scope: 'read_products' },
  { enum: 'COLLECTIONS_CREATE', topic: 'collections/create', scope: 'read_products' },
  { enum: 'COLLECTIONS_UPDATE', topic: 'collections/update', scope: 'read_products' },
  { enum: 'COLLECTIONS_DELETE', topic: 'collections/delete', scope: 'read_products' },
  { enum: 'DISCOUNTS_CREATE', topic: 'discounts/create', scope: 'read_discounts' },
  { enum: 'DISCOUNTS_UPDATE', topic: 'discounts/update', scope: 'read_discounts' },
  { enum: 'DISCOUNTS_DELETE', topic: 'discounts/delete', scope: 'read_discounts' },
  { enum: 'THEMES_PUBLISH', topic: 'themes/publish', scope: 'read_themes' },
  { enum: 'THEMES_UPDATE', topic: 'themes/update', scope: 'read_themes' },
  { enum: 'APP_UNINSTALLED', topic: 'app/uninstalled', scope: null },
];

export const REQUIRED_SCOPES = [...new Set(SUBSCRIBED_TOPICS.map((t) => t.scope).filter(Boolean))];

export const SHOP_QUERY = /* GraphQL */ `query ShopInfo { shop { name myshopifyDomain } }`;

export const WEBHOOK_CREATE = /* GraphQL */ `
  mutation WebhookCreate($topic: WebhookSubscriptionTopic!, $uri: String!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: { uri: $uri, format: JSON }) {
      webhookSubscription { id topic }
      userErrors { field message }
    }
  }
`;

export const WEBHOOK_DELETE = /* GraphQL */ `
  mutation WebhookDelete($id: ID!) {
    webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId userErrors { field message } }
  }
`;

/**
 * Optional actor enrichment from the Admin "events" feed (Event / BasicEvent).
 * BasicEvent exposes author, attributeToApp, attributeToUser, appTitle.
 * EXPERIMENTAL: the search-syntax filter names are not verified against a live
 * store in this MVP; failures are caught and reported as "enrichment unavailable".
 */
export const EVENTS_QUERY = /* GraphQL */ `
  query RecentEvents($query: String!) {
    events(first: 10, query: $query, sortKey: CREATED_AT, reverse: true) {
      nodes {
        id
        createdAt
        action
        message
        ... on BasicEvent { author attributeToApp attributeToUser appTitle subjectType subjectId }
      }
    }
  }
`;
