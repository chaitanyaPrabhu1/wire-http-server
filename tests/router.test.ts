import { test } from "node:test";
import assert from "node:assert/strict";
import { RouteTrie } from "../src/router/trie.js";

const noop = () => {};

test("matches static routes", () => {
  const t = new RouteTrie();
  t.add("GET", "/users/list", [noop]);
  const m = t.find("GET", "/users/list");
  assert.ok(m);
  assert.deepEqual(m!.params, {});
});

test("captures path parameters", () => {
  const t = new RouteTrie();
  t.add("GET", "/users/:id/posts/:postId", [noop]);
  const m = t.find("GET", "/users/42/posts/7");
  assert.ok(m);
  assert.deepEqual(m!.params, { id: "42", postId: "7" });
});

test("static routes take priority over params", () => {
  const t = new RouteTrie();
  t.add("GET", "/users/:id", [noop]);
  t.add("GET", "/users/me", [noop]);
  const a = t.find("GET", "/users/me");
  const b = t.find("GET", "/users/123");
  assert.deepEqual(a!.params, {});
  assert.deepEqual(b!.params, { id: "123" });
});

test("wildcard captures the rest of the path", () => {
  const t = new RouteTrie();
  t.add("GET", "/files/*path", [noop]);
  const m = t.find("GET", "/files/a/b/c.txt");
  assert.ok(m);
  assert.equal(m!.params["path"], "a/b/c.txt");
});

test("returns null for unknown paths", () => {
  const t = new RouteTrie();
  t.add("GET", "/a", [noop]);
  assert.equal(t.find("GET", "/b"), null);
});

test("distinguishes method mismatches for 405", () => {
  const t = new RouteTrie();
  t.add("GET", "/x", [noop]);
  t.add("POST", "/x", [noop]);
  assert.equal(t.find("DELETE", "/x"), null);
  assert.deepEqual(t.allowedMethods("/x").sort(), ["GET", "POST"]);
});

test("ALL matches any method", () => {
  const t = new RouteTrie();
  t.add("ALL", "/any", [noop]);
  assert.ok(t.find("GET", "/any"));
  assert.ok(t.find("PATCH", "/any"));
});
