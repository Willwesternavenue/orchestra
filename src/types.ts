export type WorkspaceStatus = 'PREPARING' | 'READY' | 'ROLLING_BACK' | 'PAUSED' | 'BROKEN' | 'REMOVED';

export type WorkspaceRecord = {
  id: string;
  job_id: string;
  status: WorkspaceStatus;
  workspace_root: string;
  repository_path: string;
  template_id: string;
  template_version: string;
  template_sha256: string;
  branch_name: string;
  baseline_commit_sha: string;
  current_commit_sha: string;
  created_at: string;
  updated_at: string;
};

export type LockRecord = {
  id: string;
  job_id: string;
  workspace_id: string | null;
  owner_process_id: number;
  owner_instance_id: string;
  operation: string;
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
};

export type CommandDefinition = {
  executable: string;
  fixed_args: string[];
  allow_extra_args: boolean;
  timeout_seconds: number;
  network: boolean;
  mutates_files: boolean;
};

export type CommandPolicy = {
  schema_version: string;
  commands: Record<string, CommandDefinition>;
};

export type CommandRunStatus =
  'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED' | 'DENIED';

export type CommandRunRecord = {
  id: string;
  job_id: string;
  workspace_id: string | null;
  command_id: string;
  executable_path: string | null;
  args: string[];
  cwd: string | null;
  status: CommandRunStatus;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  cancelled: boolean;
  stdout_path: string | null;
  stderr_path: string | null;
  stdout_bytes: number | null;
  stderr_bytes: number | null;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  error_code: string | null;
};

export type TemplateManifest = {
  schema_version: string;
  template_id: string;
  template_version: string;
  display_name: string;
  repository_root: string;
  default_branch: string;
  required_files: string[];
  forbidden_patterns: string[];
  baseline_commands: string[];
  rollback_smoke_commands: string[];
  database_adapter: string;
  content_sha256: string;
};

export type CheckpointType = 'TEMPLATE_BASELINE' | 'TASK_GREEN';

export type OperationType = 'WORKSPACE_PREPARE' | 'COMMAND_RUN' | 'CHECKPOINT_CREATE' | 'ROLLBACK';
export type OperationStatus = 'STARTED' | 'APPLYING' | 'VERIFYING' | 'COMPLETED' | 'FAILED' | 'COMPENSATION_REQUIRED';

export type DatabaseContext = { repositoryPath: string };
export type DatabaseState = { schemaVersion: string; appliedMigrations: string[] };
