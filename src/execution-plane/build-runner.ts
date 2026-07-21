// @ts-nocheck
import { randomUUID } from 'node:crypto';

const HALT_STATUSES = new Set([
  'PAUSED', 'CLOCK_STOPPED', 'HUMAN_INTERVENTION_REQUIRED',
  'INPUT_REJECTED', 'PLAN_REJECTED', 'COMPLETED', 'COST_LIMIT_REACHED', 'CANCELLED', 'FAILED_SAFE'
]);

export class BuildRunner {
  store: any;
  config: any;
  jobs: any;
  tasks: any;
  checkpoints: any;
  commands: any;
  workspaces: any;
  rollbacks: any;

  constructor(options: any) {
    this.store = options.store;
    this.config = options.config;
    this.jobs = options.jobs;
    this.tasks = options.tasks;
    this.checkpoints = options.checkpoints;
    this.commands = options.commands;
    this.workspaces = options.workspaces;
    this.rollbacks = options.rollbacks;
  }

  async runJob(jobId: string, actor = 'RUNNER'): Promise<any> {
    const workspace = this.workspaces.get(jobId);
    const workspacePath = workspace.repository_path;
    const completed: string[] = [];
    let escalated: string | null = null;

    for (;;) {
      const job = this.jobs.get(jobId);
      if (HALT_STATUSES.has(job.status)) break;

      const task = this.tasks.nextRunnable(jobId);
      if (!task) {
        if (this.tasks.allCommitted(jobId)) {
          this.store.insertEvent({
            id: `EVT-${randomUUID()}`, job_id: jobId, type: 'ALL_TASKS_COMPLETED',
            actor, timestamp: new Date().toISOString(),
            metadata: { completed_tasks: completed }
          });
        }
        break;
      }

      const attempt = task.attempt_count + 1;
      const retry = attempt > 1;
      if (!retry) {
        // READY または TASK_COMMITTED から TASK_RUNNING へ
        this.jobs.transition(jobId, 'TASK_RUNNING', { actor, reason: `start ${task.id}` });
      }
      this.tasks.incrementAttempt(jobId, task.id);
      this.tasks.setStatus(jobId, task.id, 'RUNNING', { actor, metadata: { attempt } });
      this.tasks.applyFixture(jobId, task.id, workspacePath, actor);

      this.jobs.transition(jobId, 'TASK_VERIFYING', { actor, reason: `verify ${task.id} attempt ${attempt}` });
      this.tasks.setStatus(jobId, task.id, 'VERIFYING', { actor, metadata: { attempt } });

      let failure: any = null;
      for (const commandId of task.command_ids) {
        const run = await this.commands.run({
          jobId, workspace, commandId, actor, reason: `verify ${task.id} attempt ${attempt}`
        });
        if (run.status !== 'SUCCEEDED') {
          failure = { command_id: commandId, status: run.status, exit_code: run.exit_code, error_code: run.error_code };
          break;
        }
      }

      if (!failure) {
        this.tasks.setStatus(jobId, task.id, 'PASSED', { actor, metadata: { attempt } });
        try {
          await this.checkpoints.commitTask(jobId, task.id, actor);
          this.jobs.transition(jobId, 'TASK_COMMITTED', { actor, reason: `${task.id} committed` });
          completed.push(task.id);
          continue;
        } catch (error) {
          failure = { command_id: '<checkpoint>', status: 'CHECKPOINT_REJECTED', error_code: (error as any).code ?? 'CHECKPOINT_INVALID' };
          this.tasks.setStatus(jobId, task.id, 'FAILED', { actor, metadata: { attempt, ...failure } });
          // 以降は通常の失敗処理(rollback → retry/escalate)へ続落させる
        }
      } else {
        this.tasks.setStatus(jobId, task.id, 'FAILED', { actor, metadata: { attempt, ...failure } });
      }
      const checkpoint = this.store.latestCheckpoint(jobId);
      await this.rollbacks.rollback({
        jobId, checkpointId: checkpoint.checkpoint_id, taskId: task.id, attempt, actor,
        reason: `attempt ${attempt} failed: ${failure.command_id}`
      });

      if (attempt < task.max_attempts) {
        this.jobs.transition(jobId, 'TASK_REPAIRING', { actor, reason: `retry ${task.id}` });
        this.tasks.setStatus(jobId, task.id, 'READY', { actor, metadata: { attempt } });
        // リトライは TASK_REPAIRING → TASK_VERIFYING パスで継続
        continue;
      }

      this.tasks.setStatus(jobId, task.id, 'ESCALATED', { actor, metadata: { attempt } });
      const now = new Date().toISOString();
      this.store.insertIntervention({
        id: `HI-${randomUUID()}`, job_id: jobId, task_id: task.id,
        reason: 'REPEATED_FAILURE', resolution: null, checkpoint_id: checkpoint.checkpoint_id,
        direct_code_edit: 0, note: `${failure.command_id} failed ${attempt} times`, operator: null,
        created_at: now, resolved_at: null
      }, {
        id: `EVT-${randomUUID()}`, job_id: jobId, task_id: task.id,
        type: 'HUMAN_INTERVENTION', actor, timestamp: now,
        metadata: { reason: 'REPEATED_FAILURE', attempts: attempt }
      });
      this.jobs.transition(jobId, 'HUMAN_INTERVENTION_REQUIRED', {
        actor, reason: `${task.id} failed ${attempt} attempts`
      });
      escalated = task.id;
      break;
    }

    return { job: this.jobs.get(jobId), completed, escalated };
  }

