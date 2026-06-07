import zlib from "node:zlib";
import type { Transform } from "node:stream";
import type { Middleware } from "../types.js";
import type { Response } from "../core/response.js";
import { isCompressible } from "../core/mime.js";

/**
 * Response compression with content negotiation. Picks the best encoding the
 * client advertises in Accept-Encoding (brotli > gzip > deflate), and only
 * compresses bodies that are (a) a compressible content type and (b) above a
 * size threshold — compressing tiny or already-compressed payloads wastes CPU.
 *
 * Both response paths are handled by wrapping the terminators:
 *   - buffered (end/json/send): compressed synchronously, Content-Length reset
 *   - streamed (write/stream): piped through a zlib transform, emitted chunked
 */

export interface CompressionOptions {
  /** Minimum uncompressed size in bytes before compressing. Default 1024. */
  threshold?: number;
  /** zlib/brotli level (1 fastest .. 9/11 best). */
  level?: number;
  /** Restrict to a subset of encodings, in preference order. */
  encodings?: Array<"br" | "gzip" | "deflate">;
}

type Encoding = "br" | "gzip" | "deflate";

export function compression(options: CompressionOptions = {}): Middleware {
  const threshold = options.threshold ?? 1024;
  const allowed = options.encodings ?? ["br", "gzip", "deflate"];

  return (req, res, next) => {
    // HEAD has no body; never compress.
    if (req.method === "HEAD") return next();

    const accepted = req.acceptsEncodings();
    const encoding = allowed.find((e) => accepted.includes(e));
    if (!encoding) return next();

    res.vary("Accept-Encoding");

    const originalEnd = res.end.bind(res);
    const originalWrite = res.write.bind(res);
    let stream: Transform | null = null;
    let decided = false;

    const canCompress = (): boolean => {
      if (res.has("content-encoding")) return false; // already encoded
      const ct = res.get("content-type");
      return ct ? isCompressible(ct) : false;
    };

    // Buffered terminator: compress whole body if worthwhile.
    res.end = ((body?: Buffer | string) => {
      if (stream) {
        // streaming already in progress
        if (body) stream.write(toBuf(body));
        stream.end();
        return;
      }
      if (res.headersSent) return originalEnd(body);

      const buf = body === undefined ? Buffer.alloc(0) : toBuf(body);
      if (buf.length < threshold || !canCompress()) {
        return originalEnd(body);
      }
      const compressed = compressSync(encoding, buf, options.level);
      res.set("Content-Encoding", encoding);
      res.removeHeader("Content-Length"); // originalEnd recomputes from compressed
      return originalEnd(compressed);
    }) as Response["end"];

    // Streaming terminator: lazily set up a zlib transform on first chunk.
    res.write = ((chunk: Buffer | string) => {
      if (!decided) {
        decided = true;
        if (!canCompress()) {
          res.write = originalWrite;
          return originalWrite(chunk);
        }
        res.set("Content-Encoding", encoding);
        res.removeHeader("Content-Length");
        stream = createCompressor(encoding, options.level);
        stream.on("data", (c: Buffer) => originalWrite(c));
        stream.on("end", () => originalEnd());
      }
      if (stream) return stream.write(toBuf(chunk));
      return originalWrite(chunk);
    }) as Response["write"];

    return next();
  };
}

function toBuf(data: Buffer | string): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
}

function compressSync(encoding: Encoding, buf: Buffer, level?: number): Buffer {
  switch (encoding) {
    case "br":
      return zlib.brotliCompressSync(buf, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: level ?? 6 },
      });
    case "gzip":
      return zlib.gzipSync(buf, { level: level ?? 6 });
    case "deflate":
      return zlib.deflateSync(buf, { level: level ?? 6 });
  }
}

function createCompressor(encoding: Encoding, level?: number): Transform {
  switch (encoding) {
    case "br":
      return zlib.createBrotliCompress({
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: level ?? 6 },
      });
    case "gzip":
      return zlib.createGzip({ level: level ?? 6 });
    case "deflate":
      return zlib.createDeflate({ level: level ?? 6 });
  }
}
