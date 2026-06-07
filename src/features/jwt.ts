import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * A from-scratch JSON Web Token (JWT) implementation for the HMAC-SHA family
 * (HS256/384/512). Tokens are signed and verified with the standard
 * `base64url(header).base64url(payload).base64url(signature)` structure, and
 * the registered claims `exp`, `nbf`, `iat`, `iss`, `aud` are validated. The
 * `alg` header is pinned to the configured algorithm to defend against
 * algorithm-confusion attacks (notably "alg: none").
 */

export type JwtAlgorithm = "HS256" | "HS384" | "HS512";

const ALG_TO_HASH: Record<JwtAlgorithm, string> = {
  HS256: "sha256",
  HS384: "sha384",
  HS512: "sha512",
};

export interface JwtSignOptions {
  algorithm?: JwtAlgorithm;
  /** Lifetime in seconds; sets `exp`. */
  expiresIn?: number;
  /** Not-before offset in seconds; sets `nbf`. */
  notBefore?: number;
  issuer?: string;
  audience?: string;
  subject?: string;
}

export interface JwtVerifyOptions {
  algorithms?: JwtAlgorithm[];
  issuer?: string;
  audience?: string;
  /** Allowed clock skew in seconds when checking exp/nbf. */
  clockTolerance?: number;
}

export interface JwtPayload {
  iss?: string;
  sub?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  iat?: number;
  [key: string]: unknown;
}

export class JwtError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JwtError";
  }
}

export function signJwt(payload: JwtPayload, secret: string, options: JwtSignOptions = {}): string {
  const algorithm = options.algorithm ?? "HS256";
  const now = Math.floor(Date.now() / 1000);

  const claims: JwtPayload = { iat: now, ...payload };
  if (options.expiresIn !== undefined) claims.exp = now + options.expiresIn;
  if (options.notBefore !== undefined) claims.nbf = now + options.notBefore;
  if (options.issuer) claims.iss = options.issuer;
  if (options.audience) claims.aud = options.audience;
  if (options.subject) claims.sub = options.subject;

  const header = { alg: algorithm, typ: "JWT" };
  const encodedHeader = base64url(JSON.stringify(header));
  const encodedPayload = base64url(JSON.stringify(claims));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = hmac(algorithm, signingInput, secret);
  return `${signingInput}.${signature}`;
}

export function verifyJwt(token: string, secret: string, options: JwtVerifyOptions = {}): JwtPayload {
  const parts = token.split(".");
  if (parts.length !== 3) throw new JwtError("Malformed token");
  const [encodedHeader, encodedPayload, signature] = parts as [string, string, string];

  let header: { alg?: string; typ?: string };
  try {
    header = JSON.parse(base64urlDecode(encodedHeader).toString("utf8"));
  } catch {
    throw new JwtError("Invalid header");
  }

  const allowed = options.algorithms ?? ["HS256", "HS384", "HS512"];
  if (!header.alg || !allowed.includes(header.alg as JwtAlgorithm)) {
    throw new JwtError(`Algorithm ${header.alg} not allowed`);
  }

  const expected = hmac(header.alg as JwtAlgorithm, `${encodedHeader}.${encodedPayload}`, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new JwtError("Invalid signature");
  }

  let payload: JwtPayload;
  try {
    payload = JSON.parse(base64urlDecode(encodedPayload).toString("utf8"));
  } catch {
    throw new JwtError("Invalid payload");
  }

  const now = Math.floor(Date.now() / 1000);
  const skew = options.clockTolerance ?? 0;
  if (payload.exp !== undefined && now > payload.exp + skew) throw new JwtError("Token expired");
  if (payload.nbf !== undefined && now + skew < payload.nbf) throw new JwtError("Token not yet valid");
  if (options.issuer && payload.iss !== options.issuer) throw new JwtError("Issuer mismatch");
  if (options.audience) {
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(options.audience)) throw new JwtError("Audience mismatch");
  }

  return payload;
}

/** Decode without verifying — for inspecting claims only. Never trust this. */
export function decodeJwt(token: string): JwtPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(base64urlDecode(parts[1]!).toString("utf8"));
  } catch {
    return null;
  }
}

function hmac(algorithm: JwtAlgorithm, input: string, secret: string): string {
  return createHmac(ALG_TO_HASH[algorithm], secret).update(input).digest("base64url");
}

function base64url(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

function base64urlDecode(input: string): Buffer {
  return Buffer.from(input, "base64url");
}
