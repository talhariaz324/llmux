import type { CompletionResponse } from '../types.js';

/**
 * In-memory response cache keyed by an explicit cacheKey supplied by the
 * caller. Two design choices worth defending:
 *
 * 1. Caller-supplied keys, not content-hash. Two semantically identical
 *    prompts can demand different freshness — caching by content hash is
 *    a silent correctness footgun for stateful flows. Letting the caller
 *    name the cache makes the contract explicit.
 *
 * 2. TTL per entry, not global. Some answers stay good for hours
 *    ("translate 'hello' to French") and some go stale in seconds
 *    ("current price of AAPL"). A single TTL forces the worst case.
 *
 * Out of scope for this in-memory version: cross-process sharing (use Redis
 * for that), invalidation on upstream events (use a pub/sub bridge), and
 * eviction by memory pressure (use an LRU container). Each one is a small
 * change behind the `ResponseCache` interface.
 */
export interface ResponseCache {
  get(key: string): Promise<CompletionResponse | null>;
  set(key: string, response: CompletionResponse, ttlSeconds?: number): Promise<void>;
}

export class InMemoryResponseCache implements ResponseCache {
  private store = new Map<string, { response: CompletionResponse; expiresAt: number }>();
  constructor(private readonly defaultTtlSeconds = 300) {}

  async get(key: string): Promise<CompletionResponse | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    return entry.response;
  }

  async set(key: string, response: CompletionResponse, ttlSeconds?: number): Promise<void> {
    const ttl = (ttlSeconds ?? this.defaultTtlSeconds) * 1000;
    this.store.set(key, { response, expiresAt: Date.now() + ttl });
  }

  size(): number {
    return this.store.size;
  }
}
