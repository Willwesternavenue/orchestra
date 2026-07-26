// @ts-nocheck
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { OrchestratorError } from '../domain/errors.js';

export class FakeProvider {
  private readonly script: any[];
  private index = 0;
  private readonly defaultModel: string;
  private cfgRaw: any;
  private builderModel: string;
  private builderScript: any[] | null = null;
  private builderIndex = 0;
  private toolUseSeq = 0;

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
    this.cfgRaw = config;
    this.builderModel = config.providers?.anthropic?.model_by_role?.BUILDER ?? 'fake-builder-model';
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

  private loadBuilderScript(): any[] {
    if (this.builderScript) return this.builderScript;
    const raw = this.cfgRaw?.providers?.fake?.builder_script_path;
    if (!raw) throw new OrchestratorError('MODEL_PROVIDER_ERROR', 'fake provider requires providers.fake.builder_script_path for converse()');
    const path = isAbsolute(raw) ? raw : resolve(this.cfgRaw?.project_root ?? process.cwd(), raw);
    let parsed;
    try { parsed = JSON.parse(readFileSync(path, 'utf8')); }
    catch (e) { throw new OrchestratorError('MODEL_PROVIDER_ERROR', `fake builder script unreadable: ${(e as Error).message}`); }
    if (!Array.isArray(parsed)) throw new OrchestratorError('MODEL_PROVIDER_ERROR', 'fake builder script must be a JSON array');
    this.builderScript = parsed;
    return parsed;
  }

  async converse(request: any): Promise<any> {
    const script = this.loadBuilderScript();
    if (this.builderIndex >= script.length) {
      throw new OrchestratorError('MODEL_PROVIDER_ERROR', 'fake builder script exhausted');
    }
    const entry = script[this.builderIndex++];
    const toolUses = (entry.toolUses ?? []).map((t: any) => ({
      id: t.id ?? `tu-${++this.toolUseSeq}`, name: t.name, input: t.input ?? {}
    }));
    const content: any[] = [];
    if (entry.text) content.push({ type: 'text', text: entry.text });
    for (const tu of toolUses) content.push({ type: 'tool_use', id: tu.id, name: tu.name, input: tu.input });
    return {
      text: entry.text ?? null,
      toolUses,
      content,
      usage: entry.usage ?? { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
      model: entry.model ?? this.builderModel,
      stopReason: entry.stopReason ?? (toolUses.length > 0 ? 'tool_use' : 'end_turn')
    };
  }
}
