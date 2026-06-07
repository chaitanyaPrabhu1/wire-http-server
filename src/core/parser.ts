import { Headers } from "./headers.js";
import { HttpError } from "./http-error.js";

/**
 * Incremental HTTP/1.1 request parser operating directly on the TCP byte
 * stream. This is the "from scratch" heart of the server: nothing from Node's
 * `http` module is used. Bytes arrive in arbitrary chunks; `feed()` buffers
 * them and emits every fully-formed request it can, leaving partial data for
 * the next call. Multiple requests in one buffer (pipelining) are all emitted.
 *
 * Supported framing (RFC 7230 §3.3):
 *   - Content-Length bodies
 *   - Transfer-Encoding: chunked bodies, including trailers
 *   - bodyless requests (GET/HEAD/etc.)
 *
 * Hardened against common attacks:
 *   - Header floods (maxHeaderSize -> 431)
 *   - Oversized bodies (maxBodySize -> 413)
 *   - Request smuggling (rejects Content-Length + Transfer-Encoding together,
 *     and conflicting duplicate Content-Length values)
 *   - Obsolete line folding (rejected per RFC 7230 §3.2.4)
 */

export interface RawRequest {
  method: string;
  target: string;
  httpVersion: string;
  headers: Headers;
  body: Buffer;
  trailers?: Headers;
  /** Whether the connection should stay open after this request. */
  keepAlive: boolean;
}

export interface ParserOptions {
  maxHeaderSize?: number;
  maxBodySize?: number;
}

const CR = 0x0d;
const LF = 0x0a;

