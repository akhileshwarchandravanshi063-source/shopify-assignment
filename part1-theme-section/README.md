# Part 1: Multipurpose Listing Section (Shopify theme)

A reusable Online Store 2.0 section that lists **Products, Collections, Blog articles or Pages** as a responsive card row or horizontal slider. All content comes from Liquid using whatever the merchant picks in the Theme Editor. Nothing is hardcoded.

| File | Purpose |
|---|---|
| `sections/multipurpose-listing.liquid` | Section markup, data resolution, and the `{% schema %}` |
| `snippets/ml-card-product.liquid` | Product card: image, title, price, compare-at price, link, optional vendor and metafield |
| `snippets/ml-card-collection.liquid` | Collection card: image, title, optional description (metafield first), link |
| `snippets/ml-card-article.liquid` | Article card: featured image, title, published date, excerpt, link |
| `snippets/ml-card-page.liquid` | Page card: title, image (override or metafield), description, link |
| `assets/section-multipurpose-listing.css` | Scoped styles (`.ml*` / `.ml-card*` only) |
| `assets/section-multipurpose-listing.js` | Vanilla custom element `<multipurpose-listing>` for the slider |
| `templates/page.listing-demo.json` | Example JSON template that uses the section 4 times (one per content type) |
| `docs/ADMIN_AND_METAFIELDS.md` | Metafield definitions, dynamic sources, and template wiring |

## Setup

1. Use a **development store** with a duplicate of an OS 2.0 theme (built and tested against **Dawn**).
2. Copy `sections/`, `snippets/` and `assets/` into the theme, using any of these:
   - `shopify theme dev --store <your-store>.myshopify.com` from a local theme folder, or
   - Admin → Online Store → Themes → … → Edit code → add each file.
3. (Optional) Copy `templates/page.listing-demo.json` and assign it to a page (Pages → page → Theme template → `listing-demo`). Change the handles (`frontpage`, `news`, `about-us`, …) to ones that exist in your store.
4. Create the metafield definitions in `docs/ADMIN_AND_METAFIELDS.md` and populate one product and one collection.
5. Theme Editor → any template → **Add section → Multipurpose listing** (or the **Pages listing** preset).

No app, API token, or `.env` is needed for Part 1. It is pure theme code.

## Merchant settings (Theme Editor)

| Group | Settings |
|---|---|
| Content | Content type (Products / Collections / Blog articles / Pages); product source (collection or hand-picked list); collection list; blog; **Page blocks** (one per page, reorderable, with optional image and description overrides); max items (1–24); hide sold-out; show vendor; show product metafield; show description |
| Heading | Heading, subheading (rich text), View all toggle, label, and URL (defaults to the collection or blog URL) |
| Layout | Slider on/off, arrows on/off, desktop items per row (2–6), mobile items per view (1, 1.25, 1.5, 2, 2.5; fractions show a "peek"), card spacing, image ratio, top/bottom padding |
| Colours | Background, text, card background |
| CTA | CTA text and URL (rendered only when both are set) |

Irrelevant settings are hidden with `visible_if`. Shopify does not support `visible_if` on resource pickers (`collection`, `product_list`, `collection_list`, `blog`); `theme-check` reports it as an error. Those settings use `info` text instead.

## Architecture and engineering decisions

