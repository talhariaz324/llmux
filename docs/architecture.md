# Architecture

Notes on the internal shape of `multi-model-router`. The README's "Why each design choice" table is the short form; this is the long form for reviewers who open the box.

## Module map

```
src/
├── catalog.ts          ← model registry; one source of truth for prices + task fit
├── types.ts            ← provider-agnostic request/response/trace types
├── providers/
│   ├── base.ts         ← Provider interface + isRetryable() classifier
│   ├── anthropic.ts    ← real SDK; cache_control; cache-token extraction
│   ├── openai.ts       ← real SDK; serves OpenAI-compatible too
│   └── together.ts     ← 5-line subclass of OpenAIProvider
├── routing/
│   ├── strategies.ts   ← CostFirst, LatencyFirst, FallbackChain
│   └── router.ts       ← Router class; the pipeline
├── caching/
│   └── response-cache.ts ← caller-keyed TTL cache (in-memory; interface allows Redis)
├── tracking/
│   ├── cost.ts         ← measured tokens → USD (cache-aware)
│   ├── usage.ts        ← in-memory aggregator + sink interface
│   └── jsonl-sink.ts   ← NDJSON durable history (jq-friendly)
├── evals/
│   ├── harness.ts      ← runEval(); EvalReport
│   ├── judges.ts       ← substringJudge + llmJudge (zod-validated)
│   └── runner.ts       ← CLI runner for an eval suite
├── cli/
│   └── index.ts        ← `router run` + `router models`
└── index.ts            ← public library surface
```

Two rules the layout enforces:

1. **The router never imports a provider directly.** It only knows the `Provider` interface from `providers/base.ts`. Adding a new provider is a single file under `providers/` plus one entry in `catalog.ts`; no router changes required.
2. **`catalog.ts` is the only place pricing lives.** Providers do not hard-code rates. A vendor price change is one PR to one file; tests in `tests/cost.test.ts` lock in the math against catalog values.

## Request pipeline

```
Caller
  │  CompletionRequest
  ▼
Router.complete()
  ├─ 1. ResponseCache.get(cacheKey)        ── hit? return early with trace.responseCache.hit = true
  ├─ 2. plan(request)                       ── caller-override OR strategy.select(task, providers)
  ├─ 3. for each candidate in plan.candidates (cap at maxFallbacks):
  │       a. Provider.complete(...)
  │       b. catch ProviderError → isRetryable? continue : throw
  │       c. on success:
  │            computeCost(usage, catalogEntry)
  │            build RequestTrace
  │            UsageTracker.record(response)
  │            ResponseCache.set(cacheKey, response)  (if cacheKey supplied)
  │            return response
  └─ 4. exhausted → enrichError(lastErr, attempted) → throw
```

Every step has exactly one job. The fallback loop is bounded by `maxFallbacks` (default 3) so a transient outage across the catalog cannot burn through every model before surfacing the error.

## Streaming pipeline

`Router.stream()` is the same pipeline minus the response cache. Replaying a cached response as if it were live is a debugging trap — callers who want streamed cached responses can build it on top of `complete()`.

## Why these boundaries

| Boundary | Reason |
|---|---|
| `Provider` interface | Provider differences (Anthropic system-field, OpenAI prefix caching) live inside their implementation. The router stays clean. |
| `RoutingStrategy` interface | Routing logic is a pure function from `(task, available)` to an ordered list. Trivially unit-testable and swappable at runtime. |
| `ResponseCache` interface | Caller decides storage shape — in-memory for tests, Redis for production, an LRU for memory-bound workloads. |
| `UsageSink` interface | Application owns durable telemetry shape — JSONL, Postgres, OTLP, Datadog. The library provides the in-memory aggregator and one JSONL sink as a starting point. |

## What's NOT in the architecture (and where it would go if it were)

- **Tool use / function calling**: would be a wrapper layer over `complete()` that translates a shared schema into provider-specific tool definitions. New module under `src/tools/`.
- **A backpressure / queue layer**: belongs in the caller or in a gateway in front of the router. The router is synchronous on purpose.
- **A distributed cache**: implement `ResponseCache` against Redis or Memcached, swap it in via `RouterOptions.responseCache`. No router changes needed.
- **A web UI**: separate project; consumes JSONL output via Grafana / a small dashboard.
