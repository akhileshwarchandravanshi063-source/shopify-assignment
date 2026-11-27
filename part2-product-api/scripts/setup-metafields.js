/**
 * Part 1 support: creates the product + collection metafield definitions used by
 * the theme section and populates one product and one collection.
 *   npm run metafields:setup -- --product gid://shopify/Product/123 --collection gid://shopify/Collection/456
 * Requires write_products.
 */
import { bootstrap, arg } from './_bootstrap.js';
import { METAFIELD_DEFINITION_CREATE, METAFIELDS_SET } from '../src/shopify/queries.js';

const { shopify } = bootstrap();
const definitions = [
  { name: 'Material', namespace: 'custom', key: 'material', type: 'single_line_text_field', ownerType: 'PRODUCT', description: 'Shown on product cards in the Multipurpose listing section' },
  { name: 'Tagline', namespace: 'custom', key: 'tagline', type: 'single_line_text_field', ownerType: 'COLLECTION', description: 'Short line shown on collection cards' },
];
for (const definition of definitions) {
  const res = await shopify.request(METAFIELD_DEFINITION_CREATE, { definition }, { operation: 'metafieldDefinitionCreate', idempotent: false });
  const errs = res.metafieldDefinitionCreate.userErrors;
  if (errs.length && !errs.every((e) => e.code === 'TAKEN')) console.error(definition.key, errs);
  else console.log(`definition ${definition.ownerType} custom.${definition.key}: ${errs.length ? 'already exists' : 'created'}`);
}
const product = arg('product');
const collection = arg('collection');
const metafields = [];
if (product) metafields.push({ ownerId: product, namespace: 'custom', key: 'material', type: 'single_line_text_field', value: '100% organic cotton' });
if (collection) metafields.push({ ownerId: collection, namespace: 'custom', key: 'tagline', type: 'single_line_text_field', value: 'Light layers for warm days' });
if (metafields.length) {
  const res = await shopify.request(METAFIELDS_SET, { metafields }, { operation: 'metafieldsSet', idempotent: true });
  if (res.metafieldsSet.userErrors.length) console.error(res.metafieldsSet.userErrors);
  else console.log('populated:', res.metafieldsSet.metafields.map((m) => `${m.owner.id} ${m.namespace}.${m.key}`));
} else {
  console.log('Pass --product and/or --collection gids to populate values.');
}
