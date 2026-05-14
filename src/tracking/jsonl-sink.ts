import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CompletionResponse } from '../types.js';
import type { UsageSink } from './usage.js';

/**
 * Writes one JSON record per completion to a local file. Cheap, durable
 * usage history for hobby projects and one-off cost analysis. Use a real
 * sink (Postgres, OTLP, Datadog) for anything production.
 *
 * Records are NDJSON-shaped so they're cat | jq -friendly:
 *   cat usage.jsonl | jq 'select(.model == "claude-sonnet-4-6")'
 *   cat usage.jsonl | jq -s '[.[].cost.totalUsd] | add'
 */
export class JsonlSink implements UsageSink {
  constructor(private readonly filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
  }

  write(response: CompletionResponse): void {
    const row = {
      ts: response.trace.startedAt,
      model: response.model,
      providerId: response.providerId,
      attemptedModels: response.trace.attemptedModels,
      latencyMs: response.trace.latencyMs,
      promptCacheHit: response.trace.promptCache.hit,
      promptCacheTokens: response.trace.promptCache.tokens,
      responseCacheHit: response.trace.responseCache.hit,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      cachedInputTokens: response.usage.cachedInputTokens ?? 0,
      totalUsd: response.cost.totalUsd,
      baselineUsd: response.cost.baselineUsd,
      savedUsd: response.cost.savedUsd,
    };
    appendFileSync(this.filePath, JSON.stringify(row) + '\n');
  }
}
