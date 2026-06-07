import type { HeaderValue } from "../types.js";

/**
 * A case-insensitive, multi-value header container. HTTP header names are
 * case-insensitive (RFC 7230 §3.2), so we store everything keyed by the
 * lowercased name while preserving the original casing for serialization of
 * outgoing headers (some legacy clients are picky).
 */
export class Headers {
  /** lowercased name -> value(s) */
  private map = new Map<string, HeaderValue>();
  /** lowercased name -> original casing last seen */
  private casing = new Map<string, string>();

  /** Get the first value for a header (case-insensitive). */
  get(name: string): string | undefined {
    const v = this.map.get(name.toLowerCase());
    if (v === undefined) return undefined;
    return Array.isArray(v) ? v[0] : v;
  }

  /** Get all values for a header as an array. */
  getAll(name: string): string[] {
    const v = this.map.get(name.toLowerCase());
    if (v === undefined) return [];
    return Array.isArray(v) ? v : [v];
  }

  has(name: string): boolean {
    return this.map.has(name.toLowerCase());
  }

  /** Replace any existing value(s) for a header. */
  set(name: string, value: HeaderValue): this {
    const key = name.toLowerCase();
    this.map.set(key, value);
    this.casing.set(key, name);
    return this;
  }

  /**
   * Append a value, accumulating repeats into an array. This is how a parser
   * handles duplicate header lines, and how responses add multiple Set-Cookie.
   */
  append(name: string, value: string): this {
    const key = name.toLowerCase();
    const existing = this.map.get(key);
    if (existing === undefined) {
      this.map.set(key, value);
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      this.map.set(key, [existing, value]);
    }
    this.casing.set(key, name);
    return this;
  }

  delete(name: string): boolean {
    const key = name.toLowerCase();
    this.casing.delete(key);
    return this.map.delete(key);
  }

  /**
   * Per RFC 7230 §3.2.2, most repeated headers may be joined with commas. We
   * use this for reading request headers like Accept-Encoding.
   */
  getCombined(name: string): string | undefined {
    const all = this.getAll(name);
    return all.length ? all.join(", ") : undefined;
  }

  keys(): IterableIterator<string> {
    return this.map.keys();
  }

  entries(): Array<[string, HeaderValue]> {
    const out: Array<[string, HeaderValue]> = [];
    for (const [key, value] of this.map) {
      out.push([this.casing.get(key) ?? key, value]);
    }
    return out;
  }

  /** Flatten to a plain object (first-value-wins) for convenient inspection. */
  toObject(): Record<string, string> {
    const obj: Record<string, string> = {};
    for (const [key, value] of this.map) {
      obj[key] = Array.isArray(value) ? value.join(", ") : value;
    }
    return obj;
  }

  /** Serialize to wire format: each "Name: value\r\n" line, expanding arrays. */
  serialize(): string {
    let out = "";
    for (const [key, value] of this.map) {
      const name = this.casing.get(key) ?? key;
      if (Array.isArray(value)) {
        for (const v of value) out += `${name}: ${v}\r\n`;
      } else {
        out += `${name}: ${value}\r\n`;
      }
    }
    return out;
  }

  get size(): number {
    return this.map.size;
  }
}
