import { describe, it, expect } from 'vitest';
import { Router } from '../src/routing/router.js';
import { ProviderError, type Provider, type StreamChunk } from '../src/providers/base.js';
import { CostFirstStrategy } from '../src/routing/strategies.js';

/**
 * MockProvider lets us assert routing/fallback behavior without network.
 * Each instance is constructed with a script of responses keyed by
 * providerModel — call N+1 throws if the script ran out, so tests fail
 * loudly if the router calls more than expected.
 */
class MockProvider implements Provider {
  readonly id: 'anthropic' | 'openai' | 'together';
  calls: Array<{ model: string; messages: unknown }> = [];
  constructor(
    id: 'anthropic' | 'openai' | 'together',
    private readonly script: Map<string, Array<() => unknown>>,
  ) {
    this.id = id;
  }

  async complete(input: { model: string; messages: unknown }) {
    this.calls.push(input);
    const next = this.script.get(input.model)?.shift();
    if (!next) throw new Error(`MockProvider(${this.id}) ran out of responses for ${input.model}`);
    const result = next();
    if (result instanceof Error) throw result;
    return result as Awaited<ReturnType<Provider['complete']>>;
  }

  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<StreamChunk> {
    throw new Error('not used in these tests');
  }
}

function makeOkScript(text = 'ok'): () => unknown {
  return () => ({
    text,
    usage: { inputTokens: 10, outputTokens: 5 },
    finishReason: 'stop',
    raw: {},
  });
}

describe('Router.complete', () => {
  it('routes to the cheapest model in the catalog by default', async () => {
    const anth = new MockProvider(
      'anthropic',
      new Map([['claude-haiku-4-5-20251001', [makeOkScript('hi')]]]),
    );
    const oai = new MockProvider('openai', new Map([['gpt-4o-mini', [makeOkScript('hi')]]]));
    const router = new Router({ providers: [anth, oai], strategy: new CostFirstStrategy() });

    const res = await router.complete({
      task: 'simple',
      messages: [{ role: 'user', content: 'hi' }],
    });

    // gpt-4o-mini is the cheapest 'simple' candidate.
    expect(res.model).toBe('gpt-4o-mini');
    expect(oai.calls).toHaveLength(1);
    expect(anth.calls).toHaveLength(0);
  });

  it('falls back to the next candidate when the first returns a retryable error', async () => {
    const anth = new MockProvider(
      'anthropic',
      new Map([
        // First candidate fails with 503; router should retry with the next.
        [
          'claude-haiku-4-5-20251001',
          [() => new ProviderError('anthropic', 'claude-haiku-4-5-20251001', 503, 'unavailable')],
        ],
      ]),
    );
    const oai = new MockProvider('openai', new Map([['gpt-4o-mini', [makeOkScript('recovered')]]]));

    // Force Haiku-first by using FallbackChainStrategy.
    const { FallbackChainStrategy } = await import('../src/routing/strategies.js');
    const router = new Router({
      providers: [anth, oai],
      strategy: new FallbackChainStrategy({ simple: ['claude-haiku-4-5', 'gpt-4o-mini'] }),
    });

    const res = await router.complete({
      task: 'simple',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(res.text).toBe('recovered');
    expect(res.trace.attemptedModels).toEqual(['claude-haiku-4-5', 'gpt-4o-mini']);
    expect(res.trace.selectedReason).toBe('fallback');
  });

  it('does NOT fall back on a non-retryable 400', async () => {
    const oai = new MockProvider(
      'openai',
      new Map([
        ['gpt-4o-mini', [() => new ProviderError('openai', 'gpt-4o-mini', 400, 'bad request')]],
      ]),
    );
    const router = new Router({
      providers: [oai],
      strategy: new CostFirstStrategy(),
    });
    await expect(
      router.complete({ task: 'simple', messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toThrow(/bad request/);
  });

  it('honors caller-supplied model override and skips routing', async () => {
    const anth = new MockProvider(
      'anthropic',
      new Map([['claude-sonnet-4-6', [makeOkScript('forced')]]]),
    );
    const router = new Router({ providers: [anth], strategy: new CostFirstStrategy() });

    const res = await router.complete({
      model: 'claude-sonnet-4-6',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(res.model).toBe('claude-sonnet-4-6');
    expect(res.trace.selectedReason).toBe('caller-override');
  });

  it('serves a response from the response cache when cacheKey hits', async () => {
    const oai = new MockProvider(
      'openai',
      new Map([['gpt-4o-mini', [makeOkScript('first'), makeOkScript('second')]]]),
    );
    const router = new Router({ providers: [oai], strategy: new CostFirstStrategy() });

    const first = await router.complete({
      task: 'simple',
      cacheKey: 'k1',
      messages: [{ role: 'user', content: 'hi' }],
    });
    const second = await router.complete({
      task: 'simple',
      cacheKey: 'k1',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(first.text).toBe('first');
    expect(second.text).toBe('first');
    expect(second.trace.responseCache.hit).toBe(true);
    expect(second.trace.selectedReason).toBe('response-cache');
    // Provider was called exactly once even though we made two requests.
    expect(oai.calls).toHaveLength(1);
  });

  it('records usage into the tracker on every successful request', async () => {
    const oai = new MockProvider(
      'openai',
      new Map([['gpt-4o-mini', [makeOkScript('one'), makeOkScript('two')]]]),
    );
    const router = new Router({ providers: [oai], strategy: new CostFirstStrategy() });
    await router.complete({ task: 'simple', messages: [{ role: 'user', content: 'a' }] });
    await router.complete({ task: 'simple', messages: [{ role: 'user', content: 'b' }] });

    const sum = router.usage.summary();
    expect(sum.totalRequests).toBe(2);
    expect(sum.totalUsd).toBeGreaterThan(0);
    expect(sum.perModel.find((m) => m.model === 'gpt-4o-mini')?.requests).toBe(2);
  });
});
