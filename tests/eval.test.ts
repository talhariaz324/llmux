import { describe, it, expect } from 'vitest';
import { runEval } from '../src/evals/harness.js';
import { substringJudge } from '../src/evals/judges.js';
import { Router } from '../src/routing/router.js';
import type { Provider, StreamChunk } from '../src/providers/base.js';

class CannedProvider implements Provider {
  readonly id = 'openai' as const;
  constructor(private readonly text: string) {}
  async complete() {
    return {
      text: this.text,
      usage: { inputTokens: 5, outputTokens: 5 },
      finishReason: 'stop',
      raw: {},
    };
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<StreamChunk> {
    throw new Error('not used');
  }
}

describe('runEval + substringJudge', () => {
  it('passes when MUST_CONTAIN substrings are present', async () => {
    const router = new Router({ providers: [new CannedProvider('Paris is the capital.')] });
    const report = await runEval({
      router,
      judge: substringJudge(),
      cases: [
        {
          id: 'geo-1',
          prompt: 'Capital of France?',
          rubric: 'MUST_CONTAIN: Paris',
        },
      ],
    });
    expect(report.passRate).toBe(1);
    expect(report.cases[0].score).toBe(1);
    expect(report.cases[0].model).toBe('gpt-4o-mini'); // cheapest standard candidate
  });

  it('fails when expected substring is missing', async () => {
    const router = new Router({ providers: [new CannedProvider('Berlin is in Germany.')] });
    const report = await runEval({
      router,
      judge: substringJudge(),
      cases: [
        {
          id: 'geo-2',
          prompt: 'Capital of France?',
          rubric: 'MUST_CONTAIN: Paris',
        },
      ],
    });
    expect(report.passRate).toBe(0);
    expect(report.cases[0].score).toBe(0);
  });

  it('reports partial credit when only some substrings match', async () => {
    const router = new Router({ providers: [new CannedProvider('Paris is in France.')] });
    const report = await runEval({
      router,
      judge: substringJudge(),
      cases: [
        {
          id: 'geo-3',
          prompt: '...',
          rubric: 'MUST_CONTAIN: Paris\nMUST_CONTAIN: Eiffel',
        },
      ],
    });
    expect(report.cases[0].score).toBeCloseTo(0.5, 2);
  });
});
