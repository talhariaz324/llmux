# Routing strategies

Three strategies ship; writing your own is one class implementing one method.

## The interface

```ts
interface RoutingStrategy {
  readonly name: string;
  // Returns an ORDERED list of candidates. The router walks this list and
  // falls forward to the next entry on retryable errors.
  select(task: TaskClass, availableProviderIds: Set<string>): ModelEntry[];
}
```

Strategies are pure functions: same inputs → same outputs. That makes them trivial to unit-test (see `tests/strategies.test.ts`) and lets you swap one at runtime without touching the router.

## CostFirstStrategy (default)

Estimates the cost of a representative 1k-input / 500-output call against every catalog entry whose `suitableFor` includes the requested task, then sorts ascending.

Use when:
- You have high-volume, mixed-difficulty traffic.
- Cost is the dominant constraint.
- Quality concerns are addressed by the task class system (mark complex calls `task: 'complex'`).

Notes:
- The representative call size is configurable via the constructor; bump output tokens up if your workload is generative-heavy.
- A premium model still appears later in the list so catastrophic failures on the cheap ones fall back to something that can finish the work.

## LatencyFirstStrategy

Sorts ascending by the catalog's `approxLatencyMs`. Use when you have an interactive UI where p99 matters more than per-token cost (chat, autocomplete, voice).

Tradeoff: this strategy is happy to spend more money to save 300 ms. Pair it with a strict task class budget if you also care about cost ceilings.

## FallbackChainStrategy

Caller supplies an explicit chain per task class:

```ts
new FallbackChainStrategy({
  simple:   ['claude-haiku-4-5', 'gpt-4o-mini'],
  standard: ['claude-sonnet-4-6', 'gpt-4o'],
  complex:  ['claude-opus-4-7', 'claude-sonnet-4-6'],
});
```

Use when you have a strong opinion about preferred order and want a deterministic, documented chain. The strategy:

- Drops chain entries whose provider is not in the available set (e.g. no Anthropic key → Anthropic entries skip).
- Appends a `CostFirstStrategy` tail. If your chain has two entries and both fail, the router walks the cost-first fallback rather than throwing "no candidates left."
- Respects `suitableFor`. A chain that names Haiku for `complex` will silently drop it; Haiku won't be served outside its declared bracket.

## Writing your own

The smallest meaningful strategy is a one-method class:

```ts
import { MODEL_CATALOG, type RoutingStrategy } from 'multi-model-router';

export class AnthropicOnlyStrategy implements RoutingStrategy {
  readonly name = 'anthropic-only';
  select(task, available) {
    return MODEL_CATALOG.filter(
      (m) =>
        m.providerId === 'anthropic' &&
        m.suitableFor.includes(task) &&
        available.has(m.providerId),
    );
  }
}
```

Plug it into the router:

```ts
const router = new Router({
  providers: [new AnthropicProvider()],
  strategy: new AnthropicOnlyStrategy(),
});
```

## How the router treats a strategy's output

- The router walks `select(...)` in order, calling each model until one succeeds.
- A retryable error (5xx, 429, network class) advances to the next candidate; `RequestTrace.attemptedModels` records the chain that was tried.
- A non-retryable error (4xx other than 429, malformed-request class) surfaces immediately. There is no point falling forward when the *request* is wrong.
- The walk is bounded by `RouterOptions.maxFallbacks` (default 3). A transient outage across the entire catalog will not burn through every model before surfacing the error.

## A note on quality measurement

A strategy's quality claim is measurable, not aspirational. If you say "cost-first preserves quality on my workload," prove it with `runEval()` over a representative test set, comparing the strategy's mean score against an always-premium baseline. The eval harness exists so this is a one-command answer.
