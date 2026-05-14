import { MODEL_CATALOG, type ModelEntry, type TaskClass } from '../catalog.js';

/**
 * A strategy picks an ORDERED list of candidate models for a given request.
 * The router calls them in order, falling back to the next on retryable
 * failure. Strategies are pure: same input → same output. That makes them
 * trivial to unit-test and to swap at runtime.
 */
export interface RoutingStrategy {
  readonly name: string;
  select(task: TaskClass, availableProviderIds: Set<string>): ModelEntry[];
}

/**
 * Cheapest-first. Estimates cost for a representative 1k-in / 500-out
 * request and sorts ascending. A premium model still appears later in the
 * list so that catastrophic failures on the cheap ones fall back to
 * something that can handle the task.
 */
export class CostFirstStrategy implements RoutingStrategy {
  readonly name = 'cost-first';
  constructor(
    private readonly representativeInputTokens = 1000,
    private readonly representativeOutputTokens = 500,
  ) {}

  select(task: TaskClass, available: Set<string>): ModelEntry[] {
    return candidates(task, available).sort(
      (a, b) =>
        estimateCost(a, this.representativeInputTokens, this.representativeOutputTokens) -
        estimateCost(b, this.representativeInputTokens, this.representativeOutputTokens),
    );
  }
}

/**
 * Fastest-first by published p50 latency. Useful for interactive UIs where
 * 200ms matters and the per-token cost difference is rounding error.
 */
export class LatencyFirstStrategy implements RoutingStrategy {
  readonly name = 'latency-first';
  select(task: TaskClass, available: Set<string>): ModelEntry[] {
    return candidates(task, available).sort((a, b) => a.approxLatencyMs - b.approxLatencyMs);
  }
}

/**
 * Explicit, manually-curated fallback chain. Use when you have an opinion
 * about which models you trust and want a deterministic, documented order.
 * Falls back to cost-first ordering for any task class not covered by the
 * explicit chain so the router never returns an empty list.
 */
export class FallbackChainStrategy implements RoutingStrategy {
  readonly name = 'fallback-chain';
  private fallback: CostFirstStrategy;
  constructor(private readonly chain: Partial<Record<TaskClass, string[]>>) {
    this.fallback = new CostFirstStrategy();
  }

  select(task: TaskClass, available: Set<string>): ModelEntry[] {
    const ids = this.chain[task];
    if (!ids || ids.length === 0) return this.fallback.select(task, available);

    const explicit = ids
      .map((id) => MODEL_CATALOG.find((m) => m.id === id))
      .filter((m): m is ModelEntry => Boolean(m) && available.has(m!.providerId))
      .filter((m) => m.suitableFor.includes(task));

    // Append cost-first ordering as a tail so a misconfigured chain doesn't
    // strand the router with zero candidates.
    const tail = this.fallback
      .select(task, available)
      .filter((m) => !explicit.some((e) => e.id === m.id));
    return [...explicit, ...tail];
  }
}

function candidates(task: TaskClass, available: Set<string>): ModelEntry[] {
  return MODEL_CATALOG.filter((m) => m.suitableFor.includes(task) && available.has(m.providerId));
}

function estimateCost(model: ModelEntry, inputTokens: number, outputTokens: number): number {
  const { pricing } = model;
  return (
    (inputTokens / 1_000_000) * pricing.inputPerMtok +
    (outputTokens / 1_000_000) * pricing.outputPerMtok
  );
}
