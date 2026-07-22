import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { OrchestratorError } from '../domain/errors.js';
import { safeJobId } from './path-safety.js';
import { validateTemplate } from './template-validator.js';
import type { WorkspaceRecord } from '../types.js';

const SAFETY_VIOLATION_CODES = new Set(['WORKSPACE_PATH_ESCAPE', 'TEMPLATE_SYMLINK_FORBIDDEN']);

export class WorkspaceManager {
  private readonly store: any;
  private readonly config: any;
  private readonly jobs: any;
  private readonly git: any;
  private readonly locks: any;
  private readonly registry: any;
  private readonly operations: any;

  constructor(deps: { store: any; config: any; jobs: any; git: any; locks: any; registry: any; operations: any }) {
    this.store = deps.store;
    this.config = deps.config;
    this.jobs = deps.jobs;
    this.git = deps.git;
    this.locks = deps.locks;
    this.registry = deps.registry;
    this.operations = deps.operations;
  }

  workspaceRootFor(jobId: string): string {
    return join(this.config.storage.home_path, this.config.workspace?.root_dir ?? 'workspaces', safeJobId(jobId));
  }

  pathFor(jobId: string): string {
    const record = this.store.getWorkspaceByJob(jobId);
    return record ? record.repository_path : join(this.workspaceRootFor(jobId), 'repo');
  }

  get(jobId: string): WorkspaceRecord {
    const record = this.store.getWorkspaceByJob(jobId);
    if (!record) throw new OrchestratorError('WORKSPACE_NOT_FOUND', `Workspace not found for job: ${jobId}`);
    return record;
  }

  validate(jobId: string): { valid: boolean; issues: string[] } {
    const issues: string[] = [];
    const record = this.store.getWorkspaceByJob(jobId);
    if (!record) return { valid: false, issues: ['workspace record not found'] };
    if (!existsSync(record.workspace_root)) issues.push('workspace directory missing');
    if (!existsSync(join(record.repository_path, '.git'))) issues.push('.git missing');
    if (!existsSync(join(record.workspace_root, '.orchestrator/workspace.json'))) issues.push('workspace snapshot missing');
    if (!existsSync(join(record.workspace_root, '.orchestrator/command-policy.snapshot.json'))) issues.push('command policy snapshot missing');
    if (!existsSync(join(record.workspace_root, '.orchestrator/template-manifest.snapshot.json'))) issues.push('template manifest snapshot missing');
    if (issues.length === 0) {
      try {
        const branch = this.git.run(record.repository_path, ['branch', '--show-current']).stdout.trim();
        if (branch !== record.branch_name) issues.push(`branch mismatch: ${branch} != ${record.branch_name}`);
        this.git.revParse(record.repository_path);
        this.git.run(record.repository_path, ['cat-file', '-e', record.baseline_commit_sha]);
      } catch (error) {
        issues.push(`git validation failed: ${(error as Error).message}`);
      }
      const job = this.jobs.get(jobId);
      if (!job.branch_name || job.branch_name !== record.branch_name) issues.push('job branch not set to workspace branch');
      const baseline = this.store.listCheckpoints(jobId).find(
        (c: any) => c.type === 'TEMPLATE_BASELINE' && c.status === 'VALID'
      );
      if (!baseline) issues.push('baseline checkpoint missing');
      else if (baseline.commit_sha !== record.baseline_commit_sha) issues.push('baseline checkpoint commit mismatch');
    }
    return { valid: issues.length === 0, issues };
  }

  removeIncomplete(jobId: string): void {
    const record = this.store.getWorkspaceByJob(jobId);
    if (record && record.status === 'READY') {
      throw new OrchestratorError('WORKSPACE_ALREADY_EXISTS', `Refusing to remove READY workspace for job: ${jobId}`);
    }
    if (record) this.store.deleteWorkspace(record.id);
    const root = this.workspaceRootFor(jobId);
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  }

  async prepare(jobId: string, actor = 'CLI'): Promise<WorkspaceRecord> {
    const job = this.jobs.get(jobId);
    const existing = this.store.getWorkspaceByJob(jobId);
    if (existing && existing.status === 'READY' && this.validate(jobId).valid) {
      return existing;
    }
    if (job.status !== 'WORKSPACE_PREPARING') {
      throw new OrchestratorError('WORKSPACE_PREPARATION_FAILED', `Workspace cannot be prepared from job status ${job.status}`);
    }
    try {
      return await this.locks.withLock(jobId, 'WORKSPACE_PREPARE', null, async () =>
        this.operations.wrap('WORKSPACE_PREPARE', { jobId, request: { template_id: job.template_id } }, async () => this.doPrepare(jobId, actor))
      );
    } catch (error) {
      const code = (error as OrchestratorError).code ?? '';
      const target = SAFETY_VIOLATION_CODES.has(code) ? 'FAILED_SAFE' : 'HUMAN_INTERVENTION_REQUIRED';
      if (this.jobs.get(jobId).status === 'WORKSPACE_PREPARING') {
        this.jobs.transition(jobId, target, { actor, reason: `workspace prepare failed: ${code || (error as Error).message}` });
      }
      throw error;
    }
  }

