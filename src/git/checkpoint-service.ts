import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { matchesAny, isForbiddenPath, DEFAULT_FORBIDDEN_GLOBS } from '../domain/glob.js';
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
  operations: any;

  constructor(options: { store: any; config: any; jobs: any; git: any; tasks: any; workspaces: any; locks: any; commands: any; operations: any }) {
    this.store = options.store;
    this.config = options.config;
    this.jobs = options.jobs;
    this.git = options.git;
    this.tasks = options.tasks;
    this.workspaces = options.workspaces;
    this.locks = options.locks;
    this.commands = options.commands;
    this.operations = options.operations;
  }

  async create(input: { jobId: string; taskId: string | null; type: CheckpointType; actor: string }): Promise<any> {
    const workspace = this.workspaces.get(input.jobId);
    return this.locks.withLock(input.jobId, 'CHECKPOINT_CREATE', workspace.id, async () =>
      this.operations.wrap('CHECKPOINT_CREATE', { jobId: input.jobId, workspaceId: workspace.id }, async () =>
        this.createCheckpointRecord(input)
      )
    );
  }

  // lock / operation の外で checkpoint を検証・生成する内部本体。
  // 単体生成は create()(lock+operation を自前で張る)経由、commitTask は commit を含む
  // 自前の operation の中からこれを直接呼び、operation が commit を覆うようにする(孤児コミット防止)。
  private async createCheckpointRecord(input: { jobId: string; taskId: string | null; type: CheckpointType; actor: string }): Promise<any> {
    const { jobId, taskId, type, actor } = input;
    const workspace = this.workspaces.get(jobId);
    {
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
    }
  }

  async commitTask(jobId: string, taskId: string, actor = 'RUNNER'): Promise<any> {
    const task = this.tasks.get(jobId, taskId);
    if (task.status !== 'PASSED') throw new Error(`Task must be PASSED to commit, was ${task.status}`);
    const workspacePath = this.workspaces.pathFor(jobId);

    // Use statusEntriesAll (--untracked-files=all), not statusEntries: the default
    // --untracked-files=normal collapses a newly created untracked directory to a
    // single `?? dir/` entry, so the scope/forbidden check below would never see e.g.
    // `dir/.env` created directly by model-authored run_command/verify_tests code
    // (which is not filesystem-sandboxed and can bypass write_file entirely).
    const entries = this.git.statusEntriesAll(workspacePath);
    if (entries.length === 0) throw new Error(`Task ${taskId} has no changes to commit`);
    const changes = entries.flatMap((entry: any) => (entry.origPath ? [entry.origPath, entry.path] : [entry.path]));
    const forbidden = [...task.forbidden_globs, ...DEFAULT_FORBIDDEN_GLOBS];
    for (const path of changes) {
      // isForbiddenPath is filesystem-equivalence-aware (case folding + NFKC), unlike a
      // plain matchesAny — see src/domain/glob.ts. The allow-glob check stays a plain
      // matchesAny (unchanged).
      if (!matchesAny(path, task.allowed_write_globs) || isForbiddenPath(path, forbidden)) {
        throw new Error(`Change is outside allowed write scope: ${path}`);
      }
    }

    const workspace = this.workspaces.get(jobId);
    // commit と checkpoint 生成を1つの CHECKPOINT_CREATE operation で囲む。operation insert が
    // commit より先に走るため、commit 後・checkpoint 確定前に crash しても open operation が残り、
    // crash-recovery が孤児コミットを検出できる(commit と operation insert の間の窓を無くす)。
    return this.locks.withLock(jobId, 'CHECKPOINT_CREATE', workspace.id, async () => {
      const checkpoint = await this.operations.wrap('CHECKPOINT_CREATE', { jobId, workspaceId: workspace.id }, async () => {
        this.git.add(workspacePath, changes);
        this.git.commit(workspacePath, `feat(${taskId}): ${task.title}\n\nJob: ${jobId}\nTask: ${taskId}`);
        return this.createCheckpointRecord({ jobId, taskId, type: 'TASK_GREEN', actor });
      });

      const sha = this.git.revParse(workspacePath);
      const now = new Date().toISOString();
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
    });
  }
}
