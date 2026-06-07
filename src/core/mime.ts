/**
 * A compact MIME-type table keyed by file extension, plus helpers used by the
 * static-file middleware and content negotiation. Charset is appended for
 * text-like types so browsers render UTF-8 correctly.
 */

const TYPES: Readonly<Record<string, string>> = Object.freeze({
  // Text
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  csv: "text/csv",
  txt: "text/plain",
  md: "text/markdown",
  xml: "application/xml",

  // Application
  js: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  json: "application/json",
  map: "application/json",
  wasm: "application/wasm",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  rtf: "application/rtf",
  bin: "application/octet-stream",

  // Fonts
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  eot: "application/vnd.ms-fontobject",

  // Images
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
  avif: "image/avif",

  // Audio / Video
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m3u8: "application/vnd.apple.mpegurl",
  ts: "video/mp2t",
});

const TEXT_LIKE = /^(text\/|application\/(json|xml|javascript|rtf)|image\/svg)/;

/** Resolve a MIME type from a filename or extension. Adds charset for text. */
export function lookupMime(pathOrExt: string): string {
  const dot = pathOrExt.lastIndexOf(".");
  const ext = (dot >= 0 ? pathOrExt.slice(dot + 1) : pathOrExt).toLowerCase();
  const type = TYPES[ext] ?? "application/octet-stream";
  return TEXT_LIKE.test(type) ? `${type}; charset=utf-8` : type;
}

/** True if a content type is compressible (avoid double-compressing media). */
export function isCompressible(contentType: string): boolean {
  const ct = contentType.split(";")[0]!.trim();
  if (ct.startsWith("text/")) return true;
  if (/^image\/svg/.test(ct)) return true;
  return [
    "application/json",
    "application/xml",
    "application/javascript",
    "text/javascript",
    "application/manifest+json",
    "application/vnd.apple.mpegurl",
    "application/wasm",
  ].includes(ct);
}
