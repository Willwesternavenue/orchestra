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
  },
  {
    version: 3,
    sql: `
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        repository_path TEXT NOT NULL,
        template_id TEXT NOT NULL,
        template_version TEXT NOT NULL,
        template_sha256 TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        baseline_commit_sha TEXT NOT NULL,
        current_commit_sha TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspace_locks (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
        workspace_id TEXT,
        owner_process_id INTEGER NOT NULL,
        owner_instance_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS command_runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        workspace_id TEXT,
        command_id TEXT NOT NULL,
        executable_path TEXT,
        args_json TEXT NOT NULL,
        cwd TEXT,
        pid INTEGER,
        status TEXT NOT NULL,
        exit_code INTEGER,
        signal TEXT,
        timed_out INTEGER NOT NULL DEFAULT 0,
        cancelled INTEGER NOT NULL DEFAULT 0,
        stdout_path TEXT,
        stderr_path TEXT,
        stdout_bytes INTEGER,
        stderr_bytes INTEGER,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        error_code TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_command_runs_job ON command_runs(job_id, started_at);

      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        workspace_id TEXT,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        current_step TEXT,
        request_json TEXT NOT NULL,
        result_json TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        error_code TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_operations_status ON operations(status);

      CREATE TABLE IF NOT EXISTS rollback_runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        workspace_id TEXT,
        checkpoint_id TEXT NOT NULL,
        source_commit_sha TEXT,
        target_commit_sha TEXT NOT NULL,
        status TEXT NOT NULL,
        removed_untracked_json TEXT NOT NULL DEFAULT '[]',
        evidence_path TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        error_code TEXT
      );

      ALTER TABLE checkpoints ADD COLUMN workspace_id TEXT;
      ALTER TABLE checkpoints ADD COLUMN branch_name TEXT;
      ALTER TABLE checkpoints ADD COLUMN git_tree_sha TEXT;
      ALTER TABLE checkpoints ADD COLUMN type TEXT;
      ALTER TABLE checkpoints ADD COLUMN status TEXT NOT NULL DEFAULT 'VALID';
      ALTER TABLE checkpoints ADD COLUMN database_schema_version TEXT;
      ALTER TABLE checkpoints ADD COLUMN smoke_command_ids_json TEXT NOT NULL DEFAULT '[]';
      UPDATE checkpoints SET type = CASE WHEN gate_status = 'SEED' THEN 'TEMPLATE_BASELINE' ELSE 'TASK_GREEN' END;

      ALTER TABLE tasks ADD COLUMN command_ids_json TEXT NOT NULL DEFAULT '[]';
    `
  },
  {
    version: 4,
    sql: `
      CREATE TABLE IF NOT EXISTS agent_runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        task_id TEXT,
        role TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        usage_json TEXT NOT NULL,
        cost_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_runs_job ON agent_runs(job_id, started_at);
    `
  },
  {
    version: 5,
    sql: `
      CREATE TABLE IF NOT EXISTS task_failures (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        task_id TEXT,
        attempt INTEGER NOT NULL,
        error_class TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        command_id TEXT,
        message TEXT NOT NULL,
        evidence_path TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_failures_fp ON task_failures(job_id, task_id, fingerprint);

      CREATE TABLE IF NOT EXISTS cost_events (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        task_id TEXT,
        agent_role TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        tool_runtime_seconds REAL NOT NULL DEFAULT 0,
        provider_cost_usd REAL NOT NULL DEFAULT 0,
        fx_rate_to_jpy REAL NOT NULL,
        fx_rate_source TEXT NOT NULL,
        infra_cost_jpy REAL NOT NULL DEFAULT 0,
        model_cost_jpy REAL NOT NULL DEFAULT 0,
        total_cost_jpy REAL NOT NULL DEFAULT 0,
        attempt INTEGER,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cost_events_job ON cost_events(job_id, recorded_at);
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
