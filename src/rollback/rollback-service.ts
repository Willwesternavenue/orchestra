import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { OrchestratorError } from '../domain/errors.js';
import { matchesAny } from '../domain/glob.js';
import { assertSafeRelativePath, assertInsideRoot } from '../workspace/path-safety.js';
import { createDatabaseAdapter } from '../database-adapters/test-database-adapter.js';

const TERMINAL_JOB_STATUSES = new Set(['INPUT_REJECTED', 'PLAN_REJECTED', 'COMPLETED', 'COST_LIMIT_REACHED', 'CANCELLED', 'FAILED_SAFE']);

export class RollbackService {
  private readonly store: any;
  private readonly config: any;
  private readonly jobs: any;
  private readonly git: any;
  private readonly locks: any;
  private readonly commands: any;
  private readonly workspaces: any;
  private readonly operations: any;

  constructor(deps: { store: any; config: any; jobs: any; git: any; locks: any; commands: any; workspaces: any; operations: any }) {
    this.store = deps.store;
    this.config = deps.config;
    this.jobs = deps.jobs;
    this.git = deps.git;
    this.locks = deps.locks;
    this.commands = deps.commands;
    this.workspaces = deps.workspaces;
    this.operations = deps.operations;
  }

  private protectedPatterns(): string[] {
    return ['.git/**', '.git', '.orchestrator-test-db/**', '.orchestrator-test-db', ...(this.config.rollback?.protected_paths ?? [])];
  }

  private event(jobId: string, taskId: string | null, type: string, actor: string, metadata: Record<string, unknown>): void {
    this.store.insertEvent({
      id: `EVT-${randomUUID()}`, job_id: jobId, task_id: taskId, type, actor,
      timestamp: new Date().toISOString(), metadata
    });
  }

