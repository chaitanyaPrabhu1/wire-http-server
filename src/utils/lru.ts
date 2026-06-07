/**
 * A small LRU cache with optional per-entry TTL, backed by a Map. JavaScript
 * Maps preserve insertion order, so the oldest key is always `keys().next()`.
 * Touching an entry re-inserts it to move it to the most-recently-used end.
 */

interface Entry<V> {
  value: V;
  expires: number; // epoch ms, or Infinity for no expiry
}

export class LRUCache<K, V> {
  private map = new Map<K, Entry<V>>();
  private readonly max: number;
  private readonly ttl: number; // ms, 0 = no TTL

  hits = 0;
  misses = 0;

  constructor(options: { max?: number; ttl?: number } = {}) {
    this.max = Math.max(1, options.max ?? 1000);
    this.ttl = options.ttl ?? 0;
  }

  get size(): number {
    return this.map.size;
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    if (entry.expires <= Date.now()) {
      this.map.delete(key);
      this.misses++;
      return undefined;
    }
    // Move to MRU position.
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits++;
    return entry.value;
  }

  has(key: K): boolean {
    const entry = this.map.get(key);
    if (!entry) return false;
    if (entry.expires <= Date.now()) {
      this.map.delete(key);
      return false;
    }
    return true;
  }

  set(key: K, value: V, ttlMs?: number): void {
    if (this.map.has(key)) this.map.delete(key);
    const ttl = ttlMs ?? this.ttl;
    this.map.set(key, {
      value,
      expires: ttl > 0 ? Date.now() + ttl : Infinity,
    });
    this.evict();
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  private evict(): void {
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  stats() {
    const total = this.hits + this.misses;
    return {
      size: this.map.size,
      max: this.max,
      hits: this.hits,
      misses: this.misses,
      hitRate: total === 0 ? 0 : this.hits / total,
    };
  }
}
