#!/usr/bin/env node
/**
 * Run an eval suite end-to-end. Loads a JSON file of cases, chooses a
 * judge based on whether the rubric uses MUST_CONTAIN directives, and
 * prints a human-readable report.
 *
 *   tsx src/evals/runner.ts eval-suite/customer-support.json
 *
 * Costs the run real money — set ANTHROPIC_API_KEY / OPENAI_API_KEY before
 * invoking. The total is printed at the bottom so you can budget for it.
 */
import { readFileSync } from 'node:fs';
import { Router } from '../routing/router.js';
import { AnthropicProvider } from '../providers/anthropic.js';
import { OpenAIProvider } from '../providers/openai.js';
import { runEval, type EvalCase } from './harness.js';
import { llmJudge, substringJudge } from './judges.js';
import type { Provider } from '../providers/base.js';

const file = process.argv[2];
if (!file) {
  process.stderr.write('usage: tsx src/evals/runner.ts <suite.json>\n');
  process.exit(2);
}

const cases = JSON.parse(readFileSync(file, 'utf-8')) as EvalCase[];

const providers: Provider[] = [];
if (process.env.ANTHROPIC_API_KEY) providers.push(new AnthropicProvider());
if (process.env.OPENAI_API_KEY) providers.push(new OpenAIProvider());
if (providers.length === 0) {
  process.stderr.write('set ANTHROPIC_API_KEY or OPENAI_API_KEY before running the eval\n');
  process.exit(2);
}

const router = new Router({ providers });
const judge = llmJudge({ router });
const substring = substringJudge();

const report = await runEval({
  router,
  cases,
  // Cases whose rubric uses MUST_CONTAIN directives use the cheap substring
  // judge; the rest use the LLM judge. Two judges, one harness.
  judge: async (testCase, answer) => {
    if (/MUST_CONTAIN:/i.test(testCase.rubric)) {
      return substring(testCase, answer);
    }
    return judge(testCase, answer);
  },
});

process.stdout.write('\n── eval report ──────────────────────────────────────────\n');
for (const c of report.cases) {
  const mark = c.score >= 0.7 ? 'PASS' : 'FAIL';
  process.stdout.write(
    `[${mark}] ${c.caseId.padEnd(28)} score=${c.score.toFixed(2)}  $${c.totalUsd.toFixed(6)}  model=${c.model}\n`,
  );
}
process.stdout.write('\nper-model:\n');
for (const m of report.perModel) {
  process.stdout.write(
    `  ${m.model.padEnd(28)} cases=${m.cases}  mean=${m.meanScore.toFixed(2)}  $${m.usd.toFixed(6)}\n`,
  );
}
process.stdout.write(
  `\nTOTAL: ${report.cases.length} cases, pass-rate ${(report.passRate * 100).toFixed(0)}%, mean score ${report.meanScore.toFixed(2)}, $${report.totalUsd.toFixed(6)}\n`,
);
