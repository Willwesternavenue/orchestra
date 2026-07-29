// @ts-nocheck
import { randomUUID } from 'node:crypto';
import { validateTaskGraph } from '../domain/task-graph.js';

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
  builder: any;

  constructor(options: any) {
    this.store = options.store;
    this.config = options.config;
    this.jobs = options.jobs;
    this.tasks = options.tasks;
    this.checkpoints = options.checkpoints;
    this.commands = options.commands;
    this.workspaces = options.workspaces;
    this.rollbacks = options.rollbacks;
    this.builder = options.builder;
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
        } else {
          const stuck = this.tasks.list(jobId).filter((t: any) => t.status === 'PENDING' || t.status === 'BLOCKED');
          if (stuck.length > 0) {
            const now = new Date().toISOString();
            this.store.insertEvent({ id: `EVT-${randomUUID()}`, job_id: jobId, type: 'TASK_GRAPH_BLOCKED', actor, timestamp: now, metadata: { stuck_tasks: stuck.map((t: any) => t.id), errors: validateTaskGraph(this.tasks.list(jobId)) } });
            this.store.insertIntervention({
              id: `HI-${randomUUID()}`, job_id: jobId, task_id: stuck[0].id, reason: 'TASK_GRAPH_BLOCKED',
              resolution: null, checkpoint_id: null, direct_code_edit: 0,
              note: `unrunnable tasks: ${stuck.map((t: any) => t.id).join(', ')}`, operator: null,
              created_at: now, resolved_at: null
            }, { id: `EVT-${randomUUID()}`, job_id: jobId, type: 'HUMAN_INTERVENTION', actor, timestamp: now, metadata: { reason: 'TASK_GRAPH_BLOCKED' } });
            this.jobs.transition(jobId, 'HUMAN_INTERVENTION_REQUIRED', { actor, reason: 'task graph blocked' });
            escalated = 'TASK_GRAPH';
          }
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
      let failure: any = null;
      if (task.fixture_path) {
        this.tasks.applyFixture(jobId, task.id, workspacePath, actor);
      } else {
        // Plan-derived task: the Main Builder produces the working-tree change.
        // Pass/fail is still decided below by the task's command_ids, never by the agent.
        // A provider failure (5xx past retries, timeout, exhausted fake script) must not
        // escape runJob uncaught — that would leave the task RUNNING (a status
        // nextRunnable never selects) and wedge the job forever. Route it into the same
        // failure machinery as a failed verify command instead.
        try {
          await this.builder.build({ jobId, task, workspace, actor });
        } catch (error) {
          failure = { command_id: '<builder>', status: 'BUILDER_ERROR', error_code: (error as any)?.code ?? 'MODEL_PROVIDER_ERROR' };
        }
      }

      this.jobs.transition(jobId, 'TASK_VERIFYING', { actor, reason: `verify ${task.id} attempt ${attempt}` });
      this.tasks.setStatus(jobId, task.id, 'VERIFYING', { actor, metadata: { attempt } });

      if (!failure) {
        for (const commandId of task.command_ids) {
          const run = await this.commands.run({
            jobId, workspace, commandId, actor, reason: `verify ${task.id} attempt ${attempt}`
          });
          if (run.status !== 'SUCCEEDED') {
            failure = { command_id: commandId, status: run.status, exit_code: run.exit_code, error_code: run.error_code };
            break;
          }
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
      const allowedReasons = ['PROCESS_RESTART', 'TRANSIENT_ENV_FAILURE', 'OPERATOR_FIXED_EXTERNAL'];
      if (!allowedReasons.includes(options.reason)) {
        throw new Error(`RESUME reason is required and must be one of ${allowedReasons.join(', ')}`);
      }
      if (intervention.reason === 'REPEATED_FAILURE') {
        throw new Error('RESUME is not allowed for a REPEATED_FAILURE intervention; a ROLLBACK_AND_RESUME with additional attempts is required');
      }
      if (intervention.task_id) {
        const task = this.tasks.get(jobId, intervention.task_id);
        if (task.status === 'ESCALATED') {
          this.tasks.setStatus(jobId, intervention.task_id, 'READY', { actor: operator, metadata: { resolution, reason: options.reason } });
        }
      }
      this.jobs.transition(jobId, 'READY', { actor: operator, reason: `resolution: RESUME (${options.reason})` });
    } else if (resolution === 'ROLLBACK_AND_RESUME') {
      if (!checkpointId) throw new Error('checkpointId is required for ROLLBACK_AND_RESUME');
      const additionalAttempts = Number(options.additionalAttempts);
      if (!Number.isInteger(additionalAttempts) || additionalAttempts <= 0) {
        throw new Error('additionalAttempts (positive integer) is required for ROLLBACK_AND_RESUME');
      }
      if (!options.reason) throw new Error('reason is required for ROLLBACK_AND_RESUME');
      await this.rollbacks.rollback({
        jobId, checkpointId, taskId: intervention.task_id, attempt: 'resolution', actor: operator,
        reason: options.reason
      });
      const checkpoint = this.store.getCheckpoint(jobId, checkpointId);
      this.store.updateJobGitInfo({
        id: jobId, branch_name: job.branch_name, current_commit: checkpoint.commit_sha, updated_at: now
      });

      // ロールバック対象より新しい checkpoint を持つタスクは、コードがワークスペースから
      // 消えたのに COMMITTED のまま残ってしまう。nextRunnable/allCommitted が二度と
      // 拾わなくなるため(サイレントな作業消失)、PENDING に巻き戻して再実行対象にする。
      // intervention 対象タスク自身は別途 reopen + attempt budget 更新を行うため、
      // このループでは二重 reopen しないようスキップする。
      const toReopen = new Set<string>();
      for (const task of this.tasks.list(jobId)) {
        if (task.id === intervention.task_id) continue;
        if (task.checkpoint_id && task.checkpoint_id > checkpointId) toReopen.add(task.id);
      }

      for (const taskId of toReopen) {
        this.tasks.reopen(jobId, taskId, operator, { reason: 'rollback_and_resume', checkpoint_id: checkpointId });
      }
      if (intervention.task_id) {
        this.tasks.reopen(jobId, intervention.task_id, operator, { resolution });
        this.store.updateTaskAttemptBudget(jobId, intervention.task_id, additionalAttempts);
      }
      this.jobs.transition(jobId, 'READY', { actor: operator, reason: `resolution: ROLLBACK_AND_RESUME (${options.reason})` });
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
