# llmux

[![ci](https://github.com/talhariaz324/llmux/actions/workflows/ci.yml/badge.svg)](https://github.com/talhariaz324/llmux/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](.nvmrc)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)](tsconfig.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**A cost-aware multi-provider LLM router for TypeScript.** Route each call to the cheapest model that can handle it, fall back automatically on failure, capture prompt-cache savings, and prove quality with an eval harness. Real Anthropic + OpenAI + Together integrations — no stubs.

`llmux` reads as "LLM-mux": multiplex across model providers the way `tmux` multiplexes across terminal sessions. One library between your code and N vendors.

This is the kind of LLM-infrastructure piece an AI-shop hiring team looks for in 2026: token-economics literacy, provider-abstraction discipline, observability built in, and a measurable definition of "good enough."

---

## What it does

```ts
import { Router, AnthropicProvider, OpenAIProvider } from 'llmux';

const router = new Router({
  providers: [new AnthropicProvider(), new OpenAIProvider()],
  // default strategy is cost-first; cheap-and-good for each task class
});

const res = await router.complete({
  task: 'simple', // or 'standard' | 'complex' | omit
  messages: [{ role: 'user', content: 'Classify: BILLING, TECH, OTHER. Input: "card declined"' }],
});

console.log(res.text);                 // → "BILLING"
console.log(res.model);                // → "gpt-4o-mini"  (cheapest 'simple' model available)
console.log(res.cost.totalUsd);        // → 0.0000023
console.log(res.cost.savedUsd);        // → 0.0 (no cache hit yet)
console.log(res.trace.attemptedModels);// → ["gpt-4o-mini"]
```

Same surface, with provider failure handled automatically:

```ts
// Anthropic 503? Router falls forward to OpenAI, surfaces the fallback in the trace.
const res = await router.complete({ task: 'complex', messages: [...] });
res.trace.attemptedModels; // → ["claude-opus-4-7", "gpt-4o"]
res.trace.selectedReason;  // → "fallback"
```

---

## Why this exists

LLM applications hit three operational problems the moment they get past a hackathon:

1. **One model for everything is wrong.** Classification ≠ drafting ≠ reasoning. Always-Opus is 50–100× more expensive than always-Haiku, with no measurable quality gain on the easy half. Always-Haiku gives up correctness on the hard half. You need to split, and the split has to be auditable.

2. **Providers fail in different ways.** Anthropic 503s, OpenAI rate-limits, Together drops connections. Per-call fallback chains belong in a library, not in your business logic.

3. **Prompt caching is real money — if you instrument it.** Anthropic's `cache_control` cuts cached-prefix input cost by ~10×. The savings disappear into the bill unless you can measure cache-hit rate and the dollar delta.

This router gives you one place to express the routing policy, one place to inspect the cost, and one place to swap providers — and an eval harness so the policy stays honest.

---

## Architecture

```
                                  ┌──────────────────────┐
                                  │  Eval Harness        │
                                  │  (LLM-as-judge,      │
                                  │  rubric scoring)     │
                                  └──────────┬───────────┘
                                             │ exercises
                                             ▼
   ┌─────────────────┐    ┌────────────────────────────────┐
   │  Caller (app)   │───▶│  Router                        │
   │  / CLI / Server │    │  ├─ Response cache (key-based) │
   └─────────────────┘    │  ├─ Strategy (cost / latency / │
                          │  │   fallback-chain)           │
                          │  ├─ Catalog (per-model pricing │
                          │  │   + task suitability)       │
                          │  ├─ Usage tracker (USD, tokens,│
                          │  │   cache hits, fallbacks)    │
                          │  └─ Fallback loop (retryable   │
                          │       errors only)             │
                          └─┬──────┬──────┬───────────────┘
                            ▼      ▼      ▼
                     ┌──────────┬──────────┬──────────┐
                     │Anthropic │ OpenAI   │ Together │
                     │ provider │ provider │ provider │
                     │(cache_   │(prefix   │(OpenAI   │
                     │ control) │ caching) │ compat)  │
                     └──────────┴──────────┴──────────┘
```

Every box is a single file under `src/`. The lines are interfaces, not framework magic — adding a fourth provider is a 5-line subclass; adding a fifth strategy is a class with one method.

---

## Cost model (illustrative)

Numbers verified against 2026-Q2 vendor pricing pages (`src/catalog.ts`).

| Pattern | Cost per 1k requests (1k in / 500 out) | Notes |
|---|---|---|
| Always Claude Opus 4.7 | ~$53.00 | Reference: most-capable model on every call |
| Always Claude Sonnet 4.6 | ~$10.50 | One-model-fits-all default — 5× cheaper than Opus |
| Always Claude Haiku 4.5 | ~$3.50 | Cheap, but quality regresses on `complex` tasks |
| Always GPT-4o mini | ~$0.45 | Cheaper still, but no Anthropic cache discount |
| **70/30 cost-first routing (Haiku/Sonnet)** | **~$5.60** | What this router does by default for mixed traffic |
| **70/30 with 50% prompt-cache hit on Sonnet prefixes** | **~$4.20** | Add prompt caching, savings show up in trace |

The router does not promise that splitting traffic preserves quality. The eval harness proves it. See `docs/cost-analysis.md` for the full table including Together and per-call Opus-vs-Sonnet escalation.

---

## Routing strategies

All strategies implement one method: given a task class + the set of providers with credentials, return an ordered list of catalog entries. The router walks the list and falls forward on retryable errors.

| Strategy | When to use | Behavior |
|---|---|---|
| `CostFirstStrategy` | Default. High-volume, mixed-difficulty workloads. | Sorts ascending by `(input × rate_in + output × rate_out)` against a representative call size. |
| `LatencyFirstStrategy` | Interactive UIs where p99 matters more than per-token cost. | Sorts by published p50 latency. |
| `FallbackChainStrategy` | When you have an opinion. | Caller supplies an explicit chain per task class; tail falls back to cost-first so a misconfigured chain never strands the router. |

Custom strategies are a single class implementing `RoutingStrategy` — see `src/routing/strategies.ts`.

---

## Idempotency, caching, and what's NOT cached

Two layers of caching, each opt-in:

| Layer | Key | Where | When to use | When NOT to use |
|---|---|---|---|---|
| **Prompt cache** (Anthropic `cache_control`, OpenAI prefix-match) | Provider-managed | Inside the provider | Long stable prefixes (system prompts, role docs, large RAG contexts) | Short prompts — cache write surcharge will not amortize |
| **Response cache** (this library, in-memory by default) | Caller-supplied `cacheKey` | `src/caching/response-cache.ts` | Idempotent reads ("translate this fixed text") | Time-sensitive answers, stateful flows |

The response cache is **caller-keyed, not content-hashed**. Hashing prompts to "automatically" cache them is a silent correctness bug for any flow that depends on freshness (e.g. tool results, balance checks). Making the cache key explicit makes the contract auditable.

---

## Prompt-caching with Anthropic

```ts
import { Router, AnthropicProvider } from 'llmux';

const router = new Router({ providers: [new AnthropicProvider()] });

const longRoleDoc = '...10k tokens of role instructions...';

const res = await router.complete({
  task: 'standard',
  messages: [
    { role: 'system', content: longRoleDoc, cacheable: true }, // marks for cache_control
    { role: 'user', content: 'What does the role doc say about X?' },
  ],
});

res.trace.promptCache.hit;     // → true on the 2nd+ call within the 5-min TTL
res.trace.promptCache.tokens;  // → cached input tokens served
res.cost.savedUsd;             // → baselineUsd - totalUsd
```

The first call writes the cache (with a one-time 25% premium on cache-write tokens). Subsequent calls within the 5-minute TTL replay it at ~10% of the base input rate. The math is in `src/tracking/cost.ts` and asserted by `tests/cost.test.ts`.

---

## Multi-agent example: classify-then-draft

Real-world template: a cheap model decides what to do, an expensive one does it.

```bash
ANTHROPIC_API_KEY=... OPENAI_API_KEY=... \
  npm run example:classify-draft -- "Why did my payment fail?"
```

Inside `examples/classify-then-draft.ts`:

```ts
// Step 1: cheap classifier — task: 'simple' → Haiku/Mini routing.
const cls = await router.complete({
  task: 'simple',
  maxTokens: 20,
  messages: [
    { role: 'system', content: 'Classify into BILLING|TECH|FEATURE|OTHER.' },
    { role: 'user', content: userInput },
  ],
});

// Step 2: capable drafter — task: 'standard' → Sonnet/4o routing,
// with a persona keyed on the classifier output.
const draft = await router.complete({
  task: 'standard',
  messages: [
    { role: 'system', content: personas[cls.text.trim()] },
    { role: 'user', content: userInput },
  ],
});

router.usage.summary().totalUsd;  // pipeline cost, USD
```

The example prints the per-step cost and an "if always-Opus" comparison so the savings are visible at the shell.

---

## Eval harness

The router's whole value proposition is "smart routing preserves quality." It only counts if you can prove it.

```ts
import { runEval, llmJudge, Router, AnthropicProvider } from 'llmux';

const router = new Router({ providers: [new AnthropicProvider()] });

const report = await runEval({
  router,
  judge: llmJudge({ router, judgeModel: 'claude-haiku-4-5' }), // judge is itself routed
  cases: [
    {
      id: 'billing-1',
      prompt: 'Card declined: error 4012. Tell me what to try.',
      rubric: 'Mentions checking expiration date, available balance, and contacting the bank.',
    },
    // ...
  ],
});

report.meanScore;   // → 0.82
report.passRate;    // → 0.91 (cases ≥ 0.7)
report.totalUsd;    // → 0.0034
report.perModel;    // → [{ model: 'claude-haiku-4-5', cases: 17, meanScore: 0.79, usd: 0.0014 }, ...]
```

Two judges ship:

- `substringJudge()` — for cases where "answer must contain X" is enough. Cheap (no LLM call) and exact.
- `llmJudge({ router })` — LLM-as-judge with rubric, output schema-validated by Zod, run THROUGH the router so eval costs show up in your usage too.

---

## CLI

After `npm install`, the package exposes a `llmux` bin. During development, use `tsx` to run the TypeScript source directly:

```bash
# one-shot
npx tsx src/cli/index.ts run "Summarize the transactional outbox pattern in 3 lines" --task standard

# streaming
npx tsx src/cli/index.ts run "Write a haiku about distributed systems" --stream

# force a specific model (bypass routing)
npx tsx src/cli/index.ts run "..." --model claude-sonnet-4-6

# log every call to a JSONL file for later analysis
npx tsx src/cli/index.ts run "..." --log usage.jsonl

# inspect the catalog (prices, task suitability)
npx tsx src/cli/index.ts models
```

Once `npm run build` has produced `dist/`, the same surface is available as `llmux run ...` via the `bin` entry in `package.json`.

Footer printed on every call:

```
── model:    claude-haiku-4-5 (anthropic)
── attempts: claude-haiku-4-5  (reason: task-routing)
── tokens:   in=145 out=87 cached=120
── cost:     $0.000584  (baseline $0.001020, saved $0.000436)
── latency:  612ms  prompt-cache HIT
```

---

## Why each design choice (interview-defense form)

| Choice | Why | Why not the alternative |
|---|---|---|
| Provider abstraction, not direct SDK calls | One place to instrument cost, retries, and caching | Per-call SDK code drifts; cost telemetry becomes per-codepath |
| Catalog file as source of truth for pricing | Audit-friendly; one PR to add a model or update a rate | Hardcoded in provider classes → vendor changes break the world |
| Caller-supplied cache keys, not content-hash | Caller controls freshness; no silent staleness bugs | Auto-caching is correct only for pure-function workloads |
| Strategies are pure functions | Deterministic, testable, swappable at runtime | DI-heavy strategy frameworks are over-engineering at this scale |
| Eval harness routes its own calls through the router | Eval costs are real costs; same plumbing tests itself | A separate eval path means production and eval drift apart |
| LLM-judge output validated by Zod, not JSON-mode | Works across all providers; bad outputs surface as parse errors | JSON-mode flags differ by provider, lock you into one |
| In-memory caches by default | Zero infra to run locally; clean library boundary | Bundling Redis would force a server requirement on library users |
| TypeScript, not Python | Matches the user's stack; type contracts between providers and router | Python has a richer LLM ecosystem but worse compile-time guarantees |

---

## Repo layout

```
llmux/
├── src/
│   ├── catalog.ts                       # model registry: prices, task fit, latency
│   ├── types.ts                         # provider-agnostic request/response types
│   ├── providers/
│   │   ├── base.ts                      # Provider interface + retryability rule
│   │   ├── anthropic.ts                 # cache_control + usage extraction
│   │   ├── openai.ts                    # also serves OpenAI-compatible APIs
│   │   └── together.ts                  # 5-line OpenAI-compat subclass
│   ├── routing/
│   │   ├── strategies.ts                # cost-first, latency-first, fallback-chain
│   │   └── router.ts                    # the Router class
│   ├── caching/
│   │   └── response-cache.ts            # caller-keyed, TTL'd, in-memory
│   ├── tracking/
│   │   ├── cost.ts                      # measured-token → USD (cache-aware)
│   │   ├── usage.ts                     # in-memory aggregator + sink interface
│   │   └── jsonl-sink.ts                # durable NDJSON sink (jq-friendly)
│   ├── evals/
│   │   ├── harness.ts                   # runEval + EvalReport
│   │   └── judges.ts                    # substringJudge + llmJudge(zod-validated)
│   ├── cli/
│   │   └── index.ts                     # `router run`, `router models`
│   └── index.ts                         # library entrypoint
├── examples/
│   ├── classify-then-draft.ts           # multi-agent cost split
│   └── streaming.ts                     # streaming usage
├── tests/                               # vitest unit tests, no network
├── eval-suite/                          # example eval cases (data only)
├── docs/
│   ├── architecture.md
│   ├── cost-analysis.md
│   └── routing-strategies.md
├── .github/workflows/ci.yml
└── README.md
```

---

## Local setup

```bash
# install
npm install

# tests (no network needed)
npm test

# typecheck + lint
npx tsc --noEmit
npm run lint

# try the CLI (needs at least one of ANTHROPIC_API_KEY / OPENAI_API_KEY / TOGETHER_API_KEY)
export ANTHROPIC_API_KEY=...
npx tsx src/cli/index.ts run "what is 2 + 2?" --task simple
```

---

## What this library deliberately does NOT include

- **A vector store / RAG layer.** That's an orthogonal concern; pick `pgvector`, `qdrant`, or `lancedb` and wire it before the router.
- **Tool use / function calling.** Adding it as a layer over `complete()` is straightforward; bundling it would force every consumer to adopt one tool-call schema. Future addition.
- **A request queue or backpressure.** This is a synchronous router; if your call volume needs queueing, that belongs in your application or a gateway like LiteLLM in front of it.
- **A web UI / dashboard.** `JsonlSink` + jq + Grafana covers the use case at portfolio scale. A separate dashboards project is the right shape.
- **Built-in Redis cache.** The `ResponseCache` interface is one method (`get` / `set`) — wire your own Redis-backed implementation in 30 lines.

---

## License

MIT
