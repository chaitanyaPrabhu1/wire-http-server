/**
 * A tiny, dependency-free schema validation library — enough to validate and
 * coerce request bodies, query strings and params with good error messages.
 * The fluent API is deliberately zod-like: `v.object({ ... })`, `v.string()`,
 * chained refinements, `.optional()`, `.default()`. Query/param values arrive
 * as strings, so number/boolean schemas coerce by default.
 */

export interface ValidationIssue {
  path: string;
  message: string;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: ValidationIssue[] };

export interface ParseContext {
  issues: ValidationIssue[];
}

export abstract class Schema<T> {
  protected isOptional = false;
  protected hasDefault = false;
  protected defaultValue?: T;

  abstract _parse(value: unknown, path: string, ctx: ParseContext): T | undefined;

  optional(): Schema<T | undefined> {
    this.isOptional = true;
    return this as Schema<T | undefined>;
  }

  default(value: T): this {
    this.hasDefault = true;
    this.defaultValue = value;
    this.isOptional = true;
    return this;
  }

  /** Validate a value, returning either the coerced result or a list of issues. */
  validate(value: unknown): ValidationResult<T> {
    const ctx: ParseContext = { issues: [] };
    const result = this.parseWithOptionality(value, "", ctx);
    if (ctx.issues.length > 0) return { ok: false, errors: ctx.issues };
    return { ok: true, value: result as T };
  }

  /** Internal: apply optional/default handling, then delegate to _parse. */
  parseWithOptionality(value: unknown, path: string, ctx: ParseContext): T | undefined {
    if (value === undefined || value === null) {
      if (this.hasDefault) return this.defaultValue;
      if (this.isOptional) return undefined;
      ctx.issues.push({ path: path || "(root)", message: "is required" });
      return undefined;
    }
    return this._parse(value, path, ctx);
  }
}

class StringSchema extends Schema<string> {
  private checks: Array<(v: string, path: string, ctx: ParseContext) => void> = [];
  private doTrim = false;

  _parse(value: unknown, path: string, ctx: ParseContext): string | undefined {
    if (typeof value !== "string") {
      ctx.issues.push({ path, message: "must be a string" });
      return undefined;
    }
    let v = this.doTrim ? value.trim() : value;
    for (const check of this.checks) check(v, path, ctx);
    return v;
  }
  trim(): this {
    this.doTrim = true;
    return this;
  }
  min(n: number): this {
    this.checks.push((v, p, c) => v.length < n && c.issues.push({ path: p, message: `must be at least ${n} characters` }));
    return this;
  }
  max(n: number): this {
    this.checks.push((v, p, c) => v.length > n && c.issues.push({ path: p, message: `must be at most ${n} characters` }));
    return this;
  }
  pattern(re: RegExp, message = "has an invalid format"): this {
    this.checks.push((v, p, c) => !re.test(v) && c.issues.push({ path: p, message }));
    return this;
  }
  email(): this {
    return this.pattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "must be a valid email");
  }
  url(): this {
    this.checks.push((v, p, c) => {
      try {
        new URL(v);
      } catch {
        c.issues.push({ path: p, message: "must be a valid URL" });
      }
    });
    return this;
  }
  uuid(): this {
    return this.pattern(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      "must be a valid UUID",
    );
  }
}

class NumberSchema extends Schema<number> {
  private checks: Array<(v: number, path: string, ctx: ParseContext) => void> = [];

  _parse(value: unknown, path: string, ctx: ParseContext): number | undefined {
    // Coerce numeric strings (query params, form fields).
    const n = typeof value === "string" ? Number(value) : value;
    if (typeof n !== "number" || Number.isNaN(n)) {
      ctx.issues.push({ path, message: "must be a number" });
      return undefined;
    }
    for (const check of this.checks) check(n, path, ctx);
    return n;
  }
  int(): this {
    this.checks.push((v, p, c) => !Number.isInteger(v) && c.issues.push({ path: p, message: "must be an integer" }));
    return this;
  }
  min(n: number): this {
    this.checks.push((v, p, c) => v < n && c.issues.push({ path: p, message: `must be >= ${n}` }));
    return this;
  }
  max(n: number): this {
    this.checks.push((v, p, c) => v > n && c.issues.push({ path: p, message: `must be <= ${n}` }));
    return this;
  }
  positive(): this {
    return this.min(Number.MIN_VALUE);
  }
}

