import { timingSafeEqual } from "node:crypto";
import type { Middleware } from "../types.js";
import type { Request } from "../core/request.js";
import { HttpError } from "../core/http-error.js";
import { verifyJwt, type JwtPayload, type JwtVerifyOptions } from "../features/jwt.js";

/**
 * Authentication middleware in three common flavors. Each, on success, sets
 * `req.user` and calls next(); on failure it throws a 401 (with a correct
 * WWW-Authenticate challenge for HTTP auth schemes). Compose `requireAuth()`
 * after them to enforce that some principal was established.
 */

// ---- HTTP Basic ---------------------------------------------------------

export interface BasicAuthOptions {
  /** Static credential map { username: password }. */
  users?: Record<string, string>;
  /** Or a custom verifier (e.g. database lookup). Return the user or null. */
  verify?: (username: string, password: string) => unknown | Promise<unknown>;
  realm?: string;
}

export function basicAuth(options: BasicAuthOptions): Middleware {
  const realm = options.realm ?? "Restricted";
  const challenge = { "WWW-Authenticate": `Basic realm="${realm}", charset="UTF-8"` };

  return async (req, _res, next) => {
    const header = req.headers.get("authorization");
    if (!header || !header.startsWith("Basic ")) {
      throw HttpError.unauthorized("Authentication required", challenge);
    }
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep === -1) throw HttpError.unauthorized("Malformed credentials", challenge);
    const username = decoded.slice(0, sep);
    const password = decoded.slice(sep + 1);

    let user: unknown = null;
    if (options.verify) {
      user = await options.verify(username, password);
    } else if (options.users) {
      const expected = options.users[username];
      if (expected !== undefined && constantTimeEqual(password, expected)) {
        user = { username };
      }
    }
    if (!user) throw HttpError.unauthorized("Invalid credentials", challenge);
    req.user = user;
    return next();
  };
}

// ---- Bearer / JWT -------------------------------------------------------

export interface BearerAuthOptions extends JwtVerifyOptions {
  secret: string;
  /** Map a verified payload to the principal stored on req.user. */
  toUser?: (payload: JwtPayload) => unknown;
}

export function bearerAuth(options: BearerAuthOptions): Middleware {
  const { secret, toUser, ...verifyOpts } = options;
  const challenge = { "WWW-Authenticate": 'Bearer realm="api"' };

  return (req, _res, next) => {
    const token = extractBearer(req);
    if (!token) throw HttpError.unauthorized("Bearer token required", challenge);
    try {
      const payload = verifyJwt(token, secret, verifyOpts);
      req.user = toUser ? toUser(payload) : payload;
    } catch (err) {
      throw HttpError.unauthorized((err as Error).message, {
        "WWW-Authenticate": `Bearer error="invalid_token", error_description="${(err as Error).message}"`,
      });
    }
    return next();
  };
}

function extractBearer(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (header && header.startsWith("Bearer ")) return header.slice(7).trim();
  return null;
}

// ---- API key ------------------------------------------------------------

export interface ApiKeyOptions {
  /** Acceptable keys, or a verifier returning the associated principal. */
  keys?: string[];
  verify?: (key: string) => unknown | Promise<unknown>;
  /** Header to read the key from. Default "x-api-key". */
  header?: string;
  /** Also accept the key from this query parameter. */
  queryParam?: string;
}

export function apiKeyAuth(options: ApiKeyOptions): Middleware {
  const header = (options.header ?? "x-api-key").toLowerCase();

  return async (req, _res, next) => {
    let key = req.headers.get(header);
    if (!key && options.queryParam) {
      const q = req.query[options.queryParam];
      key = typeof q === "string" ? q : Array.isArray(q) ? q[0] : undefined;
    }
    if (!key) throw HttpError.unauthorized("API key required");

    let user: unknown = null;
    if (options.verify) {
      user = await options.verify(key);
    } else if (options.keys) {
      if (options.keys.some((k) => constantTimeEqual(k, key!))) user = { apiKey: key };
    }
    if (!user) throw HttpError.unauthorized("Invalid API key");
    req.user = user;
    return next();
  };
}

// ---- guards -------------------------------------------------------------

/** Reject the request unless a principal has been established. */
export function requireAuth(): Middleware {
  return (req, _res, next) => {
    if (req.user === undefined || req.user === null) {
      throw HttpError.unauthorized("Authentication required");
    }
    return next();
  };
}

/** Role-based guard. Expects req.user to expose a `roles` string array. */
export function requireRole(...roles: string[]): Middleware {
  return (req, _res, next) => {
    const user = req.user as { roles?: string[] } | undefined;
    if (!user) throw HttpError.unauthorized("Authentication required");
    const have = new Set(user.roles ?? []);
    if (!roles.some((r) => have.has(r))) throw HttpError.forbidden("Insufficient permissions");
    return next();
  };
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
