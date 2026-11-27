import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { parse, createProductSchema, updateProductSchema, listQuerySchema, productIdSchema } from '../validation/schemas.js';
import { HttpError } from '../lib/errors.js';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

export function productsRouter({ products, idempotency }) {
  const router = Router();

  function readIdempotencyKey(req) {
    const key = req.get('idempotency-key');
    if (key === undefined) return undefined;
    if (!IDEMPOTENCY_KEY.test(key)) throw new HttpError(400, 'BAD_IDEMPOTENCY_KEY', 'Idempotency-Key must be 8-128 chars [A-Za-z0-9._:-]');
    return key;
  }

  // GET /api/products?limit=20&status=active,draft&after=<cursor>&q=shirt
  router.get('/', async (req, res, next) => {
    try {
      const query = parse(listQuerySchema, req.query);
      res.json(await products.list(query));
    } catch (err) {
      next(err);
    }
  });

  // GET /api/products/:id (convenience, used to verify writes)
  router.get('/:id', async (req, res, next) => {
    try {
      res.json({ data: await products.get(parse(productIdSchema, req.params.id)) });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/products  (optional Idempotency-Key header)
  router.post('/', async (req, res, next) => {
    let slot;
    try {
      const body = parse(createProductSchema, req.body ?? {});
      const key = readIdempotencyKey(req);
      if (key) {
        slot = idempotency.begin(key, body);
        if (slot.replay) {
          res.set('Idempotent-Replayed', 'true');
          return res.status(slot.replay.status).json(slot.replay.body);
        }
      }
      const result = await products.create(body, { requestKey: key ?? randomUUID() });
      const response = { data: result.product, completedSteps: result.completedSteps };
      slot?.commit(201, response);
      res.status(201).location(`/api/products/${result.product.legacyId}`).json(response);
    } catch (err) {
      if (slot) {
        // If Shopify already created the product, remember the failure so a
        // retry with the same key does NOT create a second product.
        if (err.productCreated) slot.commit(err.status ?? 500, { error: { code: err.code, message: err.message, details: err.details } });
        else slot.abort();
      }
      next(err);
    }
  });

  // PUT /api/products/:id
  router.put('/:id', async (req, res, next) => {
    try {
      const id = parse(productIdSchema, req.params.id);
      const body = parse(updateProductSchema, req.body ?? {});
      const result = await products.update(id, body, { requestKey: readIdempotencyKey(req) ?? randomUUID() });
      res.json({ data: result.product, completedSteps: result.completedSteps });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
