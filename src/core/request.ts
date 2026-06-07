import type { Socket } from "node:net";
import type { Headers } from "./headers.js";
import type { RawRequest } from "./parser.js";
import type { Logger } from "../utils/logger.js";
import type { UploadedFile, Session } from "../types.js";

export interface ConnectionInfo {
  socket: Socket;
  remoteAddress: string;
  remotePort: number;
  encrypted: boolean;
  trustProxy: boolean;
}

/**
 * The high-level request handed to middleware and handlers. It owns URL/query
 * parsing and exposes ergonomic accessors, but defers body interpretation to
 * the body-parser middleware (so streaming/limits stay configurable).
 */
export class Request {
  readonly method: string;
  readonly httpVersion: string;
  readonly headers: Headers;
  readonly rawBody: Buffer;
  readonly trailers?: Headers;

  /** Full original target, e.g. "/users/42?active=true". */
  readonly originalUrl: string;
  /**
   * Path portion only, percent-decoded-safe, e.g. "/users/42". Mutable so that
   * router mounting can strip a matched prefix before delegating to a
   * sub-router, restoring it afterwards.
   */
  path: string;
  /** Parsed query string. */
  readonly query: Record<string, string | string[]>;

  /** Route parameters injected by the router (e.g. { id: "42" }). */
  params: Record<string, string> = {};
  /** Parsed body, populated by body-parser middleware. */
  body: unknown = undefined;
  /** Uploaded files keyed by field name, populated by the multipart parser. */
  files: Record<string, UploadedFile | UploadedFile[]> = {};
  /** Cookies, populated by cookie middleware. */
  cookies: Record<string, string> = {};
  /** Signed cookies verified by the cookie middleware. */
  signedCookies: Record<string, string> = {};
  /** Per-request scratch space for middleware to share state. */
  readonly locals: Record<string, unknown> = {};
  /** Authenticated principal, set by auth middleware. */
  user: unknown = undefined;
  /** Server-side session, set by the session middleware. */
  session?: Session;
  /** Correlation id, set by the logger middleware. */
  id = "";
  /** Request-scoped logger. */
  log!: Logger;

  /** Mounting support: path consumed by a parent router prefix. */
  baseUrl = "";

  /**
   * Detach this socket from HTTP processing and return it raw, for protocol
   * upgrades (WebSocket). Installed by the Connection that owns the socket.
   */
  hijack!: () => Socket;

  readonly conn: ConnectionInfo;
  private readonly startTime: number;

  constructor(raw: RawRequest, conn: ConnectionInfo, now: number) {
    this.method = raw.method.toUpperCase();
    this.httpVersion = raw.httpVersion;
    this.headers = raw.headers;
    this.rawBody = raw.body;
    if (raw.trailers) this.trailers = raw.trailers;
    this.conn = conn;
    this.startTime = now;

    this.originalUrl = raw.target;
    const qIndex = raw.target.indexOf("?");
    if (qIndex === -1) {
      this.path = normalizePath(raw.target);
      this.query = {};
    } else {
      this.path = normalizePath(raw.target.slice(0, qIndex));
      this.query = parseQuery(raw.target.slice(qIndex + 1));
    }
  }

  /** Case-insensitive header lookup. */
  get(name: string): string | undefined {
    return this.headers.get(name);
  }

  get contentType(): string | undefined {
    return this.headers.get("content-type");
  }

  get contentLength(): number {
    const v = this.headers.get("content-length");
    return v ? Number(v) : this.rawBody.length;
  }

  /** Milliseconds elapsed since the request began parsing. */
  elapsed(now: number): number {
    return now - this.startTime;
  }

  /** Best-effort client IP, honoring X-Forwarded-For when proxy is trusted. */
  get ip(): string {
    if (this.conn.trustProxy) {
      const xff = this.headers.get("x-forwarded-for");
      if (xff) return xff.split(",")[0]!.trim();
    }
    return this.conn.remoteAddress;
  }

  /** True if the underlying transport is TLS, or a trusted proxy says so. */
  get secure(): boolean {
    if (this.conn.encrypted) return true;
    if (this.conn.trustProxy) {
      return (this.headers.get("x-forwarded-proto") ?? "").toLowerCase() === "https";
    }
    return false;
  }

