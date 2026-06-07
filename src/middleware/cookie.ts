import { createHmac, timingSafeEqual } from "node:crypto";
import type { Middleware } from "../types.js";

/**
 * Cookie parsing, serialization and HMAC signing. Signed cookies let the
 * server detect tampering without server-side storage: the value is suffixed
 * with `.<base64url(HMAC-SHA256(value))>` and verified in constant time.
 */

export interface CookieOptions {
  domain?: string;
  path?: string;
  expires?: Date;
  maxAge?: number; // seconds
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  /** Sign this cookie with the server secret. */
  signed?: boolean;
}

const SIGN_PREFIX = "s:";

export function serializeCookie(name: string, value: string, options: CookieOptions = {}): string {
  if (!/^[\w.!#$%&'*+\-^`|~]+$/.test(name)) {
    throw new Error(`Invalid cookie name: ${name}`);
  }
  let str = `${name}=${encodeURIComponent(value)}`;

  if (options.maxAge !== undefined) str += `; Max-Age=${Math.floor(options.maxAge)}`;
  if (options.domain) str += `; Domain=${options.domain}`;
  str += `; Path=${options.path ?? "/"}`;
  if (options.expires) str += `; Expires=${options.expires.toUTCString()}`;
  if (options.httpOnly) str += "; HttpOnly";
  if (options.secure) str += "; Secure";
  if (options.sameSite) str += `; SameSite=${options.sameSite}`;

  return str;
}

/** Parse a Cookie header into a flat key/value object. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (!key) continue;
    let val = part.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    if (out[key] === undefined) out[key] = safeDecode(val);
  }
  return out;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function sign(value: string, secret: string): string {
  const mac = createHmac("sha256", secret).update(value).digest("base64url");
  return `${SIGN_PREFIX}${value}.${mac}`;
}

/** Verify a signed value in constant time; returns the value or false. */
export function unsign(signed: string, secret: string): string | false {
  if (!signed.startsWith(SIGN_PREFIX)) return false;
  const body = signed.slice(SIGN_PREFIX.length);
  const dot = body.lastIndexOf(".");
  if (dot === -1) return false;
  const value = body.slice(0, dot);
  const mac = body.slice(dot + 1);
  const expected = createHmac("sha256", secret).update(value).digest("base64url");
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b) ? value : false;
}

/**
 * Middleware that parses the Cookie header into `req.cookies`, and — when a
 * secret is supplied — verifies signed cookies into `req.signedCookies`.
 */
export function cookieParser(secret?: string): Middleware {
  return (req, _res, next) => {
    const all = parseCookies(req.headers.get("cookie"));
    const plain: Record<string, string> = {};
    const signedOut: Record<string, string> = {};

    for (const [name, raw] of Object.entries(all)) {
      if (secret && raw.startsWith(SIGN_PREFIX)) {
        const verified = unsign(raw, secret);
        if (verified !== false) signedOut[name] = verified;
      } else {
        plain[name] = raw;
      }
    }

    req.cookies = plain;
    req.signedCookies = signedOut;
    return next();
  };
}
