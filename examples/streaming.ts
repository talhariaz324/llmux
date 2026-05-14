/**
 * Streaming example. Shows how to consume Router.stream(), including the
 * `start` event (which model was selected), the `token` deltas, and the
 * `end` event (final usage + cost). The Router's stream surface is the
 * same shape regardless of provider, so swapping Anthropic for OpenAI is
 * a zero-line change.
 *
 * Run: tsx examples/streaming.ts "Explain transactional outbox in 3 sentences"
 */
import { Router, AnthropicProvider, OpenAIProvider, CostFirstStrategy } from '../src/index.js';

const prompt =
  process.argv.slice(2).join(' ') || 'Explain the transactional outbox pattern in three sentences.';

const router = new Router({
  providers: [
    ...(process.env.ANTHROPIC_API_KEY ? [new AnthropicProvider()] : []),
    ...(process.env.OPENAI_API_KEY ? [new OpenAIProvider()] : []),
  ],
  strategy: new CostFirstStrategy(),
});

for await (const event of router.stream({
  task: 'standard',
  maxTokens: 300,
  messages: [{ role: 'user', content: prompt }],
})) {
  if (event.type === 'start') {
    process.stderr.write(`[stream] ${event.model} (${event.providerId})\n`);
  } else if (event.type === 'token') {
    process.stdout.write(event.delta);
  } else if (event.type === 'end') {
    process.stdout.write('\n');
    process.stderr.write(
      `[done] in=${event.response.usage.inputTokens} out=${event.response.usage.outputTokens} cost=$${event.response.cost.totalUsd.toFixed(6)} latency=${event.response.trace.latencyMs}ms\n`,
    );
  } else {
    process.stderr.write(`[error] ${event.error.message}\n`);
    process.exit(1);
  }
}
