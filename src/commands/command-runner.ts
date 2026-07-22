import { accessSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { OrchestratorError } from '../domain/errors.js';
import { loadCommandPolicy, resolveCommand } from './command-policy.js';
import { runProcess } from './process-controller.js';
import type { RunningProcess } from './process-controller.js';
import { CommandLogWriter } from './log-writer.js';
import type { CommandPolicy, CommandRunRecord, WorkspaceRecord } from '../types.js';

function excerpt(path: string): string {
  try {
    return readFileSync(path, 'utf8').slice(0, 200);
  } catch {
    return '';
  }
}

export class CommandRunner {
  private readonly store: any;
  private readonly config: any;
  private readonly policyCache = new Map<string, CommandPolicy>();
  private readonly executableCache = new Map<string, { path: string; version: string }>();
  private readonly running = new Map<string, RunningProcess>();
  private readonly operations: any;

  constructor(deps: { store: any; config: any; operations: any }) {
    this.store = deps.store;
    this.config = deps.config;
    this.operations = deps.operations;
  }

  private policyFor(workspace: WorkspaceRecord): CommandPolicy {
    const cached = this.policyCache.get(workspace.id);
    if (cached) return cached;
    const policy = loadCommandPolicy(join(workspace.workspace_root, '.orchestrator/command-policy.snapshot.json'));
    this.policyCache.set(workspace.id, policy);
    return policy;
  }

  private resolveExecutable(name: string): { path: string; version: string } {
    const allowed: string[] = this.config.commands?.allowed_executables ?? ['git', 'node', 'npm', 'npx'];
    if (!allowed.includes(name)) {
      throw new OrchestratorError('COMMAND_NOT_ALLOWED', `Executable is not allowed: ${name}`);
    }
    const cached = this.executableCache.get(name);
    if (cached) return cached;
    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
      const candidate = join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        const version = spawnSync(candidate, ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? '';
        const resolved = { path: candidate, version };
        this.executableCache.set(name, resolved);
        return resolved;
      } catch {
        continue;
      }
    }
    throw new OrchestratorError('COMMAND_EXECUTABLE_NOT_FOUND', `Executable not found on PATH: ${name}`);
  }

  private buildEnv(): Record<string, string | undefined> {
    const isolatedHome = join(this.config.storage.home_path, this.config.workspace?.temporary_dir ?? 'tmp', 'home');
    mkdirSync(isolatedHome, { recursive: true });
    return {
      PATH: process.env.PATH,
      HOME: isolatedHome,
      CI: 'true',
      NODE_ENV: 'test',
      NO_COLOR: '1'
    };
  }

  private event(jobId: string, type: string, actor: string, metadata: Record<string, unknown>): void {
    this.store.insertEvent({
      id: `EVT-${randomUUID()}`, job_id: jobId, type, actor,
      timestamp: new Date().toISOString(), metadata
    });
  }

  async run(request: { jobId: string; workspace: WorkspaceRecord; commandId: string; actor: string; reason?: string }): Promise<CommandRunRecord> {
    const { jobId, workspace, commandId, actor } = request;
    const now = () => new Date().toISOString();
    const id = `CMD-${randomUUID()}`;

    let definition;
    try {
      const policy = this.policyFor(workspace);
      definition = resolveCommand(policy, commandId);
      if (definition.network !== false) {
        throw new OrchestratorError('COMMAND_NOT_ALLOWED', `Network commands are not executable in M1.5: ${commandId}`);
      }
    } catch (error) {
      this.event(jobId, 'TOOL_CALL_DENIED', actor, { command_id: commandId, error_code: (error as OrchestratorError).code ?? 'COMMAND_NOT_ALLOWED' });
      return this.store.insertCommandRun({
        id, job_id: jobId, workspace_id: workspace.id, command_id: commandId,
        executable_path: null, args_json: JSON.stringify([]), cwd: null,
        status: 'DENIED', exit_code: null, signal: null, timed_out: 0, cancelled: 0,
        stdout_path: null, stderr_path: null, stdout_bytes: null, stderr_bytes: null,
        started_at: now(), ended_at: now(), duration_ms: 0,
        error_code: (error as OrchestratorError).code ?? 'COMMAND_NOT_ALLOWED'
      });
    }

    let executable: { path: string; version: string };
    try {
      executable = this.resolveExecutable(definition.executable);
    } catch (error) {
      const code = (error && (error as any).code) ? (error as any).code : 'COMMAND_NOT_ALLOWED';
      this.event(jobId, 'TOOL_CALL_DENIED', actor, { command_id: commandId, error_code: code });
      return this.store.insertCommandRun({
        id, job_id: jobId, workspace_id: workspace.id, command_id: commandId,
        executable_path: null, args_json: JSON.stringify([]), cwd: null,
        status: 'DENIED', exit_code: null, signal: null, timed_out: 0, cancelled: 0,
        stdout_path: null, stderr_path: null, stdout_bytes: null, stderr_bytes: null,
        started_at: now(), ended_at: now(), duration_ms: 0,
        error_code: code
      });
    }
    this.event(jobId, 'TOOL_CALL_ALLOWED', actor, {
      command_id: commandId, executable_path: executable.path, executable_version: executable.version, reason: request.reason ?? null
    });

    const logDir = join(this.config.storage.home_path, this.config.commands?.log_dir ?? 'command-logs', jobId);
    let logLimitHit = false;
    const writer = new CommandLogWriter({
      dir: logDir, baseName: id,
      maxBytes: this.config.commands?.max_log_bytes ?? 10_485_760,
      onLimit: () => {
        logLimitHit = true;
        this.running.get(id)?.cancel();
      }
    });

    return this.operations.wrap('COMMAND_RUN', { jobId, workspaceId: workspace.id, request: { command_run_id: id, command_id: commandId } }, async () => {
      this.store.insertCommandRun({
        id, job_id: jobId, workspace_id: workspace.id, command_id: commandId,
        executable_path: executable.path, args_json: JSON.stringify(definition.fixed_args),
        cwd: workspace.repository_path, status: 'RUNNING', exit_code: null, signal: null,
        timed_out: 0, cancelled: 0, stdout_path: null, stderr_path: null,
        stdout_bytes: null, stderr_bytes: null, started_at: now(), ended_at: null,
        duration_ms: null, error_code: null
      });
      this.event(jobId, 'COMMAND_STARTED', actor, { command_run_id: id, command_id: commandId });

      try {
        // runProcess は同期的に throw しうる(spawn 失敗など)。RUNNING 行を insert 済みなので、
        // ここで throw させると command_runs が RUNNING のまま残り、countRunningCommands が永久化して
        // lock 回収 / rollback を恒久ブロックする。try 内に置き、下の catch で FAILED に settle する。
        const proc = runProcess({
          executablePath: executable.path,
          args: definition.fixed_args,
          cwd: workspace.repository_path,
          env: this.buildEnv(),
          timeoutMs: definition.timeout_seconds * 1000,
          graceMs: (this.config.commands?.termination_grace_seconds ?? 5) * 1000,
          onStdout: (chunk) => writer.writeStdout(chunk),
          onStderr: (chunk) => writer.writeStderr(chunk)
        });
        this.running.set(id, proc);
        this.store.db.prepare('UPDATE command_runs SET pid = ? WHERE id = ?').run(proc.pid ?? null, id);

        const outcome = await proc.done;
        const logs = await writer.close();
        let status: CommandRunRecord['status'];
        let errorCode: string | null = null;
        if (logLimitHit) {
          status = 'FAILED';
          errorCode = 'COMMAND_LOG_LIMIT';
        } else if (outcome.cancelled) {
          status = 'CANCELLED';
          errorCode = 'COMMAND_CANCELLED';
        } else if (outcome.timed_out) {
          status = 'TIMED_OUT';
          errorCode = 'COMMAND_TIMEOUT';
        } else if (outcome.exit_code === 0) {
          status = 'SUCCEEDED';
        } else {
          status = 'FAILED';
          errorCode = 'COMMAND_FAILED';
        }
        const record = this.store.updateCommandRun({
          id, status, exit_code: outcome.exit_code, signal: outcome.signal,
          timed_out: outcome.timed_out ? 1 : 0, cancelled: outcome.cancelled ? 1 : 0,
          stdout_bytes: logs.stdout_bytes, stderr_bytes: logs.stderr_bytes,
          ended_at: now(), duration_ms: outcome.duration_ms, error_code: errorCode
        });
        // stdout/stderr の path は insert 時 null なので、確定値で上書き
        this.store.db.prepare('UPDATE command_runs SET stdout_path = ?, stderr_path = ? WHERE id = ?')
          .run(logs.stdout_path, logs.stderr_path, id);
        const eventType = status === 'SUCCEEDED' ? 'COMMAND_COMPLETED'
          : status === 'TIMED_OUT' ? 'COMMAND_TIMED_OUT'
          : status === 'CANCELLED' ? 'COMMAND_CANCELLED'
          : 'COMMAND_FAILED';
        this.event(jobId, eventType, actor, {
          command_run_id: id, command_id: commandId, status, exit_code: outcome.exit_code,
          duration_ms: outcome.duration_ms, stdout_bytes: logs.stdout_bytes, stderr_bytes: logs.stderr_bytes,
          stdout_excerpt: excerpt(logs.stdout_path), stderr_excerpt: excerpt(logs.stderr_path)
        });
        return this.store.getCommandRun(id);
      } catch (error) {
        try { await writer.close(); } catch { /* ignore */ }
        this.store.updateCommandRun({
          id, status: 'FAILED', exit_code: null, signal: null, timed_out: 0, cancelled: 0,
          stdout_bytes: null, stderr_bytes: null, ended_at: now(),
          duration_ms: 0, error_code: 'COMMAND_FAILED'
        });
        this.event(jobId, 'COMMAND_FAILED', actor, {
          command_run_id: id, command_id: commandId, status: 'FAILED',
          error_code: 'COMMAND_FAILED', error: (error as Error).message
        });
        return this.store.getCommandRun(id);
      } finally {
        this.running.delete(id);
      }
    });
  }

  async cancel(commandRunId: string): Promise<void> {
    this.running.get(commandRunId)?.cancel();
  }

  get(commandRunId: string): CommandRunRecord {
    const record = this.store.getCommandRun(commandRunId);
    if (!record) throw new OrchestratorError('COMMAND_NOT_ALLOWED', `Command run not found: ${commandRunId}`);
    return record;
  }
}
