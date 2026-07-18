// @ts-nocheck
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        project_name TEXT NOT NULL,
        status TEXT NOT NULL,
        previous_status TEXT,
        input_version TEXT NOT NULL,
        template_id TEXT NOT NULL,
        branch_name TEXT,
        current_commit TEXT,
        target_cost REAL NOT NULL,
        warning_cost REAL NOT NULL,
        hard_limit REAL NOT NULL,
        actual_cost REAL NOT NULL DEFAULT 0,
        cost_mode TEXT NOT NULL DEFAULT 'NORMAL',
        billing_currency TEXT NOT NULL,
        provider_currency TEXT NOT NULL,
        fx_rate_to_jpy REAL NOT NULL,
        fx_rate_source TEXT NOT NULL,
        request_json TEXT NOT NULL,
        started_at TEXT,
        stopped_at TEXT,
        completed_at TEXT,
        failure_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
      CREATE INDEX IF NOT EXISTS idx_jobs_project_id ON jobs(project_id);
      CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at);

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        task_id TEXT,
        type TEXT NOT NULL,
        actor TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_events_job_timestamp ON events(job_id, timestamp, id);
    `
  },
  {
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS tasks (
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        dependencies_json TEXT NOT NULL,
        allowed_write_globs_json TEXT NOT NULL,
        forbidden_globs_json TEXT NOT NULL,
        completion_commands_json TEXT NOT NULL,
        fixture_path TEXT,
        max_attempts INTEGER NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        cost_budget REAL,
        actual_cost REAL NOT NULL DEFAULT 0,
        checkpoint_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (job_id, id)
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_job_status ON tasks(job_id, status);

      CREATE TABLE IF NOT EXISTS checkpoints (
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        checkpoint_id TEXT NOT NULL,
        task_id TEXT,
        commit_sha TEXT NOT NULL,
        gate_status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (job_id, checkpoint_id)
      );

      CREATE TABLE IF NOT EXISTS human_interventions (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        task_id TEXT,
        reason TEXT NOT NULL,
        resolution TEXT,
        checkpoint_id TEXT,
        direct_code_edit INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        operator TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_interventions_job ON human_interventions(job_id, created_at);
    `
  }
];

export class OrchestratorDatabase {
  db: DatabaseSync;

  constructor(databasePath: string) {
    mkdirSync(dirname(databasePath), { recursive: true });
    this.db = new DatabaseSync(databasePath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const current = this.db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get();
    for (const migration of MIGRATIONS) {
      if (migration.version <= Number(current.version)) continue;
      this.transaction(() => {
        this.db.exec(migration.sql);
        this.db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)')
          .run(migration.version, new Date().toISOString());
      });
    }
  }

  transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = operation();
      this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no-op */ }
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
