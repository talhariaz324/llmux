/**
 * Shared types used by every provider, the router, the cache, and the eval
 * harness. Kept small and provider-agnostic on purpose — anything Anthropic-
 * or OpenAI-specific lives inside its provider file.
 */

export type Role = 'system' | 'user' | 'assistant';

export interface Message {
  role: Role;
  content: string;
  /**
   * Marks a message as a candidate for prompt caching. The provider decides
   * whether it actually inserts a cache breakpoint here (Anthropic supports
   * `cache_control`; OpenAI's automatic prompt cache uses prefix matching
   * with no caller flag). Callers tag once; providers do the right thing.
   */
  cacheable?: boolean;
}

export interface CompletionRequest {
  messages: Message[];
  /**
   * Task class lets the router pick a model without the caller naming one.
   * 'simple' for short Q&A or classification; 'standard' for everyday
   * generation; 'complex' for long-form, reasoning-heavy, or tool-use work.
   */
  task?: 'simple' | 'standard' | 'complex';
  /**
   * Explicit model override. Bypasses the router's selection logic — useful
   * for A/B comparisons or when the caller already knows which model to use.
   */
  model?: string;
  maxTokens?: number;
  temperature?: number;
  stop?: string[];
  /**
   * Stable cache key for the response cache (NOT the prompt cache). When set,
   * identical requests return the cached response and skip the provider call
   * entirely. Default off — the router never caches by content-hash unless
   * told to, because two callers can want the same prompt with different
   * downstream side-effects.
   */
  cacheKey?: string;
}

export interface CompletionResponse {
  text: string;
  model: string;
  providerId: string;
  usage: TokenUsage;
  cost: CostBreakdown;
  /**
   * What happened during this request: was it cached, did it fall back to a
   * different model, did the prompt cache hit? Surfaced so callers can write
   * dashboards without parsing logs.
   */
  trace: RequestTrace;
  raw?: unknown;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Tokens billed at the cached-input rate (Anthropic + OpenAI both report this). */
  cachedInputTokens?: number;
  /** Tokens used to *write* a cache entry, billed at a premium on Anthropic. */
  cacheWriteTokens?: number;
}

export interface CostBreakdown {
  /** Total USD this call cost, after applying cached/non-cached rates. */
  totalUsd: number;
  /**
   * What the call would have cost at the *non-cached* input rate. The
   * difference vs. totalUsd is the dollars the prompt cache saved. Surfaced
   * so the savings are auditable, not a black box.
   */
  baselineUsd: number;
  savedUsd: number;
}

export interface RequestTrace {
  attemptedModels: string[];
  selectedModel: string;
  selectedReason: SelectionReason;
  promptCache: { hit: boolean; tokens: number };
  responseCache: { hit: boolean; key?: string };
  latencyMs: number;
  startedAt: string;
}

export type SelectionReason =
  | 'caller-override'
  | 'task-routing'
  | 'fallback'
  | 'cost-budget'
  | 'response-cache';

/**
 * Stream events emitted by `Router.stream()`. A consumer that only cares
 * about text can filter on `type === 'token'`; observability code wants the
 * `start` and `end` events too.
 */
export type StreamEvent =
  | { type: 'start'; model: string; providerId: string }
  | { type: 'token'; delta: string }
  | { type: 'end'; response: CompletionResponse }
  | { type: 'error'; error: Error };
