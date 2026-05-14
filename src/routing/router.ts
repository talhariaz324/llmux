import { lookupModel, type ModelEntry, type TaskClass } from '../catalog.js';
import { type Provider, isRetryable, ProviderError } from '../providers/base.js';
import type {
  CompletionRequest,
  CompletionResponse,
  RequestTrace,
  SelectionReason,
  StreamEvent,
} from '../types.js';
import { CostFirstStrategy, type RoutingStrategy } from './strategies.js';
import { InMemoryResponseCache, type ResponseCache } from '../caching/response-cache.js';
import { UsageTracker } from '../tracking/usage.js';
import { computeCost } from '../tracking/cost.js';

export interface RouterOptions {
  providers: Provider[];
  /** Defaults to CostFirstStrategy. */
  strategy?: RoutingStrategy;
  /** Defaults to a fresh in-memory cache. Pass a no-op to disable. */
  responseCache?: ResponseCache;
  /** Defaults to a fresh UsageTracker. */
  usage?: UsageTracker;
  /**
   * Default task class for requests that don't specify one. 'standard' is
   * the sensible middle ground; raise to 'complex' if your workload is
   * mostly long-form or reasoning-heavy.
   */
  defaultTask?: TaskClass;
  /**
   * Hard cap on fallback attempts per request. Exists so a transient failure
   * across every model doesn't burn through the entire catalog before
   * surfacing the error. Defaults to 3.
   */
  maxFallbacks?: number;
}

/**
 * The router. Caller-facing surface: complete() and stream(). Everything
 * else is wired internally so a consumer can swap one Router for another
 * without changing the call sites.
 *
 * Routing pipeline (per request):
 *   1. Check the response cache (if a cacheKey was supplied).
 *   2. If `request.model` is set, use that exact model — no fallback.
 *   3. Otherwise: ask the strategy for an ordered list of candidate models,
 *      walk it, trying each one until one succeeds OR the fallback budget
 *      is exhausted.
 *   4. Record usage, populate the trace, optionally write to the response
 *      cache.
 *
 * Pipeline steps are written so each one has one job — a future migration
 * to a config-driven middleware stack is a refactor of this file alone.
 */
export class Router {
  private readonly providers: Map<string, Provider>;
  private readonly strategy: RoutingStrategy;
  private readonly responseCache: ResponseCache;
  readonly usage: UsageTracker;
  private readonly defaultTask: TaskClass;
  private readonly maxFallbacks: number;

  constructor(opts: RouterOptions) {
    if (opts.providers.length === 0) {
      throw new Error('Router requires at least one provider');
    }
    this.providers = new Map(opts.providers.map((p) => [p.id, p]));
    this.strategy = opts.strategy ?? new CostFirstStrategy();
    this.responseCache = opts.responseCache ?? new InMemoryResponseCache();
    this.usage = opts.usage ?? new UsageTracker();
    this.defaultTask = opts.defaultTask ?? 'standard';
    this.maxFallbacks = opts.maxFallbacks ?? 3;
  }

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    const startedAt = new Date().toISOString();
    const t0 = Date.now();

    if (request.cacheKey) {
      const cached = await this.responseCache.get(request.cacheKey);
      if (cached) {
        return {
          ...cached,
          trace: {
            ...cached.trace,
            responseCache: { hit: true, key: request.cacheKey },
            selectedReason: 'response-cache',
            latencyMs: Date.now() - t0,
            startedAt,
          },
        };
      }
    }

    const plan = this.plan(request);
    if (plan.candidates.length === 0) {
      throw new Error(
        `no available model satisfies task=${request.task ?? this.defaultTask}; check provider configuration`,
      );
    }

    const attempted: string[] = [];
    let lastErr: unknown;

