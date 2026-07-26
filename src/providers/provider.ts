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

export type ToolDefinition = { name: string; description: string; input_schema: object };
export type ToolUse = { id: string; name: string; input: any };

export type ConverseRequest = {
  role: string;                 // 'BUILDER'
  system: string;
  messages: any[];              // Anthropic messages array (user / assistant / tool_result)
  tools: ToolDefinition[];
  maxOutputTokens: number;
  timeoutSeconds: number;
  metadata: { jobId: string; taskId?: string };
};

export type AssistantTurn = {
  text: string | null;
  toolUses: ToolUse[];
  content: any[];               // raw assistant content blocks, echoed back on the next turn
  usage: { input_tokens: number; output_tokens: number; cache_read_tokens: number };
  model: string;
  stopReason: string;
};

export interface AgentProvider {
  generate(request: AgentRequest): Promise<AgentResult>;
  converse(request: ConverseRequest): Promise<AssistantTurn>;
}

export function createProvider(config: any): any {
  const name = process.env.ORCH_PROVIDER ?? config.providers?.default ?? 'fake';
  if (name === 'fake') return new FakeProvider(config);
  if (name === 'anthropic') return new AnthropicAdapter(config);
  throw new Error(`Unknown provider: ${name}`);
}
