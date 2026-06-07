import type { Socket } from "node:net";
import type { Readable } from "node:stream";
import { Headers } from "./headers.js";
import { bodyForbidden, reasonPhrase } from "./status.js";
import { lookupMime } from "./mime.js";
import { serializeCookie, type CookieOptions } from "../middleware/cookie.js";

export interface ResponseContext {
  socket: Socket;
  httpVersion: string;
  method: string;
  requestKeepAlive: boolean;
  serverName: string;
  /** Notified exactly once when the full response is flushed to the socket. */
  onFinish: (keepAlive: boolean) => void;
}

/**
 * The outgoing response. Supports two mutually-exclusive write paths:
 *
 *   1. Buffered  — json()/send()/end(data): we know the length up front and
 *      emit a single Content-Length response. Keep-alive is preserved.
 *   2. Streamed  — write()/stream(): length is unknown, so we use chunked
 *      transfer-encoding on HTTP/1.1 (keep-alive preserved) or fall back to
 *      connection-close framing on HTTP/1.0.
 *
 * The status line, Date and Server headers are written automatically.
 */
export class Response {
  private ctx: ResponseContext;
  private statusCode = 200;
  private readonly headers = new Headers();
  /** Outgoing cookies queued via cookie(); flushed as Set-Cookie headers. */
  private cookieLines: string[] = [];

  headersSent = false;
  finished = false;
  /** Per-response scratch space (mirrors req.locals). */
  readonly locals: Record<string, unknown> = {};

  private streaming = false;
  private bytesWritten = 0;
  private finishListeners: Array<() => void> = [];

  constructor(ctx: ResponseContext) {
    this.ctx = ctx;
  }

  get socket(): Socket {
    return this.ctx.socket;
  }

  get sent(): boolean {
    return this.headersSent;
  }

  get statusCodeValue(): number {
    return this.statusCode;
  }

  /** Total body bytes written so far. */
  get bytes(): number {
    return this.bytesWritten;
  }

  /**
   * Register a callback fired exactly once when the response is fully flushed.
   * Used by logging/metrics middleware to record status, size and duration.
   */
  onFinished(cb: () => void): void {
    if (this.finished) queueMicrotask(cb);
    else this.finishListeners.push(cb);
  }

  // ---- status & headers -------------------------------------------------

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  set(name: string, value: string | string[]): this;
  set(headers: Record<string, string | string[]>): this;
  set(name: string | Record<string, string | string[]>, value?: string | string[]): this {
    if (typeof name === "object") {
      for (const [k, v] of Object.entries(name)) this.headers.set(k, v);
    } else {
      this.headers.set(name, value!);
    }
    return this;
  }

  /** Alias matching common framework ergonomics. */
  header(name: string, value: string | string[]): this {
    return this.set(name, value);
  }

  append(name: string, value: string): this {
    this.headers.append(name, value);
    return this;
  }

  get(name: string): string | undefined {
    return this.headers.get(name);
  }

  has(name: string): boolean {
    return this.headers.has(name);
  }

  removeHeader(name: string): this {
    this.headers.delete(name);
    return this;
  }

  /** Add a field to the Vary header without duplicating it. */
  vary(field: string): this {
    const current = this.headers.get("vary");
    if (!current) {
      this.headers.set("vary", field);
    } else if (current !== "*" && !current.split(",").map((s) => s.trim().toLowerCase()).includes(field.toLowerCase())) {
      this.headers.set("vary", `${current}, ${field}`);
    }
    return this;
  }

  /** Set Content-Type, resolving bare extensions/shorthands to a full MIME. */
  type(value: string): this {
    const ct = value.includes("/") ? value : lookupMime(value);
    this.headers.set("Content-Type", ct);
    return this;
  }

  location(url: string): this {
    this.headers.set("Location", url);
    return this;
  }

  /** Queue a Set-Cookie header. */
  cookie(name: string, value: string, options: CookieOptions = {}): this {
    this.cookieLines.push(serializeCookie(name, value, options));
    return this;
  }

  /** Queue a cookie deletion (expired in the past). */
  clearCookie(name: string, options: CookieOptions = {}): this {
    this.cookieLines.push(
      serializeCookie(name, "", { ...options, expires: new Date(1), maxAge: 0 }),
    );
    return this;
  }

  // ---- body terminators -------------------------------------------------

  json(data: unknown): void {
    const payload = JSON.stringify(data ?? null);
    if (!this.headers.has("content-type")) {
      this.headers.set("Content-Type", "application/json; charset=utf-8");
    }
    this.end(Buffer.from(payload, "utf8"));
  }

  text(data: string): void {
    if (!this.headers.has("content-type")) this.type("text/plain");
    this.end(Buffer.from(data, "utf8"));
  }

  html(data: string): void {
    if (!this.headers.has("content-type")) this.type("text/html");
    this.end(Buffer.from(data, "utf8"));
  }

  /** Smart body terminator: objects -> JSON, strings -> html/text, Buffers raw. */
  send(data: string | Buffer | object | null): void {
    if (data === null || data === undefined) {
      this.end();
      return;
    }
    if (Buffer.isBuffer(data)) {
      if (!this.headers.has("content-type")) this.type("application/octet-stream");
      this.end(data);
      return;
    }
    if (typeof data === "string") {
      if (!this.headers.has("content-type")) this.type("text/html");
      this.end(Buffer.from(data, "utf8"));
      return;
    }
    this.json(data);
  }