- **Data resolution in one place.** The section picks an `items` array based on `content_type` and loops once. Each content type renders its own snippet, so card markup stays small and readable.
- **Graceful degradation.**
  - Missing images: product and collection cards show a Shopify `placeholder_svg_tag`. Collections fall back first to the first product's image. Articles and pages without images become text cards, which read better for editorial content than placeholder art.
  - Optional fields (compare-at price, description, excerpt, metafields, author) render only when present. There are no empty tags.
  - Unpublished, deleted, or unavailable items are covered in [Unavailable content](#unavailable--unpublished--non-renderable-content) below.
- **Multi-instance safe JS.**
  - Each section is a `<multipurpose-listing>` custom element.
  - All queries are `this.querySelector(...)`. There are no `document` selectors or globals.
  - `customElements.get()` guards the definition, so the script can be included by many instances.
  - Listeners are added in `connectedCallback` and removed in `disconnectedCallback`. Theme Editor reloads therefore never stack handlers (verified by a remount test, below).
- **Native scrolling first.** The slider is a flex row with `overflow-x: auto` and `scroll-snap`, so touch swipe, trackpad, and shift-wheel all work without JS. JS only adds the prev/next buttons (`scrollBy` with `behavior: smooth`, disabled when `prefers-reduced-motion` is set), disabled states at the start and end, and arrows hidden when nothing overflows.
  - Each button press moves by the number of fully visible cards.
  - A `ResizeObserver` recalculates on breakpoint or content changes. Scroll handling is `requestAnimationFrame`-throttled.
- **No page-level overflow.** The section root uses `overflow-x: clip` and the track uses `min-width: 0`. Card widths are derived from `calc((100% − gaps) / perView)`, so nothing can push wider than its container. Verified at 375, 820 and 1280 px: `scrollWidth − clientWidth = 0`.
- **Accessibility.**
  - `<section aria-labelledby>`, with a visually hidden heading if the merchant leaves the heading empty.
  - Cards are a `<ul role="list">` of `<article>`s, each with a real `<h3><a>`.
  - The whole card is clickable via a stretched `::after` on the one link, so there are no nested interactive elements.
  - Buttons have `aria-label`, `aria-controls` and real `disabled` states.
  - The track is focusable only when it overflows, and supports ←/→/PageUp/PageDown/Home/End.
  - A polite live region announces "Showing items 5 to 8 of 9".
  - Sale and regular prices have visually hidden labels. Visible `:focus-visible` outlines and 44 px touch targets.
  - Image `alt` uses the merchant's alt text, falling back to the resource title.
- **Scoped CSS.** All per-instance values (items per row, gap, colours, padding, ratio) are CSS custom properties set inline on that instance's element, so two instances with different settings never affect each other.

## Unavailable, unpublished, or non-renderable content

| Case | Behaviour |
|---|---|
| Product or collection unpublished from the Online Store, or deleted after being picked | Liquid's resource settings and `collection.products` only return storefront-visible resources. The item is simply absent, and the loop also guards `item == blank`. |
| Product sold out | Shown with a "Sold out" badge and a dimmed image by default. The merchant can tick **Hide sold-out products**. |
| Article not yet published | Liquid's `blog.articles` only exposes published articles on the storefront. |
| Page block pointing at a deleted or hidden page | `block.settings.page` resolves to blank, so the block is skipped. |
| Nothing renderable at all | **Shoppers**: the whole section collapses (`display:none` on the wrapper), so there is no empty box. **Theme Editor**: a dashed hint explains why ("Select collections…" or "None of the selected … can be shown"). |
| Max items | `rendered` counts only cards actually output, so filtered items don't reduce the visible count below the max when more are available. |

## Image and performance choices

- `image_url: width: 1200 | image_tag: widths: '240…1200', sizes: …` produces a responsive `srcset` served from Shopify's CDN (WebP/AVIF negotiated automatically). `sizes` is computed from the actual layout settings (desktop items per row, tablet ≤ 3, mobile items per view), so the browser picks the smallest adequate file.
- `loading="lazy"` on every image except the first row when the section is the **first section on the template** (`section.index == 1`). This avoids lazy-loading an LCP candidate. `image_tag` emits `width` and `height`, and cards reserve space with `aspect-ratio`, so there is no layout shift.
- CSS and JS are small static assets (CDN-cached, `defer`). There is no framework and no app. DOM work is limited to toggling attributes; no cards are created in JS.
- Maintainability: one section, plus one snippet per card type. The schema is grouped with headers. Template JSON references the section by filename (`"type": "multipurpose-listing"`). To add a content type, add a schema option, a `when` branch, and a card snippet.

## Template and JSON wiring

See `docs/ADMIN_AND_METAFIELDS.md` §3. In short:
- JSON templates (`templates/*.json`) list section instances under `sections` with a unique key, the section file name as `type`, and their `settings` and `blocks`. `order` sets the render order.
- The schema has `presets`, so the section can be added from **Add section** on any JSON template. `disabled_on: { groups: [header, footer] }` keeps it out of header and footer groups.
- Multiple instances are just multiple keys in `sections` (the demo template has four).

## Testing performed

| Check | How | Result |
|---|---|---|
| Liquid and schema validity | `@shopify/theme-check-node` against Dawn with these files added | **0 offenses** (it caught `visible_if` on resource pickers, now fixed) |
| No horizontal page overflow | Headless Chrome at 375 / 820 / 1280 px, 3 instances on one page | `scrollWidth − clientWidth = 0` at all widths |
| Prev/next and disabled states | Click next until the end | Prev disabled at start; next disabled at end; arrows hidden when the 3-item instance fits |
| Multi-instance isolation | Click arrows on instance A | Instances B and C do not move |
| Keyboard | Focus track C, then ArrowRight and Home | Pages forward, then returns to start |
| No duplicate handlers | Script included twice, and the section DOM re-mounted (Theme Editor reload) | One click moves exactly one page; the element re-initialises cleanly |
| JS errors | Console and page errors captured | None |

`docs/screenshots/harness-*.png` are from that **local static harness** (hand-written HTML equal to the section's rendered output with placeholder images). They show the layout and JS only, **not** a live store.

### Manual test steps in the dev store
1. Add the section 4 times (or use `page.listing-demo.json`), one per content type.
2. Products: pick a collection and check that sale items show the compare-at price struck through. Set a product to draft: it disappears. Set stock to 0: a "Sold out" badge appears, or the product is hidden with the toggle.
3. Collections: include one without an image (it falls back to the first product's image or a placeholder) and the one with the `custom.tagline` metafield (the tagline replaces the description).
4. Articles: include an article without an image (text card) and check the date and excerpt.
5. Pages: add 3 page blocks, delete one of the pages in Admin, and confirm the block is silently skipped.
6. Toggle slider, arrows, and View all; change items per row and mobile items per view; check two instances side by side.
7. Mobile (DevTools 375 px): swipe, confirm no page horizontal scroll, and tab through cards and arrows.

### Screenshots and recording to capture (requires your dev store)
Put these in `docs/screenshots/`: `products-desktop.png`, `collections-desktop.png`, `articles-desktop.png`, `pages-desktop.png`, `mobile-swipe.png` (or a GIF), `theme-editor-settings.png`, `metafield-definitions.png`, and a ~60 s screen recording that walks through all four types and resizes the window.

## Known limitations

- Strings rendered to shoppers ("Sold out", "View all", aria labels) are English literals in the section, not `locales/*.json` keys. That keeps the section drop-in, but they should move to locale files for multilingual stores.
- Pages have no native featured image. The section uses a block override or an optional `custom.featured_image` page metafield.
- `max_items` is capped at 24 to match the `product_list` and `collection_list` limits. Products from a collection come from the first page of `collection.products` (50 items), which is far above the cap.
- The status live region announces on scroll, which some screen-reader users may find chatty. It could be limited to button presses.
- The section uses theme-agnostic CSS; it doesn't inherit the theme's colour schemes. Dawn-specific `color_scheme` settings could replace the three colour pickers if the section only ships with Dawn.
