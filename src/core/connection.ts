import type { Socket } from "node:net";
import { RequestParser, type RawRequest } from "./parser.js";
import { Request, type ConnectionInfo } from "./request.js";
import { Response } from "./response.js";
import { HttpError } from "./http-error.js";
import { reasonPhrase } from "./status.js";
import type { Logger } from "../utils/logger.js";

export type Dispatch = (req: Request, res: Response) => void | Promise<void>;

export interface ConnectionConfig {
  socket: Socket;
  encrypted: boolean;
  trustProxy: boolean;
  serverName: string;
  maxHeaderSize: number;
  maxBodySize: number;
  keepAliveTimeout: number;
  headersTimeout: number;
  maxRequestsPerConnection: number;
  dispatch: Dispatch;
  logger: Logger;
  /** Called when the socket fully closes, for server bookkeeping. */
  onClose: (conn: Connection) => void;
}

/**
 * Owns a single TCP/TLS socket and drives the HTTP/1.1 request lifecycle over
 * it: byte parsing, keep-alive, in-order pipelining, idle and header timeouts,
 * and clean teardown. A connection can be "hijacked" (e.g. WebSocket upgrade),
 * after which it stops interpreting bytes as HTTP and hands the socket off.
 */
export class Connection {
  private readonly cfg: ConnectionConfig;
  private readonly parser: RequestParser;
  private readonly queue: RawRequest[] = [];

  private busy = false;
  private closing = false;
  private hijacked = false;
  private requestCount = 0;

  private keepAliveTimer: NodeJS.Timeout | null = null;
  private headerTimer: NodeJS.Timeout | null = null;

  readonly remoteAddress: string;
  readonly remotePort: number;

  constructor(cfg: ConnectionConfig) {
    this.cfg = cfg;
    this.parser = new RequestParser({
      maxHeaderSize: cfg.maxHeaderSize,
      maxBodySize: cfg.maxBodySize,
    });
    this.remoteAddress = cfg.socket.remoteAddress ?? "0.0.0.0";
    this.remotePort = cfg.socket.remotePort ?? 0;

    const sock = cfg.socket;
    sock.setNoDelay(true);
    sock.on("data", (chunk: Buffer) => this.onData(chunk));
    sock.on("error", (err) => this.onError(err));
    sock.on("close", () => this.onSocketClose());
    sock.on("end", () => {
      // Peer half-closed; if idle, close fully.
      if (!this.busy && this.queue.length === 0) this.destroy();
    });

    this.armHeaderTimer();
  }

  private onData(chunk: Buffer): void {
    if (this.hijacked) return; // bytes belong to the upgraded protocol now
    let requests: RawRequest[];
    try {
      requests = this.parser.feed(chunk);
    } catch (err) {
      this.sendProtocolError(HttpError.from(err));
      return;
    }

    if (requests.length > 0) {
      // A full request (head) arrived; clear the slowloris header timer.
      this.clearHeaderTimer();
      for (const r of requests) this.queue.push(r);
      this.drainQueue();
    } else if (this.parser.hasPending) {
      // Partial head still in flight; keep the header timer running.
      this.armHeaderTimer();
    }
  }

  private drainQueue(): void {
    if (this.busy || this.hijacked || this.closing) return;
    const raw = this.queue.shift();
    if (!raw) {
      // Nothing queued; await the next request on a keep-alive connection.
      this.armKeepAliveTimer();
      return;
    }
    this.clearKeepAliveTimer();
    this.busy = true;
    void this.handle(raw);
  }

