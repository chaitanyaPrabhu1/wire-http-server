import type { Middleware, UploadedFile } from "../types.js";
import { HttpError } from "../core/http-error.js";

/**
 * Body parsing middleware. The raw body is already buffered by the protocol
 * layer (subject to maxBodySize), so these parsers interpret `req.rawBody`
 * according to Content-Type and populate `req.body` (and `req.files` for
 * uploads). Each parser only acts on a matching content type and otherwise
 * passes through, so they compose freely.
 */

export interface BodyParserOptions {
  /** Reject bodies larger than this many bytes (defense in depth). */
  limit?: number;
}

const DEFAULT_LIMIT = 5 * 1024 * 1024;

function matchesType(ct: string | undefined, type: string): boolean {
  if (!ct) return false;
  return ct.split(";")[0]!.trim().toLowerCase() === type;
}

function enforceLimit(size: number, limit: number): void {
  if (size > limit) throw HttpError.payloadTooLarge(`Body exceeds ${limit} bytes`);
}

/** Parse application/json into `req.body`. Empty body -> undefined. */
export function json(options: BodyParserOptions = {}): Middleware {
  const limit = options.limit ?? DEFAULT_LIMIT;
  return (req, _res, next) => {
    if (!matchesType(req.contentType, "application/json")) return next();
    if (req.rawBody.length === 0) {
      req.body = undefined;
      return next();
    }
    enforceLimit(req.rawBody.length, limit);
    try {
      req.body = JSON.parse(req.rawBody.toString("utf8"));
    } catch {
      throw HttpError.badRequest("Invalid JSON body");
    }
    return next();
  };
}

/** Parse application/x-www-form-urlencoded into `req.body` (nested via []). */
export function urlencoded(options: BodyParserOptions = {}): Middleware {
  const limit = options.limit ?? DEFAULT_LIMIT;
  return (req, _res, next) => {
    if (!matchesType(req.contentType, "application/x-www-form-urlencoded")) return next();
    enforceLimit(req.rawBody.length, limit);
    req.body = parseUrlEncoded(req.rawBody.toString("utf8"));
    return next();
  };
}

/** Capture text/* bodies as a string in `req.body`. */
export function text(options: BodyParserOptions = {}): Middleware {
  const limit = options.limit ?? DEFAULT_LIMIT;
  return (req, _res, next) => {
    if (!(req.contentType ?? "").startsWith("text/")) return next();
    enforceLimit(req.rawBody.length, limit);
    req.body = req.rawBody.toString("utf8");
    return next();
  };
}

/** Expose the raw Buffer in `req.body` regardless of type. */
export function raw(options: BodyParserOptions = {}): Middleware {
  const limit = options.limit ?? DEFAULT_LIMIT;
  return (req, _res, next) => {
    enforceLimit(req.rawBody.length, limit);
    req.body = req.rawBody;
    return next();
  };
}

/**
 * Parse multipart/form-data: text fields go to `req.body`, files to `req.files`.
 * A complete from-scratch multipart parser — it walks the byte stream splitting
 * on the boundary, decodes each part's headers (Content-Disposition,
 * Content-Type), and distinguishes fields from file uploads by `filename`.
 */
export function multipart(options: BodyParserOptions = {}): Middleware {
  const limit = options.limit ?? DEFAULT_LIMIT;
  return (req, _res, next) => {
    if (!matchesType(req.contentType, "multipart/form-data")) return next();
    enforceLimit(req.rawBody.length, limit);

    const boundary = extractBoundary(req.contentType!);
    if (!boundary) throw HttpError.badRequest("Missing multipart boundary");

    const { fields, files } = parseMultipart(req.rawBody, boundary);
    req.body = fields;
    req.files = files;
    return next();
  };
}

/**
 * Convenience: auto-detect content type and apply the right parser. Equivalent
 * to chaining json/urlencoded/text/multipart but in one middleware.
 */
export function bodyParser(options: BodyParserOptions = {}): Middleware {
  const j = json(options);
  const u = urlencoded(options);
  const t = text(options);
  const m = multipart(options);
  return (req, res, next) => {
    const ct = req.contentType;
    if (matchesType(ct, "application/json")) return j(req, res, next);
    if (matchesType(ct, "application/x-www-form-urlencoded")) return u(req, res, next);
    if (matchesType(ct, "multipart/form-data")) return m(req, res, next);
    if ((ct ?? "").startsWith("text/")) return t(req, res, next);
    return next();
  };
}

