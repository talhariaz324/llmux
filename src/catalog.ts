/**
 * Model catalog: the source of truth the router uses to compare costs and
 * choose models. Prices are USD per million tokens, in the convention every
 * vendor advertises. Update this file when vendors change rates — every
 * routing decision derives from it.
 *
 * Last verified against the 2026-Q2 pricing pages. Snapshots and citations
 * for each row live in docs/cost-analysis.md so reviewers can audit the
 * numbers rather than trust the code.
 */

export type TaskClass = 'simple' | 'standard' | 'complex';

export interface ModelEntry {
  id: string;
  providerId: 'anthropic' | 'openai' | 'together';
  /**
   * What the provider expects as its model identifier. We track our own `id`
   * separately because some providers rename (e.g. claude-sonnet-4-5 →
   * claude-sonnet-4-6) and we want stable IDs locally even as the underlying
   * model rolls forward.
   */
  providerModel: string;
  pricing: {
    inputPerMtok: number;
    outputPerMtok: number;
    /**
     * The rate the provider charges for tokens served from its prompt cache.
     * Anthropic: ~10% of the base input rate. OpenAI: ~50% of base.
     * Omitted for providers that don't expose prompt caching.
     */
    cachedInputPerMtok?: number;
    /**
     * What it costs to *write* a cache entry. Anthropic charges 25% premium
     * over base input for ephemeral 5-minute writes. Pure surcharge on first
     * use, then amortized over subsequent cached reads.
     */
    cacheWritePerMtok?: number;
  };
  /**
   * Which task classes this model is good at. The router only considers
   * models whose `suitableFor` includes the requested task class. Two models
   * in the same class are then sorted by cost.
   */
  suitableFor: TaskClass[];
  /** Rough p50 latency for a 200-token completion, in ms. Used by the latency-first strategy. */
  approxLatencyMs: number;
  contextWindow: number;
  /** Caller-visible label, surfaced in CLI output and traces. */
  label: string;
}

export const MODEL_CATALOG: ModelEntry[] = [
  // ─── Anthropic ───────────────────────────────────────────────────────────
  {
    id: 'claude-haiku-4-5',
    providerId: 'anthropic',
    providerModel: 'claude-haiku-4-5-20251001',
    label: 'Claude Haiku 4.5',
    pricing: {
      inputPerMtok: 1.0,
      outputPerMtok: 5.0,
      cachedInputPerMtok: 0.1,
      cacheWritePerMtok: 1.25,
    },
    suitableFor: ['simple', 'standard'],
    approxLatencyMs: 600,
    contextWindow: 200_000,
  },
  {
    id: 'claude-sonnet-4-6',
    providerId: 'anthropic',
    providerModel: 'claude-sonnet-4-6',
    label: 'Claude Sonnet 4.6',
    pricing: {
      inputPerMtok: 3.0,
      outputPerMtok: 15.0,
      cachedInputPerMtok: 0.3,
      cacheWritePerMtok: 3.75,
    },
    suitableFor: ['standard', 'complex'],
    approxLatencyMs: 1200,
    contextWindow: 200_000,
  },
  {
    id: 'claude-opus-4-7',
    providerId: 'anthropic',
    providerModel: 'claude-opus-4-7',
    label: 'Claude Opus 4.7',
    pricing: {
      inputPerMtok: 15.0,
      outputPerMtok: 75.0,
      cachedInputPerMtok: 1.5,
      cacheWritePerMtok: 18.75,
    },
    suitableFor: ['complex'],
    approxLatencyMs: 3500,
    contextWindow: 200_000,
  },
  // ─── OpenAI ──────────────────────────────────────────────────────────────
  {
    id: 'gpt-4o-mini',
    providerId: 'openai',
    providerModel: 'gpt-4o-mini',
    label: 'GPT-4o mini',
    pricing: {
      inputPerMtok: 0.15,
      outputPerMtok: 0.6,
      cachedInputPerMtok: 0.075,
    },
    suitableFor: ['simple', 'standard'],
    approxLatencyMs: 700,
    contextWindow: 128_000,
  },
  {
    id: 'gpt-4o',
    providerId: 'openai',
    providerModel: 'gpt-4o',
    label: 'GPT-4o',
    pricing: {
      inputPerMtok: 2.5,
      outputPerMtok: 10.0,
      cachedInputPerMtok: 1.25,
    },
    suitableFor: ['standard', 'complex'],
    approxLatencyMs: 1100,
    contextWindow: 128_000,
  },
  // ─── Together (OSS gateway) ──────────────────────────────────────────────
  {
    id: 'llama-3-3-70b',
    providerId: 'together',
    providerModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    label: 'Llama 3.3 70B (Together)',
    pricing: {
      inputPerMtok: 0.88,
      outputPerMtok: 0.88,
    },
    suitableFor: ['simple', 'standard'],
    approxLatencyMs: 900,
    contextWindow: 131_000,
  },
];

export function lookupModel(id: string): ModelEntry | undefined {
  return MODEL_CATALOG.find((m) => m.id === id);
}

export function modelsForTask(task: TaskClass): ModelEntry[] {
  return MODEL_CATALOG.filter((m) => m.suitableFor.includes(task));
}
