import { Router } from "./router/router.js";
import { RouteTrie } from "./router/trie.js";
import { Server } from "./core/server.js";
import { HttpError } from "./core/http-error.js";
import { reasonPhrase } from "./core/status.js";
import { acceptWebSocket, type WebSocket } from "./features/websocket.js";
import type { Request } from "./core/request.js";
import type { Response } from "./core/response.js";
import type { ServerOptions, ErrorMiddleware, AddressInfo } from "./types.js";
import type { Logger } from "./utils/logger.js";

export type WebSocketHandler = (ws: WebSocket, req: Request) => void | Promise<void>;

/**
 * The application: an HTTP router with a network server bolted on. It adds
 * global error handling, a default 404, WebSocket upgrade routing, and a clean
 * listen/close lifecycle on top of the Router. This is the object most users
 * interact with via `createServer()`.
 */
export class Application extends Router {
  private readonly server: Server;
  private readonly errorHandlers: ErrorMiddleware[] = [];
  private readonly wsRoutes = new RouteTrie();
  private hasWsRoutes = false;

  constructor(options: ServerOptions = {}) {
    super();
    this.server = new Server((req, res) => this.dispatchRequest(req, res), options);
  }

  get logger(): Logger {
    return this.server.log;
  }

  /** Register a global error handler. Multiple may be chained. */
  onError(handler: ErrorMiddleware): this {
    this.errorHandlers.push(handler);
    return this;
  }

  /** Register a WebSocket endpoint. The handler receives a live socket. */
  ws(path: string, handler: WebSocketHandler): this {
    this.wsRoutes.add("GET", path, [handler as never]);
    this.hasWsRoutes = true;
    return this;
  }

  /** Surface server-level events (errors, connections) to callers. */
  on(event: "error", listener: (err: Error) => void): this;
  on(event: string, listener: (...args: any[]) => void): this {
    this.server.on(event, listener);
    return this;
  }

  // ---- per-request entry point -----------------------------------------

  private async dispatchRequest(req: Request, res: Response): Promise<void> {
    // Intercept WebSocket upgrade handshakes before normal routing.
    if (this.hasWsRoutes && isWebSocketUpgrade(req)) {
      const match = this.wsRoutes.find("GET", req.path);
      if (match) {
        req.params = { ...req.params, ...match.params };
        const handler = match.handlers[0] as unknown as WebSocketHandler;
        try {
          const ws = acceptWebSocket(req);
          await handler(ws, req);
        } catch (err) {
          this.logger.error("websocket upgrade failed", { err: (err as Error).message });
          if (!res.finished) res.status(400).json({ error: "WebSocket upgrade failed" });
        }
        return;
      }
      // Upgrade requested but no matching endpoint.
      res.status(426).set("Upgrade", "websocket").json({ error: "Upgrade Required" });
      return;
    }

    try {
      await this.handle(req, res, () => {
        if (!res.finished) this.sendNotFound(req, res);
        return Promise.resolve();
      });
    } catch (err) {
      await this.handleError(err, req, res);
    }
  }

  private sendNotFound(req: Request, res: Response): void {
    res.status(404).json({ error: "Not Found", method: req.method, path: req.path });
  }

  private async handleError(err: unknown, req: Request, res: Response): Promise<void> {
    // Run any user error handlers first; they may produce the response.
    for (const handler of this.errorHandlers) {
      if (res.finished) return;
      try {
        let called = false;
        await handler(err, req, res, () => {
          called = true;
          return Promise.resolve();
        });
        if (res.finished) return;
        if (!called) break; // handler chose not to continue
      } catch (innerErr) {
        err = innerErr; // escalate to the default handler
        break;
      }
    }
    if (!res.finished) this.defaultErrorResponse(err, req, res);
  }

  /** The framework's built-in error response (used when nothing else handles). */
  private defaultErrorResponse(err: unknown, req: Request, res: Response): void {
    const httpErr = HttpError.from(err);
    if (httpErr.status >= 500) {
      this.logger.error("request failed", {
        method: req.method,
        path: req.path,
        status: httpErr.status,
        err: httpErr.message,
        ...(httpErr.cause instanceof Error ? { stack: httpErr.cause.stack } : {}),
      });
    }
    for (const [k, v] of Object.entries(httpErr.headers)) res.set(k, v);
    const body: Record<string, unknown> = {
      error: httpErr.expose ? httpErr.message : reasonPhrase(httpErr.status),
      status: httpErr.status,
    };
    if (httpErr.expose && httpErr.details !== undefined) body["details"] = httpErr.details;
    res.status(httpErr.status).json(body);
  }

  // ---- lifecycle --------------------------------------------------------

  listen(port: number, host?: string): Promise<AddressInfo> {
    return this.server.listen(port, host);
  }

  close(timeoutMs?: number): Promise<void> {
    return this.server.close(timeoutMs);
  }

  address(): AddressInfo | null {
    return this.server.address();
  }

  get connectionCount(): number {
    return this.server.connectionCount;
  }

  /** Install SIGINT/SIGTERM handlers that drain and exit cleanly. */
  enableGracefulShutdown(timeoutMs = 10_000): this {
    const shutdown = async (signal: string) => {
      this.logger.info(`received ${signal}, shutting down gracefully`);
      await this.close(timeoutMs);
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown("SIGINT"));
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    return this;
  }
}

function isWebSocketUpgrade(req: Request): boolean {
  if (req.method !== "GET") return false;
  const upgrade = (req.headers.get("upgrade") ?? "").toLowerCase();
  const connection = (req.headers.getCombined("connection") ?? "").toLowerCase();
  return upgrade === "websocket" && connection.split(",").some((t) => t.trim() === "upgrade");
}
