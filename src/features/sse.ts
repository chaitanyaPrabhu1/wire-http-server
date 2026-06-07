import type { Response } from "../core/response.js";

/**
 * Server-Sent Events (SSE) over the streaming response path. SSE is a simple,
 * HTTP-native push channel: the server keeps the response open and writes
 * `event:`/`data:`/`id:` framed text records. This helper sets the required
 * headers, formats records correctly (multi-line data is split per the spec),
 * and offers an optional heartbeat so proxies don't drop an idle connection.
 */

export interface SSEOptions {
  /** Send a comment heartbeat every N ms to keep the connection alive. */
  heartbeatMs?: number;
  /** Default client reconnection delay in ms (the SSE `retry:` field). */
  retryMs?: number;
}

export interface SSEMessage {
  data: unknown;
  event?: string;
  id?: string;
  retry?: number;
}

export class SSEConnection {
  private closed = false;
  private heartbeat: NodeJS.Timeout | null = null;
  private closeHandlers: Array<() => void> = [];

  constructor(
    private res: Response,
    options: SSEOptions = {},
  ) {
    res.set("Content-Type", "text/event-stream; charset=utf-8");
    res.set("Cache-Control", "no-cache, no-transform");
    res.set("Connection", "keep-alive");
    res.set("X-Accel-Buffering", "no"); // disable proxy buffering (nginx)
    res.status(200);

    // Prime the stream so headers flush immediately.
    res.write(":ok\n\n");
    if (options.retryMs) res.write(`retry: ${options.retryMs}\n\n`);

    const socket = res.socket;
    socket.on("close", () => this.handleClose());

    if (options.heartbeatMs && options.heartbeatMs > 0) {
      this.heartbeat = setInterval(() => this.comment("heartbeat"), options.heartbeatMs);
      this.heartbeat.unref();
    }
  }

  get isOpen(): boolean {
    return !this.closed;
  }

  /** Send a structured event. Objects are JSON-encoded; strings sent as-is. */
  send(message: SSEMessage | unknown): void {
    if (this.closed) return;
    const msg: SSEMessage = isMessage(message) ? message : { data: message };

    let frame = "";
    if (msg.id !== undefined) frame += `id: ${msg.id}\n`;
    if (msg.event) frame += `event: ${msg.event}\n`;
    if (msg.retry !== undefined) frame += `retry: ${msg.retry}\n`;

    const payload = typeof msg.data === "string" ? msg.data : JSON.stringify(msg.data);
    // A record's data may span multiple lines; each needs its own `data:`.
    for (const line of payload.split("\n")) frame += `data: ${line}\n`;
    frame += "\n";

    this.res.write(frame);
  }

  /** Send a comment line (ignored by clients; useful as a heartbeat). */
  comment(text: string): void {
    if (this.closed) return;
    this.res.write(`: ${text}\n\n`);
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler);
  }

  close(): void {
    if (this.closed) return;
    this.handleClose();
    this.res.end();
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const h of this.closeHandlers) {
      try {
        h();
      } catch {
        /* ignore */
      }
    }
  }
}

/** Begin an SSE stream on the given response. */
export function createSSE(res: Response, options?: SSEOptions): SSEConnection {
  return new SSEConnection(res, options);
}

function isMessage(value: unknown): value is SSEMessage {
  return typeof value === "object" && value !== null && "data" in value;
}
