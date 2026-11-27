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

## What still needs the live store (cannot be produced without your credentials)
- **Part 1:** screenshots or a recording of the four content types and responsive views in your store. Also create and populate the two metafields (see `part1-theme-section/docs/ADMIN_AND_METAFIELDS.md`).
- **Part 2:** run `npm run smoke` against the dev store, and register the webhook through a tunnel.
- **Part 3:** connect the dev store, and record the flow "change in Shopify Admin → row in the dashboard".
