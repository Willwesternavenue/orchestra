// @ts-nocheck
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { TOOL_DEFINITIONS, executeTool } from './builder-tools.js';
import { computeCostJpy } from '../providers/cost.js';

const HERE = dirname(fileURLToPath(import.meta.url));

export class BuilderService {
  store; config; jobs; commands; workspaces; provider;

  constructor(deps: any) {
    this.store = deps.store;
    this.config = deps.config;
    this.jobs = deps.jobs;
    this.commands = deps.commands;
    this.workspaces = deps.workspaces;
    // Optional: built lazily in build() so app init never constructs a provider.
    // Constructing a provider eagerly (e.g. FakeProvider) reads a script file
    // relative to project_root and would break app init in every non-builder harness.
    this.provider = deps.provider;
  }

  private async lazyProvider(): Promise<any> {
    const { createProvider } = await import('../providers/provider.js');
    return createProvider(this.config);
  }

  // Prompt assets ship with the repo, not the per-job project_root. Resolve them
  // module-relative (dist/src/builder -> repo root is 3 up), falling back to
  // project_root for source-tree / alternate layouts.
  private assetPath(rel: string): string {
    const moduleRel = resolve(HERE, '../../../', rel);
    if (existsSync(moduleRel)) return moduleRel;
    return resolve(this.config.project_root ?? process.cwd(), rel);
  }

  private commandCatalog(workspace: any): string {
    try {
      const policy = JSON.parse(readFileSync(join(workspace.workspace_root, '.orchestrator/command-policy.snapshot.json'), 'utf8'));
      return Object.entries(policy.commands ?? {})
        .map(([id, d]: any) => `- ${id}: ${d.executable} ${(d.fixed_args || []).join(' ')} (network=${d.network}, mutates_files=${d.mutates_files})`)
        .join('\n');
    } catch {
      return '(command policy unavailable)';
    }
  }

  private renderSystem(task: any, workspace: any): string {
    const template = readFileSync(this.assetPath('prompts/builder-agent.md'), 'utf8');
    return template
      .replace('{{TASK}}', JSON.stringify({
        task_id: task.id, title: task.title, type: task.type,
        requirement_ids: task.requirement_ids ?? [], acceptance_test_ids: task.acceptance_test_ids ?? []
      }, null, 2))
      .replace('{{ALLOWED_WRITE_GLOBS}}', (task.allowed_write_globs ?? []).join(', '))
      .replace('{{COMMAND_CATALOG}}', this.commandCatalog(workspace))
      .replace('{{COMPLETION_COMMAND_IDS}}', (task.command_ids ?? []).join(', '));
  }

  async build(input: { jobId: string; task: any; workspace: any; actor?: string }): Promise<any> {
    const { jobId, task, workspace } = input;
    const actor = input.actor ?? 'BUILDER';
    const provider = this.provider ?? (await this.lazyProvider());
    const maxTurns = this.config.builder?.max_turns ?? 12;

    const system = this.renderSystem(task, workspace);
    const firstUser = `Implement ${task.id} ("${task.title}") in this repository. Write only inside the allowed globs, then call finish.`;
    const messages: any[] = [{ role: 'user', content: firstUser }];
    const ctx = {
      repositoryPath: workspace.repository_path,
      jobId, workspace, task, actor,
      commands: this.commands,
      maxReadBytes: this.config.builder?.max_read_bytes ?? 65536
    };

    const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 };
    const startedAt = new Date().toISOString();
    let turns = 0;
    let finished = false;
    let summary: string | null = null;
    let model = 'unknown';

    try {
      while (turns < maxTurns) {
        const turn = await provider.converse({
          role: 'BUILDER', system, messages, tools: TOOL_DEFINITIONS,
          maxOutputTokens: this.config.providers?.anthropic?.max_output_tokens ?? 8192,
          timeoutSeconds: this.config.providers?.anthropic?.timeout_seconds ?? 120,
          metadata: { jobId, taskId: task.id }
        });
        turns++;
        model = turn.model ?? model;
        usage.input_tokens += turn.usage?.input_tokens ?? 0;
        usage.output_tokens += turn.usage?.output_tokens ?? 0;
        usage.cache_read_tokens += turn.usage?.cache_read_tokens ?? 0;
        // Echo the assistant's raw content blocks back into the transcript so a real
        // multi-turn API call stays well-formed (the next request's messages array
        // must alternate user/assistant with the assistant turn exactly as returned).
        messages.push({ role: 'assistant', content: turn.content ?? [] });

        if (!turn.toolUses || turn.toolUses.length === 0) break;

        const results: any[] = [];
        for (const toolUse of turn.toolUses) {
          const outcome = await executeTool(toolUse, ctx);
          results.push({ type: 'tool_result', tool_use_id: toolUse.id, content: outcome.content, is_error: outcome.isError });
          if (outcome.finished) { finished = true; summary = outcome.summary ?? null; }
        }
        messages.push({ role: 'user', content: results });
        if (finished) break;
      }
    } catch (error: any) {
      // Provider failure mid-loop: still record what usage/cost was accrued from
      // completed turns (status FAILED, not silently discarded) and emit
      // AGENT_RUN_FAILED, then rethrow so the caller (build-runner) can route this
      // into the normal task failure/retry/escalation path instead of the job
      // getting wedged in RUNNING.
      this.recordRun({
        jobId, task, provider, model, system, firstUser, usage, startedAt, turns,
        finished, summary, status: 'FAILED'
      });
      this.store.insertEvent({
        id: `EVT-${randomUUID()}`, job_id: jobId, task_id: task.id, type: 'AGENT_RUN_FAILED', actor: 'BUILDER',
        timestamp: new Date().toISOString(),
        metadata: { role: 'BUILDER', error_code: error?.code ?? 'MODEL_PROVIDER_ERROR', message: error?.message ?? String(error) }
      });
      throw error;
    }

    this.recordRun({ jobId, task, provider, model, system, firstUser, usage, startedAt, turns, finished, summary, status: 'OK' });
    return { turns, finished, summary, usage, model };
  }

  private recordRun(input: any): void {
    const { jobId, task, provider, model, system, firstUser, usage, startedAt, turns, finished, summary, status } = input;
    const endedAt = new Date().toISOString();
    const job = this.jobs.get(jobId);
    const promptHash = createHash('sha256').update(`${system}\n${firstUser}`).digest('hex');
    const cost = computeCostJpy(model, usage, this.config.providers?.pricing ?? {}, job.fx_rate_to_jpy);
    this.store.insertAgentRun({
      id: `AGR-${randomUUID()}`, job_id: jobId, task_id: task.id, role: 'BUILDER',
      provider: provider?.constructor?.name === 'AnthropicAdapter' ? 'anthropic' : 'fake',
      model, prompt_hash: promptHash, status: status ?? 'OK',
      started_at: startedAt, ended_at: endedAt,
      usage_json: JSON.stringify(usage), cost_json: JSON.stringify(cost),
      created_at: endedAt
    }, {
      id: `EVT-${randomUUID()}`, job_id: jobId, task_id: task.id,
      type: 'AGENT_RUN_COMPLETED', actor: 'BUILDER', timestamp: endedAt,
      metadata: { role: 'BUILDER', model, prompt_hash: promptHash, usage, cost_jpy: cost.cost_jpy, turns, finished, summary }
    });
  }
}
