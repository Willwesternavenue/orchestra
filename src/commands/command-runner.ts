// @ts-nocheck
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

function isAllowed(command: string, allowedCommands: string[]): boolean {
  return allowedCommands.some((entry) => command === entry || command.startsWith(`${entry} `));
}

export class CommandRunner {
  store: any;
  config: any;

  constructor(store: any, config: any) {
    this.store = store;
    this.config = config;
  }

  run(input: any): any {
    const { jobId, taskId, cwd, command, actor } = input;
    const timeoutSeconds = input.timeoutSeconds ?? this.config.runtime.command_timeout_seconds ?? 600;
    const allowedCommands = input.allowedCommands ?? [];
    const now = () => new Date().toISOString();

    if (!isAllowed(command, allowedCommands)) {
      this.store.insertEvent({
        id: `EVT-${randomUUID()}`,
        job_id: jobId,
        task_id: taskId ?? null,
        type: 'TOOL_CALL_DENIED',
        actor,
        timestamp: now(),
        metadata: { command, allowed_commands: allowedCommands }
      });
      return { status: 'DENIED', exitCode: null, stdout: '', stderr: '', durationMs: 0, command };
    }

    const argv = command.split(/\s+/);
    // 親プロセスの test runner コンテキストを子コマンドへ継承させない
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('NODE_TEST')) delete env[key];
    }
    const startedAt = Date.now();
    const result = spawnSync(argv[0], argv.slice(1), {
      cwd,
      env,
      encoding: 'utf8',
      timeout: timeoutSeconds * 1000,
      killSignal: 'SIGKILL'
    });
    const durationMs = Date.now() - startedAt;
    const timedOut = result.error?.code === 'ETIMEDOUT';
    const status = timedOut ? 'TIMEOUT' : result.status === 0 ? 'OK' : 'FAILED';

    this.store.insertEvent({
      id: `EVT-${randomUUID()}`,
      job_id: jobId,
      task_id: taskId ?? null,
      type: 'TOOL_CALL_ALLOWED',
      actor,
      timestamp: now(),
      metadata: { command, status, exit_code: result.status ?? null, duration_ms: durationMs }
    });

    return {
      status,
      exitCode: result.status ?? null,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      durationMs,
      command
    };
  }
}
