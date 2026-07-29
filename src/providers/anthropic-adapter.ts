// @ts-nocheck
import { OrchestratorError } from '../domain/errors.js';

const ANTHROPIC_VERSION = '2023-06-01';
const RETRYABLE = new Set([429, 529]);

export class AnthropicAdapter {
  private readonly cfg: any;

  constructor(config: any) {
    this.cfg = config.providers?.anthropic ?? {};
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new OrchestratorError('MODEL_PROVIDER_ERROR', 'ANTHROPIC_API_KEY is not set');
    }
  }

  private modelFor(role: string): string {
    const model = this.cfg.model_by_role?.[role];
    if (!model) throw new OrchestratorError('MODEL_PROVIDER_ERROR', `No model configured for role: ${role}`);
    return model;
  }

  async generate(request: any): Promise<any> {
    const model = this.modelFor(request.role);
    const payload = {
      model,
      max_tokens: request.maxOutputTokens ?? this.cfg.max_output_tokens ?? 4096,
      system: request.system,
      messages: [{ role: 'user', content: request.user }],
      tools: [{ name: 'submit_plan', input_schema: request.outputSchema }],
      tool_choice: { type: 'tool', name: 'submit_plan' }
    };
    const start = Date.now();
    const json = await this.postMessages(payload, request.timeoutSeconds);
    const block = (json.content ?? []).find((b: any) => b.type === 'tool_use' && b.name === 'submit_plan');
    if (!block) throw new OrchestratorError('MODEL_PROVIDER_ERROR', 'Provider response missing submit_plan tool_use');
    const u = json.usage ?? {};
    return {
      parsed: block.input,
      rawText: null,
      usage: { input_tokens: u.input_tokens ?? 0, output_tokens: u.output_tokens ?? 0, cache_read_tokens: u.cache_read_input_tokens ?? 0 },
      model: json.model ?? model,
      stopReason: json.stop_reason ?? 'tool_use',
      durationMs: Date.now() - start
    };
  }

  async converse(request: any): Promise<any> {
    const model = this.modelFor(request.role);
    const payload = {
      model,
      max_tokens: request.maxOutputTokens ?? this.cfg.max_output_tokens ?? 4096,
      system: request.system,
      messages: request.messages,
      tools: request.tools,
      tool_choice: { type: 'auto' }
    };
    const json = await this.postMessages(payload, request.timeoutSeconds);
    const content = json.content ?? [];
    const texts = content.filter((b: any) => b.type === 'text').map((b: any) => b.text);
    const toolUses = content
      .filter((b: any) => b.type === 'tool_use')
      .map((b: any) => ({ id: b.id, name: b.name, input: b.input }));
    const u = json.usage ?? {};
    return {
      text: texts.length > 0 ? texts.join('\n') : null,
      toolUses,
      content,
      usage: {
        input_tokens: u.input_tokens ?? 0,
        output_tokens: u.output_tokens ?? 0,
        cache_read_tokens: u.cache_read_input_tokens ?? 0
      },
      model: json.model ?? model,
      stopReason: json.stop_reason ?? 'end_turn'
    };
  }

  private async postMessages(payload: any, timeoutSeconds: number): Promise<any> {
    const url = `${this.cfg.base_url ?? 'https://api.anthropic.com'}/v1/messages`;
    const maxRetries = this.cfg.max_retries ?? 1;
    let attempt = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), (timeoutSeconds ?? this.cfg.timeout_seconds ?? 120) * 1000);
      let response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            'x-api-key': process.env.ANTHROPIC_API_KEY,
            'anthropic-version': ANTHROPIC_VERSION,
            'content-type': 'application/json'
          },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
      } catch (error) {
        clearTimeout(timer);
        if (attempt < maxRetries) { attempt++; await delay(attempt); continue; }
        throw new OrchestratorError('MODEL_PROVIDER_ERROR', `Provider request failed: ${(error as Error).name}`, { retries: attempt });
      }
      clearTimeout(timer);
      if (!response.ok) {
        if (RETRYABLE.has(response.status) && attempt < maxRetries) { attempt++; await delay(attempt); continue; }
        throw new OrchestratorError('MODEL_PROVIDER_ERROR', `Provider returned HTTP ${response.status}`, { http_status: response.status, retries: attempt });
      }
      return response.json();
    }
  }
}

function delay(attempt: number): Promise<void> {
  return new Promise((res) => setTimeout(res, Math.min(1000, 100 * attempt)));
}
