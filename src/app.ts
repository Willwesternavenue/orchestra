// @ts-nocheck
import { loadConfig } from './config/load-config.js';
import { OrchestratorStore } from './storage/orchestrator-store.js';
import { JobService } from './control-plane/job-service.js';
import { GitRunner } from './git/git-runner.js';
import { WorkspaceManager } from './workspace/workspace-manager.js';
import { TaskService } from './tasks/task-service.js';
import { CheckpointService } from './git/checkpoint-service.js';
import { CommandRunner } from './commands/command-runner.js';
import { BuildRunner } from './execution-plane/build-runner.js';
import { WorkspaceLockService } from './workspace/workspace-lock.js';
import { TemplateRegistry } from './workspace/template-registry.js';
import { RollbackService } from './rollback/rollback-service.js';

export function createApplication(options: any = {}): any {
  const config = loadConfig(options);
  const store = new OrchestratorStore(config.storage.database_path);
  const jobs = new JobService(store, config);
  const git = new GitRunner(config);
  const locks = new WorkspaceLockService(store, config);
  const registry = new TemplateRegistry(config);
  const workspaces = new WorkspaceManager({ store, config, jobs, git, locks, registry });
  const tasks = new TaskService({ store, config, jobs });
  const commands = new CommandRunner({ store, config });
  const checkpoints = new CheckpointService({ store, config, jobs, git, tasks, workspaces, locks, commands });
  const rollbacks = new RollbackService({ store, config, jobs, git, locks, commands, workspaces });
  const runner = new BuildRunner({ store, config, jobs, tasks, checkpoints, commands, workspaces, rollbacks });
  return {
    config,
    store,
    jobs,
    git,
    workspaces,
    tasks,
    checkpoints,
    commands,
    runner,
    rollbacks,
    locks,
    registry,
    close: () => store.close()
  };
}
