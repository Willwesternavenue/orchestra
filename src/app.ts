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

export function createApplication(options: any = {}): any {
  const config = loadConfig(options);
  const store = new OrchestratorStore(config.storage.database_path);
  const jobs = new JobService(store, config);
  const git = new GitRunner(config);
  const workspaces = new WorkspaceManager({ store, config, jobs, git });
  const tasks = new TaskService({ store, config, jobs });
  const checkpoints = new CheckpointService({ store, config, jobs, git, tasks, workspaces });
  const commands = new CommandRunner(store, config);
  const runner = new BuildRunner({ store, config, jobs, tasks, checkpoints, commands, workspaces });
  const locks = new WorkspaceLockService(store, config);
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
    locks,
    close: () => store.close()
  };
}
