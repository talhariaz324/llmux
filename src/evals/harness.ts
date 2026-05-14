import type { Router } from '../routing/router.js';
import type { CompletionRequest } from '../types.js';

/**
 * Eval harness.
 *
 * The job of an eval harness is to make "is this model good enough?" a
 * measurable question rather than a vibes-based one. The router's whole
 * value proposition — "we route the cheap-but-good model and the expensive
 * one to where each belongs" — is only credible if you can prove it.
 *
 * A test case has a prompt and a rubric. A judge function (provided by the
 * caller) returns a 0–1 score for an answer against its rubric. Default
 * judges live in ./judges/llm-judge.ts (LLM-as-judge) and a simple
 * substring-match judge for tests where the expected answer is exact.
 */

export interface EvalCase {
  id: string;
  prompt: string;
  /** Optional system message used as context, e.g. role instructions. */
  system?: string;
  /**
   * Free-form text describing what a passing answer should contain. The
   * judge consumes this; the harness does not interpret it.
   */
  rubric: string;
  /**
   * Optional task class override. Without this, every case is evaluated
   * under the router's default task class.
   */
  task?: CompletionRequest['task'];
}

export interface JudgeResult {
  score: number; // 0..1
  rationale: string;
}

export type Judge = (testCase: EvalCase, actualAnswer: string) => Promise<JudgeResult>;

export interface EvalCaseResult {
  caseId: string;
  prompt: string;
  answer: string;
  model: string;
  score: number;
  judgeRationale: string;
  totalUsd: number;
  latencyMs: number;
}

export interface EvalReport {
  cases: EvalCaseResult[];
  meanScore: number;
  passRate: number;
  totalUsd: number;
  totalLatencyMs: number;
  perModel: Array<{ model: string; cases: number; meanScore: number; usd: number }>;
}

export interface RunEvalOptions {
  router: Router;
  cases: EvalCase[];
  judge: Judge;
  /** Score >= passThreshold counts as a pass. Defaults to 0.7. */
  passThreshold?: number;
}

export async function runEval(opts: RunEvalOptions): Promise<EvalReport> {
  const { router, cases, judge } = opts;
  const passThreshold = opts.passThreshold ?? 0.7;
  const results: EvalCaseResult[] = [];

  for (const testCase of cases) {
    const response = await router.complete({
      task: testCase.task,
      messages: [
        ...(testCase.system ? [{ role: 'system' as const, content: testCase.system }] : []),
        { role: 'user' as const, content: testCase.prompt },
      ],
    });

    const verdict = await judge(testCase, response.text);

    results.push({
      caseId: testCase.id,
      prompt: testCase.prompt,
      answer: response.text,
      model: response.model,
      score: verdict.score,
      judgeRationale: verdict.rationale,
      totalUsd: response.cost.totalUsd,
      latencyMs: response.trace.latencyMs,
    });
  }

  return summarize(results, passThreshold);
}

function summarize(results: EvalCaseResult[], passThreshold: number): EvalReport {
  const meanScore = results.length ? results.reduce((s, r) => s + r.score, 0) / results.length : 0;
  const passRate = results.length
    ? results.filter((r) => r.score >= passThreshold).length / results.length
    : 0;
  const totalUsd = results.reduce((s, r) => s + r.totalUsd, 0);
  const totalLatencyMs = results.reduce((s, r) => s + r.latencyMs, 0);

  const perModel = new Map<string, { cases: number; scoreSum: number; usd: number }>();
  for (const r of results) {
    const prev = perModel.get(r.model) ?? { cases: 0, scoreSum: 0, usd: 0 };
    prev.cases += 1;
    prev.scoreSum += r.score;
    prev.usd += r.totalUsd;
    perModel.set(r.model, prev);
  }

  return {
    cases: results,
    meanScore,
    passRate,
    totalUsd,
    totalLatencyMs,
    perModel: Array.from(perModel.entries()).map(([model, s]) => ({
      model,
      cases: s.cases,
      meanScore: s.scoreSum / s.cases,
      usd: s.usd,
    })),
  };
}
