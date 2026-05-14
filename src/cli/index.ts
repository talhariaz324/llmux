#!/usr/bin/env node
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { Router } from '../routing/router.js';
import { AnthropicProvider } from '../providers/anthropic.js';
import { OpenAIProvider } from '../providers/openai.js';
import { TogetherProvider } from '../providers/together.js';
import {
  CostFirstStrategy,
  FallbackChainStrategy,
  LatencyFirstStrategy,
  type RoutingStrategy,
} from '../routing/strategies.js';
import { type Provider } from '../providers/base.js';
import { JsonlSink } from '../tracking/jsonl-sink.js';

/**
 * CLI surface intentionally small: one command (`run`) plus a metadata
 * command (`models`). The CLI exists to be a useful smoke test, not a
 * shell-out interface to every router feature — application code that
 * needs more should import the library.
 */

await yargs(hideBin(process.argv))
  .scriptName('router')
  .command(
    'run <prompt>',
    'Send a single prompt to the router and print the response',
    (y) =>
      y
        .positional('prompt', { type: 'string', demandOption: true })
        .option('task', {
          choices: ['simple', 'standard', 'complex'] as const,
          default: 'standard' as const,
        })
        .option('model', {
          type: 'string',
          describe: 'Force a specific model id (bypasses routing)',
        })
        .option('strategy', {
          choices: ['cost-first', 'latency-first'] as const,
          default: 'cost-first' as const,
        })
        .option('system', { type: 'string', describe: 'Optional system prompt' })
        .option('stream', { type: 'boolean', default: false })
        .option('log', { type: 'string', describe: 'Append a JSON usage row to this file' }),
    async (args) => {
      const router = buildRouter({
        strategy: pickStrategy(args.strategy),
        logPath: args.log,
      });

      const request = {
        task: args.task,
        model: args.model,
        messages: [
          ...(args.system ? [{ role: 'system' as const, content: args.system }] : []),
          { role: 'user' as const, content: args.prompt },
        ],
      };

      if (args.stream) {
        for await (const event of router.stream(request)) {
          if (event.type === 'start') {
            process.stderr.write(`[router] streaming from ${event.model} (${event.providerId})\n`);
          } else if (event.type === 'token') {
            process.stdout.write(event.delta);
          } else if (event.type === 'end') {
            process.stdout.write('\n');
            printFooter(event.response);
          } else {
            process.stderr.write(`\n[router] error: ${event.error.message}\n`);
            process.exit(1);
          }
        }
      } else {
        const response = await router.complete(request);
        process.stdout.write(response.text);
        process.stdout.write('\n');
        printFooter(response);
      }
    },
  )
  .command(
    'models',
    'List the model catalog (price per million tokens)',
    () => {},
    async () => {
      const { MODEL_CATALOG } = await import('../catalog.js');
      const rows = MODEL_CATALOG.map((m) => ({
        id: m.id,
        provider: m.providerId,
        in: `$${m.pricing.inputPerMtok}/Mtok`,
        out: `$${m.pricing.outputPerMtok}/Mtok`,
        cached: m.pricing.cachedInputPerMtok ? `$${m.pricing.cachedInputPerMtok}/Mtok` : '—',
        tasks: m.suitableFor.join(','),
      }));
      console.table(rows);
    },
  )
  .demandCommand(1)
  .strict()
  .help()
  .parse();

function pickStrategy(name: string): RoutingStrategy {
  switch (name) {
    case 'latency-first':
      return new LatencyFirstStrategy();
    case 'cost-first':
    default:
      return new CostFirstStrategy();
  }
}

function buildRouter(opts: { strategy: RoutingStrategy; logPath?: string }): Router {
  const providers: Provider[] = [];

  if (process.env.ANTHROPIC_API_KEY) providers.push(new AnthropicProvider());
  if (process.env.OPENAI_API_KEY) providers.push(new OpenAIProvider());
  if (process.env.TOGETHER_API_KEY) providers.push(new TogetherProvider());

  if (providers.length === 0) {
    process.stderr.write(
      'no provider credentials in env — set at least one of ANTHROPIC_API_KEY, OPENAI_API_KEY, TOGETHER_API_KEY\n',
    );
    process.exit(2);
  }

  // Example: explicit fallback chain that prefers Haiku for simple, Sonnet
  // for standard, and Opus for complex. Cheaper-then-fallback if not
  // available. The CLI defaults to cost-first; this is just an illustration.
  void new FallbackChainStrategy({
    simple: ['claude-haiku-4-5', 'gpt-4o-mini'],
    standard: ['claude-sonnet-4-6', 'gpt-4o'],
    complex: ['claude-opus-4-7', 'claude-sonnet-4-6'],
  });

  const router = new Router({ providers, strategy: opts.strategy });
  if (opts.logPath) router.usage.addSink(new JsonlSink(opts.logPath));
  return router;
}

function printFooter(response: import('../types.js').CompletionResponse): void {
  const r = response;
  const t = r.trace;
  process.stderr.write(
    [
      '',
      `── model:    ${r.model} (${r.providerId})`,
      `── attempts: ${t.attemptedModels.join(' → ')}  (reason: ${t.selectedReason})`,
      `── tokens:   in=${r.usage.inputTokens} out=${r.usage.outputTokens} cached=${r.usage.cachedInputTokens ?? 0}`,
      `── cost:     $${r.cost.totalUsd.toFixed(6)}  (baseline $${r.cost.baselineUsd.toFixed(6)}, saved $${r.cost.savedUsd.toFixed(6)})`,
      `── latency:  ${t.latencyMs}ms${t.promptCache.hit ? '  prompt-cache HIT' : ''}${t.responseCache.hit ? '  response-cache HIT' : ''}`,
      '',
    ].join('\n'),
  );
}