  get protocol(): "http" | "https" {
    return this.secure ? "https" : "http";
  }

  get host(): string {
    if (this.conn.trustProxy) {
      const xfh = this.headers.get("x-forwarded-host");
      if (xfh) return xfh.split(",")[0]!.trim();
    }
    return this.headers.get("host") ?? "localhost";
  }

  /** True if this is an XHR/fetch request (best-effort). */
  get xhr(): boolean {
    return (this.headers.get("x-requested-with") ?? "").toLowerCase() === "xmlhttprequest";
  }

  /** Content-negotiation: does the request body's type match `type`? */
  is(type: string): boolean {
    const ct = this.contentType;
    if (!ct) return false;
    const actual = ct.split(";")[0]!.trim().toLowerCase();
    const want = type.toLowerCase();
    if (want === actual) return true;
    // Allow shorthand like "json" -> "application/json".
    if (!want.includes("/")) return actual.endsWith("/" + want) || actual === want;
    // Allow wildcard like "image/*".
    if (want.endsWith("/*")) return actual.startsWith(want.slice(0, -1));
    return false;
  }

  /**
   * Parse the Accept header and return the best match from `offered`, or false.
   * Honors quality values; ignores ordering subtleties beyond q-weighting.
   */
  accepts(offered: string[]): string | false {
    const accept = this.headers.getCombined("accept");
    if (!accept) return offered[0] ?? false;
    const ranges = accept
      .split(",")
      .map((part) => {
        const [type, ...params] = part.trim().split(";");
        const qParam = params.find((p) => p.trim().startsWith("q="));
        const q = qParam ? parseFloat(qParam.split("=")[1]!) : 1;
        return { type: (type ?? "").trim().toLowerCase(), q: isNaN(q) ? 0 : q };
      })
      .filter((r) => r.q > 0)
      .sort((a, b) => b.q - a.q);

    for (const range of ranges) {
      for (const candidate of offered) {
        if (matchesMediaRange(candidate.toLowerCase(), range.type)) return candidate;
      }
    }
    return false;
  }

  /** Parsed Accept-Encoding tokens that the client supports, best-first. */
  acceptsEncodings(): string[] {
    const ae = this.headers.getCombined("accept-encoding");
    if (!ae) return ["identity"];
    return ae
      .split(",")
      .map((part) => {
        const [enc, ...params] = part.trim().split(";");
        const qParam = params.find((p) => p.trim().startsWith("q="));
        const q = qParam ? parseFloat(qParam.split("=")[1]!) : 1;
        return { enc: (enc ?? "").trim().toLowerCase(), q: isNaN(q) ? 0 : q };
      })
      .filter((e) => e.q > 0)
      .sort((a, b) => b.q - a.q)
      .map((e) => e.enc);
  }
}

function matchesMediaRange(candidate: string, range: string): boolean {
  if (range === "*/*") return true;
  if (range === candidate) return true;
  // shorthand "json"
  if (!range.includes("/")) return candidate.endsWith("/" + range);
  if (range.endsWith("/*")) return candidate.startsWith(range.slice(0, -1));
  return false;
}

/** Collapse duplicate slashes and resolve away a trailing slash duplication. */
function normalizePath(p: string): string {
  if (p === "" || p === "*") return p;
  let out = p;
  try {
    out = decodeURIComponent(p);
  } catch {
    // Leave undecodable paths as-is; router will simply not match.
    out = p;
  }
  // Defend against "//" producing empty segments.
  out = out.replace(/\/{2,}/g, "/");
  return out;
}

function parseQuery(qs: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  if (!qs) return out;
  for (const pair of qs.split("&")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawVal = eq === -1 ? "" : pair.slice(eq + 1);
    const key = safeDecode(rawKey.replace(/\+/g, " "));
    const val = safeDecode(rawVal.replace(/\+/g, " "));
    const existing = out[key];
    if (existing === undefined) {
      out[key] = val;
    } else if (Array.isArray(existing)) {
      existing.push(val);
    } else {
      out[key] = [existing, val];
    }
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