// RFC 7230 token characters, used to validate method and header names.
const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export class RequestParser {
  private buf: Buffer = Buffer.alloc(0);
  private readonly maxHeaderSize: number;
  private readonly maxBodySize: number;

  constructor(opts: ParserOptions = {}) {
    this.maxHeaderSize = opts.maxHeaderSize ?? 64 * 1024; // 64 KiB
    this.maxBodySize = opts.maxBodySize ?? 10 * 1024 * 1024; // 10 MiB
  }

  /** True if there is a partially-read request sitting in the buffer. */
  get hasPending(): boolean {
    return this.buf.length > 0;
  }

  /**
   * Feed a chunk of TCP bytes. Returns zero or more completed requests.
   * Throws HttpError on a protocol violation (caller should respond + close).
   */
  feed(chunk: Buffer): RawRequest[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const out: RawRequest[] = [];

    // Parse as many complete requests as the buffer currently allows.
    for (;;) {
      const result = this.tryParseOne();
      if (result === null) break; // need more bytes
      out.push(result);
    }
    return out;
  }

  /** Attempt to parse one complete request from the front of the buffer. */
  private tryParseOne(): RawRequest | null {
    if (this.buf.length === 0) return null;

    const headEnd = indexOfDoubleCRLF(this.buf);
    if (headEnd === -1) {
      // Header block not complete yet.
      if (this.buf.length > this.maxHeaderSize) {
        throw new HttpError(431, "Request header fields too large");
      }
      return null;
    }
    if (headEnd > this.maxHeaderSize) {
      throw new HttpError(431, "Request header fields too large");
    }

    const head = this.buf.subarray(0, headEnd).toString("latin1");
    const bodyStart = headEnd + 4;

    const lines = head.split("\r\n");
    const requestLine = lines[0] ?? "";
    const { method, target, httpVersion } = parseRequestLine(requestLine);

    const headers = new Headers();
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.length === 0) continue;
      // Obsolete line folding: a header line starting with SP/HTAB.
      if (line[0] === " " || line[0] === "\t") {
        throw HttpError.badRequest("Obsolete line folding is not allowed");
      }
      const colon = line.indexOf(":");
      if (colon <= 0) throw HttpError.badRequest("Malformed header line");
      const name = line.slice(0, colon);
      if (!TOKEN_RE.test(name)) throw HttpError.badRequest("Invalid header name");
      // OWS (optional whitespace) around the value is trimmed.
      const value = line.slice(colon + 1).trim();
      headers.append(name, value);
    }

    const framing = this.resolveFraming(headers, httpVersion);
    const keepAlive = this.resolveKeepAlive(headers, httpVersion);

    if (framing.kind === "length") {
      if (framing.length > this.maxBodySize) {
        throw HttpError.payloadTooLarge(`Body exceeds limit of ${this.maxBodySize} bytes`);
      }
      const need = bodyStart + framing.length;
      if (this.buf.length < need) return null; // wait for the rest of the body
      const body = this.buf.subarray(bodyStart, need);
      this.buf = this.buf.subarray(need);
      return { method, target, httpVersion, headers, body: Buffer.from(body), keepAlive };
    }

    if (framing.kind === "chunked") {
      const parsed = this.parseChunked(bodyStart);
      if (parsed === null) return null; // incomplete
      this.buf = this.buf.subarray(parsed.consumedEnd);
      return {
        method,
        target,
        httpVersion,
        headers,
        body: parsed.body,
        ...(parsed.trailers ? { trailers: parsed.trailers } : {}),
        keepAlive,
      };
    }

    // No body.
    this.buf = this.buf.subarray(bodyStart);
    return { method, target, httpVersion, headers, body: Buffer.alloc(0), keepAlive };
  }

  /** Decide how the body is framed, rejecting smuggling vectors. */
  private resolveFraming(
    headers: Headers,
    httpVersion: string,
  ): { kind: "none" } | { kind: "length"; length: number } | { kind: "chunked" } {
    const te = headers.getCombined("transfer-encoding");
    const clAll = headers.getAll("content-length");

    if (te !== undefined) {
      // Content-Length together with Transfer-Encoding is a smuggling risk.
      if (clAll.length > 0) {
        throw HttpError.badRequest("Both Transfer-Encoding and Content-Length present");
      }
      const encodings = te.split(",").map((e) => e.trim().toLowerCase());
      if (encodings[encodings.length - 1] !== "chunked") {
        // We only implement chunked; the final encoding must be chunked.
        throw new HttpError(501, "Unsupported Transfer-Encoding");
      }
      if (httpVersion === "1.0") {
        throw HttpError.badRequest("Transfer-Encoding not allowed in HTTP/1.0");
      }
      return { kind: "chunked" };
    }

    if (clAll.length > 0) {
      // Multiple Content-Length values must agree (RFC 7230 §3.3.3).
      const unique = new Set(clAll.map((v) => v.trim()));
      if (unique.size > 1) throw HttpError.badRequest("Conflicting Content-Length headers");
      const raw = clAll[0]!.trim();
      if (!/^\d+$/.test(raw)) throw HttpError.badRequest("Invalid Content-Length");
      const length = Number(raw);
      if (!Number.isSafeInteger(length)) throw HttpError.badRequest("Content-Length too large");
      if (length === 0) return { kind: "none" };
      return { kind: "length", length };
    }

    return { kind: "none" };
  }

  private resolveKeepAlive(headers: Headers, httpVersion: string): boolean {
    const connection = (headers.getCombined("connection") ?? "").toLowerCase();
    const tokens = connection.split(",").map((t) => t.trim());
    if (tokens.includes("close")) return false;
    if (httpVersion === "1.0") return tokens.includes("keep-alive");
    return true; // HTTP/1.1 default
  }

  /**
   * Parse a chunked body starting at `start`. Returns the decoded body, any
   * trailers, and the absolute offset just past the terminating CRLF, or null
   * if more bytes are needed.
   */
  private parseChunked(
    start: number,
  ): { body: Buffer; trailers?: Headers; consumedEnd: number } | null {
    const chunks: Buffer[] = [];
    let total = 0;
    let pos = start;

    for (;;) {
      const lineEnd = indexOfCRLF(this.buf, pos);
      if (lineEnd === -1) return null; // need more
      const sizeLine = this.buf.subarray(pos, lineEnd).toString("latin1");
      // A chunk-size line may carry chunk extensions after ';' — we ignore them.
      const sizeHex = sizeLine.split(";")[0]!.trim();
      if (!/^[0-9a-fA-F]+$/.test(sizeHex)) {
        throw HttpError.badRequest("Invalid chunk size");
      }
      const size = parseInt(sizeHex, 16);
      const dataStart = lineEnd + 2;

      if (size === 0) {
        // Last chunk; trailers follow until a blank line.
        const trailerEnd = indexOfDoubleCRLF(this.buf, dataStart - 2);
        // dataStart-2 points at the CRLF after "0"; double CRLF closes trailers.
        const afterZeroCRLF = dataStart;
        // Find the CRLF CRLF that terminates the (possibly empty) trailer block.
        const end = findTrailerEnd(this.buf, afterZeroCRLF);
        if (end === -1) return null;
        let trailers: Headers | undefined;
        if (end > afterZeroCRLF) {
          trailers = parseTrailers(this.buf.subarray(afterZeroCRLF, end));
        }
        void trailerEnd;
        return {
          body: Buffer.concat(chunks, total),
          ...(trailers ? { trailers } : {}),
          consumedEnd: end + 2,
        };
      }

      const dataEnd = dataStart + size;
      // Need data + trailing CRLF.
      if (this.buf.length < dataEnd + 2) return null;
      if (this.buf[dataEnd] !== CR || this.buf[dataEnd + 1] !== LF) {
        throw HttpError.badRequest("Malformed chunk (missing CRLF)");
      }
      total += size;
      if (total > this.maxBodySize) {
        throw HttpError.payloadTooLarge(`Body exceeds limit of ${this.maxBodySize} bytes`);
      }
      chunks.push(Buffer.from(this.buf.subarray(dataStart, dataEnd)));
      pos = dataEnd + 2;
    }
  }
}

