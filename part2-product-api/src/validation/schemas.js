import { z } from 'zod';
import { ValidationError } from '../lib/errors.js';

const money = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d{1,9}(\.\d{1,2})?$/.test(v), 'must be a non-negative amount with up to 2 decimals, e.g. "19.99"');

const gid = (type) =>
  z
    .union([z.string(), z.number()])
    .transform((v) => String(v).trim())
    .refine((v) => /^\d+$/.test(v) || new RegExp(`^gid://shopify/${type}/\\d+$`).test(v), `must be a numeric id or gid://shopify/${type}/<id>`)
    .transform((v) => (/^\d+$/.test(v) ? `gid://shopify/${type}/${v}` : v));

const status = z
  .string()
  .transform((s) => s.toUpperCase())
  .pipe(z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED', 'UNLISTED']));

const tags = z
  .union([z.array(z.string().trim().min(1).max(255)), z.string()])
  .transform((t) => (Array.isArray(t) ? t : t.split(',').map((s) => s.trim()).filter(Boolean)))
  .refine((t) => t.length <= 250, 'at most 250 tags');

const nonNegInt = z.number().int().min(0).max(1_000_000_000);

const inventoryEntry = z.object({
  locationId: gid('Location').optional(),
  quantity: nonNegInt,
});

const createVariant = z
  .object({
    options: z.record(z.string().trim().min(1).max(255), z.string().trim().min(1).max(255)).optional(),
    price: money,
    compareAtPrice: money.nullable().optional(),
    sku: z.string().trim().max(255).optional(),
    inventoryQuantity: nonNegInt.optional(),
    inventory: z.array(inventoryEntry).max(20).optional(),
  })
  .strict()
  .refine((v) => !(v.inventoryQuantity !== undefined && v.inventory), 'use either inventoryQuantity or inventory, not both');

export const createProductSchema = z
  .object({
    title: z.string().trim().min(1).max(255),
    description: z.string().max(65_000).optional(),
    vendor: z.string().trim().max(255).optional(),
    productType: z.string().trim().max(255).optional(),
    tags: tags.optional(),
    status: status.optional(),
    variants: z.array(createVariant).min(1).max(100).optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    const variants = body.variants ?? [];
    if (variants.length > 1 && variants.some((v) => !v.options || Object.keys(v.options).length === 0)) {
      ctx.addIssue({ code: 'custom', path: ['variants'], message: 'every variant needs "options" when more than one variant is supplied' });
    }
    const optionSets = variants.filter((v) => v.options).map((v) => Object.keys(v.options).sort().join('|'));
    if (new Set(optionSets).size > 1) {
      ctx.addIssue({ code: 'custom', path: ['variants'], message: 'all variants must use the same option names' });
    }
    if (optionSets[0] && optionSets[0].split('|').length > 3) {
      ctx.addIssue({ code: 'custom', path: ['variants'], message: 'Shopify supports at most 3 options per product' });
    }
    const combos = variants.filter((v) => v.options).map((v) => JSON.stringify(Object.entries(v.options).sort()));
    if (new Set(combos).size !== combos.length) {
      ctx.addIssue({ code: 'custom', path: ['variants'], message: 'duplicate option combinations' });
    }
    variants.forEach((v, i) => {
      if (v.compareAtPrice && Number(v.compareAtPrice) <= Number(v.price)) {
        ctx.addIssue({ code: 'custom', path: ['variants', i, 'compareAtPrice'], message: 'compareAtPrice should be greater than price' });
      }
    });
  });

const inventoryUpdate = z
  .object({
    variantId: gid('ProductVariant'),
    locationId: gid('Location').optional(),
    quantity: nonNegInt.optional(), // absolute set
    delta: z.number().int().min(-1_000_000_000).max(1_000_000_000).optional(), // relative adjust
    expectedQuantity: nonNegInt.optional(), // compare-and-swap guard (changeFromQuantity)
  })
  .strict()
  .refine((u) => (u.quantity === undefined) !== (u.delta === undefined), 'provide exactly one of "quantity" (set) or "delta" (adjust)')
  .refine((u) => u.delta !== 0, '"delta" must not be 0');

export const updateProductSchema = z
  .object({
    title: z.string().trim().min(1).max(255).optional(),
    description: z.string().max(65_000).optional(),
    vendor: z.string().trim().max(255).optional(),
    productType: z.string().trim().max(255).optional(),
    tags: tags.optional(),
    status: status.optional(),
    variants: z
      .array(
        z
          .object({ id: gid('ProductVariant'), price: money.optional(), compareAtPrice: money.nullable().optional() })
          .strict()
          .refine((v) => v.price !== undefined || v.compareAtPrice !== undefined, 'provide price and/or compareAtPrice'),
      )
      .min(1)
      .max(100)
      .optional(),
    inventory: z.array(inventoryUpdate).min(1).max(100).optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'body must contain at least one field to update');

export const listQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    after: z.string().min(1).max(512).optional(),
    before: z.string().min(1).max(512).optional(),
    status: z
      .string()
      .optional()
      .transform((s) => (s ? s.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean) : []))
      .pipe(z.array(z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED', 'UNLISTED']))),
    q: z.string().trim().max(200).optional(),
  })
  .refine((q) => !(q.after && q.before), 'use either "after" or "before", not both');

export const productIdSchema = gid('Product');

/** Parse or throw a 400 with field-level details. */
export function parse(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ValidationError(result.error.issues.map((i) => ({ path: i.path.join('.') || '(root)', message: i.message })));
  }
  return result.data;
}

/** Products webhook payload – the minimum we rely on. */
export const productWebhookSchema = z
  .object({
    id: z.number().int().positive(),
    admin_graphql_api_id: z.string().regex(/^gid:\/\/shopify\/Product\/\d+$/),
    title: z.string(),
    status: z.string().optional(),
    updated_at: z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'updated_at must be a timestamp'),
    variants: z.array(z.object({ id: z.number(), price: z.union([z.string(), z.number()]).optional() }).passthrough()).optional(),
  })
  .passthrough();
