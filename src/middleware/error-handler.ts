import type { Middleware, ErrorMiddleware } from "../types.js";
import { HttpError } from "../core/http-error.js";
import { reasonPhrase } from "../core/status.js";

export interface ErrorHandlerOptions {
  /** Include stack traces / error details in responses (dev only). */
  exposeStack?: boolean;
  /** Render HTML error pages for browser requests instead of JSON. */
  html?: boolean;
}

/**
 * A configurable global error handler. Register it with `app.onError(...)`.
 * It normalizes any thrown value into an HttpError, applies its headers,
 * and renders JSON (or HTML, for browsers) with an appropriate status. In
 * development you can opt into stack traces; in production they are withheld.
 */
export function errorHandler(options: ErrorHandlerOptions = {}): ErrorMiddleware {
  const exposeStack = options.exposeStack ?? false;

  return (err, req, res, _next) => {
    if (res.finished) return;
    const httpErr = HttpError.from(err);

    for (const [k, v] of Object.entries(httpErr.headers)) res.set(k, v);
    res.status(httpErr.status);

    const message = httpErr.expose ? httpErr.message : reasonPhrase(httpErr.status);
    const wantsHtml =
      options.html && (req.headers.getCombined("accept") ?? "").includes("text/html");

    if (wantsHtml) {
      res.html(renderHtml(httpErr.status, message, exposeStack ? stackOf(err) : undefined));
      return;
    }

    const payload: Record<string, unknown> = { error: message, status: httpErr.status };
    if (httpErr.expose && httpErr.details !== undefined) payload["details"] = httpErr.details;
    if (exposeStack) payload["stack"] = stackOf(err);
    res.json(payload);
  };
}

/** Terminal middleware that turns an unmatched route into a 404. */
export function notFound(): Middleware {
  return (req, _res, next) => {
    next(new HttpError(404, `Cannot ${req.method} ${req.path}`));
  };
}

function stackOf(err: unknown): string | undefined {
  if (err instanceof HttpError && err.cause instanceof Error) return err.cause.stack;
  if (err instanceof Error) return err.stack;
  return undefined;
}

function renderHtml(status: number, message: string, stack?: string): string {
  const safe = escapeHtml(message);
  const stackHtml = stack
    ? `<pre style="background:#f6f8fa;padding:1rem;border-radius:6px;overflow:auto">${escapeHtml(stack)}</pre>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${status} ${escapeHtml(reasonPhrase(status))}</title>
<style>body{font-family:system-ui,sans-serif;max-width:46rem;margin:4rem auto;padding:0 1rem;color:#24292f}
h1{font-size:3rem;margin:0}h2{color:#57606a;font-weight:500}</style></head>
<body><h1>${status}</h1><h2>${safe}</h2>${stackHtml}</body></html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