// ---- helpers ------------------------------------------------------------

function parseUrlEncoded(s: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  if (!s) return out;
  for (const pair of s.split("&")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    const key = decode(eq === -1 ? pair : pair.slice(0, eq));
    const val = decode(eq === -1 ? "" : pair.slice(eq + 1));
    const existing = out[key];
    if (existing === undefined) out[key] = val;
    else if (Array.isArray(existing)) existing.push(val);
    else out[key] = [existing, val];
  }
  return out;
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
}

function extractBoundary(contentType: string): string | null {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!match) return null;
  return (match[1] ?? match[2] ?? "").trim();
}

interface MultipartResult {
  fields: Record<string, string | string[]>;
  files: Record<string, UploadedFile | UploadedFile[]>;
}

function parseMultipart(body: Buffer, boundary: string): MultipartResult {
  const fields: Record<string, string | string[]> = {};
  const files: Record<string, UploadedFile | UploadedFile[]> = {};

  const delimiter = Buffer.from(`--${boundary}`);
  const positions = findAll(body, delimiter);

  for (let i = 0; i < positions.length - 1; i++) {
    // Each part lives between this delimiter and the next.
    let start = positions[i]! + delimiter.length;
    // Skip the CRLF following the delimiter.
    if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;
    // A trailing "--" marks the closing delimiter.
    else if (body[start] === 0x2d && body[start + 1] === 0x2d) break;

    let end = positions[i + 1]!;
    // Strip the CRLF preceding the next delimiter.
    if (body[end - 2] === 0x0d && body[end - 1] === 0x0a) end -= 2;

    const part = body.subarray(start, end);
    const headerEnd = indexOfDoubleCRLF(part);
    if (headerEnd === -1) continue;

    const headerText = part.subarray(0, headerEnd).toString("utf8");
    const content = part.subarray(headerEnd + 4);
    const { name, filename, contentType } = parsePartHeaders(headerText);
    if (!name) continue;

    if (filename !== undefined) {
      const file: UploadedFile = {
        field: name,
        filename: sanitizeFilename(filename),
        contentType: contentType ?? "application/octet-stream",
        size: content.length,
        data: Buffer.from(content),
      };
      addMulti(files, name, file);
    } else {
      addMulti(fields, name, content.toString("utf8"));
    }
  }

  return { fields, files };
}

function parsePartHeaders(text: string): {
  name?: string;
  filename?: string;
  contentType?: string;
} {
  let name: string | undefined;
  let filename: string | undefined;
  let contentType: string | undefined;

  for (const line of text.split("\r\n")) {
    const lower = line.toLowerCase();
    if (lower.startsWith("content-disposition:")) {
      const nameMatch = /name="([^"]*)"/i.exec(line);
      const fileMatch = /filename="([^"]*)"/i.exec(line);
      if (nameMatch) name = nameMatch[1];
      if (fileMatch) filename = fileMatch[1];
    } else if (lower.startsWith("content-type:")) {
      contentType = line.slice(line.indexOf(":") + 1).trim();
    }
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(filename !== undefined ? { filename } : {}),
    ...(contentType !== undefined ? { contentType } : {}),
  };
}

function addMulti<T>(target: Record<string, T | T[]>, key: string, value: T): void {
  const existing = target[key];
  if (existing === undefined) target[key] = value;
  else if (Array.isArray(existing)) existing.push(value);
  else target[key] = [existing, value];
}

function sanitizeFilename(name: string): string {
  return name.replace(/^.*[\\/]/, "").replace(/\0/g, "");
}

/** All start indices of `needle` within `haystack`. */
function findAll(haystack: Buffer, needle: Buffer): number[] {
  const positions: number[] = [];
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    positions.push(idx);
    from = idx + needle.length;
  }
  return positions;
}

function indexOfDoubleCRLF(buf: Buffer): number {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a && buf[i + 2] === 0x0d && buf[i + 3] === 0x0a) {
      return i;
    }
  }
  return -1;
}
