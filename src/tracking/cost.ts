import type { TokenUsage, CostBreakdown } from '../types.js';
import type { ModelEntry } from '../catalog.js';

/**
 * Convert measured token usage into a USD cost using the model's catalog
 * entry. Returns both the actual cost AND the baseline (what it would have
 * been without prompt caching) so the savings are auditable.
 *
 * The math, in plain English:
 *   total = (cached_in_tokens * cached_rate)
 *         + (cache_write_tokens * write_rate)
 *         + (non_cached_in_tokens * base_input_rate)
 *         + (output_tokens * output_rate)
 *
 * The cache-write surcharge is a sunk cost on the first call but pays itself
 * back over subsequent cached reads. We surface it so dashboards can see
 * when cache writes are NOT amortizing (1-shot prompts where caching costs
 * more than it saves).
 */
export function computeCost(usage: TokenUsage, model: ModelEntry): CostBreakdown {
  const { pricing } = model;
  const cachedIn = usage.cachedInputTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const nonCachedIn = Math.max(0, usage.inputTokens - cachedIn - cacheWrite);

  const cachedRate = pricing.cachedInputPerMtok ?? pricing.inputPerMtok;
  const writeRate = pricing.cacheWritePerMtok ?? pricing.inputPerMtok;

  const cachedCost = (cachedIn / 1_000_000) * cachedRate;
  const cacheWriteCost = (cacheWrite / 1_000_000) * writeRate;
  const nonCachedCost = (nonCachedIn / 1_000_000) * pricing.inputPerMtok;
  const outputCost = (usage.outputTokens / 1_000_000) * pricing.outputPerMtok;

  const totalUsd = round6(cachedCost + cacheWriteCost + nonCachedCost + outputCost);

  // Baseline: what it would have cost without any caching. The cache write
  // surcharge does NOT exist in the baseline (no cache, no write).
  const baselineInputCost = ((usage.inputTokens - cacheWrite) / 1_000_000) * pricing.inputPerMtok;
  const baselineUsd = round6(baselineInputCost + outputCost);

  return {
    totalUsd,
    baselineUsd,
    savedUsd: round6(Math.max(0, baselineUsd - totalUsd)),
  };
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}
