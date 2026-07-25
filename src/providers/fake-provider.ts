// @ts-nocheck
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { OrchestratorError } from '../domain/errors.js';

export class FakeProvider {
  private readonly script: any[];
  private index = 0;
  private readonly defaultModel: string;

  constructor(config: any) {
    const raw = config.providers?.fake?.script_path;
    if (!raw) throw new OrchestratorError('MODEL_PROVIDER_ERROR', 'fake provider requires providers.fake.script_path');
    const path = isAbsolute(raw) ? raw : resolve(config.project_root ?? process.cwd(), raw);
    let parsed;
    try { parsed = JSON.parse(readFileSync(path, 'utf8')); }
    catch (e) { throw new OrchestratorError('MODEL_PROVIDER_ERROR', `fake script unreadable: ${(e as Error).message}`); }
    if (!Array.isArray(parsed)) throw new OrchestratorError('MODEL_PROVIDER_ERROR', 'fake script must be a JSON array');
    this.script = parsed;
    this.defaultModel = config.providers?.anthropic?.model_by_role?.PLANNING ?? 'fake-model';
  }

  async generate(request: any): Promise<any> {
    if (this.index >= this.script.length) {
      throw new OrchestratorError('MODEL_PROVIDER_ERROR', 'fake script exhausted');
    }
    const entry = this.script[this.index++];
    return {
      parsed: entry.parsed,
      rawText: entry.rawText ?? null,
      usage: entry.usage ?? { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
      model: entry.model ?? this.defaultModel,
      stopReason: 'tool_use',
      durationMs: 0
    };
  }
}
