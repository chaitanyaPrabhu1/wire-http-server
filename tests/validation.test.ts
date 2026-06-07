import { test } from "node:test";
import assert from "node:assert/strict";
import { v } from "../src/features/validation.js";

test("validates and coerces an object", () => {
  const schema = v.object({
    name: v.string().min(2),
    age: v.number().int().min(0),
    active: v.boolean().default(true),
  });
  const result = schema.validate({ name: "Ada", age: "36" });
  assert.ok(result.ok);
  assert.deepEqual(result.value, { name: "Ada", age: 36, active: true });
});

test("collects multiple issues with paths", () => {
  const schema = v.object({ name: v.string().min(2), age: v.number() });
  const result = schema.validate({ name: "A", age: "nope" });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.errors.length, 2);
    assert.ok(result.errors.some((e) => e.path === "name"));
    assert.ok(result.errors.some((e) => e.path === "age"));
  }
});

test("supports nested objects and arrays", () => {
  const schema = v.object({
    tags: v.array(v.string()).min(1),
    meta: v.object({ score: v.number() }),
  });
  const ok = schema.validate({ tags: ["a", "b"], meta: { score: 9 } });
  assert.ok(ok.ok);
  const bad = schema.validate({ tags: [], meta: { score: "x" } });
  assert.equal(bad.ok, false);
});

test("enum + email + optional", () => {
  const schema = v.object({
    role: v.enum("user", "admin"),
    email: v.string().email(),
    nickname: v.string().optional(),
  });
  assert.ok(schema.validate({ role: "admin", email: "a@b.co" }).ok);
  assert.equal(schema.validate({ role: "root", email: "bad" }).ok, false);
});
