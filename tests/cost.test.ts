import { describe, it, expect } from 'vitest';
import { computeCost } from '../src/tracking/cost.js';
import { lookupModel } from '../src/catalog.js';

describe('computeCost', () => {
  it('charges base rate for fully uncached usage', () => {
    const model = lookupModel('claude-sonnet-4-6')!;
    const cost = computeCost({ inputTokens: 1_000_000, outputTokens: 500_000 }, model);
    // 1M in × $3 + 500k out × $15 = $3 + $7.50 = $10.50
    expect(cost.totalUsd).toBeCloseTo(10.5, 6);
    expect(cost.baselineUsd).toBeCloseTo(10.5, 6);
    expect(cost.savedUsd).toBe(0);
  });

  it('discounts cached input at the catalog cached-rate and reports savings', () => {
    const model = lookupModel('claude-sonnet-4-6')!;
    const cost = computeCost(
      {
        inputTokens: 1_000_000,
        outputTokens: 0,
        cachedInputTokens: 1_000_000,
      },
      model,
    );
    // 1M cached × $0.30 = $0.30 actual, $3.00 baseline → $2.70 saved
    expect(cost.totalUsd).toBeCloseTo(0.3, 6);
    expect(cost.baselineUsd).toBeCloseTo(3.0, 6);
    expect(cost.savedUsd).toBeCloseTo(2.7, 6);
  });

  it('charges the cache-write premium on the first write', () => {
    const model = lookupModel('claude-sonnet-4-6')!;
    const cost = computeCost(
      {
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheWriteTokens: 1_000_000,
      },
      model,
    );
    // First-call cache write: 1M × $3.75 (25% premium) = $3.75
    expect(cost.totalUsd).toBeCloseTo(3.75, 6);
    // Baseline (no write surcharge in baseline accounting): inputTokens - writeTokens = 0
    // baseline only counts the non-write portion as base-rate, so $0 here.
    expect(cost.baselineUsd).toBe(0);
  });

  it('falls back to input rate when cached-rate is undefined (e.g. Together)', () => {
    const model = lookupModel('llama-3-3-70b')!;
    expect(model.pricing.cachedInputPerMtok).toBeUndefined();
    const cost = computeCost(
      { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 1_000_000 },
      model,
    );
    // No cache discount available — charges base.
    expect(cost.totalUsd).toBeCloseTo(0.88, 6);
  });
});
