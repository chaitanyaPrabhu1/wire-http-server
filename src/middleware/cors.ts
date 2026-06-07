import type { Middleware } from "../types.js";

/**
 * Cross-Origin Resource Sharing (CORS). Reflects/validates the request Origin,
 * answers preflight (OPTIONS) requests with the negotiated headers, and adds
 * the appropriate Access-Control-* headers to actual responses. `origin` may be
 * a fixed string, a list, true (reflect any), or a predicate.
 */

export interface CorsOptions {
  origin?: string | string[] | boolean | ((origin: string) => boolean);
  methods?: string[];
  allowedHeaders?: string[];
  exposedHeaders?: string[];
  credentials?: boolean;
  maxAge?: number; // seconds to cache the preflight
  /** Status sent for a successful preflight. Some legacy clients need 200. */
  optionsSuccessStatus?: number;
}

export function cors(options: CorsOptions = {}): Middleware {
  const {
    origin = "*",
    methods = ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"],
    allowedHeaders,
    exposedHeaders,
    credentials = false,
    maxAge,
    optionsSuccessStatus = 204,
  } = options;

  return (req, res, next) => {
    const requestOrigin = req.headers.get("origin");
    const allowOrigin = resolveOrigin(origin, requestOrigin);

    if (allowOrigin === false) {
      // Origin not allowed: don't add CORS headers (browser will block).
      if (req.method === "OPTIONS") {
        res.status(optionsSuccessStatus).end();
        return;
      }
      return next();
    }

    res.set("Access-Control-Allow-Origin", allowOrigin);
    if (allowOrigin !== "*") res.vary("Origin");
    if (credentials) res.set("Access-Control-Allow-Credentials", "true");
    if (exposedHeaders?.length) res.set("Access-Control-Expose-Headers", exposedHeaders.join(", "));

    // Preflight request.
    if (req.method === "OPTIONS" && req.headers.has("access-control-request-method")) {
      res.set("Access-Control-Allow-Methods", methods.join(", "));
      const reqHeaders = req.headers.get("access-control-request-headers");
      res.set("Access-Control-Allow-Headers", allowedHeaders?.join(", ") ?? reqHeaders ?? "*");
      if (maxAge !== undefined) res.set("Access-Control-Max-Age", String(maxAge));
      res.vary("Access-Control-Request-Headers");
      res.status(optionsSuccessStatus).end();
      return;
    }

    return next();
  };
}

function resolveOrigin(
  config: CorsOptions["origin"],
  requestOrigin: string | undefined,
): string | false {
  if (config === true || config === "*") return requestOrigin ?? "*";
  if (config === false) return false;
  if (!requestOrigin) return false;
  if (typeof config === "string") return config === requestOrigin ? requestOrigin : false;
  if (Array.isArray(config)) return config.includes(requestOrigin) ? requestOrigin : false;
  if (typeof config === "function") return config(requestOrigin) ? requestOrigin : false;
  return false;
}
