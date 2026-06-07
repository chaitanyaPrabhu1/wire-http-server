import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import type { Socket } from "node:net";
import type { Request } from "../core/request.js";
import { HttpError } from "../core/http-error.js";

/**
 * A from-scratch WebSocket (RFC 6455) implementation: the opening handshake and
 * a full frame codec — fragmentation, masking, and control frames (ping/pong/
 * close) — built directly on the raw TCP socket. No `ws` library is used.
 */

// Magic GUID from RFC 6455 §4.2.2 used to derive the accept token.
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
} as const;

export interface WebSocket {
  on(event: "message", listener: (data: Buffer, isBinary: boolean) => void): this;
  on(event: "close", listener: (code: number, reason: string) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: "ping", listener: (data: Buffer) => void): this;
  on(event: "pong", listener: (data: Buffer) => void): this;
}

export class WebSocket extends EventEmitter {
  private socket: Socket;
  private buf: Buffer = Buffer.alloc(0);
  /** Accumulated payload for a fragmented message. */
  private fragments: Buffer[] = [];
  private fragmentOpcode = 0;
  private closed = false;
  private readonly maxMessageSize: number;

  readonly req: Request;

  constructor(socket: Socket, req: Request, maxMessageSize = 16 * 1024 * 1024) {
    super();
    this.socket = socket;
    this.req = req;
    this.maxMessageSize = maxMessageSize;

    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("close", () => this.onSocketClose());
    socket.on("error", (err) => this.emit("error", err));
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed;
  }

  // ---- sending ----------------------------------------------------------

  /** Send a text or binary message (string -> text frame, Buffer -> binary). */
  send(data: string | Buffer): void {
    if (!this.isOpen) return;
    if (typeof data === "string") {
      this.sendFrame(OPCODE.TEXT, Buffer.from(data, "utf8"));
    } else {
      this.sendFrame(OPCODE.BINARY, data);
    }
  }

  ping(data: Buffer = Buffer.alloc(0)): void {
    if (this.isOpen) this.sendFrame(OPCODE.PING, data);
  }

  pong(data: Buffer = Buffer.alloc(0)): void {
    if (this.isOpen) this.sendFrame(OPCODE.PONG, data);
  }

  /** Send a close frame and tear down the socket. */
  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    const reasonBuf = Buffer.from(reason, "utf8");
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.sendFrame(OPCODE.CLOSE, payload);
    } catch {
      /* ignore */
    }
    this.socket.end();
  }

  /**
   * Serialize a server frame. Server-to-client frames are never masked
   * (RFC 6455 §5.1). FIN is always set (we don't fragment outgoing messages).
   */
  private sendFrame(opcode: number, payload: Buffer): void {
    const len = payload.length;
    let header: Buffer;

    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode; // FIN + opcode

    this.socket.write(Buffer.concat([header, payload]));
  }

  // ---- receiving --------------------------------------------------------

  private onData(chunk: Buffer): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    try {
      this.parseFrames();
    } catch (err) {
      this.emit("error", err as Error);
      this.close(1002, "protocol error");
    }
  }

  private parseFrames(): void {
    for (;;) {
      if (this.buf.length < 2) return;

      const b0 = this.buf[0]!;
      const b1 = this.buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buf.length < offset + 2) return;
        len = this.buf.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (this.buf.length < offset + 8) return;
        const big = this.buf.readBigUInt64BE(offset);
        if (big > BigInt(this.maxMessageSize)) throw new Error("frame too large");
        len = Number(big);
        offset += 8;
      }

      // Per RFC 6455, client frames MUST be masked.
      if (!masked) throw new Error("client frames must be masked");

      const maskStart = offset;
      const dataStart = maskStart + 4;
      if (this.buf.length < dataStart + len) return; // wait for full frame

      const mask = this.buf.subarray(maskStart, maskStart + 4);
      const payload = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) {
        payload[i] = this.buf[dataStart + i]! ^ mask[i & 3]!;
      }

      this.buf = this.buf.subarray(dataStart + len);
      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    switch (opcode) {
      case OPCODE.PING:
        this.emit("ping", payload);
        this.pong(payload); // auto-respond
        return;
      case OPCODE.PONG:
        this.emit("pong", payload);
        return;
      case OPCODE.CLOSE: {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        this.closed = true;
        try {
          this.sendFrame(OPCODE.CLOSE, payload); // echo close
        } catch {
          /* ignore */
        }
        this.socket.end();
        this.emit("close", code, reason);
        return;
      }
      case OPCODE.TEXT:
      case OPCODE.BINARY:
        if (this.fragments.length > 0) throw new Error("expected continuation frame");
        if (fin) {
          this.emit("message", payload, opcode === OPCODE.BINARY);
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
        }
        return;
      case OPCODE.CONTINUATION: {
        if (this.fragments.length === 0) throw new Error("unexpected continuation frame");
        this.fragments.push(payload);
        const total = this.fragments.reduce((n, f) => n + f.length, 0);
        if (total > this.maxMessageSize) throw new Error("message too large");
        if (fin) {
          const full = Buffer.concat(this.fragments);
          const isBinary = this.fragmentOpcode === OPCODE.BINARY;
          this.fragments = [];
          this.fragmentOpcode = 0;
          this.emit("message", full, isBinary);
        }
        return;
      }
      default:
        throw new Error(`unknown opcode 0x${opcode.toString(16)}`);
    }
  }

  private onSocketClose(): void {
    if (!this.closed) {
      this.closed = true;
      this.emit("close", 1006, "abnormal closure");
    }
  }
}

/**
 * Complete the opening handshake for an upgrade request and return a live
 * WebSocket. Throws an HttpError if the request is not a valid handshake.
 */
export function acceptWebSocket(req: Request, opts: { protocol?: string } = {}): WebSocket {
  const key = req.headers.get("sec-websocket-key");
  const version = req.headers.get("sec-websocket-version");
  if (!key) throw HttpError.badRequest("Missing Sec-WebSocket-Key");
  if (version !== "13") {
    throw new HttpError(426, "Unsupported WebSocket version", {
      headers: { "Sec-WebSocket-Version": "13" },
    });
  }

  const accept = createHash("sha1").update(key + WS_GUID).digest("base64");

  let response =
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n`;
  if (opts.protocol) response += `Sec-WebSocket-Protocol: ${opts.protocol}\r\n`;
  response += "\r\n";

  const socket = req.hijack();
  socket.write(response);
  return new WebSocket(socket, req);
}

/**
 * A lightweight hub for broadcasting to many connected sockets — useful for
 * chat rooms, live dashboards, and pub/sub demos.
 */
export class WebSocketHub {
  private readonly clients = new Set<WebSocket>();

  add(ws: WebSocket): void {
    this.clients.add(ws);
    ws.on("close", () => this.clients.delete(ws));
  }

  get size(): number {
    return this.clients.size;
  }

  /** Send to every open client, optionally excluding one. */
  broadcast(data: string | Buffer, except?: WebSocket): void {
    for (const client of this.clients) {
      if (client !== except && client.isOpen) client.send(data);
    }
  }

  closeAll(code = 1001, reason = "server shutting down"): void {
    for (const client of this.clients) client.close(code, reason);
    this.clients.clear();
  }
}
