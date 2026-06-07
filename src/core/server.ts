import net from "node:net";
import tls from "node:tls";
import { EventEmitter } from "node:events";
import { Connection, type Dispatch } from "./connection.js";
import { Logger } from "../utils/logger.js";
import type { ServerOptions, AddressInfo } from "../types.js";

const DEFAULTS = {
  maxHeaderSize: 64 * 1024,
  maxBodySize: 10 * 1024 * 1024,
  keepAliveTimeout: 5_000,
  headersTimeout: 15_000,
  maxRequestsPerConnection: 1000,
  serverName: "forge-http/1.0",
};

/**
 * The low-level network server. It accepts TCP (or TLS) sockets, wraps each in
 * a Connection, and routes parsed requests to the application dispatch
 * function. It also owns the lifecycle: listen, address, and a two-phase
 * graceful shutdown that stops accepting, lets in-flight requests drain, and
 * force-closes anything still lingering past a deadline.
 */
export class Server extends EventEmitter {
  private readonly netServer: net.Server;
  private readonly connections = new Set<Connection>();
  private readonly opts: Required<Omit<ServerOptions, "tls" | "log">> & Pick<ServerOptions, "tls" | "log">;
  private readonly logger: Logger;
  private dispatch: Dispatch;
  private listening = false;

  constructor(dispatch: Dispatch, options: ServerOptions = {}) {
    super();
    this.dispatch = dispatch;
    this.opts = {
      maxHeaderSize: options.maxHeaderSize ?? DEFAULTS.maxHeaderSize,
      maxBodySize: options.maxBodySize ?? DEFAULTS.maxBodySize,
      keepAliveTimeout: options.keepAliveTimeout ?? DEFAULTS.keepAliveTimeout,
      headersTimeout: options.headersTimeout ?? DEFAULTS.headersTimeout,
      maxRequestsPerConnection: options.maxRequestsPerConnection ?? DEFAULTS.maxRequestsPerConnection,
      serverName: options.serverName ?? DEFAULTS.serverName,
      trustProxy: options.trustProxy ?? false,
      tls: options.tls,
      log: options.log,
    };

    this.logger = new Logger({
      level: options.log?.level ?? "info",
      ...(options.log?.format ? { format: options.log.format } : {}),
      base: { component: "server" },
    });

    const encrypted = Boolean(options.tls);
    const onSocket = (socket: net.Socket) => this.accept(socket, encrypted);

    this.netServer = options.tls
      ? tls.createServer(
          {
            cert: options.tls.cert,
            key: options.tls.key,
            ...(options.tls.ca ? { ca: options.tls.ca } : {}),
            ...(options.tls.ALPNProtocols ? { ALPNProtocols: options.tls.ALPNProtocols } : {}),
          },
          onSocket,
        )
      : net.createServer(onSocket);

    this.netServer.on("error", (err) => this.emit("error", err));
  }

  /** Swap in a new dispatch function (used by Application after route setup). */
  setDispatch(dispatch: Dispatch): void {
    this.dispatch = dispatch;
  }

  get log(): Logger {
    return this.logger;
  }

  private accept(socket: net.Socket, encrypted: boolean): void {
    const conn = new Connection({
      socket,
      encrypted,
      trustProxy: this.opts.trustProxy,
      serverName: this.opts.serverName,
      maxHeaderSize: this.opts.maxHeaderSize,
      maxBodySize: this.opts.maxBodySize,
      keepAliveTimeout: this.opts.keepAliveTimeout,
      headersTimeout: this.opts.headersTimeout,
      maxRequestsPerConnection: this.opts.maxRequestsPerConnection,
      dispatch: (req, res) => this.dispatch(req, res),
      logger: this.logger,
      onClose: (c) => this.connections.delete(c),
    });
    this.connections.add(conn);
    this.emit("connection", conn);
  }

  /** Start listening. Resolves once the socket is bound. */
  listen(port: number, host = "0.0.0.0"): Promise<AddressInfo> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        this.netServer.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.netServer.off("error", onError);
        this.listening = true;
        const addr = this.netServer.address() as net.AddressInfo;
        this.logger.info(`listening on ${this.opts.tls ? "https" : "http"}://${host}:${addr.port}`, {
          pid: process.pid,
        });
        resolve({ address: addr.address, family: addr.family, port: addr.port });
      };
      this.netServer.once("error", onError);
      this.netServer.once("listening", onListening);
      this.netServer.listen(port, host);
    });
  }

  address(): AddressInfo | null {
    const addr = this.netServer.address();
    if (!addr || typeof addr === "string") return null;
    return { address: addr.address, family: addr.family, port: addr.port };
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  get isListening(): boolean {
    return this.listening;
  }

  /**
   * Graceful shutdown: stop accepting new connections, signal every open
   * connection to drain, then resolve once all are closed or the timeout
   * elapses (after which stragglers are force-destroyed).
   */
  close(timeoutMs = 10_000): Promise<void> {
    return new Promise((resolve) => {
      this.listening = false;
      this.netServer.close(() => {
        this.logger.info("server stopped accepting connections");
      });

      for (const conn of this.connections) conn.gracefulClose();

      const start = Date.now();
      const check = setInterval(() => {
        if (this.connections.size === 0) {
          clearInterval(check);
          resolve();
        } else if (Date.now() - start >= timeoutMs) {
          clearInterval(check);
          this.logger.warn(`forcing ${this.connections.size} connection(s) closed after timeout`);
          for (const conn of this.connections) conn.destroy();
          resolve();
        }
      }, 50);
      check.unref();
    });
  }
}
