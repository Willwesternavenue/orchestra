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
    command_ids: parseJson(row.command_ids_json ?? '[]'),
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
    workspace_id: row.workspace_id,
    branch_name: row.branch_name,
    git_tree_sha: row.git_tree_sha,
    type: row.type,
    status: row.status,
    database_schema_version: row.database_schema_version,
    smoke_command_ids: parseJson(row.smoke_command_ids_json ?? '[]'),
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

function mapWorkspace(row: any): any {
  if (!row) return null;
  return {
    id: row.id, job_id: row.job_id, status: row.status,
    workspace_root: row.workspace_root, repository_path: row.repository_path,
    template_id: row.template_id, template_version: row.template_version,
    template_sha256: row.template_sha256, branch_name: row.branch_name,
    baseline_commit_sha: row.baseline_commit_sha, current_commit_sha: row.current_commit_sha,
    created_at: row.created_at, updated_at: row.updated_at
  };
}

function mapLock(row: any): any {
  if (!row) return null;
  return {
    id: row.id, job_id: row.job_id, workspace_id: row.workspace_id,
    owner_process_id: row.owner_process_id, owner_instance_id: row.owner_instance_id,
    operation: row.operation, acquired_at: row.acquired_at,
    heartbeat_at: row.heartbeat_at, expires_at: row.expires_at
  };
}

function mapCommandRun(row: any): any {
  if (!row) return null;
  return {
    id: row.id, job_id: row.job_id, workspace_id: row.workspace_id,
    command_id: row.command_id, executable_path: row.executable_path,
    args: parseJson(row.args_json), cwd: row.cwd, pid: row.pid, status: row.status,
    exit_code: row.exit_code, signal: row.signal,
    timed_out: !!row.timed_out, cancelled: !!row.cancelled,
    stdout_path: row.stdout_path, stderr_path: row.stderr_path,
    stdout_bytes: row.stdout_bytes, stderr_bytes: row.stderr_bytes,
    started_at: row.started_at, ended_at: row.ended_at,
    duration_ms: row.duration_ms, error_code: row.error_code
  };
}

function mapOperation(row: any): any {
  if (!row) return null;
  return {
    id: row.id, job_id: row.job_id, workspace_id: row.workspace_id,
    type: row.type, status: row.status, current_step: row.current_step,
    request: parseJson(row.request_json), result: parseJson(row.result_json),
    started_at: row.started_at, updated_at: row.updated_at,
    completed_at: row.completed_at, error_code: row.error_code
  };
}

function mapRollbackRun(row: any): any {
  if (!row) return null;
  return {
    id: row.id, job_id: row.job_id, workspace_id: row.workspace_id,
    checkpoint_id: row.checkpoint_id, source_commit_sha: row.source_commit_sha,
    target_commit_sha: row.target_commit_sha, status: row.status,
    removed_untracked: parseJson(row.removed_untracked_json),
    evidence_path: row.evidence_path, started_at: row.started_at,
    completed_at: row.completed_at, error_code: row.error_code
  };
}

function mapAgentRun(row: any): any {
  if (!row) return null;
  return {
    id: row.id, job_id: row.job_id, task_id: row.task_id, role: row.role,
    provider: row.provider, model: row.model, prompt_hash: row.prompt_hash,
    status: row.status, started_at: row.started_at, ended_at: row.ended_at,
    usage: parseJson(row.usage_json), cost: parseJson(row.cost_json), created_at: row.created_at
  };
}

function mapTaskFailure(row: any): any {
  if (!row) return null;
  return {
    id: row.id, job_id: row.job_id, task_id: row.task_id, attempt: row.attempt,
    error_class: row.error_class, fingerprint: row.fingerprint, command_id: row.command_id,
    message: row.message, evidence_path: row.evidence_path, created_at: row.created_at
  };
}

