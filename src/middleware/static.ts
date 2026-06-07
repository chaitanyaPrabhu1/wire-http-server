import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createReadStream } from "node:fs";
import type { Middleware } from "../types.js";
import type { Response } from "../core/response.js";
import { lookupMime } from "../core/mime.js";
import { HttpError } from "../core/http-error.js";

/**
 * Static file middleware with the production niceties that matter:
 *   - Safe path resolution (blocks `../` traversal out of the root)
 *   - Strong ETag + Last-Modified, and 304 responses for If-None-Match /
 *     If-Modified-Since (conditional GET)
 *   - HTTP Range requests -> 206 Partial Content (enables video seeking and
 *     resumable downloads), with 416 for unsatisfiable ranges
 *   - Cache-Control, Accept-Ranges, content-type detection
 *   - Streams large files; buffers small ones for a precise Content-Length
 */

export interface StaticOptions {
  /** Directory index file served for "/". Set "" to disable. */
  index?: string;
  /** Cache-Control max-age in seconds. */
  maxAge?: number;
  /** Add "immutable" to Cache-Control (for fingerprinted assets). */
  immutable?: boolean;
  /** Emit ETag headers. Default true. */
  etag?: boolean;
  /** How to treat dotfiles. Default "ignore" (404 as if absent). */
  dotfiles?: "allow" | "ignore" | "deny";
  /** If false, a missing file returns 404 instead of calling next(). */
  fallthrough?: boolean;
  /** Files above this size are streamed rather than buffered. */
  streamThreshold?: number;
}

const STREAM_THRESHOLD = 1024 * 1024; // 1 MiB

export function serveStatic(root: string, options: StaticOptions = {}): Middleware {
  const rootDir = path.resolve(root);
  const index = options.index ?? "index.html";
  const useEtag = options.etag ?? true;
  const dotfiles = options.dotfiles ?? "ignore";
  const fallthrough = options.fallthrough ?? true;
  const streamThreshold = options.streamThreshold ?? STREAM_THRESHOLD;

  return async (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();

    const safe = resolveWithinRoot(rootDir, req.path);
    if (safe === null) {
      if (fallthrough) return next();
      throw HttpError.forbidden("Path traversal blocked");
    }

    // Dotfile policy.
    const base = path.basename(safe);
    if (base.startsWith(".") && base !== ".well-known") {
      if (dotfiles === "deny") throw HttpError.forbidden();
      if (dotfiles === "ignore") return fallthrough ? next() : Promise.reject(HttpError.notFound());
    }

    let stat: fs.Stats;
    let filePath = safe;
    try {
      stat = await fsp.stat(filePath);
      if (stat.isDirectory()) {
        if (!index) return fallthrough ? next() : Promise.reject(HttpError.notFound());
        filePath = path.join(filePath, index);
        stat = await fsp.stat(filePath);
      }
    } catch {
      return fallthrough ? next() : Promise.reject(HttpError.notFound());
    }

    await sendFile(res, filePath, stat, {
      etag: useEtag,
      ...(options.maxAge !== undefined ? { maxAge: options.maxAge } : {}),
      ...(options.immutable !== undefined ? { immutable: options.immutable } : {}),
      streamThreshold,
      method: req.method,
      ifNoneMatch: req.headers.get("if-none-match"),
      ifModifiedSince: req.headers.get("if-modified-since"),
      range: req.headers.get("range"),
    });
  };
}

interface SendOptions {
  etag: boolean;
  maxAge?: number;
  immutable?: boolean;
  streamThreshold: number;
  method: string;
  ifNoneMatch?: string | undefined;
  ifModifiedSince?: string | undefined;
  range?: string | undefined;
}

