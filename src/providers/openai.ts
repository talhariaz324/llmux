import OpenAI from 'openai';
import type { Message } from '../types.js';
import {
  type Provider,
  type ProviderCompletionInput,
  type ProviderCompletionResult,
  type StreamChunk,
  ProviderError,
} from './base.js';

export interface OpenAIProviderOptions {
  apiKey?: string;
  /** Override for OpenAI-compatible gateways (Together, Groq, Azure). */
  baseURL?: string;
  /** Stable identifier — defaults to 'openai' but can be overridden for compat-mode providers. */
  id?: 'openai' | 'together';
}

/**
 * OpenAI Chat Completions provider. Also serves as the implementation for
 * OpenAI-compatible APIs (Together, Groq, etc.) — only the `baseURL` and
 * `id` differ. Differences vs. AnthropicProvider:
 *
 *   - System role lives inside `messages` (OpenAI convention), so no
 *     splitting is needed.
 *   - Prompt caching is automatic on prefix match; the `cacheable` flag is
 *     ignored. We still surface the resulting `cached_tokens` in usage so
 *     the router and dashboards see the savings.
 */
export class OpenAIProvider implements Provider {
  readonly id: 'openai' | 'together';
  private readonly client: OpenAI;

  constructor(opts: OpenAIProviderOptions = {}) {
    const apiKey = opts.apiKey ?? process.env.OPENAI_API_KEY ?? process.env.TOGETHER_API_KEY;
    if (!apiKey) {
      throw new Error(
        'OpenAIProvider requires OPENAI_API_KEY (or TOGETHER_API_KEY for Together) or an apiKey option.',
      );
    }
    this.id = opts.id ?? 'openai';
    this.client = new OpenAI({ apiKey, baseURL: opts.baseURL });
  }

  async complete(input: ProviderCompletionInput): Promise<ProviderCompletionResult> {
    try {
      const res = await this.client.chat.completions.create({
        model: input.model,
        max_tokens: input.maxTokens ?? 1024,
        temperature: input.temperature,
        stop: input.stop,
        messages: this.toOpenAIMessages(input.messages),
      });

      const choice = res.choices[0];
      if (!choice) {
        throw new ProviderError(
          this.id,
          input.model,
          res.usage ? 200 : undefined,
          'no choices in response',
        );
      }

      return {
        text: choice.message?.content ?? '',
        usage: {
          inputTokens: res.usage?.prompt_tokens ?? 0,
          outputTokens: res.usage?.completion_tokens ?? 0,
          cachedInputTokens: res.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        },
        finishReason: choice.finish_reason ?? 'unknown',
        raw: res,
      };
    } catch (err) {
      throw this.wrapError(input.model, err);
    }
  }

  async *stream(input: ProviderCompletionInput): AsyncIterable<StreamChunk> {
    let response;
    try {
      response = await this.client.chat.completions.create({
        model: input.model,
        max_tokens: input.maxTokens ?? 1024,
        temperature: input.temperature,
        stop: input.stop,
        messages: this.toOpenAIMessages(input.messages),
        stream: true,
        // stream_options.include_usage gives us prompt/completion token counts
        // on the final SSE chunk. Without it we'd have to estimate output
        // tokens (which makes cost reporting an estimate, not a measurement).
        stream_options: { include_usage: true },
      });
    } catch (err) {
      throw this.wrapError(input.model, err);
    }

    let text = '';
    let finishReason = 'unknown';
    let usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };

    for await (const chunk of response) {
      const delta = chunk.choices?.[0]?.delta?.content;
      if (delta) {
        text += delta;
        yield { type: 'token', delta };
      }
      if (chunk.choices?.[0]?.finish_reason) {
        finishReason = chunk.choices[0].finish_reason;
      }
      if (chunk.usage) {
        usage = {
          inputTokens: chunk.usage.prompt_tokens,
          outputTokens: chunk.usage.completion_tokens,
          cachedInputTokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
        };
      }
    }

    yield {
      type: 'done',
      result: { text, usage, finishReason, raw: { streamed: true } },
    };
  }

  private toOpenAIMessages(msgs: Message[]): OpenAI.Chat.ChatCompletionMessageParam[] {
    // OpenAI ignores per-message cache flags (prompt caching is automatic).
    return msgs.map((m) => ({ role: m.role, content: m.content }));
  }

  private wrapError(model: string, err: unknown): ProviderError {
    if (err instanceof OpenAI.APIError) {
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