  private doPrepare(jobId: string, actor: string): WorkspaceRecord {
    const job = this.jobs.get(jobId);
    const safeId = safeJobId(jobId);
    const finalRoot = this.workspaceRootFor(jobId);
    // doPrepare is only reached when the workspace is NOT valid-and-READY
    // (prepare() early-returns otherwise), so any existing record/dir here is
    // stale — clean record + its checkpoints + the directory before rebuilding.
    const stale = this.store.getWorkspaceByJob(jobId);
    if (stale) {
      this.store.deleteJobCheckpoints(jobId);
      this.store.deleteWorkspace(stale.id);
    }
    if (existsSync(finalRoot)) {
      rmSync(finalRoot, { recursive: true, force: true });
    }

    const pkg = this.registry.load(job.template_id);
    validateTemplate(pkg);
    const now = () => new Date().toISOString();
    this.store.insertEvent({
      id: `EVT-${randomUUID()}`, job_id: jobId, type: 'TEMPLATE_VALIDATED', actor, timestamp: now(),
      metadata: { template_id: pkg.templateId, template_version: pkg.manifest.template_version, template_sha256: pkg.manifest.content_sha256 }
    });

    const tmpRoot = join(this.config.storage.home_path, this.config.workspace?.temporary_dir ?? 'tmp', `workspace-${randomUUID()}`);
    const tmpRepo = join(tmpRoot, 'repo');
    let renamed = false;
    let insertedWorkspaceId: string | null = null;
    try {
      mkdirSync(tmpRepo, { recursive: true });
      cpSync(pkg.repositoryPath, tmpRepo, { recursive: true });
      this.store.insertEvent({
        id: `EVT-${randomUUID()}`, job_id: jobId, type: 'TEMPLATE_EXPANDED', actor, timestamp: now(),
        metadata: { template_id: pkg.templateId }
      });

      const branch = `build/${safeId}`;
      this.git.init(tmpRepo);
      this.git.configUser(tmpRepo);
      this.git.checkoutNewBranch(tmpRepo, branch);
      this.git.addAll(tmpRepo);
      this.git.commit(tmpRepo, `chore(seed): initialize workspace from ${pkg.templateId}@${pkg.manifest.template_version}\n\nJob: ${jobId}\nTemplate-SHA256: ${pkg.manifest.content_sha256}`);
      this.git.tag(tmpRepo, `seed/template-created/${safeId}`);
      const sha = this.git.revParse(tmpRepo);
      const treeSha = this.git.treeSha(tmpRepo);

      const workspaceId = `WS-${randomUUID()}`;
      const orchestratorDir = join(tmpRoot, '.orchestrator');
      mkdirSync(orchestratorDir, { recursive: true });
      writeFileSync(join(orchestratorDir, 'workspace.json'), JSON.stringify({
        id: workspaceId, job_id: jobId, template_id: pkg.templateId,
        template_version: pkg.manifest.template_version, template_sha256: pkg.manifest.content_sha256,
        branch_name: branch, baseline_commit_sha: sha, created_at: now()
      }, null, 2));
      cpSync(pkg.commandPolicyPath, join(orchestratorDir, 'command-policy.snapshot.json'));
      cpSync(pkg.manifestPath, join(orchestratorDir, 'template-manifest.snapshot.json'));

      mkdirSync(join(this.config.storage.home_path, this.config.workspace?.root_dir ?? 'workspaces'), { recursive: true });
      renameSync(tmpRoot, finalRoot);
      renamed = true;

      const record = this.store.insertWorkspace({
        id: workspaceId, job_id: jobId, status: 'READY',
        workspace_root: finalRoot, repository_path: join(finalRoot, 'repo'),
        template_id: pkg.templateId, template_version: pkg.manifest.template_version,
        template_sha256: pkg.manifest.content_sha256, branch_name: branch,
        baseline_commit_sha: sha, current_commit_sha: sha,
        created_at: now(), updated_at: now()
      }, {
        id: `EVT-${randomUUID()}`, job_id: jobId, type: 'WORKSPACE_CREATED', actor, timestamp: now(),
        metadata: { workspace_id: workspaceId, branch, template_id: pkg.templateId }
      });
      insertedWorkspaceId = workspaceId;

      const checkpointId = `CP-${String(this.store.nextCheckpointSeq(jobId)).padStart(4, '0')}`;
      this.store.insertCheckpoint({
        job_id: jobId, checkpoint_id: checkpointId, task_id: null, commit_sha: sha,
        gate_status: 'SEED', workspace_id: workspaceId, branch_name: branch,
        git_tree_sha: treeSha, type: 'TEMPLATE_BASELINE', status: 'VALID',
        database_schema_version: null, smoke_command_ids: pkg.manifest.rollback_smoke_commands,
        created_at: now()
      }, {
        id: `EVT-${randomUUID()}`, job_id: jobId, type: 'CHECKPOINT_CREATED', actor, timestamp: now(),
        metadata: { checkpoint_id: checkpointId, commit_sha: sha, type: 'TEMPLATE_BASELINE' }
      });

      this.store.updateJobGitInfo({ id: jobId, branch_name: branch, current_commit: sha, updated_at: now() });
      this.jobs.transition(jobId, 'PLANNING', { actor, reason: 'workspace prepared' });
      return record;
    } catch (error) {
      if (existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
      if (renamed) {
        if (insertedWorkspaceId) {
          this.store.deleteJobCheckpoints(jobId);
          this.store.deleteWorkspace(insertedWorkspaceId);
        }
        if (existsSync(finalRoot)) rmSync(finalRoot, { recursive: true, force: true });
      }
      throw error;
    }
  }
}
