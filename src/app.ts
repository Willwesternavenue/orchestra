// @ts-nocheck
import { loadConfig } from './config/load-config.js';
import { OrchestratorStore } from './storage/orchestrator-store.js';
import { JobService } from './control-plane/job-service.js';
import { GitRunner } from './git/git-runner.js';
import { WorkspaceManager } from './workspace/workspace-manager.js';
import { TaskService } from './tasks/task-service.js';
import { CheckpointService } from './git/checkpoint-service.js';

export function createApplication(options: any = {}): any {
  const config = loadConfig(options);
  const store = new OrchestratorStore(config.storage.database_path);
  const jobs = new JobService(store, config);
  const git = new GitRunner(config);
  const workspaces = new WorkspaceManager({ store, config, jobs, git });
  const tasks = new TaskService({ store, config, jobs });
  const checkpoints = new CheckpointService({ store, config, jobs, git, tasks, workspaces });
  return {
    config,
    store,
    jobs,
    git,
    workspaces,
    tasks,
    checkpoints,
    close: () => store.close()
  };
}
