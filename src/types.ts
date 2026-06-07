import type { Request } from "./core/request.js";
import type { Response } from "./core/response.js";

/** HTTP methods we route on. `ALL` is a router wildcard, never seen on the wire. */
export type HttpMethod =
  | "GET"
  | "HEAD"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "OPTIONS"
  | "TRACE"
  | "CONNECT";

export const HTTP_METHODS: readonly HttpMethod[] = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "TRACE",
  "CONNECT",
];

/**
 * Called to pass control to the next middleware. Passing a value (an error)
 * short-circuits the normal chain and jumps to the error handler. Returns a
 * promise so middleware can `await next()` (onion model).
 */
export type NextFunction = (err?: unknown) => Promise<void>;

/** The signature every middleware and route handler conforms to. */
export type Middleware = (req: Request, res: Response, next: NextFunction) => unknown | Promise<unknown>;

/** Convenience alias; a route handler is just a middleware that usually ends the chain. */
export type Handler = Middleware;

/** Error-handling middleware takes the error as its first argument. */
export type ErrorMiddleware = (
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
) => unknown | Promise<unknown>;

/** A header value may repeat (e.g. Set-Cookie), so we model it as string | string[]. */
export type HeaderValue = string | string[];

export interface ParsedRequestLine {
  method: string;
  target: string;
  httpVersion: string; // "1.0" | "1.1"
}

/** A server-side session bag. Arbitrary keys plus lifecycle helpers. */
export interface Session {
  [key: string]: unknown;
  /** Opaque session id. */
  readonly id: string;
  /** Mark the session for deletion at the end of the request. */
  destroy(): void;
}

/** A single file extracted from a multipart/form-data upload. */
export interface UploadedFile {
  /** Form field name the file was submitted under. */
  field: string;
  /** Original client filename (sanitized of path separators). */
  filename: string;
  contentType: string;
  size: number;
  data: Buffer;
}

export interface TlsOptions {
  /** PEM cert + key, or paths resolved by the caller. */
  cert: string | Buffer;
  key: string | Buffer;
  ca?: string | Buffer | Array<string | Buffer>;
  /** Application-Layer Protocol Negotiation list. */
  ALPNProtocols?: string[];
}

export interface ServerOptions {
  /** Max bytes for the request line + headers block. Guards against header floods. */
  maxHeaderSize?: number;
  /** Max bytes for a request body before 413. */
  maxBodySize?: number;
  /** Idle keep-alive timeout in ms before a quiet connection is closed. */
  keepAliveTimeout?: number;
  /** Per-request header read timeout in ms (slowloris protection). */
  headersTimeout?: number;
  /** Hard ceiling on requests served over a single keep-alive connection. */
  maxRequestsPerConnection?: number;
  /** Enable TLS; when present the server speaks HTTPS. */
  tls?: TlsOptions;
  /** Logger configuration. */
  log?: { level?: "debug" | "info" | "warn" | "error" | "silent"; format?: "pretty" | "json" };
  /** Server name advertised in the `Server` response header. */
  serverName?: string;
  /** Trust X-Forwarded-* headers (set true only behind a trusted proxy). */
  trustProxy?: boolean;
}

export interface AddressInfo {
  address: string;
  family: string;
  port: number;
}