  private async handle(raw: RawRequest): Promise<void> {
    const connInfo: ConnectionInfo = {
      socket: this.cfg.socket,
      remoteAddress: this.remoteAddress,
      remotePort: this.remotePort,
      encrypted: this.cfg.encrypted,
      trustProxy: this.cfg.trustProxy,
    };
    const now = Date.now();
    const req = new Request(raw, connInfo, now);
    req.log = this.cfg.logger;

    // Decide keep-alive up front so the Connection header is honest, accounting
    // for the per-connection request ceiling and any in-progress shutdown.
    const underLimit = this.requestCount + 1 < this.cfg.maxRequestsPerConnection;
    const requestKeepAlive = raw.keepAlive && underLimit && !this.closing;

    const res = new Response({
      socket: this.cfg.socket,
      httpVersion: raw.httpVersion,
      method: req.method,
      requestKeepAlive,
      serverName: this.cfg.serverName,
      onFinish: (keepAlive) => this.onResponseFinish(keepAlive),
    });

    // Expose a hijack hook for protocol upgrades (WebSocket/SSE takeover).
    (req as unknown as { hijack: () => Socket }).hijack = () => {
      this.hijacked = true;
      this.clearAllTimers();
      this.cfg.socket.removeAllListeners("data");
      return this.cfg.socket;
    };

    try {
      await this.cfg.dispatch(req, res);
    } catch (err) {
      this.cfg.logger.error("unhandled dispatch error", { err: (err as Error)?.message });
      if (!res.headersSent && !this.hijacked) {
        try {
          res.status(500).json({ error: "Internal Server Error" });
        } catch {
          this.destroy();
        }
      } else if (!res.finished) {
        // Response already streaming; we can't change the status, so just cut it.
        this.destroy();
      }
    }

    // Safety net: a handler that never sent anything (and didn't hijack or
    // begin a long-lived stream such as SSE).
    if (!res.headersSent && !res.finished && !this.hijacked) {
      res.status(404).json({ error: "Not Found", path: req.path });
    }
  }

  private onResponseFinish(keepAlive: boolean): void {
    this.busy = false;
    this.requestCount++;
    if (this.hijacked) return;

    if (!keepAlive || this.closing) {
      this.cfg.socket.end(); // flush then FIN
      return;
    }
    // Process any pipelined requests on the next tick to keep the stack flat.
    setImmediate(() => this.drainQueue());
  }

  // ---- error & protocol handling ---------------------------------------

  private sendProtocolError(err: HttpError): void {
    const status = err.status;
    const body = `${status} ${reasonPhrase(status)}`;
    let head = `HTTP/1.1 ${status} ${reasonPhrase(status)}\r\n`;
    head += "Connection: close\r\n";
    head += `Content-Length: ${Buffer.byteLength(body)}\r\n`;
    head += "Content-Type: text/plain; charset=utf-8\r\n";
    for (const [k, v] of Object.entries(err.headers)) head += `${k}: ${v}\r\n`;
    head += "\r\n";
    try {
      this.cfg.socket.write(head + body);
    } catch {
      /* socket may already be gone */
    }
    this.destroy();
  }

  private onError(err: Error & { code?: string }): void {
    // ECONNRESET and EPIPE are normal client disconnects; don't spam logs.
    if (err.code !== "ECONNRESET" && err.code !== "EPIPE") {
      this.cfg.logger.debug("socket error", { err: err.message, code: err.code });
    }
    this.destroy();
  }

  private onSocketClose(): void {
    this.clearAllTimers();
    this.cfg.onClose(this);
  }

  // ---- timers -----------------------------------------------------------

  private armKeepAliveTimer(): void {
    this.clearKeepAliveTimer();
    if (this.cfg.keepAliveTimeout <= 0) return;
    this.keepAliveTimer = setTimeout(() => {
      this.cfg.socket.end();
    }, this.cfg.keepAliveTimeout);
    this.keepAliveTimer.unref();
  }

  private clearKeepAliveTimer(): void {
    if (this.keepAliveTimer) {
      clearTimeout(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private armHeaderTimer(): void {
    if (this.headerTimer || this.cfg.headersTimeout <= 0) return;
    this.headerTimer = setTimeout(() => {
      // A request head took too long to arrive in full (slowloris).
      this.sendProtocolError(new HttpError(408, "Request header timeout"));
    }, this.cfg.headersTimeout);
    this.headerTimer.unref();
  }

  private clearHeaderTimer(): void {
    if (this.headerTimer) {
      clearTimeout(this.headerTimer);
      this.headerTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearKeepAliveTimer();
    this.clearHeaderTimer();
  }

  // ---- lifecycle --------------------------------------------------------

  /** Ask for a graceful close: finish the in-flight response, then FIN. */
  gracefulClose(): void {
    this.closing = true;
    if (!this.busy && this.queue.length === 0 && !this.hijacked) {
      this.cfg.socket.end();
    }
  }

  destroy(): void {
    this.clearAllTimers();
    if (!this.cfg.socket.destroyed) this.cfg.socket.destroy();
  }

  get isHijacked(): boolean {
    return this.hijacked;
  }

  get isIdle(): boolean {
    return !this.busy && this.queue.length === 0 && !this.hijacked;
  }
}
