// @ts-nocheck
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertTaskTransition } from '../domain/task.js';
import { TASK_STATUS_EVENT_TYPES } from '../events/event-types.js';
import { matchesAny, isForbiddenPath, DEFAULT_FORBIDDEN_GLOBS } from '../domain/glob.js';

function readFixture(fixturePath: string): any {
  const resolved = resolve(fixturePath);
  if (!existsSync(resolved)) throw new Error(`Fixture not found: ${resolved}`);
  const fixture = JSON.parse(readFileSync(resolved, 'utf8'));
  if (fixture.fixture_version !== '0.1') throw new Error('fixture_version must be 0.1');
  if (typeof fixture.title !== 'string' || fixture.title.trim() === '') throw new Error('fixture title is required');
  if (!Array.isArray(fixture.files) || fixture.files.length === 0) throw new Error('fixture files must be non-empty');
  for (const file of fixture.files) {
    if (typeof file.path !== 'string' || typeof file.content !== 'string') {
      throw new Error('fixture files must have path and content');
    }
  }
  if (!Array.isArray(fixture.allowed_write_globs) || fixture.allowed_write_globs.length === 0) {
    throw new Error('fixture allowed_write_globs must be non-empty');
  }
  if (!Array.isArray(fixture.command_ids) || fixture.command_ids.length === 0 || !fixture.command_ids.every((c) => typeof c === 'string')) {
    throw new Error('fixture command_ids must be a non-empty string array');
  }
  return fixture;
}

export class TaskService {
  store: any;
  config: any;
  jobs: any;

  constructor(options: any) {
    this.store = options.store;
    this.config = options.config;
    this.jobs = options.jobs;
  }

  createFromFixture(jobId: string, fixturePath: string, options: any = {}): any {
    const job = this.jobs.get(jobId);
    const fixture = readFixture(fixturePath);
    const id = `TASK-${String(this.store.nextTaskSeq(jobId)).padStart(3, '0')}`;
    const now = new Date().toISOString();
    const dependencies = options.dependencies ?? [];
    const existingIds = new Set(this.list(jobId).map((t) => t.id));
    for (const dep of dependencies) {
      if (!existingIds.has(dep)) throw new Error(`Dependency does not exist in this job: ${dep}`);
    }
    return this.store.insertTask({
      job_id: jobId,
      id,
      type: 'FEATURE',
      title: fixture.title,
      status: 'PENDING',
      dependencies,
      allowed_write_globs: fixture.allowed_write_globs,
      forbidden_globs: fixture.forbidden_globs ?? [],
      completion_commands: [],
      command_ids: fixture.command_ids,
      fixture_path: resolve(fixturePath),
      max_attempts: options.maxAttempts ?? this.config.runtime.max_task_attempts,
      attempt_count: 0,
      cost_budget: null,
      actual_cost: 0,
      checkpoint_id: null,
      created_at: now,
      updated_at: now
    }, {
      id: `EVT-${randomUUID()}`,
      job_id: jobId,
      task_id: id,
      type: 'TASK_CREATED',
      actor: options.actor ?? 'CLI',
      timestamp: now,
      metadata: { title: fixture.title, fixture_path: resolve(fixturePath), dependencies: options.dependencies ?? [] }
    });
  }

  createFromPlan(jobId: string, planTask: any, actor = 'PLANNER'): any {
    this.jobs.get(jobId);
    const now = new Date().toISOString();
    const id = planTask.task_id;
    const existing = new Set(this.list(jobId).map((t) => t.id));
    for (const dep of planTask.dependencies ?? []) {
      if (!existing.has(dep)) throw new Error(`Plan dependency does not exist yet: ${dep} (register tasks in dependency order)`);
    }
    return this.store.insertTask({
      job_id: jobId,
      id,
      type: planTask.type,
      title: planTask.title,
      status: 'PENDING',
      dependencies: planTask.dependencies ?? [],
      allowed_write_globs: planTask.allowed_write_globs ?? [],
      forbidden_globs: planTask.forbidden_globs ?? [],
      completion_commands: [],
      command_ids: planTask.command_ids ?? [],
      fixture_path: null,
      max_attempts: planTask.max_attempts ?? this.config.runtime.max_task_attempts,
      attempt_count: 0,
      cost_budget: planTask.cost_budget_jpy ?? null,
      actual_cost: 0,
      checkpoint_id: null,
      created_at: now,
      updated_at: now
    }, {
      id: `EVT-${randomUUID()}`,
      job_id: jobId,
      task_id: id,
      type: 'TASK_CREATED',
      actor,
      timestamp: now,
      metadata: { title: planTask.title, from_plan: true, dependencies: planTask.dependencies ?? [] }
    });
  }

  get(jobId: string, taskId: string): any {
    const task = this.store.getTask(jobId, taskId);
    if (!task) throw new Error(`Task not found: ${jobId}/${taskId}`);
    return task;
  }

  list(jobId: string): any[] {
    return this.store.listTasks(jobId);
  }

