/**
 * Multi-agent example: classify-then-draft.
 *
 * The pattern: a cheap model classifies user input, then a more capable
 * model handles the chosen branch. This is the canonical cost-saving move
 * in multi-agent systems — most user input does not need the smartest model
 * in the catalog. A correctly-routed 70/30 split between Haiku and Sonnet
 * can be 4–5× cheaper than always-Sonnet without a measurable quality drop
 * on the easy half.
 *
 * Run: tsx examples/classify-then-draft.ts "Why did my payment fail?"
 */
import { Router, AnthropicProvider, OpenAIProvider, CostFirstStrategy } from '../src/index.js';

const userInput = process.argv.slice(2).join(' ') || 'Why did my payment fail?';

const router = new Router({
  providers: [
    ...(process.env.ANTHROPIC_API_KEY ? [new AnthropicProvider()] : []),
    ...(process.env.OPENAI_API_KEY ? [new OpenAIProvider()] : []),
  ],
  strategy: new CostFirstStrategy(),
});

// Step 1 — classification. Single-token-ish task; we route it through the
// cheapest available model by passing `task: 'simple'`.
const classification = await router.complete({
  task: 'simple',
  maxTokens: 20,
  temperature: 0,
  messages: [
    {
      role: 'system',
      content:
        'Classify the user message. Respond with exactly one word from: BILLING, TECHNICAL, FEATURE_REQUEST, OTHER.',
    },
    { role: 'user', content: userInput },
  ],
});

const label = classification.text.trim().toUpperCase().split(/\s+/)[0];
process.stderr.write(
  `[classifier ${classification.model}] $${classification.cost.totalUsd.toFixed(6)} — ${label}\n`,
);

// Step 2 — drafting. Slower, more capable model. We escalate to 'standard'
// for the response so quality is preserved where it matters.
const personas: Record<string, string> = {
  BILLING:
    'You are a patient billing-support agent. Always quote the exact line item and link to the user-facing billing page.',
  TECHNICAL:
    'You are a senior technical-support engineer. Ask one clarifying question if the problem is ambiguous, otherwise give a step-by-step fix.',
  FEATURE_REQUEST:
    'You are a product manager. Acknowledge the request, ask the user about their workflow, and offer a tracking link.',
  OTHER: 'You are a customer support generalist. Respond warmly and short, ask for clarification.',
};

const draft = await router.complete({
  task: 'standard',
  maxTokens: 250,
  messages: [
    { role: 'system', content: personas[label] ?? personas['OTHER'] },
    { role: 'user', content: userInput },
  ],
});

process.stdout.write(`\n${draft.text}\n`);

const summary = router.usage.summary();
process.stderr.write(
  [
    '',
    `── pipeline cost:  $${summary.totalUsd.toFixed(6)}`,
    `── classifier:     ${classification.model} ($${classification.cost.totalUsd.toFixed(6)})`,
    `── drafter:        ${draft.model} ($${draft.cost.totalUsd.toFixed(6)})`,
    `── if always-Opus: ~$${estimateIfOpus(classification, draft).toFixed(4)} (illustrative)`,
    '',
  ].join('\n'),
);

function estimateIfOpus(step1: typeof classification, step2: typeof draft): number {
  // Re-cost both calls at Opus rates ($15/Mtok in, $75/Mtok out) for a
  // back-of-envelope "what if we hadn't routed" number. Useful as a
  // motivating data point in demos, NOT a substitute for a real eval —
  // see docs/cost-analysis.md.
  const opusIn = 15 / 1_000_000;
  const opusOut = 75 / 1_000_000;
  const cost = (s: typeof step1) => s.usage.inputTokens * opusIn + s.usage.outputTokens * opusOut;
  return cost(step1) + cost(step2);
}