/** Send a single already-stat'd file, applying caching and range semantics. */
async function sendFile(res: Response, filePath: string, stat: fs.Stats, opts: SendOptions): Promise<void> {
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const lastModified = stat.mtime.toUTCString();

  res.set("Content-Type", lookupMime(filePath));
  res.set("Last-Modified", lastModified);
  res.set("Accept-Ranges", "bytes");
  if (opts.etag) res.set("ETag", etag);

  if (opts.maxAge !== undefined) {
    let cc = `public, max-age=${opts.maxAge}`;
    if (opts.immutable) cc += ", immutable";
    res.set("Cache-Control", cc);
  }

  // Conditional GET: a fresh client cache gets 304 with no body.
  if (isNotModified(etag, lastModified, opts)) {
    res.status(304).end();
    return;
  }

  const total = stat.size;
  const range = parseRange(opts.range, total);

  if (range === "invalid") {
    res.status(416).set("Content-Range", `bytes */${total}`).json({ error: "Range Not Satisfiable" });
    return;
  }

  const start = range ? range.start : 0;
  const end = range ? range.end : total - 1;
  const length = end - start + 1;

  if (range) {
    res.status(206).set("Content-Range", `bytes ${start}-${end}/${total}`);
  } else {
    res.status(200);
  }

  if (opts.method === "HEAD") {
    res.set("Content-Length", String(length));
    res.end();
    return;
  }

  if (length <= opts.streamThreshold) {
    // Small enough to buffer -> precise Content-Length, single write.
    const buf = await readSlice(filePath, start, end);
    res.end(buf);
  } else {
    // Large file -> stream it (chunked transfer-encoding).
    const stream = createReadStream(filePath, { start, end });
    await res.stream(stream);
  }
}

function isNotModified(etag: string, lastModified: string, opts: SendOptions): boolean {
  if (opts.ifNoneMatch) {
    const tags = opts.ifNoneMatch.split(",").map((t) => t.trim());
    if (tags.includes(etag) || tags.includes("*")) return true;
  } else if (opts.ifModifiedSince) {
    const since = Date.parse(opts.ifModifiedSince);
    if (!Number.isNaN(since) && Date.parse(lastModified) <= since) return true;
  }
  return false;
}

/** Parse a single-range "bytes=start-end" header. Multi-ranges fall back to whole. */
function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null; // ignore unsupported / multi-range syntax

  const startStr = match[1]!;
  const endStr = match[2]!;
  let start: number;
  let end: number;

  if (startStr === "" && endStr === "") return "invalid";
  if (startStr === "") {
    // suffix range: last N bytes
    const n = Number(endStr);
    if (n === 0) return "invalid";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(startStr);
    end = endStr === "" ? size - 1 : Number(endStr);
  }

  if (start > end || start >= size) return "invalid";
  if (end >= size) end = size - 1;
  return { start, end };
}

async function readSlice(filePath: string, start: number, end: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    createReadStream(filePath, { start, end })
      .on("data", (c) => chunks.push(c as Buffer))
      .on("end", resolve)
      .on("error", reject);
  });
  return Buffer.concat(chunks);
}

/**
 * Resolve a request path inside root, rejecting any result that escapes it.
 * Returns null when the path would traverse outside the served directory.
 */
function resolveWithinRoot(rootDir: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const resolved = path.resolve(rootDir, "." + path.posix.normalize("/" + decoded));
  if (resolved !== rootDir && !resolved.startsWith(rootDir + path.sep)) return null;
  return resolved;
}

/** Imperative helper: stream a specific file as the response (used by handlers). */
export async function sendFileResponse(res: Response, filePath: string, opts: Partial<SendOptions> = {}): Promise<void> {
  const stat = await fsp.stat(filePath);
  await sendFile(res, filePath, stat, {
    etag: opts.etag ?? true,
    streamThreshold: opts.streamThreshold ?? STREAM_THRESHOLD,
    method: opts.method ?? "GET",
    ...(opts.maxAge !== undefined ? { maxAge: opts.maxAge } : {}),
    ...(opts.range !== undefined ? { range: opts.range } : {}),
    ...(opts.ifNoneMatch !== undefined ? { ifNoneMatch: opts.ifNoneMatch } : {}),
    ...(opts.ifModifiedSince !== undefined ? { ifModifiedSince: opts.ifModifiedSince } : {}),
  });
}
