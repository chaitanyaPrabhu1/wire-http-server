import type { Middleware } from "../types.js";
import type { Schema } from "../features/validation.js";
import { HttpError } from "../core/http-error.js";

/**
 * Validation middleware. Runs the provided schemas against the request's body,
 * query and/or params; on success the *coerced* values are written back (so
 * downstream handlers see numbers/booleans rather than raw strings); on failure
 * it throws a 422 whose `details` lists every issue with its path.
 */
export interface ValidationSchemas {
  body?: Schema<unknown>;
  query?: Schema<unknown>;
  params?: Schema<unknown>;
}

export function validate(schemas: ValidationSchemas): Middleware {
  return (req, _res, next) => {
    const errors: Array<{ in: string; path: string; message: string }> = [];

    if (schemas.body) {
      const result = schemas.body.validate(req.body);
      if (result.ok) req.body = result.value;
      else errors.push(...result.errors.map((e) => ({ in: "body", ...e })));
    }
    if (schemas.query) {
      const result = schemas.query.validate(req.query);
      if (result.ok) (req as { query: unknown }).query = result.value;
      else errors.push(...result.errors.map((e) => ({ in: "query", ...e })));
    }
    if (schemas.params) {
      const result = schemas.params.validate(req.params);
      if (result.ok) (req as { params: unknown }).params = result.value;
      else errors.push(...result.errors.map((e) => ({ in: "params", ...e })));
    }

    if (errors.length > 0) {
      throw HttpError.unprocessable("Validation failed", errors);
    }
    return next();
  };
}
