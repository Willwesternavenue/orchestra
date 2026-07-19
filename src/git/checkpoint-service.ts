// @ts-nocheck
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { matchesAny } from '../domain/glob.js';

const DEFAULT_FORBIDDEN_GLOBS = ['.git/**', '.env*', 'orchestrator/**'];

function porcelainPaths(lines: string[]): string[] {
  // porcelain 形式: "XY path" または "XY old -> new"(rename は両パスを返す)
  return lines.flatMap((line) => {
    const body = line.slice(3);
    const arrow = body.indexOf(' -> ');
    return arrow === -1 ? [body] : [body.slice(0, arrow), body.slice(arrow + 4)];
  });
}

export class CheckpointService {
  store: any;
  config: any;
  jobs: any;
  git: any;
  tasks: any;
  workspaces: any;

  constructor(options: any) {
    this.store = options.store;
    this.config = options.config;
    this.jobs = options.jobs;
    this.git = options.git;
    this.tasks = options.tasks;
    this.workspaces = options.workspaces;
  }

  commitTask(jobId: string, taskId: string, actor = 'RUNNER'): any {
    const task = this.tasks.get(jobId, taskId);
    if (task.status !== 'PASSED') throw new Error(`Task must be PASSED to commit, was ${task.status}`);
    const workspacePath = this.workspaces.pathFor(jobId);

    const changes = porcelainPaths(this.git.statusPorcelain(workspacePath));
    if (changes.length === 0) throw new Error(`Task ${taskId} has no changes to commit`);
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

    const checkpointId = `CP-${String(this.store.nextCheckpointSeq(jobId)).padStart(4, '0')}`;
    const checkpoint = this.store.insertCheckpoint({
      job_id: jobId, checkpoint_id: checkpointId, task_id: taskId,
      commit_sha: sha, gate_status: 'TASK_GREEN', created_at: now
    }, {
      id: `EVT-${randomUUID()}`, job_id: jobId, task_id: taskId,
      type: 'CHECKPOINT_CREATED', actor, timestamp: now,
      metadata: { checkpoint_id: checkpointId, commit_sha: sha, gate_status: 'TASK_GREEN' }
    });

    this.store.updateJobGitInfo({
      id: jobId,
      branch_name: this.jobs.get(jobId).branch_name,
      current_commit: sha,
      updated_at: now
    });
    this.tasks.setStatus(jobId, taskId, 'COMMITTED', {
      actor, metadata: { checkpoint_id: checkpointId, commit_sha: sha }
    });
    this.tasks.setCheckpoint(jobId, taskId, checkpointId);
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
        metadata: { checkpoint_id: checkpointId, error: error.message }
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
