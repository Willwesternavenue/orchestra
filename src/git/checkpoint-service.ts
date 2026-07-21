import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { matchesAny, DEFAULT_FORBIDDEN_GLOBS } from '../domain/glob.js';
import { OrchestratorError } from '../domain/errors.js';
import { createDatabaseAdapter } from '../database-adapters/test-database-adapter.js';
import type { CheckpointType } from '../types.js';

export class CheckpointService {
  store: any;
  config: any;
  jobs: any;
  git: any;
  tasks: any;
  workspaces: any;
  locks: any;
  commands: any;

  constructor(options: { store: any; config: any; jobs: any; git: any; tasks: any; workspaces: any; locks: any; commands: any }) {
    this.store = options.store;
    this.config = options.config;
    this.jobs = options.jobs;
    this.git = options.git;
    this.tasks = options.tasks;
    this.workspaces = options.workspaces;
    this.locks = options.locks;
    this.commands = options.commands;
  }

  async create(input: { jobId: string; taskId: string | null; type: CheckpointType; actor: string }): Promise<any> {
    const { jobId, taskId, type, actor } = input;
    const workspace = this.workspaces.get(jobId);
    return this.locks.withLock(jobId, 'CHECKPOINT_CREATE', workspace.id, async () => {
      const reject = (code: string, message: string): never => {
        this.store.insertEvent({
          id: `EVT-${randomUUID()}`, job_id: jobId, task_id: taskId, type: 'CHECKPOINT_REJECTED',
          actor, timestamp: new Date().toISOString(), metadata: { reason: code, message }
        });
        throw new OrchestratorError(code, message);
      };

      try {
        this.git.assertCommitState(workspace.repository_path, workspace.branch_name);
      } catch (error) {
        reject((error && (error as any).code) ? (error as any).code : 'CHECKPOINT_INVALID', (error as Error).message);
      }
      const sha = this.git.revParse(workspace.repository_path);
      if (this.git.statusEntries(workspace.repository_path).length > 0) {
        reject('CHECKPOINT_DIRTY_WORKTREE', 'Working tree must be clean (no changes, no untracked files)');
      }
      if (this.store.findValidCheckpointByCommit(jobId, sha)) {
        reject('CHECKPOINT_INVALID', `A valid checkpoint already exists for commit ${sha}`);
      }

      const manifest = JSON.parse(readFileSync(join(workspace.workspace_root, '.orchestrator/template-manifest.snapshot.json'), 'utf8'));
      const adapter = createDatabaseAdapter(manifest.database_adapter);
      const ctx = { repositoryPath: workspace.repository_path };
      let schemaVersion = await adapter.currentSchemaVersion(ctx);
      if (schemaVersion === null) {
        schemaVersion = (await adapter.provision(ctx)).schemaVersion;
      }

      for (const commandId of manifest.rollback_smoke_commands ?? []) {
        const run = await this.commands.run({ jobId, workspace, commandId, actor, reason: `checkpoint smoke (${type})` });
        if (run.status !== 'SUCCEEDED') {
          reject('CHECKPOINT_SMOKE_FAILED', `Smoke command ${commandId} finished as ${run.status}`);
        }
      }

      const now = new Date().toISOString();
      const checkpointId = `CP-${String(this.store.nextCheckpointSeq(jobId)).padStart(4, '0')}`;
      return this.store.insertCheckpoint({
        job_id: jobId, checkpoint_id: checkpointId, task_id: taskId, commit_sha: sha,
        gate_status: type === 'TEMPLATE_BASELINE' ? 'SEED' : 'TASK_GREEN',
        workspace_id: workspace.id, branch_name: workspace.branch_name,
        git_tree_sha: this.git.treeSha(workspace.repository_path), type, status: 'VALID',
        database_schema_version: schemaVersion,
        smoke_command_ids: manifest.rollback_smoke_commands ?? [], created_at: now
      }, {
        id: `EVT-${randomUUID()}`, job_id: jobId, task_id: taskId, type: 'CHECKPOINT_CREATED',
        actor, timestamp: now, metadata: { checkpoint_id: checkpointId, commit_sha: sha, type }
      });
    });
  }

