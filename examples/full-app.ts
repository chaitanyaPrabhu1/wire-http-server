/**
 * Example: the "kitchen sink" app, wiring together most of the framework in one
 * coherent service:
 *
 *   GET  /                    landing page (static)
 *   GET  /api/health/live     liveness probe
 *   GET  /api/health/ready    readiness probe (with dependency checks)
 *   GET  /metrics             Prometheus metrics
 *   POST /api/echo            body parsing (json/form/multipart)
 *   GET  /api/stream          Server-Sent Events (live counter)
 *   WS   /ws                  WebSocket echo + broadcast
 *   GET  /api/secret          API-key protected endpoint
 *   GET  /api/visits          per-session visit counter (cookies + sessions)
 *
 *   npm run start   →   http://localhost:3000
 */
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  createServer,
  requestLogger,
  securityHeaders,
  cors,
  compression,
  bodyParser,
  cookieParser,
  session,
  serveStatic,
  apiKeyAuth,
  HttpMetrics,
  HealthRegistry,
  createSSE,
  WebSocketHub,
  errorHandler,
} from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "../../public");

const app = createServer({
  serverName: "forge-http/1.0 (showcase)",
  log: { level: "info" },
  keepAliveTimeout: 10_000,
});

// ---- observability ------------------------------------------------------
const metrics = new HttpMetrics();
const health = new HealthRegistry()
  .register("event-loop", () => ({ status: "pass" }))
  .register("memory", () => ({
    status: process.memoryUsage().rss < 1_000_000_000 ? "pass" : "fail",
    detail: `${Math.round(process.memoryUsage().rss / 1e6)}MB rss`,
  }));

// ---- global middleware --------------------------------------------------
app.use(requestLogger({ skip: (p) => p === "/metrics" }));
app.use(metrics.middleware());
app.use(securityHeaders({ contentSecurityPolicy: "default-src 'self' 'unsafe-inline'" }));
app.use(cors({ origin: true, credentials: true }));
app.use(compression());
app.use(cookieParser("cookie-secret"));
app.use(session({ secret: "session-secret", rolling: true }));
app.use(bodyParser({ limit: 2 * 1024 * 1024 }));

app.onError(errorHandler({ exposeStack: true, html: true }));

// ---- observability endpoints -------------------------------------------
app.get("/metrics", metrics.handler());
app.get("/api/health/live", health.liveness());
app.get("/api/health/ready", health.readiness());

// ---- body parsing demo (json / urlencoded / multipart) ------------------
app.post("/api/echo", (req, res) => {
  res.json({
    contentType: req.contentType ?? null,
    body: req.body ?? null,
    files: Object.fromEntries(
      Object.entries(req.files).map(([k, f]) => [
        k,
        Array.isArray(f) ? f.map(fileSummary) : fileSummary(f),
      ]),
    ),
  });
});
function fileSummary(f: { filename: string; contentType: string; size: number }) {
  return { filename: f.filename, contentType: f.contentType, size: f.size };
}

// ---- sessions + cookies -------------------------------------------------
app.get("/api/visits", (req, res) => {
  const s = req.session!;
  const visits = ((s["visits"] as number) ?? 0) + 1;
  s["visits"] = visits;
  res.json({ visits, sessionId: s.id });
});

// ---- API-key protected --------------------------------------------------
app.get("/api/secret", apiKeyAuth({ keys: ["s3cr3t-key"] }), (req, res) => {
  res.json({ message: "unlocked", principal: req.user });
});

// ---- Server-Sent Events -------------------------------------------------
app.get("/api/stream", (req, res) => {
  const sse = createSSE(res, { heartbeatMs: 15_000, retryMs: 3000 });
  let n = 0;
  const timer = setInterval(() => sse.send({ tick: ++n, at: new Date().toISOString() }), 1000);
  sse.onClose(() => clearInterval(timer));
  req.log.info("SSE client connected");
});

// ---- WebSocket ----------------------------------------------------------
const hub = new WebSocketHub();
app.ws("/ws", (ws) => {
  hub.add(ws);
  ws.send(JSON.stringify({ type: "welcome", peers: hub.size }));
  ws.on("message", (data, isBinary) => {
    if (isBinary) ws.send(data);
    else hub.broadcast(JSON.stringify({ type: "msg", text: data.toString("utf8") }));
  });
});

// ---- static landing page (last, so API routes win) ---------------------
app.use(serveStatic(publicDir, { maxAge: 600 }));

// ---- lifecycle ----------------------------------------------------------
app.enableGracefulShutdown();
const port = Number(process.env.PORT ?? 3000);
await app.listen(port);
console.log(`
  forge-http showcase running → http://localhost:${port}

  Try:
    curl localhost:${port}/api/health/ready
    curl localhost:${port}/metrics
    curl -XPOST localhost:${port}/api/echo -H 'content-type: application/json' -d '{"hi":1}'
    curl localhost:${port}/api/secret -H 'x-api-key: s3cr3t-key'
    curl -N localhost:${port}/api/stream
`);
