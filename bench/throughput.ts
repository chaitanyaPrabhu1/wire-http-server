/**
 * A tiny self-contained throughput benchmark. Starts the server, fires a fixed
 * number of requests at a target concurrency using keep-alive connections, and
 * reports requests/sec plus latency percentiles. Not a substitute for wrk/k6,
 * but enough to sanity-check that the from-scratch stack performs reasonably.
 *
 *   npm run bench
 */
import http from "node:http";
import { createServer } from "../src/index.js";

const TOTAL = Number(process.env.N ?? 20_000);
const CONCURRENCY = Number(process.env.C ?? 50);

const app = createServer({ log: { level: "silent" } });
app.get("/bench", (_req, res) => res.json({ ok: true, ts: Date.now() }));

const addr = await app.listen(0, "127.0.0.1");
const port = addr.port;

const agent = new http.Agent({ keepAlive: true, maxSockets: CONCURRENCY });
const latencies: number[] = [];
let completed = 0;
let inFlight = 0;
let dispatched = 0;

function fire(): Promise<void> {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint();
    const req = http.request({ host: "127.0.0.1", port, path: "/bench", agent }, (res) => {
      res.on("data", () => {});
      res.on("end", () => {
        latencies.push(Number(process.hrtime.bigint() - start) / 1e6);
        resolve();
      });
    });
    req.on("error", () => resolve());
    req.end();
  });
}

const startTime = process.hrtime.bigint();

await new Promise<void>((done) => {
  function pump() {
    while (inFlight < CONCURRENCY && dispatched < TOTAL) {
      dispatched++;
      inFlight++;
      void fire().then(() => {
        inFlight--;
        completed++;
        if (completed === TOTAL) done();
        else pump();
      });
    }
  }
  pump();
});

const elapsedMs = Number(process.hrtime.bigint() - startTime) / 1e6;
latencies.sort((a, b) => a - b);
const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))]!;

console.log(`\n  forge-http throughput benchmark`);
console.log(`  ───────────────────────────────`);
console.log(`  requests      ${TOTAL}`);
console.log(`  concurrency   ${CONCURRENCY}`);
console.log(`  elapsed       ${elapsedMs.toFixed(0)} ms`);
console.log(`  throughput    ${((TOTAL / elapsedMs) * 1000).toFixed(0)} req/s`);
console.log(`  latency p50   ${pct(50).toFixed(2)} ms`);
console.log(`  latency p90   ${pct(90).toFixed(2)} ms`);
console.log(`  latency p99   ${pct(99).toFixed(2)} ms`);
console.log(`  latency max   ${pct(100).toFixed(2)} ms\n`);

agent.destroy();
await app.close(1000);
// Nothing keeps the event loop alive now, so the process exits on its own.