function mapCostEvent(row: any): any {
  if (!row) return null;
  return {
    id: row.id, job_id: row.job_id, task_id: row.task_id, agent_role: row.agent_role,
    provider: row.provider, model: row.model,
    input_tokens: row.input_tokens, output_tokens: row.output_tokens,
    cache_read_tokens: row.cache_read_tokens, tool_runtime_seconds: row.tool_runtime_seconds,
    provider_cost_usd: row.provider_cost_usd, fx_rate_to_jpy: row.fx_rate_to_jpy,
    fx_rate_source: row.fx_rate_source, infra_cost_jpy: row.infra_cost_jpy,
    model_cost_jpy: row.model_cost_jpy, total_cost_jpy: row.total_cost_jpy,
    attempt: row.attempt, recorded_at: row.recorded_at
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
          command_ids_json, fixture_path, max_attempts, attempt_count, cost_budget, actual_cost,
          checkpoint_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        task.job_id, task.id, task.type, task.title, task.status,
        JSON.stringify(task.dependencies), JSON.stringify(task.allowed_write_globs),
        JSON.stringify(task.forbidden_globs), JSON.stringify(task.completion_commands),
        JSON.stringify(task.command_ids ?? []),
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
        INSERT INTO checkpoints(job_id, checkpoint_id, task_id, commit_sha, gate_status,
          workspace_id, branch_name, git_tree_sha, type, status, database_schema_version,
          smoke_command_ids_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        cp.job_id, cp.checkpoint_id, cp.task_id, cp.commit_sha, cp.gate_status,
        cp.workspace_id ?? null, cp.branch_name ?? null, cp.git_tree_sha ?? null,
        cp.type ?? (cp.gate_status === 'SEED' ? 'TEMPLATE_BASELINE' : 'TASK_GREEN'),
        cp.status ?? 'VALID', cp.database_schema_version ?? null,
        JSON.stringify(cp.smoke_command_ids ?? []), cp.created_at
      );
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

  findValidCheckpointByCommit(jobId: string, commitSha: string): any {
    return mapCheckpoint(this.db.prepare(
      "SELECT * FROM checkpoints WHERE job_id = ? AND commit_sha = ? AND status = 'VALID'"
    ).get(jobId, commitSha));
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

  insertWorkspace(ws: any, event: any): any {
    return this.database.transaction(() => {
      this.db.prepare(`
        INSERT INTO workspaces(id, job_id, status, workspace_root, repository_path,
          template_id, template_version, template_sha256, branch_name,
          baseline_commit_sha, current_commit_sha, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(ws.id, ws.job_id, ws.status, ws.workspace_root, ws.repository_path,
        ws.template_id, ws.template_version, ws.template_sha256, ws.branch_name,
        ws.baseline_commit_sha, ws.current_commit_sha, ws.created_at, ws.updated_at);
      if (event) this.insertEvent(event);
      return this.getWorkspaceByJob(ws.job_id);
    });
  }

  getWorkspaceByJob(jobId: string): any {
    return mapWorkspace(this.db.prepare('SELECT * FROM workspaces WHERE job_id = ?').get(jobId));
  }

  deleteWorkspace(id: string): void {
    this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
  }

  deleteJobCheckpoints(jobId: string): void {
    this.db.prepare('DELETE FROM checkpoints WHERE job_id = ?').run(jobId);
  }

  updateWorkspace(update: any, event?: any): any {
    return this.database.transaction(() => {
      const result = this.db.prepare(`
        UPDATE workspaces SET status = ?, current_commit_sha = ?, updated_at = ? WHERE id = ?
      `).run(update.status, update.current_commit_sha, update.updated_at, update.id);
      if (Number(result.changes) !== 1) throw new Error(`Workspace not found: ${update.id}`);
      if (event) this.insertEvent(event);
      return mapWorkspace(this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(update.id));
    });
  }

  insertLockRow(row: any): any {
    this.db.prepare(`
      INSERT INTO workspace_locks(id, job_id, workspace_id, owner_process_id,
        owner_instance_id, operation, acquired_at, heartbeat_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, row.job_id, row.workspace_id, row.owner_process_id,
      row.owner_instance_id, row.operation, row.acquired_at, row.heartbeat_at, row.expires_at);
    return this.getLockByJob(row.job_id);
  }

  getLockByJob(jobId: string): any {
    return mapLock(this.db.prepare('SELECT * FROM workspace_locks WHERE job_id = ?').get(jobId));
  }

  updateLockHeartbeat(id: string, heartbeatAt: string, expiresAt: string): void {
    const result = this.db.prepare('UPDATE workspace_locks SET heartbeat_at = ?, expires_at = ? WHERE id = ?')
      .run(heartbeatAt, expiresAt, id);
    if (Number(result.changes) !== 1) throw new Error(`Lock not found: ${id}`);
  }

  deleteLock(id: string): void {
    this.db.prepare('DELETE FROM workspace_locks WHERE id = ?').run(id);
  }

  insertCommandRun(row: any, event?: any): any {
    return this.database.transaction(() => {
      this.db.prepare(`
        INSERT INTO command_runs(id, job_id, workspace_id, command_id, executable_path,
          args_json, cwd, pid, status, exit_code, signal, timed_out, cancelled,
          stdout_path, stderr_path, stdout_bytes, stderr_bytes,
          started_at, ended_at, duration_ms, error_code)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.id, row.job_id, row.workspace_id, row.command_id, row.executable_path,
        row.args_json, row.cwd, row.pid ?? null, row.status, row.exit_code, row.signal,
        row.timed_out, row.cancelled, row.stdout_path, row.stderr_path,
        row.stdout_bytes, row.stderr_bytes, row.started_at, row.ended_at,
        row.duration_ms, row.error_code);
      if (event) this.insertEvent(event);
      return this.getCommandRun(row.id);
    });
  }

  updateCommandRun(update: any, event?: any): any {
    return this.database.transaction(() => {
      const result = this.db.prepare(`
        UPDATE command_runs SET status = ?, exit_code = ?, signal = ?, timed_out = ?,
          cancelled = ?, stdout_bytes = ?, stderr_bytes = ?, ended_at = ?,
          duration_ms = ?, error_code = ?
        WHERE id = ?
      `).run(update.status, update.exit_code, update.signal, update.timed_out,
        update.cancelled, update.stdout_bytes, update.stderr_bytes, update.ended_at,
        update.duration_ms, update.error_code, update.id);
      if (Number(result.changes) !== 1) throw new Error(`Command run not found: ${update.id}`);
      if (event) this.insertEvent(event);
      return this.getCommandRun(update.id);
    });
  }

  getCommandRun(id: string): any {
    return mapCommandRun(this.db.prepare('SELECT * FROM command_runs WHERE id = ?').get(id));
  }

  listCommandRuns(jobId: string): any[] {
    return this.db.prepare('SELECT * FROM command_runs WHERE job_id = ? ORDER BY started_at ASC, rowid ASC').all(jobId).map(mapCommandRun);
  }

  insertAgentRun(row: any, event?: any): any {
    return this.database.transaction(() => {
      this.db.prepare(`
        INSERT INTO agent_runs(id, job_id, task_id, role, provider, model, prompt_hash,
          status, started_at, ended_at, usage_json, cost_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.id, row.job_id, row.task_id ?? null, row.role, row.provider, row.model,
        row.prompt_hash, row.status, row.started_at, row.ended_at,
        row.usage_json, row.cost_json, row.created_at);
      if (event) this.insertEvent(event);
      return mapAgentRun(this.db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(row.id));
    });
  }

  listAgentRuns(jobId: string): any[] {
    return this.db.prepare('SELECT * FROM agent_runs WHERE job_id = ? ORDER BY started_at ASC, rowid ASC')
      .all(jobId).map(mapAgentRun);
  }

  insertTaskFailure(row: any, event?: any): any {
    return this.database.transaction(() => {
      this.db.prepare(`
        INSERT INTO task_failures(id, job_id, task_id, attempt, error_class, fingerprint,
          command_id, message, evidence_path, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.id, row.job_id, row.task_id ?? null, row.attempt, row.error_class,
        row.fingerprint, row.command_id ?? null, row.message, row.evidence_path ?? null, row.created_at);
      if (event) this.insertEvent(event);
      return mapTaskFailure(this.db.prepare('SELECT * FROM task_failures WHERE id = ?').get(row.id));
    });
  }

  listTaskFailures(jobId: string, taskId?: string): any[] {
    const rows = taskId
      ? this.db.prepare('SELECT * FROM task_failures WHERE job_id = ? AND task_id = ? ORDER BY created_at ASC, rowid ASC').all(jobId, taskId)
      : this.db.prepare('SELECT * FROM task_failures WHERE job_id = ? ORDER BY created_at ASC, rowid ASC').all(jobId);
    return rows.map(mapTaskFailure);
  }

  countFailuresByFingerprint(jobId: string, taskId: string, fingerprint: string): number {
    return Number(this.db.prepare(
      'SELECT COUNT(*) AS count FROM task_failures WHERE job_id = ? AND task_id = ? AND fingerprint = ?'
    ).get(jobId, taskId, fingerprint).count);
  }

  insertCostEvent(row: any, event?: any): any {
    return this.database.transaction(() => {
      this.db.prepare(`
        INSERT INTO cost_events(id, job_id, task_id, agent_role, provider, model,
          input_tokens, output_tokens, cache_read_tokens, tool_runtime_seconds,
          provider_cost_usd, fx_rate_to_jpy, fx_rate_source, infra_cost_jpy,
          model_cost_jpy, total_cost_jpy, attempt, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.id, row.job_id, row.task_id ?? null, row.agent_role, row.provider, row.model,
        row.input_tokens, row.output_tokens, row.cache_read_tokens, row.tool_runtime_seconds,
        row.provider_cost_usd, row.fx_rate_to_jpy, row.fx_rate_source, row.infra_cost_jpy,
        row.model_cost_jpy, row.total_cost_jpy, row.attempt ?? null, row.recorded_at);
      if (event) this.insertEvent(event);
      return mapCostEvent(this.db.prepare('SELECT * FROM cost_events WHERE id = ?').get(row.id));
    });
  }

  listCostEvents(jobId: string): any[] {
    return this.db.prepare('SELECT * FROM cost_events WHERE job_id = ? ORDER BY recorded_at ASC, rowid ASC')
      .all(jobId).map(mapCostEvent);
  }

  sumCostJpy(jobId: string): number {
    return Number(this.db.prepare(
      'SELECT COALESCE(SUM(total_cost_jpy), 0) AS total FROM cost_events WHERE job_id = ?'
    ).get(jobId).total);
  }

  updateJobCost(jobId: string, actualCost: number, costMode: string): any {
    const result = this.db.prepare('UPDATE jobs SET actual_cost = ?, cost_mode = ?, updated_at = ? WHERE id = ?')
      .run(actualCost, costMode, new Date().toISOString(), jobId);
    if (Number(result.changes) !== 1) throw new Error(`Job not found: ${jobId}`);
    return this.getJob(jobId);
  }

  // §5.4: タスク単位の実費を tasks.actual_cost に反映する。recordTaskCost が
  // cost_events を合計するたびに呼ぶ(TASK_COST_RECORDED イベントとは別の永続化)。
  updateTaskCost(jobId: string, taskId: string, actualCost: number): any {
    const result = this.db.prepare('UPDATE tasks SET actual_cost = ?, updated_at = ? WHERE job_id = ? AND id = ?')
      .run(actualCost, new Date().toISOString(), jobId, taskId);
    if (Number(result.changes) !== 1) throw new Error(`Task not found: ${jobId}/${taskId}`);
    return this.getTask(jobId, taskId);
  }

  countRunningCommands(jobId: string): number {
    return Number(this.db.prepare(
      "SELECT COUNT(*) AS count FROM command_runs WHERE job_id = ? AND status IN ('QUEUED','RUNNING')"
    ).get(jobId).count);
  }

  insertOperation(row: any): any {
    this.db.prepare(`
      INSERT INTO operations(id, job_id, workspace_id, type, status, current_step,
        request_json, result_json, started_at, updated_at, completed_at, error_code)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, row.job_id, row.workspace_id, row.type, row.status, row.current_step,
      row.request_json, row.result_json, row.started_at, row.updated_at,
      row.completed_at, row.error_code);
    return this.getOperation(row.id);
  }

  updateOperation(update: any): any {
    const result = this.db.prepare(`
      UPDATE operations SET status = ?, current_step = ?, result_json = ?,
        updated_at = ?, completed_at = ?, error_code = ?
      WHERE id = ?
    `).run(update.status, update.current_step, update.result_json,
      update.updated_at, update.completed_at, update.error_code, update.id);
    if (Number(result.changes) !== 1) throw new Error(`Operation not found: ${update.id}`);
    return this.getOperation(update.id);
  }

  getOperation(id: string): any {
    return mapOperation(this.db.prepare('SELECT * FROM operations WHERE id = ?').get(id));
  }

  listOpenOperations(): any[] {
    return this.db.prepare(
      "SELECT * FROM operations WHERE status IN ('STARTED','APPLYING','VERIFYING') ORDER BY started_at ASC"
    ).all().map(mapOperation);
  }

  insertRollbackRun(row: any, event?: any): any {
    return this.database.transaction(() => {
      this.db.prepare(`
        INSERT INTO rollback_runs(id, job_id, workspace_id, checkpoint_id,
          source_commit_sha, target_commit_sha, status, removed_untracked_json,
          evidence_path, started_at, completed_at, error_code)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.id, row.job_id, row.workspace_id, row.checkpoint_id,
        row.source_commit_sha, row.target_commit_sha, row.status,
        row.removed_untracked_json, row.evidence_path, row.started_at,
        row.completed_at, row.error_code);
      if (event) this.insertEvent(event);
      return mapRollbackRun(this.db.prepare('SELECT * FROM rollback_runs WHERE id = ?').get(row.id));
    });
  }

  updateRollbackRun(update: any, event?: any): any {
    return this.database.transaction(() => {
      const result = this.db.prepare(`
        UPDATE rollback_runs SET status = ?, removed_untracked_json = ?, completed_at = ?, error_code = ?
        WHERE id = ?
      `).run(update.status, update.removed_untracked_json, update.completed_at, update.error_code, update.id);
      if (Number(result.changes) !== 1) throw new Error(`Rollback run not found: ${update.id}`);
      if (event) this.insertEvent(event);
      return mapRollbackRun(this.db.prepare('SELECT * FROM rollback_runs WHERE id = ?').get(update.id));
    });
  }

  listRollbackRuns(jobId: string): any[] {
    return this.db.prepare('SELECT * FROM rollback_runs WHERE job_id = ? ORDER BY started_at ASC').all(jobId).map(mapRollbackRun);
  }

  updateTaskAttemptBudget(jobId: string, taskId: string, maxAttempts: number, event?: any): any {
    return this.database.transaction(() => {
      const result = this.db.prepare('UPDATE tasks SET max_attempts = ?, updated_at = ? WHERE job_id = ? AND id = ?')
        .run(maxAttempts, new Date().toISOString(), jobId, taskId);
      if (Number(result.changes) !== 1) throw new Error(`Task not found: ${jobId}/${taskId}`);
      if (event) this.insertEvent(event);
      return this.getTask(jobId, taskId);
    });
  }

  close(): void {
    this.database.close();
  }
}
