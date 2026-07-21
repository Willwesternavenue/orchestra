// @ts-nocheck
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export class WorkspaceManager {
  store: any;
  config: any;
  jobs: any;
  git: any;

  constructor(options: any) {
    this.store = options.store;
    this.config = options.config;
    this.jobs = options.jobs;
    this.git = options.git;
  }

  pathFor(jobId: string): string {
    return join(this.config.storage.home_path, 'workspaces', jobId, 'repo');
  }

  create(jobId: string, actor = 'CLI'): any {
    const job = this.jobs.get(jobId);
    if (job.status !== 'JOB_CREATED') {
      throw new Error(`Workspace cannot be created from status ${job.status}`);
    }
    const templateDir = resolve(this.config.project_root, 'templates', job.template_id);
    const repositoryPath = join(templateDir, 'repository');
    if (!existsSync(repositoryPath)) throw new Error(`Template repository not found: ${repositoryPath}`);
    const repoPath = this.pathFor(jobId);
    if (existsSync(repoPath)) throw new Error(`Workspace already exists: ${repoPath}`);

    this.jobs.transition(jobId, 'INPUT_VALIDATING', { actor, reason: 'M1 workspace creation' });
    this.jobs.transition(jobId, 'WORKSPACE_PREPARING', { actor, reason: 'M1 workspace creation' });

    mkdirSync(repoPath, { recursive: true });
    cpSync(repositoryPath, repoPath, { recursive: true });

    this.git.init(repoPath);
    this.git.addAll(repoPath);
    this.git.commit(repoPath, `chore: template seed (${job.template_id})\n\nJob: ${jobId}`);
    this.git.tag(repoPath, 'seed/template-created');
    const branch = `build/${jobId}`;
    this.git.checkoutNewBranch(repoPath, branch);
    const sha = this.git.revParse(repoPath);
    const now = new Date().toISOString();

    const checkpointId = `CP-${String(this.store.nextCheckpointSeq(jobId)).padStart(4, '0')}`;
    this.store.insertCheckpoint({
      job_id: jobId, checkpoint_id: checkpointId, task_id: null,
      commit_sha: sha, gate_status: 'SEED', created_at: now
    }, {
      id: `EVT-${randomUUID()}`, job_id: jobId, type: 'CHECKPOINT_CREATED',
      actor, timestamp: now,
      metadata: { checkpoint_id: checkpointId, commit_sha: sha, gate_status: 'SEED' }
    });

    this.store.updateJobGitInfo({
      id: jobId, branch_name: branch, current_commit: sha, updated_at: now
    }, {
      id: `EVT-${randomUUID()}`, job_id: jobId, type: 'WORKSPACE_CREATED',
      actor, timestamp: now,
      metadata: { workspace_path: repoPath, branch, template_id: job.template_id }
    });

    this.jobs.transition(jobId, 'PLANNING', { actor, reason: 'M1 pass-through (planning arrives in M2)' });
    this.jobs.transition(jobId, 'READY', { actor, reason: 'M1 pass-through (planning arrives in M2)' });

    return { job: this.jobs.get(jobId), workspace_path: repoPath };
  }
}
