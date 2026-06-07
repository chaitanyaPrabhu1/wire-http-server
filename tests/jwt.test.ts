import { test } from "node:test";
import assert from "node:assert/strict";
import { signJwt, verifyJwt, decodeJwt, JwtError } from "../src/features/jwt.js";

const SECRET = "test-secret";

test("signs and verifies a round-trip", () => {
  const token = signJwt({ sub: "user-1", role: "admin" }, SECRET);
  const payload = verifyJwt(token, SECRET);
  assert.equal(payload.sub, "user-1");
  assert.equal(payload["role"], "admin");
  assert.ok(payload.iat);
});

test("rejects a tampered payload", () => {
  const token = signJwt({ sub: "user-1" }, SECRET);
  const [h, , s] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ sub: "admin" })).toString("base64url");
  assert.throws(() => verifyJwt(`${h}.${forged}.${s}`, SECRET), JwtError);
});

test("rejects the wrong secret", () => {
  const token = signJwt({ sub: "x" }, SECRET);
  assert.throws(() => verifyJwt(token, "other-secret"), JwtError);
});

test("enforces expiry", () => {
  const token = signJwt({ sub: "x" }, SECRET, { expiresIn: -10 });
  assert.throws(() => verifyJwt(token, SECRET), /expired/);
});

test("blocks algorithm confusion (alg:none)", () => {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "x" })).toString("base64url");
  assert.throws(() => verifyJwt(`${header}.${payload}.`, SECRET), JwtError);
});

test("validates issuer and audience", () => {
  const token = signJwt({ sub: "x" }, SECRET, { issuer: "me", audience: "you" });
  assert.ok(verifyJwt(token, SECRET, { issuer: "me", audience: "you" }));
  assert.throws(() => verifyJwt(token, SECRET, { issuer: "someone-else" }), JwtError);
});

test("decodeJwt reads claims without verifying", () => {
  const token = signJwt({ sub: "peek" }, SECRET);
  assert.equal(decodeJwt(token)!.sub, "peek");
});
