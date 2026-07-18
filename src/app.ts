// @ts-nocheck
import { loadConfig } from './config/load-config.js';
import { OrchestratorStore } from './storage/orchestrator-store.js';
import { JobService } from './control-plane/job-service.js';

export function createApplication(options: any = {}): any {
  const config = loadConfig(options);
  const store = new OrchestratorStore(config.storage.database_path);
  const jobs = new JobService(store, config);
  return {
    config,
    store,
    jobs,
    close: () => store.close()
  };
}
