import { randomUUID } from "node:crypto";
import type { Middleware } from "../types.js";
import { Logger, type LogLevel } from "../utils/logger.js";

export interface RequestLoggerOptions {
  level?: LogLevel;
  format?: "pretty" | "json";
  /** Header carrying an inbound correlation id (e.g. from a gateway). */
  requestIdHeader?: string;
  /** Echo the request id back on the response. */
  setResponseId?: boolean;
  /** Skip logging for paths matching this predicate (e.g. health checks). */
  skip?: (path: string) => boolean;
}

/**
 * Access-logging middleware. Assigns each request a correlation id (reused from
 * an inbound header when present), exposes a request-scoped child logger on
 * `req.log`, and emits a single structured line when the response finishes —
 * including status, byte size and latency. Log level is chosen by status class.
 */
export function requestLogger(options: RequestLoggerOptions = {}): Middleware {
  const base = new Logger({
    level: options.level ?? "info",
    ...(options.format ? { format: options.format } : {}),
  });
  const idHeader = (options.requestIdHeader ?? "x-request-id").toLowerCase();
  const setResponseId = options.setResponseId ?? true;

  return (req, res, next) => {
    const id = req.headers.get(idHeader) ?? randomUUID();
    req.id = id;
    req.log = base.child({ requestId: id });
    if (setResponseId) res.set("X-Request-Id", id);

    if (options.skip?.(req.path)) return next();

    const start = Date.now();
    res.onFinished(() => {
      const ms = Date.now() - start;
      const status = res.statusCodeValue;
      const fields = {
        method: req.method,
        path: req.path,
        status,
        bytes: res.bytes,
        ms,
        ip: req.ip,
      };
      const msg = `${req.method} ${req.path} ${status} ${ms}ms`;
      if (status >= 500) req.log.error(msg, fields);
      else if (status >= 400) req.log.warn(msg, fields);
      else req.log.info(msg, fields);
    });

    return next();
  };
}
