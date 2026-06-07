import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import {
  createServer,
  json,
  compression,
  cors,
  rateLimit,
  type Application,
} from "../src/index.js";

let app: Application;
let port: number;

before(async () => {
  app = createServer({ log: { level: "silent" } });
  app.use(json());
  app.use(cors({ origin: true }));
  app.use("/big", compression({ threshold: 64 }));
  app.use("/limited", rateLimit({ windowMs: 60_000, max: 2 }));

  app.get("/ping", (_req, res) => res.json({ pong: true }));
  app.get("/echo/:name", (req, res) => res.json({ name: req.params.name }));
  app.get("/query", (req, res) => res.json(req.query));
  app.get("/only-get", (_req, res) => res.text("ok"));
  app.post("/echo", (req, res) => res.json({ received: req.body }));
  app.get("/big", (_req, res) => res.type("text/plain").send("x".repeat(5000)));
  app.get("/limited", (_req, res) => res.json({ ok: true }));
  app.head("/head", (_req, res) => res.set("X-Custom", "1").end());

  const addr = await app.listen(0, "127.0.0.1");
  port = addr.port;
});

after(async () => {
  await app.close(2000);
});

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function request(
  path: string,
  options: http.RequestOptions = {},
  payload?: string,
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, ...options }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c as Buffer));
      res.on("end", () =>
        resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }),
      );
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("GET returns JSON", async () => {
  const res = await request("/ping");
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "application/json; charset=utf-8");
  assert.deepEqual(JSON.parse(res.body.toString()), { pong: true });
});

test("captures path params", async () => {
  const res = await request("/echo/ada");
  assert.deepEqual(JSON.parse(res.body.toString()), { name: "ada" });
});

test("parses repeated query params into an array", async () => {
  const res = await request("/query?x=1&x=2&y=3");
  assert.deepEqual(JSON.parse(res.body.toString()), { x: ["1", "2"], y: "3" });
});

test("unknown route returns 404 JSON", async () => {
  const res = await request("/nope");
  assert.equal(res.status, 404);
  assert.equal(JSON.parse(res.body.toString()).error, "Not Found");
});

test("wrong method returns 405 with Allow", async () => {
  const res = await request("/only-get", { method: "POST" });
  assert.equal(res.status, 405);
  assert.equal(res.headers["allow"], "GET");
});

test("parses a JSON request body", async () => {
  const res = await request(
    "/echo",
    { method: "POST", headers: { "content-type": "application/json" } },
    JSON.stringify({ hello: "world" }),
  );
  assert.deepEqual(JSON.parse(res.body.toString()), { received: { hello: "world" } });
});

test("compresses large responses with gzip", async () => {
  const res = await request("/big", { headers: { "accept-encoding": "gzip" } });
  assert.equal(res.headers["content-encoding"], "gzip");
  const decoded = zlib.gunzipSync(res.body).toString();
  assert.equal(decoded.length, 5000);
});

test("answers a CORS preflight", async () => {
  const res = await request("/ping", {
    method: "OPTIONS",
    headers: {
      origin: "https://example.com",
      "access-control-request-method": "GET",
    },
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers["access-control-allow-origin"], "https://example.com");
  assert.ok(res.headers["access-control-allow-methods"]);
});

test("enforces the rate limit", async () => {
  assert.equal((await request("/limited")).status, 200);
  assert.equal((await request("/limited")).status, 200);
  const third = await request("/limited");
  assert.equal(third.status, 429);
  assert.ok(third.headers["retry-after"]);
});

test("HEAD sends headers but no body", async () => {
  const res = await request("/head", { method: "HEAD" });
  assert.equal(res.status, 200);
  assert.equal(res.headers["x-custom"], "1");
  assert.equal(res.body.length, 0);
});

test("reuses a keep-alive connection for multiple requests", async () => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const a = await request("/ping", { agent });
  const b = await request("/echo/two", { agent });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(a.headers["connection"], "keep-alive");
  agent.destroy();
});
