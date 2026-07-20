// @ts-nocheck
import { randomUUID } from 'node:crypto';
import { OrchestratorDatabase } from '../db/database.js';

function parseJson(value: string | null): any {
  if (value == null) return null;
  return JSON.parse(value);
}

function mapJob(row: any): any {
  if (!row) return null;
  return {
    id: row.id,
    project_id: row.project_id,
    project_name: row.project_name,
    status: row.status,
    previous_status: row.previous_status,
    input_version: row.input_version,
    template_id: row.template_id,
    branch_name: row.branch_name,
    current_commit: row.current_commit,
    target_cost: row.target_cost,
    warning_cost: row.warning_cost,
    hard_limit: row.hard_limit,
    actual_cost: row.actual_cost,
    cost_mode: row.cost_mode,
    billing_currency: row.billing_currency,
    provider_currency: row.provider_currency,
    fx_rate_to_jpy: row.fx_rate_to_jpy,
    fx_rate_source: row.fx_rate_source,
    request: parseJson(row.request_json),
    started_at: row.started_at,
    stopped_at: row.stopped_at,
    completed_at: row.completed_at,
    failure_code: row.failure_code,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function mapEvent(row: any): any {
  return {
    id: row.id,
    job_id: row.job_id,
    task_id: row.task_id,
    type: row.type,
    actor: row.actor,
    timestamp: row.timestamp,
    metadata: parseJson(row.metadata_json)
  };
}

function mapTask(row: any): any {
  if (!row) return null;
  return {
    job_id: row.job_id,
    id: row.id,
    type: row.type,
    title: row.title,
    status: row.status,
    dependencies: parseJson(row.dependencies_json),
    allowed_write_globs: parseJson(row.allowed_write_globs_json),
    forbidden_globs: parseJson(row.forbidden_globs_json),
    completion_commands: parseJson(row.completion_commands_json),
    fixture_path: row.fixture_path,
    max_attempts: row.max_attempts,
    attempt_count: row.attempt_count,
    cost_budget: row.cost_budget,
    actual_cost: row.actual_cost,
    checkpoint_id: row.checkpoint_id,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function mapCheckpoint(row: any): any {
  if (!row) return null;
  return {
    job_id: row.job_id,
    checkpoint_id: row.checkpoint_id,
    task_id: row.task_id,
    commit_sha: row.commit_sha,
    gate_status: row.gate_status,
    created_at: row.created_at
  };
}

function mapIntervention(row: any): any {
  if (!row) return null;
  return {
    id: row.id,
    job_id: row.job_id,
    task_id: row.task_id,
    reason: row.reason,
    resolution: row.resolution,
    checkpoint_id: row.checkpoint_id,
    direct_code_edit: row.direct_code_edit,
    note: row.note,
    operator: row.operator,
    created_at: row.created_at,
    resolved_at: row.resolved_at
  };
}

export class OrchestratorStore {
  database: OrchestratorDatabase;
  db: any;

  constructor(databasePath: string) {
    this.database = new OrchestratorDatabase(databasePath);
    this.db = this.database.db;
  }

  createJob(job: any, event: any): any {
    return this.database.transaction(() => {
      this.db.prepare(`
        INSERT INTO jobs(
          id, project_id, project_name, status, previous_status, input_version,
          template_id, branch_name, current_commit, target_cost, warning_cost,
          hard_limit, actual_cost, cost_mode, billing_currency, provider_currency,
          fx_rate_to_jpy, fx_rate_source, request_json, started_at, stopped_at,
          completed_at, failure_code, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        job.id, job.project_id, job.project_name, job.status, job.previous_status,
        job.input_version, job.template_id, job.branch_name, job.current_commit,
        job.target_cost, job.warning_cost, job.hard_limit, job.actual_cost,
        job.cost_mode, job.billing_currency, job.provider_currency,
        job.fx_rate_to_jpy, job.fx_rate_source, JSON.stringify(job.request),
        job.started_at, job.stopped_at, job.completed_at, job.failure_code,
        job.created_at, job.updated_at
      );
      this.insertEvent(event);
      return this.getJob(job.id);
    });
  }

  getJob(jobId: string): any {
    return mapJob(this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId));
  }

  listJobs(status?: string): any[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM jobs WHERE status = ? ORDER BY created_at DESC').all(status)
      : this.db.prepare('SELECT * FROM jobs ORDER BY created_at DESC').all();
    return rows.map(mapJob);
  }

  updateJobStatus(update: any, event: any): any {
    return this.database.transaction(() => {
      const result = this.db.prepare(`
        UPDATE jobs SET
          status = ?, previous_status = ?, started_at = ?, stopped_at = ?,
          completed_at = ?, failure_code = ?, updated_at = ?
        WHERE id = ?
      `).run(
        update.status, update.previous_status, update.started_at, update.stopped_at,
        update.completed_at, update.failure_code, update.updated_at, update.id
      );
      if (Number(result.changes) !== 1) throw new Error(`Job not found: ${update.id}`);
      this.insertEvent(event);
      return this.getJob(update.id);
    });
  }

  insertEvent(event: any): void {
    this.db.prepare(`
      INSERT INTO events(id, job_id, task_id, type, actor, timestamp, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.id ?? `EVT-${randomUUID()}`,
      event.job_id,
      event.task_id ?? null,
      event.type,
      event.actor,
      event.timestamp,
      JSON.stringify(event.metadata ?? {})
    );
  }

  insertTask(task: any, event: any): any {
    return this.database.transaction(() => {
      this.db.prepare(`
        INSERT INTO tasks(
          job_id, id, type, title, status, dependencies_json,
          allowed_write_globs_json, forbidden_globs_json, completion_commands_json,
          fixture_path, max_attempts, attempt_count, cost_budget, actual_cost,
          checkpoint_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        task.job_id, task.id, task.type, task.title, task.status,
        JSON.stringify(task.dependencies), JSON.stringify(task.allowed_write_globs),
        JSON.stringify(task.forbidden_globs), JSON.stringify(task.completion_commands),
        task.fixture_path, task.max_attempts, task.attempt_count,
        task.cost_budget, task.actual_cost, task.checkpoint_id,
        task.created_at, task.updated_at
      );
      this.insertEvent(event);
      return this.getTask(task.job_id, task.id);
    });
  }

  getTask(jobId: string, taskId: string): any {
    return mapTask(this.db.prepare('SELECT * FROM tasks WHERE job_id = ? AND id = ?').get(jobId, taskId));
  }

  listTasks(jobId: string): any[] {
    return this.db.prepare('SELECT * FROM tasks WHERE job_id = ? ORDER BY id ASC').all(jobId).map(mapTask);
  }

  nextTaskSeq(jobId: string): number {
    return Number(this.db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE job_id = ?').get(jobId).count) + 1;
  }

  updateTask(update: any, event?: any): any {
    return this.database.transaction(() => {
      const result = this.db.prepare(`
        UPDATE tasks SET status = ?, attempt_count = ?, checkpoint_id = ?, updated_at = ?
        WHERE job_id = ? AND id = ?
      `).run(update.status, update.attempt_count, update.checkpoint_id, update.updated_at, update.job_id, update.id);
      if (Number(result.changes) !== 1) throw new Error(`Task not found: ${update.job_id}/${update.id}`);
      if (event) this.insertEvent(event);
      return this.getTask(update.job_id, update.id);
    });
  }

  insertCheckpoint(cp: any, event: any): any {
    return this.database.transaction(() => {
      this.db.prepare(`
        INSERT INTO checkpoints(job_id, checkpoint_id, task_id, commit_sha, gate_status, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(cp.job_id, cp.checkpoint_id, cp.task_id, cp.commit_sha, cp.gate_status, cp.created_at);
      this.insertEvent(event);
      return this.getCheckpoint(cp.job_id, cp.checkpoint_id);
    });
  }

  getCheckpoint(jobId: string, checkpointId: string): any {
    return mapCheckpoint(this.db.prepare('SELECT * FROM checkpoints WHERE job_id = ? AND checkpoint_id = ?').get(jobId, checkpointId));
  }

  listCheckpoints(jobId: string): any[] {
    return this.db.prepare('SELECT * FROM checkpoints WHERE job_id = ? ORDER BY checkpoint_id ASC').all(jobId).map(mapCheckpoint);
  }

  latestCheckpoint(jobId: string): any {
    return mapCheckpoint(this.db.prepare('SELECT * FROM checkpoints WHERE job_id = ? ORDER BY checkpoint_id DESC LIMIT 1').get(jobId));
  }

  nextCheckpointSeq(jobId: string): number {
    return Number(this.db.prepare('SELECT COUNT(*) AS count FROM checkpoints WHERE job_id = ?').get(jobId).count) + 1;
  }

  updateJobGitInfo(update: any, event?: any): any {
    return this.database.transaction(() => {
      const result = this.db.prepare(`
        UPDATE jobs SET branch_name = ?, current_commit = ?, updated_at = ? WHERE id = ?
      `).run(update.branch_name, update.current_commit, update.updated_at, update.id);
      if (Number(result.changes) !== 1) throw new Error(`Job not found: ${update.id}`);
      if (event) this.insertEvent(event);
      return this.getJob(update.id);
    });
  }

  insertIntervention(row: any, event: any): any {
    return this.database.transaction(() => {
      this.db.prepare(`
        INSERT INTO human_interventions(
          id, job_id, task_id, reason, resolution, checkpoint_id,
          direct_code_edit, note, operator, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        row.id, row.job_id, row.task_id, row.reason, row.resolution, row.checkpoint_id,
        row.direct_code_edit, row.note, row.operator, row.created_at, row.resolved_at
      );
      this.insertEvent(event);
      return mapIntervention(this.db.prepare('SELECT * FROM human_interventions WHERE id = ?').get(row.id));
    });
  }

  latestOpenIntervention(jobId: string): any {
    return mapIntervention(this.db.prepare(`
      SELECT * FROM human_interventions WHERE job_id = ? AND resolution IS NULL
      ORDER BY created_at DESC LIMIT 1
    `).get(jobId));
  }

  resolveIntervention(update: any, event: any): any {
    return this.database.transaction(() => {
      const result = this.db.prepare(`
        UPDATE human_interventions SET resolution = ?, note = ?, operator = ?, resolved_at = ?
        WHERE id = ?
      `).run(update.resolution, update.note, update.operator, update.resolved_at, update.id);
      if (Number(result.changes) !== 1) throw new Error(`Intervention not found: ${update.id}`);
      this.insertEvent(event);
      return mapIntervention(this.db.prepare('SELECT * FROM human_interventions WHERE id = ?').get(update.id));
    });
  }

  listInterventions(jobId: string): any[] {
    return this.db.prepare('SELECT * FROM human_interventions WHERE job_id = ? ORDER BY created_at ASC').all(jobId).map(mapIntervention);
  }

  listEvents(jobId: string): any[] {
    return this.db.prepare(`
      SELECT * FROM events WHERE job_id = ? ORDER BY timestamp ASC, rowid ASC
    `).all(jobId).map(mapEvent);
  }

  countJobs(): number {
    return Number(this.db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count);
  }

  close(): void {
    this.database.close();
  }
}
