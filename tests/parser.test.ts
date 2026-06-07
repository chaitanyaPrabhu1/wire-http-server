import { test } from "node:test";
import assert from "node:assert/strict";
import { RequestParser } from "../src/core/parser.js";
import { HttpError } from "../src/core/http-error.js";

const B = (s: string) => Buffer.from(s, "latin1");

test("parses a simple GET request", () => {
  const p = new RequestParser();
  const reqs = p.feed(B("GET /hello?x=1 HTTP/1.1\r\nHost: localhost\r\n\r\n"));
  assert.equal(reqs.length, 1);
  const r = reqs[0]!;
  assert.equal(r.method, "GET");
  assert.equal(r.target, "/hello?x=1");
  assert.equal(r.httpVersion, "1.1");
  assert.equal(r.headers.get("host"), "localhost");
  assert.equal(r.keepAlive, true);
  assert.equal(r.body.length, 0);
});

test("parses a POST body via Content-Length", () => {
  const p = new RequestParser();
  const body = '{"a":1}';
  const reqs = p.feed(
    B(`POST /x HTTP/1.1\r\nContent-Length: ${body.length}\r\nContent-Type: application/json\r\n\r\n${body}`),
  );
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0]!.body.toString(), body);
});

test("reassembles a request split across multiple chunks", () => {
  const p = new RequestParser();
  assert.equal(p.feed(B("GET /a HTTP/1.1\r\nHo")).length, 0);
  assert.equal(p.feed(B("st: x\r\n\r")).length, 0);
  const reqs = p.feed(B("\n"));
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0]!.headers.get("host"), "x");
});

test("decodes chunked transfer-encoding", () => {
  const p = new RequestParser();
  const raw =
    "POST /u HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n" +
    "5\r\nhello\r\n" +
    "6\r\n world\r\n" +
    "0\r\n\r\n";
  const reqs = p.feed(B(raw));
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0]!.body.toString(), "hello world");
});

test("handles pipelined requests in one buffer", () => {
  const p = new RequestParser();
  const reqs = p.feed(B("GET /1 HTTP/1.1\r\n\r\nGET /2 HTTP/1.1\r\n\r\n"));
  assert.equal(reqs.length, 2);
  assert.equal(reqs[0]!.target, "/1");
  assert.equal(reqs[1]!.target, "/2");
});

test("respects Connection: close", () => {
  const p = new RequestParser();
  const reqs = p.feed(B("GET / HTTP/1.1\r\nConnection: close\r\n\r\n"));
  assert.equal(reqs[0]!.keepAlive, false);
});

test("HTTP/1.0 defaults to no keep-alive", () => {
  const p = new RequestParser();
  const reqs = p.feed(B("GET / HTTP/1.0\r\n\r\n"));
  assert.equal(reqs[0]!.keepAlive, false);
});

test("rejects request smuggling (TE + CL together)", () => {
  const p = new RequestParser();
  assert.throws(
    () => p.feed(B("POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\n")),
    (e: unknown) => e instanceof HttpError && e.status === 400,
  );
});

test("rejects conflicting Content-Length headers", () => {
  const p = new RequestParser();
  assert.throws(
    () => p.feed(B("POST / HTTP/1.1\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\n")),
    (e: unknown) => e instanceof HttpError && e.status === 400,
  );
});

test("rejects obsolete line folding", () => {
  const p = new RequestParser();
  assert.throws(
    () => p.feed(B("GET / HTTP/1.1\r\nX-Test: a\r\n folded\r\n\r\n")),
    (e: unknown) => e instanceof HttpError && e.status === 400,
  );
});

test("enforces the header size limit with 431", () => {
  const p = new RequestParser({ maxHeaderSize: 64 });
  const big = "GET / HTTP/1.1\r\n" + "X-Long: " + "a".repeat(200) + "\r\n\r\n";
  assert.throws(
    () => p.feed(B(big)),
    (e: unknown) => e instanceof HttpError && e.status === 431,
  );
});

test("enforces the body size limit with 413", () => {
  const p = new RequestParser({ maxBodySize: 4 });
  assert.throws(
    () => p.feed(B("POST / HTTP/1.1\r\nContent-Length: 10\r\n\r\n0123456789")),
    (e: unknown) => e instanceof HttpError && e.status === 413,
  );
});