  redirect(url: string): void;
  redirect(status: number, url: string): void;
  redirect(statusOrUrl: number | string, maybeUrl?: string): void {
    const status = typeof statusOrUrl === "number" ? statusOrUrl : 302;
    const url = typeof statusOrUrl === "number" ? maybeUrl! : statusOrUrl;
    this.statusCode = status;
    this.headers.set("Location", url);
    this.html(`<p>Redirecting to <a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>`);
  }

  sendStatus(code: number): void {
    this.statusCode = code;
    this.type("text/plain");
    this.end(Buffer.from(reasonPhrase(code), "utf8"));
  }

  /**
   * Terminate a buffered response with an optional body. After this the
   * response is finished; further writes throw.
   */
  end(body?: Buffer | string): void {
    if (this.finished) return;
    if (this.streaming) {
      // We were streaming; close the chunked body.
      if (body) this.write(body);
      this.endStream();
      return;
    }

    const buf = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
    const isHead = this.ctx.method === "HEAD";
    const noBody = bodyForbidden(this.statusCode);

    if (!noBody) this.headers.set("Content-Length", String(buf.length));
    const keepAlive = this.computeKeepAlive(true);
    const head = this.buildHead(keepAlive);

    if (isHead || noBody || buf.length === 0) {
      this.socket.write(head);
    } else {
      this.socket.write(Buffer.concat([Buffer.from(head, "latin1"), buf]));
    }
    this.bytesWritten = buf.length;
    this.complete(keepAlive);
  }

  // ---- streaming path ---------------------------------------------------

  /**
   * Write a chunk in streaming mode. On the first call we flush the head with
   * chunked framing (HTTP/1.1) or close-delimited framing (HTTP/1.0).
   */
  write(chunk: Buffer | string): boolean {
    if (this.finished) throw new Error("write() after response finished");
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");

    if (!this.headersSent) {
      this.streaming = true;
      const useChunked = this.ctx.httpVersion !== "1.0";
      if (useChunked) {
        this.headers.set("Transfer-Encoding", "chunked");
      }
      // 1.0 streaming cannot keep-alive (no length, no chunking).
      const keepAlive = useChunked ? this.computeKeepAlive(false) : false;
      this.chunkedKeepAlive = keepAlive;
      const head = this.buildHead(keepAlive, !useChunked);
      this.socket.write(head);
    }

    if (this.ctx.method === "HEAD") return true; // never send a body for HEAD

    this.bytesWritten += buf.length;
    if (this.ctx.httpVersion !== "1.0") {
      const size = buf.length.toString(16);
      return this.socket.write(`${size}\r\n`) && this.socket.write(buf) && this.socket.write("\r\n");
    }
    return this.socket.write(buf);
  }

  private chunkedKeepAlive = false;

  /** Finalize a streamed response. */
  private endStream(): void {
    if (this.finished) return;
    if (!this.headersSent) {
      // Nothing was ever written; emit an empty body.
      this.streaming = false;
      this.end();
      return;
    }
    if (this.ctx.method !== "HEAD" && this.ctx.httpVersion !== "1.0") {
      this.socket.write("0\r\n\r\n");
    }
    this.complete(this.chunkedKeepAlive);
  }

  /**
   * Pipe a Readable stream as the response body using chunked framing.
   * Resolves when the stream ends and the response is fully flushed.
   */
  stream(readable: Readable): Promise<void> {
    return new Promise((resolve, reject) => {
      readable.on("data", (chunk: Buffer) => {
        const ok = this.write(chunk);
        if (!ok) {
          readable.pause();
          this.socket.once("drain", () => readable.resume());
        }
      });
      readable.on("end", () => {
        this.endStream();
        resolve();
      });
      readable.on("error", (err) => {
        // If nothing was sent we can still produce a clean 500 upstream.
        if (!this.headersSent) {
          reject(err);
        } else {
          this.socket.destroy();
          reject(err);
        }
      });
    });
  }

  // ---- internals --------------------------------------------------------

  private computeKeepAlive(haveLength: boolean): boolean {
    if (!this.ctx.requestKeepAlive) return false;
    if (this.ctx.httpVersion === "1.0" && !haveLength) return false;
    return true;
  }

  private buildHead(keepAlive: boolean, closeDelimited = false): string {
    if (!this.headers.has("date")) this.headers.set("Date", new Date().toUTCString());
    if (!this.headers.has("server")) this.headers.set("Server", this.ctx.serverName);

    // Connection header negotiation. We send it explicitly in both directions
    // (rather than relying on the HTTP/1.1 keep-alive default) for clarity and
    // maximum client interoperability.
    if (keepAlive && !closeDelimited) {
      this.headers.set("Connection", "keep-alive");
      if (this.ctx.httpVersion !== "1.0") {
        this.headers.set("Keep-Alive", "timeout=5");
      }
    } else {
      this.headers.set("Connection", "close");
    }

    let head = `HTTP/1.1 ${this.statusCode} ${reasonPhrase(this.statusCode)}\r\n`;
    head += this.headers.serialize();
    for (const cookie of this.cookieLines) head += `Set-Cookie: ${cookie}\r\n`;
    head += "\r\n";
    this.headersSent = true;
    return head;
  }

  private complete(keepAlive: boolean): void {
    if (this.finished) return;
    this.finished = true;
    for (const cb of this.finishListeners) {
      try {
        cb();
      } catch {
        /* a misbehaving finish listener must not break teardown */
      }
    }
    this.finishListeners = [];
    this.ctx.onFinish(keepAlive);
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
