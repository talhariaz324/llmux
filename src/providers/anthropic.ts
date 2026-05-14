import Anthropic from '@anthropic-ai/sdk';
import type { Message } from '../types.js';
import {
  type Provider,
  type ProviderCompletionInput,
  type ProviderCompletionResult,
  type StreamChunk,
  ProviderError,
} from './base.js';

export interface AnthropicProviderOptions {
  apiKey?: string;
  baseURL?: string;
}

/**
 * Anthropic provider. Three things this implementation does that a generic
 * SDK call would not:
 *
 *   1. Translates the router's `cacheable: true` tag into Anthropic's
 *      `cache_control: { type: 'ephemeral' }` block, so prompt caching
 *      actually fires. Without this, all the prompt-cache plumbing in the
 *      router is unused.
 *   2. Pulls `cache_creation_input_tokens` and `cache_read_input_tokens` out
 *      of the response and reports them separately. The router needs these
 *      to compute the real cost (cache reads are ~10% of base rate).
 *   3. Splits the leading `system` messages off into the top-level `system`
 *      parameter, because Anthropic requires it that way (system messages
 *      cannot appear inside `messages`).
 */
export class AnthropicProvider implements Provider {
  readonly id = 'anthropic' as const;
  private readonly client: Anthropic;

  constructor(opts: AnthropicProviderOptions = {}) {
    const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new Error(
        'AnthropicProvider requires ANTHROPIC_API_KEY in the environment or apiKey option.',
      );
    }
    this.client = new Anthropic({ apiKey, baseURL: opts.baseURL });
  }

  async complete(input: ProviderCompletionInput): Promise<ProviderCompletionResult> {
    const { system, messages } = this.normalize(input.messages);

    try {
      const res = await this.client.messages.create({
        model: input.model,
        max_tokens: input.maxTokens ?? 1024,
        temperature: input.temperature,
        stop_sequences: input.stop,
        system,
        messages,
      });

      const text = res.content
        .filter((b) => b.type === 'text')
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('');

      const usage = res.usage as Anthropic.Messages.Usage & {
        cache_read_input_tokens?: number | null;
        cache_creation_input_tokens?: number | null;
      };
      return {
        text,
        usage: {
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          cachedInputTokens: usage.cache_read_input_tokens ?? 0,
          cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
        },
        finishReason: res.stop_reason ?? 'unknown',
        raw: res,
      };
    } catch (err) {
      throw this.wrapError(input.model, err);
    }
  }

  async *stream(input: ProviderCompletionInput): AsyncIterable<StreamChunk> {
    const { system, messages } = this.normalize(input.messages);
    let stream;
    try {
      stream = this.client.messages.stream({
        model: input.model,
        max_tokens: input.maxTokens ?? 1024,
        temperature: input.temperature,
        stop_sequences: input.stop,
        system,
        messages,
      });
    } catch (err) {
      throw this.wrapError(input.model, err);
    }

    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        yield { type: 'token', delta: event.delta.text };
      }
    }

    const final = await stream.finalMessage();
    const text = final.content
      .filter((b) => b.type === 'text')
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');

    const finalUsage = final.usage as Anthropic.Messages.Usage & {
      cache_read_input_tokens?: number | null;
      cache_creation_input_tokens?: number | null;
    };
    yield {
      type: 'done',
      result: {
        text,
        usage: {
          inputTokens: finalUsage.input_tokens,
          outputTokens: finalUsage.output_tokens,
          cachedInputTokens: finalUsage.cache_read_input_tokens ?? 0,
          cacheWriteTokens: finalUsage.cache_creation_input_tokens ?? 0,
        },
        finishReason: final.stop_reason ?? 'unknown',
        raw: final,
      },
    };
  }

  /**
   * Anthropic's API expects `system` as a top-level field, not a role-system
   * message. Also: only `user` / `assistant` content blocks may be flagged
   * cacheable. The conversion happens here once so the router stays
   * provider-agnostic.
   */
  private normalize(msgs: Message[]): {
    system: Anthropic.Messages.TextBlockParam[] | undefined;
    messages: Anthropic.Messages.MessageParam[];
  } {
    const systemMessages = msgs.filter((m) => m.role === 'system');
    const conversation = msgs.filter((m) => m.role !== 'system');

    const system: Anthropic.Messages.TextBlockParam[] | undefined =
      systemMessages.length > 0
        ? systemMessages.map((m) => ({
            type: 'text' as const,
            text: m.content,
            ...(m.cacheable ? { cache_control: { type: 'ephemeral' as const } } : {}),
          }))
        : undefined;

    const messages: Anthropic.Messages.MessageParam[] = conversation.map((m) => ({
      // System messages have been filtered out above; narrow the type so
      // Anthropic's MessageParam (which only allows user/assistant) is happy.
      role: m.role as 'user' | 'assistant',
      content: m.cacheable
        ? [
            {
              type: 'text' as const,
              text: m.content,
              cache_control: { type: 'ephemeral' as const },
            },
          ]
        : m.content,
    }));

    return { system, messages };
  }

  private wrapError(model: string, err: unknown): ProviderError {
    if (err instanceof Anthropic.APIError) {
      return new ProviderError(this.id, model, err.status, `${err.name}: ${err.message}`);
    }
    return new ProviderError(
      this.id,
      model,
      undefined,
      err instanceof Error ? err.message : String(err),
    );
  }
}
