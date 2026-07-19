// @ts-nocheck
import { loadConfig } from './config/load-config.js';
import { OrchestratorStore } from './storage/orchestrator-store.js';
import { JobService } from './control-plane/job-service.js';
import { GitRunner } from './git/git-runner.js';
import { WorkspaceManager } from './workspace/workspace-manager.js';

export function createApplication(options: any = {}): any {
  const config = loadConfig(options);
  const store = new OrchestratorStore(config.storage.database_path);
  const jobs = new JobService(store, config);
  const git = new GitRunner(config);
  const workspaces = new WorkspaceManager({ store, config, jobs, git });
  return {
    config,
    store,
    jobs,
    git,
    workspaces,
    close: () => store.close()
  };
}
