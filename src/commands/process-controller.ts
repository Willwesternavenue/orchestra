import { spawn } from 'node:child_process';

export type ProcessOutcome = {
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  cancelled: boolean;
  duration_ms: number;
};

export type RunningProcess = {
  pid: number | undefined;
  cancel(): void;
  done: Promise<ProcessOutcome>;
};

export function runProcess(opts: {
  executablePath: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
  graceMs: number;
  onStdout: (chunk: Buffer) => void;
  onStderr: (chunk: Buffer) => void;
}): RunningProcess {
  const startedAt = Date.now();
  const child = spawn(opts.executablePath, opts.args, {
    cwd: opts.cwd,
    env: opts.env as NodeJS.ProcessEnv,
    detached: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let timedOut = false;
  let cancelled = false;
  let graceTimer: NodeJS.Timeout | null = null;

  const killGroup = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      try { child.kill(signal); } catch { /* already gone */ }
    }
  };

  const terminate = (): void => {
    killGroup('SIGTERM');
    graceTimer = setTimeout(() => killGroup('SIGKILL'), opts.graceMs);
    graceTimer.unref();
  };

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, opts.timeoutMs);
  timeoutTimer.unref();

  child.stdout?.on('data', opts.onStdout);
  child.stderr?.on('data', opts.onStderr);

  const done = new Promise<ProcessOutcome>((resolve, reject) => {
    child.on('error', (error) => {
      clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve({
        exit_code: code,
        signal: signal ?? null,
        timed_out: timedOut,
        cancelled,
        duration_ms: Date.now() - startedAt
      });
    });
  });

  return {
    pid: child.pid,
    cancel(): void {
      cancelled = true;
      terminate();
    },
    done
  };
}