    for (let i = 0; i < plan.candidates.length && i <= this.maxFallbacks; i += 1) {
      const model = plan.candidates[i];
      attempted.push(model.id);
      const provider = this.providers.get(model.providerId);
      if (!provider) {
        // Catalog and providers disagree — fail loudly during dev, fall back
        // in production. We do the latter since wedging the whole request on
        // a config mistake is worse than degrading to a different model.
        lastErr = new Error(`no registered provider for ${model.providerId}`);
        continue;
      }

      try {
        const result = await provider.complete({
          model: model.providerModel,
          messages: request.messages,
          maxTokens: request.maxTokens,
          temperature: request.temperature,
          stop: request.stop,
        });

        const cost = computeCost(result.usage, model);
        const trace: RequestTrace = {
          attemptedModels: attempted,
          selectedModel: model.id,
          selectedReason: i === 0 ? plan.reason : 'fallback',
          promptCache: {
            hit: (result.usage.cachedInputTokens ?? 0) > 0,
            tokens: result.usage.cachedInputTokens ?? 0,
          },
          responseCache: { hit: false, key: request.cacheKey },
          latencyMs: Date.now() - t0,
          startedAt,
        };

        const response: CompletionResponse = {
          text: result.text,
          model: model.id,
          providerId: model.providerId,
          usage: result.usage,
          cost,
          trace,
          raw: result.raw,
        };

        this.usage.record(response);
        if (request.cacheKey) {
          await this.responseCache.set(request.cacheKey, response);
        }
        return response;
      } catch (err) {
        lastErr = err;
        if (!isRetryable(err)) break;
      }
    }

    throw enrichError(lastErr, attempted);
  }

  async *stream(request: CompletionRequest): AsyncIterable<StreamEvent> {
    // Stream skips the response cache by design — replaying a cached
    // response as if it were live is a debugging trap. Callers that want
    // streamed cached responses can build it on top using complete().
    const plan = this.plan(request);
    if (plan.candidates.length === 0) {
      yield {
        type: 'error',
        error: new Error(`no available model satisfies task=${request.task ?? this.defaultTask}`),
      };
      return;
    }

    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const attempted: string[] = [];

    for (let i = 0; i < plan.candidates.length && i <= this.maxFallbacks; i += 1) {
      const model = plan.candidates[i];
      attempted.push(model.id);
      const provider = this.providers.get(model.providerId);
      if (!provider) continue;

      try {
        yield { type: 'start', model: model.id, providerId: model.providerId };

        let finalResult;
        for await (const chunk of provider.stream({
          model: model.providerModel,
          messages: request.messages,
          maxTokens: request.maxTokens,
          temperature: request.temperature,
          stop: request.stop,
        })) {
          if (chunk.type === 'token') {
            yield { type: 'token', delta: chunk.delta };
          } else {
            finalResult = chunk.result;
          }
        }
        if (!finalResult) throw new Error('stream ended without final result');

        const cost = computeCost(finalResult.usage, model);
        const trace: RequestTrace = {
          attemptedModels: attempted,
          selectedModel: model.id,
          selectedReason: i === 0 ? plan.reason : 'fallback',
          promptCache: {
            hit: (finalResult.usage.cachedInputTokens ?? 0) > 0,
            tokens: finalResult.usage.cachedInputTokens ?? 0,
          },
          responseCache: { hit: false },
          latencyMs: Date.now() - t0,
          startedAt,
        };

        const response: CompletionResponse = {
          text: finalResult.text,
          model: model.id,
          providerId: model.providerId,
          usage: finalResult.usage,
          cost,
          trace,
        };
        this.usage.record(response);
        yield { type: 'end', response };
        return;
      } catch (err) {
        if (!isRetryable(err)) {
          yield { type: 'error', error: err instanceof Error ? err : new Error(String(err)) };
          return;
        }
        // try next candidate
      }
    }

    yield { type: 'error', error: new Error('all candidate models failed; no usable result') };
  }

  /**
   * Resolve a request into an ordered list of catalog entries to try. Split
   * out so unit tests can assert routing decisions without spinning up a
   * mock provider.
   */
  plan(request: CompletionRequest): { candidates: ModelEntry[]; reason: SelectionReason } {
    if (request.model) {
      const m = lookupModel(request.model);
      if (!m) throw new Error(`model "${request.model}" not in catalog`);
      return { candidates: [m], reason: 'caller-override' };
    }
    const task = request.task ?? this.defaultTask;
    const candidates = this.strategy.select(task, new Set(this.providers.keys()));
    return { candidates, reason: 'task-routing' };
  }
}

function enrichError(lastErr: unknown, attempted: string[]): Error {
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  const err = new Error(`router exhausted candidates [${attempted.join(', ')}]: ${msg}`);
  if (lastErr instanceof ProviderError) {
    // Preserve the original status so callers can branch on it.
    (err as Error & { providerStatus?: number }).providerStatus = lastErr.status;
  }
  return err;
}