  async resolve(jobId: string, options: any): Promise<any> {
    const { resolution, checkpointId, note, operator = 'CLI' } = options;
    const job = this.jobs.get(jobId);
    if (job.status !== 'HUMAN_INTERVENTION_REQUIRED') {
      throw new Error(`Job is not awaiting intervention: ${job.status}`);
    }
    const intervention = this.store.latestOpenIntervention(jobId);
    if (!intervention) throw new Error(`No open intervention for job: ${jobId}`);
    const now = new Date().toISOString();

    if (resolution === 'RESUME') {
      this.tasks.setStatus(jobId, intervention.task_id, 'READY', { actor: operator, metadata: { resolution } });
      this.tasks.resetAttempts(jobId, intervention.task_id);
      this.jobs.transition(jobId, 'READY', { actor: operator, reason: note ?? 'resolution: RESUME' });
    } else if (resolution === 'ROLLBACK_AND_RESUME') {
      if (!checkpointId) throw new Error('checkpointId is required for ROLLBACK_AND_RESUME');
      await this.rollbacks.rollback({
        jobId, checkpointId, taskId: intervention.task_id, attempt: 'resolution', actor: operator,
        reason: note ?? 'resolution: ROLLBACK_AND_RESUME'
      });
      const checkpoint = this.store.getCheckpoint(jobId, checkpointId);
      this.store.updateJobGitInfo({
        id: jobId, branch_name: job.branch_name, current_commit: checkpoint.commit_sha, updated_at: now
      });

      // ロールバック対象より新しい checkpoint を持つタスクは、コードがワークスペースから
      // 消えたのに COMMITTED のまま残ってしまう。nextRunnable/allCommitted が二度と
      // 拾わなくなるため(サイレントな作業消失)、PENDING に巻き戻して再実行対象にする。
      // intervention 対象タスク自身は ESCALATED→READY が合法な遷移だが、その依存先が
      // 上記でロールバックされていた場合は直接 READY にすると依存順序を破るため、
      // 同じく reopen() で PENDING に落とし、nextRunnable の依存判定に委ねる
      // (checkpoint_id が一致していても二重処理にならないよう Set で重複排除する)。
      const toReopen = new Set<string>();
      for (const task of this.tasks.list(jobId)) {
        if (task.checkpoint_id && task.checkpoint_id > checkpointId) toReopen.add(task.id);
      }
      toReopen.add(intervention.task_id);

      for (const taskId of toReopen) {
        this.tasks.reopen(jobId, taskId, operator, { reason: 'rollback_and_resume', checkpoint_id: checkpointId });
      }
      this.jobs.transition(jobId, 'READY', { actor: operator, reason: note ?? 'resolution: ROLLBACK_AND_RESUME' });
    } else if (resolution === 'CANCEL') {
      this.jobs.cancel(jobId, note ?? 'resolution: CANCEL', operator);
    } else {
      throw new Error(`Unknown resolution: ${resolution}`);
    }

    this.store.resolveIntervention({
      id: intervention.id, resolution, note: note ?? null, operator, resolved_at: now
    }, {
      id: `EVT-${randomUUID()}`, job_id: jobId, task_id: intervention.task_id,
      type: 'HUMAN_INTERVENTION', actor: operator, timestamp: now,
      metadata: { resolution, intervention_id: intervention.id }
    });
    return this.jobs.get(jobId);
  }
}
