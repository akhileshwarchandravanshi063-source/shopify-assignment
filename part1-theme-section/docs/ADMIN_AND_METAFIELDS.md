# Shopify Admin configuration: metafields, dynamic sources, templates

## 1. Metafield definitions

| Owner | Namespace.key | Type | Used by | Example value |
|---|---|---|---|---|
| Product | `custom.material` | Single line text | Product card (under the title, toggle **Show product material**) | `100% organic cotton` |
| Collection | `custom.tagline` | Single line text | Collection card description (preferred over the long HTML description) | `Light layers for warm days` |
| Page *(optional)* | `custom.featured_image` | File (image) | Page card image when no block override is set | — |
| Page *(optional)* | `custom.excerpt` | Multi-line text | Page card description when no block override is set | — |

### Create them in Admin (the method the assignment asks for)
1. **Settings → Custom data → Products → Add definition**
   - Name `Material`, Namespace and key `custom.material`, Type **Single line text**. Save. (Liquid can read the metafield without Storefront API access; that toggle is only needed for headless/Storefront API use.)
2. **Settings → Custom data → Collections → Add definition**
   - Name `Tagline`, `custom.tagline`, **Single line text**. Save.
3. Populate:
   - **Products → (a test product) → Metafields → Material** = `100% organic cotton` → Save.
   - **Collections → (a test collection) → Metafields → Tagline** = `Light layers for warm days` → Save.
4. (Optional) **Settings → Custom data → Pages**: `custom.featured_image` (File, images only) and `custom.excerpt` (Multi-line text).

### Or by API (reproducible)
`part2-product-api/scripts/setup-metafields.js` creates both definitions with `metafieldDefinitionCreate` and populates a product and a collection with `metafieldsSet`, using the same app credentials as Part 2:
```bash
cd part2-product-api
node scripts/setup-metafields.js --product gid://shopify/Product/123 --collection gid://shopify/Collection/456
```
Scopes needed: `write_products` (product and collection metafields and definitions are governed by the owner resource's scope).

### Liquid access
```liquid
{{ product.metafields.custom.material.value }}
{{ collection.metafields.custom.tagline.value }}
{{ page.metafields.custom.featured_image.value | image_url: width: 800 }}
```
The cards always check for `blank` first, so a product or collection without the value renders normally.

## 2. Dynamic sources in the Theme Editor

Text-like section settings (`heading`, `subheading`, `cta_text`, `cta_url`, `view_all_url`) accept **dynamic sources** (the "Connect dynamic source" icon next to the field) when the section is placed on a resource template:

| Template | Example connection | Effect |
|---|---|---|
| Product template (`product.json`) | Heading → `Product › Metafields › Material` | "More in 100% organic cotton" style headings per product |
| Collection template (`collection.json`) | Subheading → `Collection › Metafields › Tagline` | Each collection page shows its own tagline above the listing |
| Any template | CTA URL → a page or collection reference metafield | Merchants change links in data instead of in the editor |

Resource pickers (`collection`, `product_list`, `collection_list`, `blog`) are chosen statically in the editor. A product template showing "related" items would instead use a `list.product_reference` metafield (for example, `custom.related_products`). That is a natural extension; it isn't required here.

## 3. Making the section available on templates and how JSON references it

- **Online Store 2.0 JSON templates** (`templates/index.json`, `product.json`, `collection.json`, `page.*.json`, `blog.json`, `article.json`, …) are lists of section instances:
  ```json
  {
    "sections": {
      "featured_products": {
        "type": "multipurpose-listing",
        "settings": { "content_type": "products", "product_collection": "frontpage" }
      }
    },
    "order": ["featured_products"]
  }
  ```
  - `type` is the section **file name** (`sections/multipurpose-listing.liquid`).
  - The key (`featured_products`) is the instance ID. Liquid exposes it as `section.id`, which the section uses to scope element IDs.
  - Resource settings are stored as **handles** (collections, products, blogs, pages).
  - `blocks` and `block_order` hold the Page blocks.
- Because the schema has **`presets`**, merchants can add the section from **Add section** on any JSON template. Without presets it would only appear where a developer put it in JSON.
- `disabled_on.groups: ["header","footer"]` keeps it out of section groups where a listing makes no sense. `enabled_on.templates` could restrict it further (for example, `["index","page","collection"]`).
- The section has no dependency on a specific template object (`product`, `collection`), so it renders correctly on any template. Content always comes from its own settings.
- Liquid (`.liquid`) templates can't host it from the editor; they would need a static `{% section 'multipurpose-listing' %}`, which then has a single settings set. This is one reason JSON templates are preferred.
- The **Pages listing** preset adds three empty Page blocks so a merchant only needs to pick pages.

## 4. Demo template
`templates/page.listing-demo.json` shows four instances (products from a collection, collections with a custom background, articles in grid mode, and pages with a CTA). Assign it to any page to see all four at once.
