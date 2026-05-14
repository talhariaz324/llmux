import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { InMemoryResponseCache } from '../src/caching/response-cache.js';
import type { CompletionResponse } from '../src/types.js';

function fakeResponse(text: string): CompletionResponse {
  return {
    text,
    model: 'm',
    providerId: 'openai',
    usage: { inputTokens: 0, outputTokens: 0 },
    cost: { totalUsd: 0, baselineUsd: 0, savedUsd: 0 },
    trace: {
      attemptedModels: ['m'],
      selectedModel: 'm',
      selectedReason: 'task-routing',
      promptCache: { hit: false, tokens: 0 },
      responseCache: { hit: false },
      latencyMs: 0,
      startedAt: new Date().toISOString(),
    },
  };
}

describe('InMemoryResponseCache', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('returns the stored response when not expired', async () => {
    const c = new InMemoryResponseCache(60);
    await c.set('k', fakeResponse('a'));
    const got = await c.get('k');
    expect(got?.text).toBe('a');
  });

  it('returns null after the entry-specific TTL passes', async () => {
    const c = new InMemoryResponseCache(60);
    await c.set('k', fakeResponse('a'), 5);
    vi.advanceTimersByTime(5_001);
    expect(await c.get('k')).toBeNull();
  });

  it('returns null for unknown keys', async () => {
    const c = new InMemoryResponseCache();
    expect(await c.get('missing')).toBeNull();
  });
});
