import { randomBytes } from "node:crypto";
import type { Middleware, Session } from "../types.js";
import { sign, unsign, type CookieOptions } from "./cookie.js";
import { LRUCache } from "../utils/lru.js";

/**
 * Server-side sessions. A signed, opaque session id lives in a cookie; the
 * actual data is kept in a pluggable store. A Proxy tracks mutations so we only
 * write back when something changed. `req.session.destroy()` ends the session.
 */

export interface SessionStore {
  get(id: string): Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  set(id: string, data: Record<string, unknown>, ttlMs: number): Promise<void> | void;
  destroy(id: string): Promise<void> | void;
}

/** Default in-memory store backed by an LRU with TTL. Fine for single-node. */
export class MemorySessionStore implements SessionStore {
  private cache: LRUCache<string, Record<string, unknown>>;
  constructor(max = 10_000) {
    this.cache = new LRUCache({ max });
  }
  get(id: string): Record<string, unknown> | undefined {
    return this.cache.get(id);
  }
  set(id: string, data: Record<string, unknown>, ttlMs: number): void {
    this.cache.set(id, data, ttlMs);
  }
  destroy(id: string): void {
    this.cache.delete(id);
  }
}

export interface SessionOptions {
  /** Secret used to sign the session-id cookie (required). */
  secret: string;
  /** Cookie name. Default "sid". */
  name?: string;
  /** Session lifetime in ms. Default 24h. */
  maxAge?: number;
  store?: SessionStore;
  cookie?: Omit<CookieOptions, "signed">;
  /** Reset the cookie expiry on every response (sliding sessions). */
  rolling?: boolean;
}

export function session(options: SessionOptions): Middleware {
  if (!options.secret) throw new Error("session({ secret }) is required");
  const name = options.name ?? "sid";
  const maxAge = options.maxAge ?? 24 * 60 * 60 * 1000;
  const store = options.store ?? new MemorySessionStore();
  const cookieOpts: CookieOptions = {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    ...options.cookie,
  };

  return async (req, res, next) => {
    const raw = req.cookies[name] ?? unsignFromHeader(req.headers.get("cookie"), name, options.secret);
    let id = raw ? unsign(raw, options.secret) : false;
    let isNew = false;

    let data: Record<string, unknown> = {};
    if (id) {
      const loaded = await store.get(id);
      if (loaded) data = loaded;
      else {
        id = false; // expired/unknown id; start fresh
      }
    }
    if (!id) {
      id = randomBytes(18).toString("base64url");
      isNew = true;
    }

    let dirty = false;
    let destroyed = false;
    const sessionId = id;
    const destroy = () => {
      destroyed = true;
    };

    // `id` and `destroy` are kept virtual via the traps below so they are never
    // written onto (or persisted with) the underlying data object.
    const proxy = new Proxy(data, {
      get(target, prop) {
        if (prop === "id") return sessionId;
        if (prop === "destroy") return destroy;
        return (target as Record<string | symbol, unknown>)[prop];
      },
      set(target, prop, value) {
        if (prop === "id" || prop === "destroy") return true;
        dirty = true;
        (target as Record<string | symbol, unknown>)[prop] = value;
        return true;
      },
      deleteProperty(target, prop) {
        dirty = true;
        delete (target as Record<string | symbol, unknown>)[prop];
        return true;
      },
      has(target, prop) {
        if (prop === "id" || prop === "destroy") return true;
        return prop in target;
      },
    }) as unknown as Session;
    req.session = proxy;

    // Set the cookie up front so it is present regardless of how the handler
    // ends the response (headers are flushed before finish listeners run).
    if (isNew || options.rolling) {
      res.cookie(name, sign(sessionId, options.secret), {
        ...cookieOpts,
        maxAge: Math.floor(maxAge / 1000),
      });
    }

    res.onFinished(() => {
      void (async () => {
        if (destroyed) {
          await store.destroy(sessionId);
          res.clearCookie(name, cookieOpts);
        } else if (isNew || dirty) {
          await store.set(sessionId, data, maxAge);
        }
      })();
    });

    return next();
  };
}

/** Fallback: pull the signed id straight from the Cookie header if needed. */
function unsignFromHeader(header: string | undefined, name: string, _secret: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return part.slice(eq + 1).trim();
      }
    }
  }
  return undefined;
}
