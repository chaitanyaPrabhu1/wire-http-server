/**
 * Example: a static file server with gzip/brotli compression, HTTP Range
 * support (try seeking a video), ETag/Last-Modified caching, and a directory
 * index. Serves the ./public folder next to this file.
 *
 *   npm run example:files   →   open http://localhost:3002
 */
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createServer, requestLogger, compression, serveStatic, securityHeaders } from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// dist/examples -> project root -> public
const publicDir = path.resolve(here, "../../public");

const app = createServer();
app.use(requestLogger());
app.use(
  securityHeaders({
    // Relax CSP so the demo page's inline styles render.
    contentSecurityPolicy: "default-src 'self' 'unsafe-inline'; img-src 'self' data:",
  }),
);
app.use(compression({ threshold: 256 }));
app.use(
  serveStatic(publicDir, {
    index: "index.html",
    maxAge: 3600,
    etag: true,
  }),
);

const port = Number(process.env.PORT ?? 3002);
app.enableGracefulShutdown();
await app.listen(port);
console.log(`Static server ready → http://localhost:${port}  (serving ${publicDir})`);