  async commitTask(jobId: string, taskId: string, actor = 'RUNNER'): Promise<any> {
    const task = this.tasks.get(jobId, taskId);
    if (task.status !== 'PASSED') throw new Error(`Task must be PASSED to commit, was ${task.status}`);
    const workspacePath = this.workspaces.pathFor(jobId);

    const entries = this.git.statusEntries(workspacePath);
    if (entries.length === 0) throw new Error(`Task ${taskId} has no changes to commit`);
    const changes = entries.flatMap((entry: any) => (entry.origPath ? [entry.origPath, entry.path] : [entry.path]));
    const forbidden = [...task.forbidden_globs, ...DEFAULT_FORBIDDEN_GLOBS];
    for (const path of changes) {
      if (!matchesAny(path, task.allowed_write_globs) || matchesAny(path, forbidden)) {
        throw new Error(`Change is outside allowed write scope: ${path}`);
      }
    }

    this.git.add(workspacePath, changes);
    this.git.commit(workspacePath, `feat(${taskId}): ${task.title}\n\nJob: ${jobId}\nTask: ${taskId}`);
    const sha = this.git.revParse(workspacePath);
    const now = new Date().toISOString();

    const checkpoint = await this.create({ jobId, taskId, type: 'TASK_GREEN', actor });

    this.store.updateJobGitInfo({
      id: jobId,
      branch_name: this.jobs.get(jobId).branch_name,
      current_commit: sha,
      updated_at: now
    });
    this.tasks.setStatus(jobId, taskId, 'COMMITTED', {
      actor, metadata: { checkpoint_id: checkpoint.checkpoint_id, commit_sha: sha }
    });
    this.tasks.setCheckpoint(jobId, taskId, checkpoint.checkpoint_id);
    return checkpoint;
  }

  rollback(jobId: string, options: any): any {
    const { taskId, checkpointId, reason, attempt, actor = 'RUNNER' } = options;
    const checkpoint = this.store.getCheckpoint(jobId, checkpointId);
    if (!checkpoint) throw new Error(`Checkpoint not found: ${jobId}/${checkpointId}`);
    const workspacePath = this.workspaces.pathFor(jobId);
    const now = () => new Date().toISOString();

    const evidencePath = join(
      this.config.storage.home_path, 'orchestrator-output', jobId,
      'attempts', `${taskId ?? 'job'}-${attempt ?? 0}`
    );
    mkdirSync(evidencePath, { recursive: true });
    writeFileSync(join(evidencePath, 'diff.patch'), this.git.diffHead(workspacePath));
    writeFileSync(join(evidencePath, 'untracked.txt'), this.git.statusPorcelain(workspacePath).join('\n'));
    writeFileSync(join(evidencePath, 'meta.json'), JSON.stringify({
      job_id: jobId, task_id: taskId ?? null, checkpoint_id: checkpointId,
      commit_sha: checkpoint.commit_sha, reason: reason ?? null,
      attempt: attempt ?? null, created_at: now()
    }, null, 2));

    this.store.insertEvent({
      id: `EVT-${randomUUID()}`, job_id: jobId, task_id: taskId ?? null,
      type: 'ROLLBACK_STARTED', actor, timestamp: now(),
      metadata: { checkpoint_id: checkpointId, commit_sha: checkpoint.commit_sha, reason: reason ?? null }
    });

    try {
      this.git.resetHard(workspacePath, checkpoint.commit_sha);
      this.git.clean(workspacePath);
      const clean = this.git.statusPorcelain(workspacePath).length === 0;
      const head = this.git.revParse(workspacePath);
      if (!clean || head !== checkpoint.commit_sha) {
        throw new Error(`Rollback verification failed: clean=${clean} head=${head}`);
      }
    } catch (error) {
      this.store.insertEvent({
        id: `EVT-${randomUUID()}`, job_id: jobId, task_id: taskId ?? null,
        type: 'ROLLBACK_FAILED', actor, timestamp: now(),
        metadata: { checkpoint_id: checkpointId, error: (error as Error).message }
      });
      throw error;
    }

    this.store.insertEvent({
      id: `EVT-${randomUUID()}`, job_id: jobId, task_id: taskId ?? null,
      type: 'ROLLBACK_COMPLETED', actor, timestamp: now(),
      metadata: { checkpoint_id: checkpointId, commit_sha: checkpoint.commit_sha, evidence_path: evidencePath }
    });
    return { evidence_path: evidencePath, commit_sha: checkpoint.commit_sha };
  }
}
