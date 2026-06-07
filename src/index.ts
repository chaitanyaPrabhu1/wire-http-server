/**
 * forge-http — a production-grade HTTP/1.1 server framework written from
 * scratch on raw TCP sockets. Public API surface.
 */
import { Application } from "./app.js";
import type { ServerOptions } from "./types.js";

/** Create a new HTTP application. This is the primary entry point. */
export function createServer(options?: ServerOptions): Application {
  return new Application(options);
}

// ---- core ----------------------------------------------------------------
export { Application } from "./app.js";
export { Router } from "./router/router.js";
export { Server } from "./core/server.js";
export { Request } from "./core/request.js";
export { Response } from "./core/response.js";
export { Headers } from "./core/headers.js";
export { HttpError } from "./core/http-error.js";
export { Status, STATUS_CODES, reasonPhrase } from "./core/status.js";
export { lookupMime, isCompressible } from "./core/mime.js";
export { RequestParser } from "./core/parser.js";

// ---- utils ---------------------------------------------------------------
export { Logger, defaultLogger } from "./utils/logger.js";
export { LRUCache } from "./utils/lru.js";

// ---- middleware ----------------------------------------------------------
export { requestLogger } from "./middleware/logger.js";
export { bodyParser, json, urlencoded, text, raw, multipart } from "./middleware/body-parser.js";
export { errorHandler, notFound } from "./middleware/error-handler.js";
export { serveStatic, sendFileResponse } from "./middleware/static.js";
export { compression } from "./middleware/compression.js";
export { cors } from "./middleware/cors.js";
export { securityHeaders } from "./middleware/security-headers.js";
export { rateLimit, tokenBucket } from "./middleware/rate-limit.js";
export { session, MemorySessionStore } from "./middleware/session.js";
export { cookieParser, serializeCookie, parseCookies, sign, unsign } from "./middleware/cookie.js";
export { basicAuth, bearerAuth, apiKeyAuth, requireAuth, requireRole } from "./middleware/auth.js";
export { validate } from "./middleware/validate.js";

// ---- features ------------------------------------------------------------
export { WebSocket, WebSocketHub, acceptWebSocket } from "./features/websocket.js";
export { createSSE, SSEConnection } from "./features/sse.js";
export { signJwt, verifyJwt, decodeJwt, JwtError } from "./features/jwt.js";
export { v, Schema } from "./features/validation.js";
export {
  MetricsRegistry,
  HttpMetrics,
  Counter,
  Gauge,
  Histogram,
} from "./features/metrics.js";
export { HealthRegistry } from "./features/health.js";

// ---- types ---------------------------------------------------------------
export type {
  Middleware,
  Handler,
  ErrorMiddleware,
  NextFunction,
  HttpMethod,
  ServerOptions,
  TlsOptions,
  AddressInfo,
  UploadedFile,
  Session,
} from "./types.js";
export type { CookieOptions } from "./middleware/cookie.js";
export type { WebSocketHandler } from "./app.js";
export type { StaticOptions } from "./middleware/static.js";
export type { CorsOptions } from "./middleware/cors.js";
export type { CompressionOptions } from "./middleware/compression.js";
export type { RateLimitOptions, TokenBucketOptions } from "./middleware/rate-limit.js";
export type { SecurityHeadersOptions } from "./middleware/security-headers.js";
export type { SessionOptions, SessionStore } from "./middleware/session.js";
export type { BasicAuthOptions, BearerAuthOptions, ApiKeyOptions } from "./middleware/auth.js";
export type { ValidationSchemas } from "./middleware/validate.js";
export type { BodyParserOptions } from "./middleware/body-parser.js";
export type { RequestLoggerOptions } from "./middleware/logger.js";
export type { SSEOptions, SSEMessage } from "./features/sse.js";
export type { JwtPayload, JwtSignOptions, JwtVerifyOptions, JwtAlgorithm } from "./features/jwt.js";
export type { ValidationResult, ValidationIssue, Infer } from "./features/validation.js";
export type { CheckResult, HealthCheckFn } from "./features/health.js";
