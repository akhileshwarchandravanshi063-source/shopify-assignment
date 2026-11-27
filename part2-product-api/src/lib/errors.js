/** Errors that map cleanly onto HTTP responses. */
export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends HttpError {
  constructor(details) {
    super(400, 'VALIDATION_ERROR', 'Request payload is invalid', details);
  }
}

export class NotFoundError extends HttpError {
  constructor(message = 'Resource not found') {
    super(404, 'NOT_FOUND', message);
  }
}

/** Shopify accepted the request but rejected the input (userErrors). */
export class ShopifyUserError extends HttpError {
  constructor(operation, userErrors, details = {}) {
    super(422, 'SHOPIFY_USER_ERROR', `Shopify rejected ${operation}`, { userErrors, ...details });
  }
}

/** Shopify unavailable / throttled after all retries, or returned top-level errors. */
export class UpstreamError extends HttpError {
  constructor(message, { status = 502, retryAfterSeconds, details } = {}) {
    super(status, status === 503 ? 'SHOPIFY_UNAVAILABLE' : 'SHOPIFY_ERROR', message, details);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
