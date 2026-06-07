import type { Middleware, NextFunction } from "../types.js";
import type { Request } from "../core/request.js";
import type { Response } from "../core/response.js";

/**
 * Compose an array of middleware into a single async function implementing the
 * "onion" model: each middleware may run code, `await next()` to descend into
 * the inner layers, then run code on the way back out. Calling `next(err)` or
 * throwing rejects the returned promise, which the application turns into an
 * error response. Calling `next()` more than once is a programming error and is
 * surfaced as such.
 */
export function compose(middleware: Middleware[]): (req: Request, res: Response, last: NextFunction) => Promise<void> {
  return function composed(req, res, last): Promise<void> {
    let lastIndex = -1;

    function dispatch(i: number): Promise<void> {
      if (i <= lastIndex) {
        return Promise.reject(new Error("next() called multiple times"));
      }
      lastIndex = i;

      const fn: Middleware | undefined = i === middleware.length ? last : middleware[i];
      if (!fn) return Promise.resolve();

      const next: NextFunction = (err?: unknown) => {
        if (err !== undefined && err !== null) return Promise.reject(err);
        // Short-circuit if a middleware already ended the response.
        if (res.finished) return Promise.resolve();
        return dispatch(i + 1);
      };

      try {
        return Promise.resolve(fn(req, res, next)).then(() => undefined);
      } catch (err) {
        return Promise.reject(err);
      }
    }

    return dispatch(0);
  };
}
