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
