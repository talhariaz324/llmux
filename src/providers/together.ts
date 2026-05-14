import { OpenAIProvider, type OpenAIProviderOptions } from './openai.js';

/**
 * Together AI gateway. Together's API is OpenAI-compatible, so we reuse the
 * OpenAI implementation with a different baseURL and identifier. The router
 * uses `providerId === 'together'` to look up pricing from the catalog, and
 * cost tracking continues to work end-to-end.
 *
 * This pattern lets one provider implementation cover OpenAI, Together,
 * Groq, Azure OpenAI, and self-hosted OpenAI-compat servers — adding a new
 * one is a 5-line subclass like this file.
 */
export class TogetherProvider extends OpenAIProvider {
  constructor(opts: Omit<OpenAIProviderOptions, 'id' | 'baseURL'> = {}) {
    super({
      ...opts,
      id: 'together',
      baseURL: 'https://api.together.xyz/v1',
    });
  }
}
