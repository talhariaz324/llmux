# Cost analysis

Working notes for the cost numbers in `README.md`. Every number is reproducible from `src/catalog.ts`; if the catalog changes, regenerate the table.

## Per-call costs at standard call shape

Reference call: **1,000 input tokens, 500 output tokens, no caching**.

| Model | $ per call | × Haiku 4.5 |
|---|---|---|
| Claude Haiku 4.5 | $0.0035 | 1.0× |
| GPT-4o mini | $0.00045 | 0.13× |
| Llama 3.3 70B (Together) | $0.00132 | 0.38× |
| GPT-4o | $0.0075 | 2.1× |
| Claude Sonnet 4.6 | $0.0105 | 3.0× |
| Claude Opus 4.7 | $0.0525 | 15.0× |

## Mixed-traffic scenarios (1,000 calls, standard call shape)

Assume a 70/30 split between `simple` tasks and `complex` tasks.

| Strategy | Simple (700 calls) | Complex (300 calls) | Total |
|---|---|---|---|
| Always Opus | $36.75 | $15.75 | **$52.50** |
| Always Sonnet | $7.35 | $3.15 | **$10.50** |
| Always Haiku | $2.45 | $1.05* | **$3.50** |
| **Cost-first router (Haiku/Sonnet)** | **$2.45 (Haiku)** | **$3.15 (Sonnet)** | **$5.60** |
| **Cost-first router with 50% prompt-cache hit on Sonnet** | $2.45 | $2.04 (Sonnet w/ cache) | **$4.49** |

*Haiku on `complex` tasks is a quality risk; the table includes it for cost reference only. The eval harness is the right tool to check whether your specific complex workload survives the downgrade.

## Prompt caching savings (Anthropic)

Reference: 10k-token system prompt, called repeatedly with new user messages.

| Call | Input tokens | of which cached | Cost (Sonnet 4.6) | Baseline | Saved |
|---|---|---|---|---|---|
| 1st (cache write) | 10,200 | 0 | $0.038 | $0.031 | -$0.007 |
| 2nd-Nth (cache hit) | 10,200 | 10,000 | $0.0036 | $0.031 | $0.027 |

Cache write costs **more** than baseline on the first call (the 25% premium on `cache_creation_input_tokens`). It amortizes after the second call. As a rule of thumb: caching is worth it if the cached prefix gets reused at least twice within the 5-minute TTL.

## How to recompute

`src/tracking/cost.ts` is the single source of truth for the math. The catalog rates can be checked against:
- Anthropic pricing page (`pricing.cachedInputPerMtok` = 10% of input; `cacheWritePerMtok` = 125% of input)
- OpenAI pricing page (`prompt_tokens_details.cached_tokens` rate ≈ 50% of input)
- Together pricing page (no cache, no surcharge)

Unit tests in `tests/cost.test.ts` lock in the contract — if a catalog rate changes, those tests will fail until the assertions are updated, which is the desired safety net.
