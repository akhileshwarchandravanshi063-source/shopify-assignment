import { EVENTS_QUERY } from '../shopify/topics.js';

export const UNKNOWN_ACTOR = 'Unknown / not supplied by event source';

/**
 * Actor resolution. Rule: never infer a person. If a source does not name the
 * actor, the activity says so. Specifically we do NOT fall back to the store
 * owner, the account that installed the app, or the "last known" staff member.
 */
export function actorFromEvent(event) {
  if (event.source === 'ci_deployment') {
    const d = event.deployment;
    const trigger = d.triggeredBy;
    return {
      actor_type: 'deployment_pipeline',
      actor_id: trigger?.login ? `${d.provider}:${trigger.login}` : `${d.provider}:run:${d.runId ?? 'unknown'}`,
      actor_name: `${d.provider}${trigger?.login ? ` (triggered by ${trigger.login})` : ''}`,
      actor_source: 'ci_payload',
      surface: 'Deployment pipeline (Git/CI)',
      extra: { commit_author: d.commitAuthor, commit_author_login: d.commitAuthorLogin },
    };
  }
  return {
    actor_type: 'unknown',
    actor_id: null,
    actor_name: UNKNOWN_ACTOR,
    actor_source: 'none – Shopify resource webhooks do not identify the user or app',
    surface: 'Not supplied by event source',
  };
}

const ACTION_VERBS = { created: ['create'], updated: ['update'], deleted: ['destroy', 'delete'], published: ['publish', 'update'] };
const SUBJECT_TYPES = { product: 'PRODUCT', collection: 'COLLECTION', discount: 'PRICE_RULE', theme: null };

/**
 * OPTIONAL best-effort enrichment from Shopify's Admin "events" feed.
 * Only applied when an event for the same subject, with a matching verb,
 * exists within ±2 minutes. Uses only what Shopify states:
 *   attributeToApp + appTitle  -> app
 *   attributeToUser + author   -> staff (name as Shopify reports it)
 * Anything else leaves the actor unknown.
 */
export async function enrichActor({ adminClient, store, event, logger }) {
  const subjectType = SUBJECT_TYPES[event.resourceType];
  if (!subjectType || !event.resourceId) return { applied: false, reason: 'no event subject type for this resource' };
  const numericId = event.resourceId.split('/').pop();
  try {
    const data = await adminClient.graphql(store, EVENTS_QUERY, { query: `subject_type:${subjectType} AND subject_id:${numericId}` });
    const eventMs = Date.parse(event.time.at);
    const verbs = ACTION_VERBS[event.action] ?? [];
    const match = data.events.nodes.find(
      (e) => Math.abs(Date.parse(e.createdAt) - eventMs) <= 120_000 && verbs.some((v) => String(e.action).toLowerCase().includes(v)),
    );
    if (!match) return { applied: false, reason: 'no matching Shopify event within ±2 min' };
    if (match.attributeToApp && match.appTitle) {
      return { applied: true, actor: { actor_type: 'app', actor_id: null, actor_name: match.appTitle, actor_source: `shopify_events_api (${match.id})`, surface: 'App' } };
    }
    if (match.attributeToUser) {
      return {
        applied: true,
        actor: {
          actor_type: 'staff',
          actor_id: null, // Shopify does not expose a staff id here
          actor_name: match.author || 'Staff member (name not supplied)',
          actor_source: `shopify_events_api (${match.id})`,
          surface: 'Shopify Admin',
        },
      };
    }
    return { applied: false, reason: 'Shopify event has no user/app attribution' };
  } catch (err) {
    logger.warn('actor.enrichment_failed', { shop: store.shop_domain, error: err.message });
    return { applied: false, reason: 'enrichment unavailable (API error)' };
  }
}
