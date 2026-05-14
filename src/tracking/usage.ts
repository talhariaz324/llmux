import type { CompletionResponse } from '../types.js';

/**
 * In-memory aggregator for router-wide cost and cache-hit telemetry.
 *
 * Why not Prometheus directly: dashboards live one layer up from the
 * library. Embedding a metrics client would force every consumer to pick a
 * backend. We expose plain numbers; callers can scrape `summary()` into
 * whatever observability stack they run.
 *
 * Why not a database: deliberately small. The router is a library; durable
 * usage tracking is the application's responsibility. A separate
 * `JsonlSink` (below) is provided for applications that want a quick durable
 * record without bringing in Postgres.
 */
export class UsageTracker {
  private totalRequests = 0;
  private totalUsd = 0;
  private totalBaselineUsd = 0;
  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private totalCachedInputTokens = 0;
  private perModel = new Map<string, ModelStats>();
  private fallbackCount = 0;
  private responseCacheHits = 0;
  private sinks: UsageSink[] = [];

  addSink(sink: UsageSink): void {
    this.sinks.push(sink);
  }

  record(response: CompletionResponse): void {
    this.totalRequests += 1;
    this.totalUsd += response.cost.totalUsd;
    this.totalBaselineUsd += response.cost.baselineUsd;
    this.totalInputTokens += response.usage.inputTokens;
    this.totalOutputTokens += response.usage.outputTokens;
    this.totalCachedInputTokens += response.usage.cachedInputTokens ?? 0;

    if (response.trace.attemptedModels.length > 1) {
      this.fallbackCount += 1;
    }
    if (response.trace.responseCache.hit) {
      this.responseCacheHits += 1;
    }

    const stats = this.perModel.get(response.model) ?? emptyModelStats(response.model);
    stats.requests += 1;
    stats.usd += response.cost.totalUsd;
    stats.inputTokens += response.usage.inputTokens;
    stats.outputTokens += response.usage.outputTokens;
    stats.cachedInputTokens += response.usage.cachedInputTokens ?? 0;
    this.perModel.set(response.model, stats);

    for (const sink of this.sinks) {
      try {
        sink.write(response);
      } catch (err) {
        // Sinks are best-effort. A misbehaving sink must not break the
        // request path — surface to stderr and continue.
        // eslint-disable-next-line no-console
        console.error('[multi-model-router] usage sink error:', err);
      }
    }
  }

  summary(): UsageSummary {
    return {
      totalRequests: this.totalRequests,
      totalUsd: round6(this.totalUsd),
      totalBaselineUsd: round6(this.totalBaselineUsd),
      totalSavedUsd: round6(Math.max(0, this.totalBaselineUsd - this.totalUsd)),
      totalInputTokens: this.totalInputTokens,
      totalOutputTokens: this.totalOutputTokens,
      promptCacheHitRate: this.totalInputTokens
        ? this.totalCachedInputTokens / this.totalInputTokens
        : 0,
      fallbackRate: this.totalRequests ? this.fallbackCount / this.totalRequests : 0,
      responseCacheHitRate: this.totalRequests ? this.responseCacheHits / this.totalRequests : 0,
      perModel: Array.from(this.perModel.values()).map((s) => ({
        ...s,
        usd: round6(s.usd),
        cacheHitRate: s.inputTokens ? s.cachedInputTokens / s.inputTokens : 0,
      })),
    };
  }

  reset(): void {
    this.totalRequests = 0;
    this.totalUsd = 0;
    this.totalBaselineUsd = 0;
    this.totalInputTokens = 0;
    this.totalOutputTokens = 0;
    this.totalCachedInputTokens = 0;
    this.fallbackCount = 0;
    this.responseCacheHits = 0;
    this.perModel.clear();
  }
}

export interface UsageSink {
  write(response: CompletionResponse): void;
}

interface ModelStats {
  model: string;
  requests: number;
  usd: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

function emptyModelStats(model: string): ModelStats {
  return {
    model,
    requests: 0,
    usd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
  };
}

export interface UsageSummary {
  totalRequests: number;
  totalUsd: number;
  totalBaselineUsd: number;
  totalSavedUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  /** Fraction of input tokens served from the provider's prompt cache. */
  promptCacheHitRate: number;
  /** Fraction of requests that needed at least one fallback attempt. */
  fallbackRate: number;
  /** Fraction of requests served entirely from the router's response cache. */
  responseCacheHitRate: number;
  perModel: Array<ModelStats & { cacheHitRate: number }>;
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}
