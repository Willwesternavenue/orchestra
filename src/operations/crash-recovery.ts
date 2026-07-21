import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

function isProcessAlive(pid: number | null): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export class CrashRecovery {
  private readonly store: any;
  private readonly config: any;
  private readonly jobs: any;
  private readonly workspaces: any;
  private readonly locks: any;

  constructor(deps: { store: any; config: any; jobs: any; workspaces: any; locks: any }) {
    this.store = deps.store;
    this.config = deps.config;
    this.jobs = deps.jobs;
    this.workspaces = deps.workspaces;
    this.locks = deps.locks;
  }

  private toHumanIntervention(jobId: string, reason: string, actor: string): void {
    const status = this.jobs.get(jobId).status;
    const terminal = ['INPUT_REJECTED', 'PLAN_REJECTED', 'COMPLETED', 'COST_LIMIT_REACHED', 'CANCELLED', 'FAILED_SAFE'];
    if (!terminal.includes(status) && status !== 'HUMAN_INTERVENTION_REQUIRED') {
      this.jobs.transition(jobId, 'HUMAN_INTERVENTION_REQUIRED', { actor, reason });
    }
  }

  recover(actor = 'RECOVERY'): { handled: Array<{ operation_id: string; type: string; action: string }> } {
    const handled: Array<{ operation_id: string; type: string; action: string }> = [];
    const ops = this.store.listOpenOperations();
    const now = () => new Date().toISOString();

    for (const op of ops) {
      if (op.type === 'WORKSPACE_PREPARE') {
        const tmpRoot = join(this.config.storage.home_path, this.config.workspace?.temporary_dir ?? 'tmp');
        if (existsSync(tmpRoot)) {
          for (const entry of readdirSync(tmpRoot)) {
            if (entry.startsWith('workspace-')) rmSync(join(tmpRoot, entry), { recursive: true, force: true });
          }
        }
        const record = this.store.getWorkspaceByJob(op.job_id);
        const finalRoot = this.workspaces.workspaceRootFor(op.job_id);
        let action = 'removed-temporary';
        if (!record && existsSync(finalRoot)) {
          this.toHumanIntervention(op.job_id, 'crash recovery: workspace directory exists without record', actor);
          action = 'human-intervention';
        } else if (record && record.status === 'PREPARING') {
          this.store.deleteWorkspace(record.id);
        }
        this.store.updateOperation({ id: op.id, status: 'FAILED', current_step: 'recovered', result_json: null, updated_at: now(), completed_at: now(), error_code: 'ORPHANED_BY_RESTART' });
        handled.push({ operation_id: op.id, type: op.type, action });
      } else if (op.type === 'COMMAND_RUN') {
        const runId = op.request?.command_run_id;
        const run = runId ? this.store.getCommandRun(runId) : null;
        let action = 'settled';
        if (run && (run.status === 'RUNNING' || run.status === 'QUEUED')) {
          if (isProcessAlive(run.pid)) {
            this.toHumanIntervention(op.job_id, 'crash recovery: command process may still be alive', actor);
            action = 'human-intervention';
          } else {
            this.store.updateCommandRun({ id: run.id, status: 'FAILED', exit_code: null, signal: null, timed_out: 0, cancelled: 0, stdout_bytes: run.stdout_bytes, stderr_bytes: run.stderr_bytes, ended_at: now(), duration_ms: run.duration_ms, error_code: 'ORPHANED_BY_RESTART' });
          }
        }
        this.store.updateOperation({ id: op.id, status: 'FAILED', current_step: 'recovered', result_json: null, updated_at: now(), completed_at: now(), error_code: 'ORPHANED_BY_RESTART' });
        handled.push({ operation_id: op.id, type: op.type, action });
      } else if (op.type === 'CHECKPOINT_CREATE') {
        let action = 'human-intervention';
        try {
          const workspace = this.workspaces.get(op.job_id);
          const head = this.store.db.prepare('SELECT current_commit FROM jobs WHERE id = ?').get(op.job_id)?.current_commit;
          if (head && this.store.findValidCheckpointByCommit(op.job_id, head)) {
            this.store.updateOperation({ id: op.id, status: 'COMPLETED', current_step: 'recovered', result_json: null, updated_at: now(), completed_at: now(), error_code: null });
            handled.push({ operation_id: op.id, type: op.type, action: 'confirmed-complete' });
            continue;
          }
          void workspace;
        } catch { /* fallthrough to intervention */ }
        this.toHumanIntervention(op.job_id, 'crash recovery: checkpoint operation interrupted (possible orphan commit)', actor);
        this.store.updateOperation({ id: op.id, status: 'COMPENSATION_REQUIRED', current_step: 'recovered', result_json: null, updated_at: now(), completed_at: now(), error_code: 'ORPHANED_BY_RESTART' });
        handled.push({ operation_id: op.id, type: op.type, action });
      } else if (op.type === 'ROLLBACK') {
        const record = this.store.getWorkspaceByJob(op.job_id);
        if (record) {
          this.store.updateWorkspace({ id: record.id, status: 'BROKEN', current_commit_sha: record.current_commit_sha, updated_at: now() });
        }
        this.toHumanIntervention(op.job_id, 'crash recovery: rollback interrupted', actor);
        this.store.updateOperation({ id: op.id, status: 'FAILED', current_step: 'recovered', result_json: null, updated_at: now(), completed_at: now(), error_code: 'ORPHANED_BY_RESTART' });
        handled.push({ operation_id: op.id, type: op.type, action: 'workspace-broken' });
      }
    }
    return { handled };
  }
}