class BooleanSchema extends Schema<boolean> {
  _parse(value: unknown, path: string, ctx: ParseContext): boolean | undefined {
    if (typeof value === "boolean") return value;
    if (value === "true") return true;
    if (value === "false") return false;
    ctx.issues.push({ path, message: "must be a boolean" });
    return undefined;
  }
}

class EnumSchema<T extends string> extends Schema<T> {
  constructor(private values: readonly T[]) {
    super();
  }
  _parse(value: unknown, path: string, ctx: ParseContext): T | undefined {
    if (typeof value === "string" && (this.values as readonly string[]).includes(value)) {
      return value as T;
    }
    ctx.issues.push({ path, message: `must be one of: ${this.values.join(", ")}` });
    return undefined;
  }
}

class ArraySchema<T> extends Schema<T[]> {
  constructor(private item: Schema<T>) {
    super();
  }
  private minLen?: number;
  private maxLen?: number;

  _parse(value: unknown, path: string, ctx: ParseContext): T[] | undefined {
    if (!Array.isArray(value)) {
      ctx.issues.push({ path, message: "must be an array" });
      return undefined;
    }
    if (this.minLen !== undefined && value.length < this.minLen)
      ctx.issues.push({ path, message: `must have at least ${this.minLen} items` });
    if (this.maxLen !== undefined && value.length > this.maxLen)
      ctx.issues.push({ path, message: `must have at most ${this.maxLen} items` });

    const out: T[] = [];
    value.forEach((el, i) => {
      const parsed = this.item.parseWithOptionality(el, `${path}[${i}]`, ctx);
      out.push(parsed as T);
    });
    return out;
  }
  min(n: number): this {
    this.minLen = n;
    return this;
  }
  max(n: number): this {
    this.maxLen = n;
    return this;
  }
}

type Shape = Record<string, Schema<unknown>>;
type InferShape<S extends Shape> = { [K in keyof S]: S[K] extends Schema<infer U> ? U : never };

class ObjectSchema<S extends Shape> extends Schema<InferShape<S>> {
  constructor(
    private shape: S,
    private strict = false,
  ) {
    super();
  }
  _parse(value: unknown, path: string, ctx: ParseContext): InferShape<S> | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      ctx.issues.push({ path: path || "(root)", message: "must be an object" });
      return undefined;
    }
    const input = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};

    for (const key of Object.keys(this.shape)) {
      const childPath = path ? `${path}.${key}` : key;
      const parsed = this.shape[key]!.parseWithOptionality(input[key], childPath, ctx);
      if (parsed !== undefined) out[key] = parsed;
    }
    if (this.strict) {
      for (const key of Object.keys(input)) {
        if (!(key in this.shape)) {
          ctx.issues.push({ path: path ? `${path}.${key}` : key, message: "is not allowed" });
        }
      }
    }
    return out as InferShape<S>;
  }
  /** Reject unknown keys. */
  strictMode(): this {
    this.strict = true;
    return this;
  }
}

class AnySchema extends Schema<unknown> {
  _parse(value: unknown): unknown {
    return value;
  }
}

/** Schema factory. */
export const v = {
  string: () => new StringSchema(),
  number: () => new NumberSchema(),
  boolean: () => new BooleanSchema(),
  array: <T>(item: Schema<T>) => new ArraySchema(item),
  object: <S extends Shape>(shape: S) => new ObjectSchema(shape),
  enum: <T extends string>(...values: T[]) => new EnumSchema(values),
  any: () => new AnySchema(),
};

export type Infer<S> = S extends Schema<infer T> ? T : never;
