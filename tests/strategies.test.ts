import { describe, it, expect } from 'vitest';
import {
  CostFirstStrategy,
  LatencyFirstStrategy,
  FallbackChainStrategy,
} from '../src/routing/strategies.js';

const allProviders = new Set(['anthropic', 'openai', 'together']);

describe('CostFirstStrategy', () => {
  it('orders simple-task candidates cheapest first', () => {
    const result = new CostFirstStrategy().select('simple', allProviders);
    // gpt-4o-mini ($0.15/$0.60) is cheaper than llama-70b ($0.88/$0.88)
    // is cheaper than claude-haiku-4-5 ($1.00/$5.00). Assert the head order.
    expect(result[0].id).toBe('gpt-4o-mini');
    expect(result[1].id).toBe('llama-3-3-70b');
    expect(result[2].id).toBe('claude-haiku-4-5');
  });

  it('filters by suitableFor — Opus never appears for simple tasks', () => {
    const result = new CostFirstStrategy().select('simple', allProviders);
    expect(result.some((m) => m.id === 'claude-opus-4-7')).toBe(false);
  });

  it('drops models whose provider is not available', () => {
    const result = new CostFirstStrategy().select('standard', new Set(['anthropic']));
    expect(result.every((m) => m.providerId === 'anthropic')).toBe(true);
  });
});

describe('LatencyFirstStrategy', () => {
  it('orders by approxLatencyMs ascending', () => {
    const result = new LatencyFirstStrategy().select('standard', allProviders);
    for (let i = 1; i < result.length; i += 1) {
      expect(result[i].approxLatencyMs).toBeGreaterThanOrEqual(result[i - 1].approxLatencyMs);
    }
  });
});

describe('FallbackChainStrategy', () => {
  it('uses the explicit chain when one matches the task class', () => {
    const strat = new FallbackChainStrategy({
      complex: ['claude-opus-4-7', 'claude-sonnet-4-6'],
    });
    const result = strat.select('complex', allProviders);
    expect(result[0].id).toBe('claude-opus-4-7');
    expect(result[1].id).toBe('claude-sonnet-4-6');
  });

  it('appends a cost-first tail so misconfigured chains never strand the router', () => {
    const strat = new FallbackChainStrategy({
      standard: ['claude-sonnet-4-6'], // intentionally short chain
    });
    const result = strat.select('standard', allProviders);
    expect(result[0].id).toBe('claude-sonnet-4-6');
    // Plus the rest, in cost-first order.
    expect(result.length).toBeGreaterThan(1);
  });

  it('skips chain entries whose provider is unavailable', () => {
    const strat = new FallbackChainStrategy({
      simple: ['gpt-4o-mini', 'claude-haiku-4-5'],
    });
    const result = strat.select('simple', new Set(['anthropic']));
    expect(result.find((m) => m.id === 'gpt-4o-mini')).toBeUndefined();
    expect(result[0].id).toBe('claude-haiku-4-5');
  });
});