  setStatus(jobId: string, taskId: string, to: string, options: any = {}): any {
    const task = this.get(jobId, taskId);
    assertTaskTransition(task.status, to);
    const now = new Date().toISOString();
    return this.store.updateTask({
      job_id: jobId, id: taskId, status: to,
      attempt_count: task.attempt_count, checkpoint_id: task.checkpoint_id, updated_at: now
    }, {
      id: `EVT-${randomUUID()}`,
      job_id: jobId,
      task_id: taskId,
      type: TASK_STATUS_EVENT_TYPES[to] ?? 'TASK_STATUS_CHANGED',
      actor: options.actor ?? 'CLI',
      timestamp: now,
      metadata: { from_status: task.status, to_status: to, ...(options.metadata ?? {}) }
    });
  }

  incrementAttempt(jobId: string, taskId: string): any {
    const task = this.get(jobId, taskId);
    return this.store.updateTask({
      job_id: jobId, id: taskId, status: task.status,
      attempt_count: task.attempt_count + 1, checkpoint_id: task.checkpoint_id,
      updated_at: new Date().toISOString()
    });
  }

  resetAttempts(jobId: string, taskId: string): any {
    const task = this.get(jobId, taskId);
    return this.store.updateTask({
      job_id: jobId, id: taskId, status: task.status,
      attempt_count: 0, checkpoint_id: task.checkpoint_id,
      updated_at: new Date().toISOString()
    });
  }

  // オペレーター主導のリセット: ROLLBACK_AND_RESUME でロールバック対象より新しい
  // checkpoint を持つタスクをコード上不整合(COMMITTED のままだがワークスペースからは
  // 消えている)にしないため、状態遷移表を経由せず直接 PENDING に戻す。
  reopen(jobId: string, taskId: string, actor = 'RUNNER', metadata: any = {}): any {
    const task = this.get(jobId, taskId);
    const now = new Date().toISOString();
    return this.store.updateTask({
      job_id: jobId, id: taskId, status: 'PENDING',
      attempt_count: 0, checkpoint_id: null, updated_at: now
    }, {
      id: `EVT-${randomUUID()}`,
      job_id: jobId,
      task_id: taskId,
      type: 'TASK_REOPENED',
      actor,
      timestamp: now,
      metadata: { from_status: task.status, to_status: 'PENDING', reopened_from: task.status, ...metadata }
    });
  }

  setCheckpoint(jobId: string, taskId: string, checkpointId: string): any {
    const task = this.get(jobId, taskId);
    return this.store.updateTask({
      job_id: jobId, id: taskId, status: task.status,
      attempt_count: task.attempt_count, checkpoint_id: checkpointId,
      updated_at: new Date().toISOString()
    });
  }

  applyFixture(jobId: string, taskId: string, workspacePath: string, actor = 'CLI'): string[] {
    const task = this.get(jobId, taskId);
    const fixture = readFixture(task.fixture_path);
    const forbidden = [...task.forbidden_globs, ...DEFAULT_FORBIDDEN_GLOBS];
    const written: string[] = [];
    for (const file of fixture.files) {
      const path = file.path;
      if (isAbsolute(path) || path.split('/').includes('..')) {
        throw new Error(`Fixture path is not a safe relative path: ${path}`);
      }
      // isForbiddenPath is filesystem-equivalence-aware (case folding + NFKC), unlike a
      // plain matchesAny — see src/domain/glob.ts. The allow-glob check stays a plain
      // matchesAny (unchanged).
      if (!matchesAny(path, task.allowed_write_globs) || isForbiddenPath(path, forbidden)) {
        throw new Error(`Fixture path is outside allowed write scope: ${path}`);
      }
      const target = join(workspacePath, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.content);
      written.push(path);
    }
    this.store.insertEvent({
      id: `EVT-${randomUUID()}`,
      job_id: jobId,
      task_id: taskId,
      type: 'FIXTURE_APPLIED',
      actor,
      timestamp: new Date().toISOString(),
      metadata: { files: written }
    });
    return written;
  }

  nextRunnable(jobId: string): any {
    const tasks = this.list(jobId);
    const committed = new Set(tasks.filter((task) => task.status === 'COMMITTED').map((task) => task.id));
    const ready = tasks.find((task) => task.status === 'READY');
    if (ready) return ready;
    let toReturn = null;
    for (const task of tasks) {
      if (task.status !== 'PENDING' && task.status !== 'BLOCKED') continue;
      const depsMet = task.dependencies.every((dep) => committed.has(dep));
      if (depsMet) {
        const updated = this.setStatus(jobId, task.id, 'READY', { actor: 'RUNNER' });
        if (!toReturn) toReturn = updated;
      } else if (task.status === 'PENDING') {
        this.setStatus(jobId, task.id, 'BLOCKED', { actor: 'RUNNER' });
      }
    }
    return toReturn;
  }

  allCommitted(jobId: string): boolean {
    const tasks = this.list(jobId);
    return tasks.length > 0 && tasks.every((task) => task.status === 'COMMITTED');
  }
}
