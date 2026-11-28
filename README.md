# Shopify Technical Assignment: Theme, API, and Master Audit Log

All three parts target a **Shopify development store**. The Admin API version is **`2026-10`**, the latest stable version, supported until at least October 2027.

| Part | Folder | What it is | Tests |
|---|---|---|---|
| 1 | [`part1-theme-section/`](part1-theme-section/) | Reusable Liquid section (products, collections, articles, pages), with scoped CSS and vanilla JS, metafields, and admin notes | `theme-check`: 0 offenses. Headless-Chrome behaviour checks: overflow, arrows, keyboard, multi-instance |
| 2 | [`part2-product-api/`](part2-product-api/) | Express + Admin GraphQL product and inventory API, plus a verified, idempotent `products/update` webhook | 32 automated tests, Postman collection, live smoke script |
| 3 | [`part3-audit-log/`](part3-audit-log/) | Multi-store audit log MVP: ingestion, queue and DLQ, snapshot diffs, tenant-scoped dashboard in IST, architecture docs, and answers to the 7 walkthrough questions | 14 automated tests, simulator, screenshots |

Each folder has its own README covering setup, assumptions, limitations, and test steps.

## Quick start
```bash
# Part 2
cd part2-product-api && npm install && npm test
cp .env.example .env   # fill in store + app credentials, then: npm start

# Part 3
cd part3-audit-log && npm install && npm test
cp .env.example .env   # npm run gen-key → ENCRYPTION_KEY; set admin key + CI secret
npm start              # then, in another terminal: npm run simulate → open http://localhost:4000
```
### Run everything live against the dev store (one command)
```bash
./live-demo.sh
```
Once both `.env` files are filled in, this starts the Part 2 API (`:3000`) and the Part 3 dashboard (`:4000`), and opens a Cloudflare quick tunnel for each. It also removes stale webhook subscriptions, registers the Part 2 `products/update` webhook again, and reconnects the store to Part 3 at the new tunnel URLs. It needs Node 22+ and `cloudflared`. Press Ctrl+C to stop everything.

Part 1 has no build step. Copy `sections/`, `snippets/`, and `assets/` into an OS 2.0 theme (developed against Dawn).

## Scopes summary
| Part | Admin API scopes |
|---|---|
| 1 (optional metafield script, run from Part 2) | `write_products` |
| 2 | `read_products, write_products, read_inventory, write_inventory, read_locations` |
| 3 | `read_products, read_discounts, read_themes` |

## Secrets policy
- No credentials are committed. Each Node project has an `.env.example` with placeholders only, and `.env` and `data/*.sqlite*` are git-ignored.
- Logs redact tokens, secrets, HMACs, and PII-like fields. Tests assert that secrets never appear in log output.
- Part 3 encrypts store credentials at rest and never returns them from its API.

## Verified against a live development store (28 Nov 2026)
- **Part 1:** the section, its four snippets and both assets are installed in the dev store's live theme. All four content types are on the home page: products, collections, blog articles (News), and pages (About, Contact, Shipping). The metafield definitions `custom.material` (product) and `custom.tagline` (collection) were created and populated on a test product and collection with `npm run metafields:setup`. Screenshots are in `part1-theme-section/docs/screenshots/`.
- **Part 2:** `npm run smoke` passed against the dev store:
  - `POST /api/products` returned 201, with stock S=5 and M=3.
  - `PUT /api/products/:id` returned 200: price 499 → 449, inventory set to 12, and adjusted by −1.
  - `GET /api/products` returned 200 for both cursor pages.
  - The `products/update` webhook was registered through a Cloudflare tunnel. A title edit in Admin was HMAC-verified and recorded (`webhook.recorded`, outcome `applied`).
- **Part 3:** the dev store was connected through `POST /api/stores/connect` (`verified: true`, 12 webhook topics `ok`). A price edit, a collection create and a discount create made in Shopify Admin each appeared in the dashboard within about 2 s. The price change shows its before/after values; the first edit of a product with no stored snapshot is labelled "previous values unknown".


Demonstrated Video Drive Link :https://drive.google.com/file/d/1ULlWDY63kZAXbEAwiMvd1ZZ2tS82uluH/view?usp=sharing