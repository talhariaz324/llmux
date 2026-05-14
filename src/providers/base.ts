import type { Message, TokenUsage } from '../types.js';

/**
 * What every provider implementation has to satisfy. The router and the eval
 * harness depend only on this interface — adding a new provider is a single
 * file with no changes to anything else.
 */
export interface Provider {
  readonly id: 'anthropic' | 'openai' | 'together';

  /**
   * One-shot completion. Returns the raw text + accurate token usage so the
   * router can compute the real cost (not an estimate) using the catalog.
   */
  complete(input: ProviderCompletionInput): Promise<ProviderCompletionResult>;

  /**
   * Streaming completion. Yields delta strings as they arrive, then a final
   * usage object once the stream finishes. Returning usage at the end (not
   * inline with deltas) avoids racing the stream consumer against bookkeeping.
   */
  stream(input: ProviderCompletionInput): AsyncIterable<StreamChunk>;
}

export interface ProviderCompletionInput {
  /** Provider-native model identifier (the `providerModel` field from catalog.ts). */
  model: string;
  messages: Message[];
  maxTokens?: number;
  temperature?: number;
  stop?: string[];
}

export interface ProviderCompletionResult {
  text: string;
  usage: TokenUsage;
  /** Provider-specific finish reason — preserved verbatim for debugging. */
  finishReason: string;
  raw: unknown;
}

export type StreamChunk =
  | { type: 'token'; delta: string }
  | { type: 'done'; result: ProviderCompletionResult };

export class ProviderError extends Error {
  constructor(
    public readonly providerId: string,
    public readonly model: string,
    public readonly status: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/**
 * Classifies an error as retryable (transient) vs. terminal (bad request).
 * The router uses this to decide whether to fall back to another model or
 * surface the error immediately.
 */
export function isRetryable(err: unknown): boolean {
  if (err instanceof ProviderError) {
    if (err.status === undefined) return true; // network-class
    // 408 / 429 / 5xx are the standard retryable bucket. 4xx other than
    // those usually means the request itself was malformed — retrying won't
    // help, so we surface it instead of burning fallback budget.
    return err.status === 408 || err.status === 429 || err.status >= 500;
  }
  // Unknown errors: assume transient and let the fallback path try the next
  // model. The fallback chain bounds how much budget this can waste.
  return true;
}
