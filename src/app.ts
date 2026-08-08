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
import { OperationService } from './operations/operation-service.js';
import { CrashRecovery } from './operations/crash-recovery.js';
import { PlanningService } from './planning/planning-service.js';
import { BuilderService } from './builder/builder-service.js';
import { CostLedger } from './cost/cost-ledger.js';

export function createApplication(options: any = {}): any {
  const config = loadConfig(options);
  const store = new OrchestratorStore(config.storage.database_path);
  const jobs = new JobService(store, config);
  const git = new GitRunner(config);
  const locks = new WorkspaceLockService(store, config);
  const registry = new TemplateRegistry(config);
  const operations = new OperationService(store);
  const workspaces = new WorkspaceManager({ store, config, jobs, git, locks, registry, operations });
  const tasks = new TaskService({ store, config, jobs });
  const commands = new CommandRunner({ store, config, operations });
  const checkpoints = new CheckpointService({ store, config, jobs, git, tasks, workspaces, locks, commands, operations });
  const rollbacks = new RollbackService({ store, config, jobs, git, locks, commands, workspaces, operations });
  const costs = new CostLedger({ store, config, jobs });
  // Provider is NOT constructed here: BuilderService builds it lazily at build() time.
  const builder = new BuilderService({ store, config, jobs, commands, workspaces, costs });
  const runner = new BuildRunner({ store, config, jobs, tasks, checkpoints, commands, workspaces, rollbacks, builder, costs });
  const recovery = new CrashRecovery({ store, config, jobs, workspaces, locks, git });
  // Provider is NOT constructed here: PlanningService builds it lazily at plan()
  // time so app init never touches provider config (e.g. FakeProvider script).
  const planning = new PlanningService({ store, config, jobs, tasks, workspaces, costs });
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
    builder,
    rollbacks,
    locks,
    registry,
    operations,
    recovery,
    planning,
    costs,
    close: () => store.close()
  };
}
