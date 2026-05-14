import { z } from 'zod';
import type { Router } from '../routing/router.js';
import type { EvalCase, Judge, JudgeResult } from './harness.js';

/**
 * Trivial judge for cases where the rubric is "answer must contain X".
 * Surprisingly useful: lots of evals are "did you mention the right entity"
 * questions, and using an LLM judge for that wastes tokens.
 */
export function substringJudge(): Judge {
  return async (testCase: EvalCase, answer: string): Promise<JudgeResult> => {
    const required = testCase.rubric
      .split(/\bMUST_CONTAIN:\s*/i)
      .slice(1)
      .map((s) => s.trim())
      .filter(Boolean);
    if (required.length === 0) {
      return {
        score: 0,
        rationale: 'substringJudge needs at least one "MUST_CONTAIN: <text>" line in the rubric',
      };
    }
    const lower = answer.toLowerCase();
    const matched = required.filter((r) => lower.includes(r.toLowerCase()));
    return {
      score: matched.length / required.length,
      rationale: `${matched.length}/${required.length} required substrings present`,
    };
  };
}

const judgeSchema = z.object({
  score: z.number().min(0).max(1),
  rationale: z.string().min(1).max(500),
});

/**
 * LLM-as-judge using a router-routed call. The judge model is configurable;
 * Haiku is the default because grading is a 'simple' task class.
 *
 * Notes for reviewers:
 *   - We force JSON output via the rubric prompt + zod validation, NOT via
 *     a provider-native JSON-mode parameter. Reason: JSON-mode flags differ
 *     by provider; rubric-driven validation works everywhere and surfaces
 *     bad outputs as a parse error we can retry.
 *   - The judge call goes through the same Router as production traffic so
 *     its cost is tracked too. Eval costs are real costs.
 */
export function llmJudge(opts: { router: Router; judgeModel?: string }): Judge {
  const system = [
    'You are an impartial grader.',
    'Given a rubric and an answer, output a JSON object: {"score": <0..1>, "rationale": "<one short sentence>"}.',
    'Score 1.0 means the answer fully satisfies every part of the rubric.',
    'Score 0.0 means the answer is missing the key requirements.',
    'Use intermediate values when the answer is partially correct.',
    'Output ONLY the JSON object. No code fences, no commentary.',
  ].join(' ');

  return async (testCase: EvalCase, answer: string): Promise<JudgeResult> => {
    const userPrompt = [
      `RUBRIC:\n${testCase.rubric}`,
      '',
      `PROMPT GIVEN TO THE MODEL:\n${testCase.prompt}`,
      '',
      `MODEL ANSWER:\n${answer}`,
      '',
      'Now output the JSON verdict.',
    ].join('\n');

    const response = await opts.router.complete({
      task: 'simple',
      model: opts.judgeModel,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userPrompt },
      ],
      maxTokens: 200,
      temperature: 0,
    });

    const parsed = tryParseJudgement(response.text);
    if (parsed.success) {
      return parsed.value;
    }
    return {
      score: 0,
      rationale: `judge output failed validation: ${parsed.error}. Raw: ${response.text.slice(0, 120)}`,
    };
  };
}

function tryParseJudgement(
  raw: string,
): { success: true; value: JudgeResult } | { success: false; error: string } {
  // Strip code fences if the model insisted on adding them despite the prompt.
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '');
  try {
    const obj = JSON.parse(cleaned);
    const result = judgeSchema.safeParse(obj);
    if (result.success) return { success: true, value: result.data };
    return { success: false, error: result.error.message };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'unknown' };
  }
}
