// @ts-nocheck
import { FakeProvider } from './fake-provider.js';
import { AnthropicAdapter } from './anthropic-adapter.js';

export type AgentRequest = {
  role: string;                 // e.g. 'PLANNING'. Model resolution key.
  system: string;                // System prompt (includes trust-boundary language).
  user: string;                  // Rendered user input.
  outputSchema: object;           // JSON Schema; input_schema for forced tool-use.
  maxOutputTokens: number;
  timeoutSeconds: number;
  metadata: { jobId: string; taskId?: string };
};

export type AgentResult = {
  parsed: any;                   // Schema-conformant structured output.
  rawText: string | null;
  usage: { input_tokens: number; output_tokens: number; cache_read_tokens: number };
  model: string;                  // Actual model ID used.
  stopReason: string;
  durationMs: number;
};

export interface AgentProvider {
  generate(request: AgentRequest): Promise<AgentResult>;
}

export function createProvider(config: any): any {
  const name = process.env.ORCH_PROVIDER ?? config.providers?.default ?? 'fake';
  if (name === 'fake') return new FakeProvider(config);
  if (name === 'anthropic') return new AnthropicAdapter(config);
  throw new Error(`Unknown provider: ${name}`);
}