  async rollback(request: { jobId: string; checkpointId: string; actor: string; reason: string; taskId?: string | null; attempt?: number | string }): Promise<any> {
    const { jobId, checkpointId, actor, reason } = request;
    const taskId = request.taskId ?? null;
    const attempt = request.attempt ?? 'manual';

    const job = this.jobs.get(jobId);
    if (TERMINAL_JOB_STATUSES.has(job.status)) {
      throw new OrchestratorError('ROLLBACK_PRECONDITION_FAILED', `Job is terminal: ${job.status}`);
    }
    const checkpoint = this.store.getCheckpoint(jobId, checkpointId);
    if (!checkpoint || checkpoint.status !== 'VALID') {
      throw new OrchestratorError('ROLLBACK_PRECONDITION_FAILED', `Checkpoint is missing or invalid: ${checkpointId}`);
    }
    const workspace = this.workspaces.get(jobId);
    if (this.store.countRunningCommands(jobId) > 0) {
      throw new OrchestratorError('ROLLBACK_PRECONDITION_FAILED', 'A command is still running for this job');
    }
    this.git.run(workspace.repository_path, ['cat-file', '-e', checkpoint.commit_sha]);
    this.git.assertCommitState(workspace.repository_path, workspace.branch_name);

    return this.locks.withLock(jobId, 'ROLLBACK', workspace.id, async () =>
      this.operations.wrap('ROLLBACK', { jobId, workspaceId: workspace.id, request: { checkpoint_id: checkpointId } }, async () => {
      const now = () => new Date().toISOString();
      const runId = `RB-${randomUUID()}`;
      const sourceSha = this.git.revParse(workspace.repository_path);
      this.store.updateWorkspace({ id: workspace.id, status: 'ROLLING_BACK', current_commit_sha: sourceSha, updated_at: now() });
      this.store.insertRollbackRun({
        id: runId, job_id: jobId, workspace_id: workspace.id, checkpoint_id: checkpointId,
        source_commit_sha: sourceSha, target_commit_sha: checkpoint.commit_sha, status: 'STARTED',
        removed_untracked_json: '[]', evidence_path: null, started_at: now(), completed_at: null, error_code: null
      });
      this.event(jobId, taskId, 'ROLLBACK_STARTED', actor, { rollback_run_id: runId, checkpoint_id: checkpointId, target_commit_sha: checkpoint.commit_sha, reason });

      let resetDone = false;
      try {
        // 証拠保存(reset 前)
        const evidencePath = join(this.config.storage.home_path, 'orchestrator-output', jobId, 'attempts', `${taskId ?? 'job'}-${attempt}`);
        mkdirSync(evidencePath, { recursive: true });
        const entries = this.git.statusEntries(workspace.repository_path);
        writeFileSync(join(evidencePath, 'status.txt'), this.git.run(workspace.repository_path, ['status', '--porcelain']).stdout);
        writeFileSync(join(evidencePath, 'diff.patch'), this.git.diffHead(workspace.repository_path));
        writeFileSync(join(evidencePath, 'untracked.txt'), entries.filter((e: any) => e.x === '?' && e.y === '?').map((e: any) => e.path).join('\n'));
        writeFileSync(join(evidencePath, 'meta.json'), JSON.stringify({
          job_id: jobId, task_id: taskId, checkpoint_id: checkpointId,
          source_commit_sha: sourceSha, target_commit_sha: checkpoint.commit_sha,
          reason, attempt, created_at: now()
        }, null, 2));
        this.store.db.prepare('UPDATE rollback_runs SET evidence_path = ? WHERE id = ?').run(evidencePath, runId);
        this.event(jobId, taskId, 'ROLLBACK_EVIDENCE_SAVED', actor, { rollback_run_id: runId, evidence_path: evidencePath });

        // reset --hard
        this.git.resetHard(workspace.repository_path, checkpoint.commit_sha);
        resetDone = true;

        // 検証付き untracked 除去
        const removed: string[] = [];
        for (const entry of this.git.statusEntries(workspace.repository_path)) {
          if (!(entry.x === '?' && entry.y === '?')) continue;
          const rel = entry.path;
          if (matchesAny(rel, this.protectedPatterns())) continue;
          assertSafeRelativePath(rel);
          const abs = assertInsideRoot(join(workspace.repository_path, rel), workspace.repository_path);
          const stat = lstatSync(abs);
          if (!stat.isFile() && !stat.isDirectory() && !stat.isSymbolicLink()) continue; // device 等は触らない
          rmSync(abs, { recursive: true, force: true });
          removed.push(rel);
        }
        this.event(jobId, taskId, 'UNTRACKED_FILES_REMOVED', actor, { rollback_run_id: runId, removed_count: removed.length });

        // DB 破棄 → migrations から再構築
        const manifest = JSON.parse(readFileSync(join(workspace.workspace_root, '.orchestrator/template-manifest.snapshot.json'), 'utf8'));
        const adapter = createDatabaseAdapter(manifest.database_adapter);
        const ctx = { repositoryPath: workspace.repository_path };
        try {
          await adapter.destroy(ctx);
          const dbState = await adapter.resetFromMigrations(ctx, checkpoint.commit_sha);
          this.event(jobId, taskId, 'TEST_DATABASE_RESET', actor, { rollback_run_id: runId, schema_version: dbState.schemaVersion });
        } catch (error) {
          throw new OrchestratorError('ROLLBACK_DB_RESET_FAILED', `Database reset failed: ${(error as Error).message}`);
        }

        // Smoke
        this.event(jobId, taskId, 'ROLLBACK_SMOKE_STARTED', actor, { rollback_run_id: runId, commands: manifest.rollback_smoke_commands ?? [] });
        for (const commandId of manifest.rollback_smoke_commands ?? []) {
          const run = await this.commands.run({ jobId, workspace, commandId, actor, reason: 'rollback smoke' });
          if (run.status !== 'SUCCEEDED') {
            throw new OrchestratorError('ROLLBACK_VALIDATION_FAILED', `Rollback smoke ${commandId} finished as ${run.status}`);
          }
        }

        // 最終検証(fake DB は untracked として現れるため除外して判定)
        const residue = this.git.statusEntries(workspace.repository_path)
          .filter((e: any) => e.path !== '.orchestrator-test-db' && !e.path.startsWith('.orchestrator-test-db/'));
        const head = this.git.revParse(workspace.repository_path);
        if (residue.length > 0 || head !== checkpoint.commit_sha) {
          throw new OrchestratorError('ROLLBACK_VALIDATION_FAILED', `Verification failed: clean=${residue.length === 0} head=${head}`);
        }

        this.store.updateWorkspace({ id: workspace.id, status: 'READY', current_commit_sha: head, updated_at: now() });
        this.store.updateJobGitInfo({ id: jobId, branch_name: workspace.branch_name, current_commit: head, updated_at: now() });
        const record = this.store.updateRollbackRun({
          id: runId, status: 'COMPLETED', removed_untracked_json: JSON.stringify(removed), completed_at: now(), error_code: null
        }, {
          id: `EVT-${randomUUID()}`, job_id: jobId, task_id: taskId, type: 'ROLLBACK_COMPLETED', actor,
          timestamp: now(), metadata: { rollback_run_id: runId, checkpoint_id: checkpointId, commit_sha: head }
        });
        return record;
      } catch (error) {
        const code = (error as OrchestratorError).code ?? 'ROLLBACK_GIT_FAILED';
        if (!resetDone) {
          this.store.updateWorkspace({ id: workspace.id, status: 'READY', current_commit_sha: sourceSha, updated_at: now() });
          this.store.updateRollbackRun({ id: runId, status: 'FAILED', removed_untracked_json: '[]', completed_at: now(), error_code: code });
        } else {
          this.store.updateWorkspace({ id: workspace.id, status: 'BROKEN', current_commit_sha: this.git.revParse(workspace.repository_path), updated_at: now() });
          this.store.updateRollbackRun({ id: runId, status: code === 'ROLLBACK_VALIDATION_FAILED' ? 'VALIDATION_FAILED' : 'FAILED', removed_untracked_json: '[]', completed_at: now(), error_code: code });
          this.event(jobId, taskId, 'ROLLBACK_VALIDATION_FAILED', actor, { rollback_run_id: runId, error_code: code, message: (error as Error).message });
          const current = this.jobs.get(jobId).status;
          if (!TERMINAL_JOB_STATUSES.has(current) && current !== 'HUMAN_INTERVENTION_REQUIRED') {
            this.jobs.transition(jobId, 'HUMAN_INTERVENTION_REQUIRED', { actor, reason: `rollback failed: ${code}` });
          }
        }
        throw error;
      }
      })
    );
  }
}