function parseRequestLine(line: string): { method: string; target: string; httpVersion: string } {
  // RFC 7230 §3.1.1: method SP request-target SP HTTP-version
  const parts = line.split(" ");
  if (parts.length !== 3) throw HttpError.badRequest("Malformed request line");
  const [method, target, version] = parts as [string, string, string];
  if (!TOKEN_RE.test(method)) throw HttpError.badRequest("Invalid method");
  if (target.length === 0) throw HttpError.badRequest("Empty request target");
  const m = /^HTTP\/(\d)\.(\d)$/.exec(version);
  if (!m) throw HttpError.badRequest("Invalid HTTP version");
  const major = m[1];
  if (major !== "1") throw new HttpError(505, "HTTP version not supported");
  return { method, target, httpVersion: `${m[1]}.${m[2]}` };
}

function parseTrailers(buf: Buffer): Headers {
  const headers = new Headers();
  const text = buf.toString("latin1");
  for (const line of text.split("\r\n")) {
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  return headers;
}

/** Index of the first CRLFCRLF sequence at or after `from`, or -1. */
function indexOfDoubleCRLF(buf: Buffer, from = 0): number {
  for (let i = Math.max(0, from); i + 3 < buf.length; i++) {
    if (buf[i] === CR && buf[i + 1] === LF && buf[i + 2] === CR && buf[i + 3] === LF) {
      return i;
    }
  }
  return -1;
}

/** Index of the first CRLF at or after `from`, or -1. */
function indexOfCRLF(buf: Buffer, from: number): number {
  for (let i = from; i + 1 < buf.length; i++) {
    if (buf[i] === CR && buf[i + 1] === LF) return i;
  }
  return -1;
}

/**
 * Given the offset just after the terminating "0\r\n", find the index of the
 * CRLF that closes the trailer block. With no trailers this is `from` itself
 * (the block is empty and the next two bytes are CRLF).
 */
function findTrailerEnd(buf: Buffer, from: number): number {
  // Empty trailer: bytes at `from` are CRLF.
  if (from + 1 < buf.length && buf[from] === CR && buf[from + 1] === LF) {
    return from;
  }
  // Otherwise scan for CRLFCRLF; the first CRLF of that pair ends the trailers.
  const dbl = indexOfDoubleCRLF(buf, from);
  if (dbl === -1) return -1;
  return dbl + 2;
}
