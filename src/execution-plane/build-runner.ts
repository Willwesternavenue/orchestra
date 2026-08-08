// @ts-nocheck
import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { validateTaskGraph } from '../domain/task-graph.js';
import { classifyFailure } from '../repair/error-classifier.js';
import { computeFingerprint, extractStackFrames } from '../repair/fingerprint.js';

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
  costs: any;
  lastLogExcerpt: any;
  lastDiff: any;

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
    this.costs = options.costs;
  }

  // 失敗を決定論的に分類して task_failures に残す。ログはイベントに載せず
  // evidence_path から参照する(§22.3)。
  private recordFailure(jobId: string, task: any, attempt: number, failure: any, actor: string): any {
    let stdout = '';
    let stderr = '';
    const runs = this.store.listCommandRuns(jobId);
    const last = runs.length > 0 ? runs[runs.length - 1] : null;
    if (last) {
      try { stdout = last.stdout_path ? readFileSync(last.stdout_path, 'utf8').slice(0, 20000) : ''; } catch { /* ignore */ }
      try { stderr = last.stderr_path ? readFileSync(last.stderr_path, 'utf8').slice(0, 20000) : ''; } catch { /* ignore */ }
    }
    const classified = classifyFailure({
      errorCode: failure.error_code ?? null, commandId: failure.command_id,
      status: failure.status, stdout, stderr
    });
    const fingerprint = computeFingerprint({
      errorClass: classified.errorClass, commandId: failure.command_id,
      message: classified.message, stackFrames: extractStackFrames(`${stderr}\n${stdout}`)
    });
    const now = new Date().toISOString();
    this.store.insertTaskFailure({
      id: `TF-${randomUUID()}`, job_id: jobId, task_id: task.id, attempt,
      error_class: classified.errorClass, fingerprint, command_id: failure.command_id,
      message: classified.message, evidence_path: last?.stdout_path ?? null, created_at: now
    }, {
      id: `EVT-${randomUUID()}`, job_id: jobId, task_id: task.id,
      type: 'TASK_FAILURE_CLASSIFIED', actor, timestamp: now,
      metadata: { attempt, error_class: classified.errorClass, fingerprint, command_id: failure.command_id }
    });
    return { errorClass: classified.errorClass, fingerprint, message: classified.message, logExcerpt: `${stderr}\n${stdout}`.slice(0, this.config.repair?.log_excerpt_bytes ?? 4000) };
  }

  // §5: タスク単位のコスト・ロールアップ。COMMITTED と escalate(終端)の両方で
  // planned(見積) と actual(実費) の差分を TASK_COST_RECORDED として残す。
  private recordTaskCost(jobId: string, task: any, attempt: number, actor: string): void {
    const taskCost = this.store.listCostEvents(jobId)
      .filter((e: any) => e.task_id === task.id)
      .reduce((sum: number, e: any) => sum + Number(e.total_cost_jpy ?? 0), 0);
    const planned = Number(task.cost_budget ?? 0);
    this.store.insertEvent({
      id: `EVT-${randomUUID()}`, job_id: jobId, task_id: task.id,
      type: 'TASK_COST_RECORDED', actor, timestamp: new Date().toISOString(),
      metadata: { planned_cost_jpy: planned, actual_cost_jpy: taskCost, variance_jpy: taskCost - planned, attempts: attempt }
    });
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

      if (this.costs) {
        try { this.costs.assertCanSpend(jobId); }
        catch (error) {
          this.jobs.transition(jobId, 'COST_LIMIT_REACHED', { actor, reason: 'cost hard limit reached' });
          escalated = task.id;
          break;
        }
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
        // Plan-derived task: the Main Builder (or, on retry, the Repair Agent)
        // produces the working-tree change. Pass/fail is still decided below by the
        // task's command_ids, never by the agent.
        // A provider failure (5xx past retries, timeout, exhausted fake script) must not
        // escape runJob uncaught — that would leave the task RUNNING (a status
        // nextRunnable never selects) and wedge the job forever. Route it into the same
        // failure machinery as a failed verify command instead.
        const priorFailures = this.store.listTaskFailures(jobId, task.id);
        const prior = priorFailures.length > 0 ? priorFailures[priorFailures.length - 1] : null;
        const repairing = attempt > 1 && prior !== null;
        try {
          await this.builder.build({
            jobId, task, workspace, actor,
            role: repairing ? 'REPAIR' : 'BUILDER',
            failure: repairing ? {
              errorClass: prior.error_class, fingerprint: prior.fingerprint,
              commandId: prior.command_id, message: prior.message,
              logExcerpt: this.lastLogExcerpt ?? '(no log captured)',
              diff: this.lastDiff ?? '(no diff captured)'
            } : undefined
          });
        } catch (error) {
          failure = { command_id: '<builder>', status: 'BUILDER_ERROR', error_code: (error as any)?.code ?? 'MODEL_PROVIDER_ERROR' };
        }
      }

      // §17.5: 人間判断なしに再開しない。コストのハードリミットは終端であり、
      // retry も escalate もしない(通常の失敗処理とは別ルート)。
      if (failure && failure.error_code === 'COST_LIMIT') {
        this.tasks.setStatus(jobId, task.id, 'FAILED', { actor, metadata: { attempt, ...failure } });
        const cpForCost = this.store.latestCheckpoint(jobId);
        if (cpForCost) {
          await this.rollbacks.rollback({
            jobId, checkpointId: cpForCost.checkpoint_id, taskId: task.id, attempt, actor,
            reason: 'cost hard limit reached'
          });
        }
        this.jobs.transition(jobId, 'COST_LIMIT_REACHED', { actor, reason: 'cost hard limit reached' });
        this.recordTaskCost(jobId, task, attempt, actor);
        escalated = task.id;
        break;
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
          this.recordTaskCost(jobId, task, attempt, actor);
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
      const classified = this.recordFailure(jobId, task, attempt, failure, actor);
      this.lastLogExcerpt = classified.logExcerpt;
      const checkpoint = this.store.latestCheckpoint(jobId);
      await this.rollbacks.rollback({
        jobId, checkpointId: checkpoint.checkpoint_id, taskId: task.id, attempt, actor,
        reason: `attempt ${attempt} failed: ${failure.command_id}`
      });

      try {
        const evidenceDiff = join(this.config.storage.home_path, 'orchestrator-output', jobId, 'attempts', `${task.id}-${attempt}`, 'diff.patch');
        this.lastDiff = existsSync(evidenceDiff)
          ? readFileSync(evidenceDiff, 'utf8').slice(0, this.config.repair?.diff_excerpt_bytes ?? 8000)
          : '(no diff captured)';
      } catch { this.lastDiff = '(no diff captured)'; }

      // §15.3: 同一 Fingerprint が上限回数再発したら、同じ壁に当たり続けない。
      // WARNING モードでは §17.4「同一エラーの追加試行を禁止」に従い上限を 1 に絞る。
      const fingerprintLimit = this.jobs.get(jobId).cost_mode === 'WARNING'
        ? 1
        : (this.config.runtime?.max_same_error_fingerprint ?? 2);
      const recurrences = this.store.countFailuresByFingerprint(jobId, task.id, classified.fingerprint);
      // Only preempt a retry that would otherwise happen: on the task's final attempt
      // there is no further attempt to save, so the existing REPEATED_FAILURE path
      // below already terminates correctly and is left as the single source of truth.
      if (recurrences >= fingerprintLimit && attempt < task.max_attempts) {
        this.tasks.setStatus(jobId, task.id, 'ESCALATED', { actor, metadata: { attempt, fingerprint: classified.fingerprint } });
        const recurredAt = new Date().toISOString();
        this.store.insertIntervention({
          id: `HI-${randomUUID()}`, job_id: jobId, task_id: task.id,
          reason: 'SAME_FINGERPRINT_RECURRED', resolution: null,
          checkpoint_id: checkpoint.checkpoint_id, direct_code_edit: 0,
          note: `${classified.errorClass} recurred ${recurrences} times (${classified.fingerprint.slice(0, 8)})`,
          operator: null, created_at: recurredAt, resolved_at: null
        }, {
          id: `EVT-${randomUUID()}`, job_id: jobId, task_id: task.id,
          type: 'HUMAN_INTERVENTION', actor, timestamp: recurredAt,
          metadata: { reason: 'SAME_FINGERPRINT_RECURRED', fingerprint: classified.fingerprint, recurrences }
        });
        this.jobs.transition(jobId, 'HUMAN_INTERVENTION_REQUIRED', {
          actor, reason: `${task.id}: same failure fingerprint recurred`
        });
        this.recordTaskCost(jobId, task, attempt, actor);
        escalated = task.id;
        break;
      }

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
      this.recordTaskCost(jobId, task, attempt, actor);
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
