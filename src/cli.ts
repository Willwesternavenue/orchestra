#!/usr/bin/env node
// @ts-nocheck
import { resolve, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createApplication } from './app.js';
import { JOB_STATUSES, allowedTransitions } from './domain/job.js';
import { validateTaskGraph } from './domain/task-graph.js';

function output(value: any): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(error: any): never {
  process.stderr.write(`${JSON.stringify({
    error: error.message,
    code: error.code ?? 'ORCHESTRATOR_ERROR',
    details: error.details ?? null
  }, null, 2)}\n`);
  process.exit(1);
}

function parseArgs(args: string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = args[i + 1];
    const value = next && !next.startsWith('--') ? next : true;
    if (next && !next.startsWith('--')) i += 1;
    if (Object.prototype.hasOwnProperty.call(flags, key)) {
      flags[key] = [].concat(flags[key], value);
    } else {
      flags[key] = value;
    }
  }
  return { positionals, flags };
}

function help(): void {
  process.stdout.write(`Autonomous Development Orchestrator M0\n\n`);
  process.stdout.write(`Commands:\n`);
  process.stdout.write(`  init\n`);
  process.stdout.write(`  config\n`);
  process.stdout.write(`  job:create --request <path>\n`);
  process.stdout.write(`  job:get <job-id>\n`);
  process.stdout.write(`  job:list [--status <status>]\n`);
  process.stdout.write(`  job:transition <job-id> <status> [--reason <text>]\n`);
  process.stdout.write(`  job:pause <job-id> [--reason <text>]\n`);
  process.stdout.write(`  job:clock-stop <job-id> [--reason <text>]\n`);
  process.stdout.write(`  job:resume <job-id> [--reason <text>]\n`);
  process.stdout.write(`  job:cancel <job-id> [--reason <text>]\n`);
  process.stdout.write(`  job:events <job-id>\n`);
  process.stdout.write(`  job:validate <job-id>\n`);
  process.stdout.write(`  recover\n`);
  process.stdout.write(`  workspace:prepare <job-id>\n`);
  process.stdout.write(`  workspace:get <job-id>\n`);
  process.stdout.write(`  workspace:validate <job-id>\n`);
  process.stdout.write(`  task:create <job-id> --fixture <path> [--max-attempts <n>] [--depends <id,id>]\n`);
  process.stdout.write(`  task:list <job-id>\n`);
  process.stdout.write(`  fixture-plan:apply <job-id> --fixture <path> [--fixture <path> ...] [--max-attempts <n>]\n`);
  process.stdout.write(`  checkpoint:list <job-id>\n`);
  process.stdout.write(`  job:run <job-id>\n`);
  process.stdout.write(`  command:run <job-id> <command-id>\n`);
  process.stdout.write(`  command:get <command-run-id>\n`);
  process.stdout.write(`  job:resolve <job-id> --resolution <RESUME|ROLLBACK_AND_RESUME|CANCEL> [--checkpoint <id>] [--reason <text>] [--additional-attempts <n>] [--note <text>]\n`);
  process.stdout.write(`  rollback <job-id> <checkpoint-id> [--reason <text>]\n`);
  process.stdout.write(`  serve [--port <n>]\n`);
  process.stdout.write(`  template:hash <template-id>\n`);
  process.stdout.write(`  m1:demo:happy\n`);
  process.stdout.write(`  m1:demo:exception\n`);
  process.stdout.write(`  job:plan <job-id>\n`);
  process.stdout.write(`  m2:demo\n`);
  process.stdout.write(`  m2:smoke\n`);
  process.stdout.write(`  m3:demo\n`);
  process.stdout.write(`  m3:smoke\n`);
  process.stdout.write(`  m4:demo:repair\n`);
  process.stdout.write(`  m4:demo:cost\n`);
  process.stdout.write(`  statuses\n`);
  process.stdout.write(`  demo\n`);
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = positionals.shift() ?? 'help';
  if (command === 'help' || command === '--help' || command === '-h') {
    help();
    return;
  }

  const app = createApplication({ cwd: process.cwd() });
  let keepAlive = false;
  try {
    switch (command) {
      case 'init':
        output({ status: 'initialized', database_path: app.config.storage.database_path });
        break;
      case 'config':
        output(app.config);
        break;
      case 'statuses':
        output(JOB_STATUSES.map((status) => ({ status, transitions: allowedTransitions(status) })));
        break;
      case 'job:create': {
        const request = flags.request;
        if (typeof request !== 'string') throw new Error('--request <path> is required');
        output(app.jobs.createFromFile(resolve(String(request))));
        break;
      }
      case 'job:get':
        output(app.jobs.get(required(positionals[0], 'job-id')));
        break;
      case 'job:list':
        output(app.jobs.list(typeof flags.status === 'string' ? flags.status : undefined));
        break;
      case 'job:transition':
        output(app.jobs.transition(
          required(positionals[0], 'job-id'),
          required(positionals[1], 'status'),
          { reason: typeof flags.reason === 'string' ? flags.reason : undefined }
        ));
        break;
      case 'job:pause':
        output(app.jobs.pause(required(positionals[0], 'job-id'), stringFlag(flags.reason)));
        break;
      case 'job:clock-stop':
        output(app.jobs.clockStop(required(positionals[0], 'job-id'), stringFlag(flags.reason)));
        break;
      case 'job:resume':
        output(app.jobs.resume(required(positionals[0], 'job-id'), stringFlag(flags.reason)));
        break;
      case 'job:cancel':
        output(app.jobs.cancel(required(positionals[0], 'job-id'), stringFlag(flags.reason)));
        break;
      case 'job:events':
        output(app.jobs.events(required(positionals[0], 'job-id')));
        break;
      case 'job:validate': {
        const jobId = required(positionals[0], 'job-id');
        app.jobs.transition(jobId, 'INPUT_VALIDATING', { reason: 'job:validate' });
        output(app.jobs.transition(jobId, 'WORKSPACE_PREPARING', { reason: 'input validated' }));
        break;
      }
      case 'recover':
        output(app.recovery.recover());
        break;
      case 'workspace:prepare':
        app.recovery.recover();
        output(await app.workspaces.prepare(required(positionals[0], 'job-id')));
        break;
      case 'workspace:get':
        output(app.workspaces.get(required(positionals[0], 'job-id')));
        break;
      case 'workspace:validate':
        output(app.workspaces.validate(required(positionals[0], 'job-id')));
        break;
      case 'task:create': {
        const fixture = flags.fixture;
        if (typeof fixture !== 'string') throw new Error('--fixture <path> is required');
        output(app.tasks.createFromFixture(required(positionals[0], 'job-id'), resolve(String(fixture)), {
          maxAttempts: typeof flags['max-attempts'] === 'string' ? Number(flags['max-attempts']) : undefined,
          dependencies: typeof flags.depends === 'string' ? String(flags.depends).split(',') : []
        }));
        break;
      }
      case 'task:list':
        output(app.tasks.list(required(positionals[0], 'job-id')));
        break;
      case 'fixture-plan:apply': {
        const jobId = required(positionals[0], 'job-id');
        const fixtures = [].concat(flags.fixture ?? []);
        if (fixtures.length === 0 || fixtures.some((f) => typeof f !== 'string')) throw new Error('--fixture <path> is required (repeatable)');
        if (app.jobs.get(jobId).status !== 'PLANNING') throw new Error('fixture-plan:apply requires job status PLANNING');
        const created = [];
        for (const fixturePath of fixtures) {
          created.push(app.tasks.createFromFixture(jobId, resolve(String(fixturePath)), {
            actor: 'CLI',
            dependencies: created.length > 0 ? [created[created.length - 1].id] : [],
            maxAttempts: typeof flags['max-attempts'] === 'string' ? Number(flags['max-attempts']) : undefined
          }));
        }
        const graphErrors = validateTaskGraph(app.tasks.list(jobId));
        if (graphErrors.length > 0) throw new Error(`Task graph invalid: ${graphErrors.join('; ')}`);
        output({ job: app.jobs.transition(jobId, 'READY', { reason: 'fixture plan applied (M1 stand-in for planning)' }), tasks: created });
        break;
      }
      case 'checkpoint:list':
        output(app.store.listCheckpoints(required(positionals[0], 'job-id')));
        break;
      case 'job:run':
        app.recovery.recover();
        output(await app.runner.runJob(required(positionals[0], 'job-id')));
        break;
      case 'command:run': {
        const jobId = required(positionals[0], 'job-id');
        const commandId = required(positionals[1], 'command-id');
        output(await app.commands.run({ jobId, workspace: app.workspaces.get(jobId), commandId, actor: 'CLI' }));
        break;
      }
      case 'command:get':
        output(app.commands.get(required(positionals[0], 'command-run-id')));
        break;
      case 'job:resolve':
        output(await app.runner.resolve(required(positionals[0], 'job-id'), {
          resolution: String(flags.resolution ?? ''),
          checkpointId: stringFlag(flags.checkpoint),
          note: stringFlag(flags.note),
          reason: stringFlag(flags.reason),
          additionalAttempts: typeof flags['additional-attempts'] === 'string' ? Number(flags['additional-attempts']) : undefined
        }));
        break;
      case 'rollback':
        output(await app.rollbacks.rollback({
          jobId: required(positionals[0], 'job-id'),
          checkpointId: required(positionals[1], 'checkpoint-id'),
          actor: 'CLI',
          reason: String(flags.reason ?? 'manual rollback')
        }));
        break;
      case 'template:hash': {
        const templateId = required(positionals[0], 'template-id');
        const { computeTemplateHash } = await import('./workspace/template-validator.js');
        const manifestPath = resolve(process.cwd(), 'templates', templateId, 'template-manifest.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        const repositoryPath = resolve(process.cwd(), 'templates', templateId, manifest.repository_root ?? 'repository');
        output({ template_id: templateId, content_sha256: computeTemplateHash(repositoryPath, manifest.template_version) });
        break;
      }
      case 'serve': {
        const { startServer } = await import('./api/server.js');
        const port = typeof flags.port === 'string' ? Number(flags.port) : 4600;
        const { server, token } = await startServer(app, port);
        keepAlive = true;
        output({ status: 'listening', url: `http://127.0.0.1:${server.address().port}/admin`, admin_token: token });
        break;
      }
      case 'm1:demo:happy': {
        app.recovery.recover();
        const requestPath = resolve(process.cwd(), 'examples/m1-build-request.json');
        const job = app.jobs.createFromFile(requestPath, 'M1_DEMO');
        app.jobs.transition(job.id, 'INPUT_VALIDATING', { actor: 'M1_DEMO', reason: 'demo' });
        app.jobs.transition(job.id, 'WORKSPACE_PREPARING', { actor: 'M1_DEMO', reason: 'demo' });
        const ws = await app.workspaces.prepare(job.id, 'M1_DEMO');
        const t1 = app.tasks.createFromFixture(job.id, resolve('examples/m1-fixtures/fixture-1-greet.json'), { actor: 'M1_DEMO' });
        const t2 = app.tasks.createFromFixture(job.id, resolve('examples/m1-fixtures/fixture-2-farewell.json'), { actor: 'M1_DEMO', dependencies: [t1.id] });
        app.jobs.transition(job.id, 'READY', { actor: 'M1_DEMO', reason: 'fixture plan applied' });
        const runResult = await app.runner.runJob(job.id, 'M1_DEMO');

        // 破壊 → rollback → 検証(§19.5 手順 8〜12)
        const { writeFileSync: wf, mkdirSync: mk } = await import('node:fs');
        wf(join(ws.repository_path, 'src/greet.js'), 'broken by demo\n');
        mk(join(ws.repository_path, 'demo-junk/nested'), { recursive: true });
        wf(join(ws.repository_path, 'demo-junk/nested/file.txt'), 'junk');
        wf(join(ws.repository_path, '.orchestrator-test-db/schema-version.txt'), 'corrupted-by-demo');
        const latest = app.store.latestCheckpoint(job.id);
        const rollbackRun = await app.rollbacks.rollback({ jobId: job.id, checkpointId: latest.checkpoint_id, actor: 'M1_DEMO', reason: 'happy path rollback verification' });

        output({
          job: app.jobs.get(job.id),
          run_result: { completed: runResult.completed, escalated: runResult.escalated },
          tasks: app.tasks.list(job.id),
          checkpoints: app.store.listCheckpoints(job.id),
          rollback_run: rollbackRun,
          workspace: app.store.getWorkspaceByJob(job.id),
          worktree_clean: app.git.statusEntries(ws.repository_path).filter((e) => !e.path.startsWith('.orchestrator-test-db')).length === 0,
          git_log: app.git.logOneline(ws.repository_path),
          event_types: app.jobs.events(job.id).map((e) => e.type)
        });
        break;
      }
      case 'm1:demo:exception': {
        app.recovery.recover();
        const requestPath = resolve(process.cwd(), 'examples/m1-build-request.json');
        const job = app.jobs.createFromFile(requestPath, 'M1_DEMO');
        app.jobs.transition(job.id, 'INPUT_VALIDATING', { actor: 'M1_DEMO', reason: 'demo' });
        app.jobs.transition(job.id, 'WORKSPACE_PREPARING', { actor: 'M1_DEMO', reason: 'demo' });
        await app.workspaces.prepare(job.id, 'M1_DEMO');
        const t1 = app.tasks.createFromFixture(job.id, resolve('examples/m1-fixtures/fixture-1-greet.json'), { actor: 'M1_DEMO' });
        const t3 = app.tasks.createFromFixture(job.id, resolve('examples/m1-fixtures/fixture-3-broken.json'), { actor: 'M1_DEMO', dependencies: [t1.id], maxAttempts: 2 });
        app.jobs.transition(job.id, 'READY', { actor: 'M1_DEMO', reason: 'fixture plan applied' });
        const runResult = await app.runner.runJob(job.id, 'M1_DEMO');

        const { startServer } = await import('./api/server.js');
        const { server, token } = await startServer(app, 0);
        const port = server.address().port;
        const response = await fetch(`http://127.0.0.1:${port}/internal/orchestrator/jobs/${job.id}/resolutions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-orch-token': token },
          body: JSON.stringify({ resolution: 'CANCEL', note: 'M1 demo: cancel intentionally broken task' })
        });
        const resolved = await response.json();
        server.close();

        output({
          job: resolved,
          run_result: { completed: runResult.completed, escalated: runResult.escalated },
          tasks: app.tasks.list(job.id),
          interventions: app.store.listInterventions(job.id),
          rollback_runs: app.store.listRollbackRuns(job.id).map((r) => r.status),
          event_types: app.jobs.events(job.id).map((e) => e.type)
        });
        break;
      }
      case 'job:plan': {
        const jobId = required(positionals[0], 'job-id');
        output(await app.planning.plan(jobId, 'CLI'));
        break;
      }
      case 'm2:demo': {
        await runM2Demo(app);
        break;
      }
      case 'm2:smoke': {
        if (!process.env.ANTHROPIC_API_KEY) {
          process.stderr.write('m2:smoke requires ANTHROPIC_API_KEY\n');
          process.exit(2);
        }
        await runM2Smoke(app);
        break;
      }
      case 'm3:demo': {
        const { FakeProvider } = await import('./providers/fake-provider.js');
        const { PlanningService } = await import('./planning/planning-service.js');
        const { BuilderService } = await import('./builder/builder-service.js');
        const { BuildRunner } = await import('./execution-plane/build-runner.js');
        const requestPath = resolve(process.cwd(), 'examples/m3-build-request.json');
        const job = app.jobs.createFromFile(requestPath, 'M3_DEMO');
        app.jobs.transition(job.id, 'INPUT_VALIDATING', { actor: 'M3_DEMO', reason: 'demo' });
        app.jobs.transition(job.id, 'WORKSPACE_PREPARING', { actor: 'M3_DEMO', reason: 'demo' });
        await app.workspaces.prepare(job.id, 'M3_DEMO');

        const planProvider = new FakeProvider({
          project_root: app.config.project_root,
          providers: { fake: { script_path: 'seed-cases/greet-demo/fake-plan-script.json' } }
        });
        const planning = new PlanningService({
          store: app.store, config: app.config, jobs: app.jobs, tasks: app.tasks,
          workspaces: app.workspaces, provider: planProvider
        });
        await planning.plan(job.id, 'M3_DEMO');

        const builderProvider = new FakeProvider({
          project_root: app.config.project_root,
          providers: { fake: { script_path: 'seed-cases/greet-demo/fake-plan-script.json', builder_script_path: 'seed-cases/greet-demo/fake-builder-script.json' } }
        });
        const builder = new BuilderService({
          store: app.store, config: app.config, jobs: app.jobs,
          commands: app.commands, workspaces: app.workspaces, provider: builderProvider
        });
        const runner = new BuildRunner({
          store: app.store, config: app.config, jobs: app.jobs, tasks: app.tasks,
          checkpoints: app.checkpoints, commands: app.commands, workspaces: app.workspaces,
          rollbacks: app.rollbacks, builder
        });
        const result = await runner.runJob(job.id, 'M3_DEMO');
        output({
          job: app.jobs.get(job.id),
          completed: result.completed,
          tasks: app.tasks.list(job.id),
          checkpoints: app.store.listCheckpoints(job.id),
          agent_runs: app.store.listAgentRuns(job.id),
          event_types: app.jobs.events(job.id).map((e) => e.type)
        });
        break;
      }
      case 'm3:smoke': {
        if (!process.env.ANTHROPIC_API_KEY) {
          process.stderr.write('m3:smoke requires ANTHROPIC_API_KEY\n');
          process.exit(2);
        }
        const { AnthropicAdapter } = await import('./providers/anthropic-adapter.js');
        const { TOOL_DEFINITIONS } = await import('./builder/builder-tools.js');
        const adapter = new AnthropicAdapter(app.config);
        const turn = await adapter.converse({
          role: 'BUILDER',
          system: 'You are a build agent. Reply with a single finish tool call.',
          messages: [{ role: 'user', content: 'Call finish with summary "smoke".' }],
          tools: TOOL_DEFINITIONS,
          maxOutputTokens: 256, timeoutSeconds: 60, metadata: { jobId: 'SMOKE' }
        });
        output({ model: turn.model, stop_reason: turn.stopReason, tool_uses: turn.toolUses.map((t) => t.name), usage: turn.usage });
        break;
      }
      case 'm4:demo:repair': {
        const { FakeProvider } = await import('./providers/fake-provider.js');
        const { PlanningService } = await import('./planning/planning-service.js');
        const { BuilderService } = await import('./builder/builder-service.js');
        const { BuildRunner } = await import('./execution-plane/build-runner.js');
        const { mkdirSync, writeFileSync: wf } = await import('node:fs');
        const requestPath = resolve(process.cwd(), 'examples/m3-build-request.json');
        const job = app.jobs.createFromFile(requestPath, 'M4_DEMO_REPAIR');
        app.jobs.transition(job.id, 'INPUT_VALIDATING', { actor: 'M4_DEMO_REPAIR', reason: 'demo' });
        app.jobs.transition(job.id, 'WORKSPACE_PREPARING', { actor: 'M4_DEMO_REPAIR', reason: 'demo' });
        await app.workspaces.prepare(job.id, 'M4_DEMO_REPAIR');

        const planProvider = new FakeProvider({
          project_root: app.config.project_root,
          providers: { fake: { script_path: 'seed-cases/greet-demo/fake-plan-script.json' } }
        });
        const planning = new PlanningService({
          store: app.store, config: app.config, jobs: app.jobs, tasks: app.tasks,
          workspaces: app.workspaces, provider: planProvider
        });
        await planning.plan(job.id, 'M4_DEMO_REPAIR');

        // A single FakeProvider replays exactly one script, so the fault-injection
        // (attempt 1) and its repair (attempt 2) are merged into one temp script under
        // the orchestrator home before the provider is constructed.
        const brokenTurns = JSON.parse(readFileSync(resolve(process.cwd(), 'seed-cases/greet-demo/fake-builder-broken-script.json'), 'utf8'));
        const repairTurns = JSON.parse(readFileSync(resolve(process.cwd(), 'seed-cases/greet-demo/fake-repair-script.json'), 'utf8'));
        const mergedDir = join(app.config.storage.home_path, 'tmp');
        mkdirSync(mergedDir, { recursive: true });
        const mergedPath = join(mergedDir, 'm4-demo-turns.json');
        wf(mergedPath, JSON.stringify([...brokenTurns, ...repairTurns]));

        const builderProvider = new FakeProvider({
          project_root: app.config.project_root,
          providers: { fake: { script_path: 'seed-cases/greet-demo/fake-plan-script.json', builder_script_path: mergedPath } }
        });
        const builder = new BuilderService({
          store: app.store, config: app.config, jobs: app.jobs,
          commands: app.commands, workspaces: app.workspaces, provider: builderProvider
        });
        const runner = new BuildRunner({
          store: app.store, config: app.config, jobs: app.jobs, tasks: app.tasks,
          checkpoints: app.checkpoints, commands: app.commands, workspaces: app.workspaces,
          rollbacks: app.rollbacks, builder
        });
        const result = await runner.runJob(job.id, 'M4_DEMO_REPAIR');
        output({
          job: app.jobs.get(job.id),
          completed: result.completed,
          tasks: app.tasks.list(job.id),
          failures: app.store.listTaskFailures(job.id),
          // scoped to the demo task: excludes the PLANNING run (task_id null) so the
          // printed roles are exactly the fault-injection-repaired proof (BUILDER, REPAIR)
          agent_runs: app.store.listAgentRuns(job.id).filter((r) => r.task_id === 'TASK-001')
        });
        break;
      }
      case 'm4:demo:cost': {
        const { FakeProvider } = await import('./providers/fake-provider.js');
        const { PlanningService } = await import('./planning/planning-service.js');
        const { BuilderService } = await import('./builder/builder-service.js');
        const { BuildRunner } = await import('./execution-plane/build-runner.js');
        const { mkdirSync, writeFileSync: wf } = await import('node:fs');
        const requestPath = resolve(process.cwd(), 'examples/m4-cost-build-request.json');
        const job = app.jobs.createFromFile(requestPath, 'M4_DEMO_COST');
        app.jobs.transition(job.id, 'INPUT_VALIDATING', { actor: 'M4_DEMO_COST', reason: 'demo' });
        app.jobs.transition(job.id, 'WORKSPACE_PREPARING', { actor: 'M4_DEMO_COST', reason: 'demo' });
        await app.workspaces.prepare(job.id, 'M4_DEMO_COST');

        const planProvider = new FakeProvider({
          project_root: app.config.project_root,
          providers: { fake: { script_path: 'seed-cases/greet-demo/fake-plan-script.json' } }
        });
        const planning = new PlanningService({
          store: app.store, config: app.config, jobs: app.jobs, tasks: app.tasks,
          workspaces: app.workspaces, provider: planProvider
        });
        await planning.plan(job.id, 'M4_DEMO_COST');

        // The first builder turn declares a priced (claude-sonnet-5) usage large enough
        // that a single cost_event blows straight past the job's tiny hard limit.
        const costDir = join(app.config.storage.home_path, 'tmp');
        mkdirSync(costDir, { recursive: true });
        const costScriptPath = join(costDir, 'm4-demo-cost-turns.json');
        wf(costScriptPath, JSON.stringify([
          {
            text: null,
            toolUses: [{ name: 'write_file', input: { path: 'src/greet.js', content: 'export function greet(name) {\n  return `Hello, ${name}!`;\n}\n' } }],
            model: 'claude-sonnet-5',
            // Job's cost_policy (examples/m4-cost-build-request.json) sets hard_limit_jpy
            // to 700; 2,000,000 input tokens on claude-sonnet-5 prices to ~960 JPY, so this
            // single turn blows past the limit with a comfortable margin.
            usage: { input_tokens: 2000000, output_tokens: 0, cache_read_tokens: 0 }
          },
          { text: null, toolUses: [{ name: 'finish', input: { summary: 'greet implemented' } }] }
        ]));

        const builderProvider = new FakeProvider({
          project_root: app.config.project_root,
          providers: { fake: { script_path: 'seed-cases/greet-demo/fake-plan-script.json', builder_script_path: costScriptPath } }
        });
        const builder = new BuilderService({
          store: app.store, config: app.config, jobs: app.jobs,
          commands: app.commands, workspaces: app.workspaces, provider: builderProvider, costs: app.costs
        });
        const runner = new BuildRunner({
          store: app.store, config: app.config, jobs: app.jobs, tasks: app.tasks,
          checkpoints: app.checkpoints, commands: app.commands, workspaces: app.workspaces,
          rollbacks: app.rollbacks, builder, costs: app.costs
        });
        await runner.runJob(job.id, 'M4_DEMO_COST');
        output({
          job: app.jobs.get(job.id),
          cost_events: app.store.listCostEvents(job.id),
          total_jpy: app.store.sumCostJpy(job.id)
        });
        break;
      }
      case 'demo': {
        const requestPath = resolve(process.cwd(), 'examples/empty-build-request.json');
        let job = app.jobs.createFromFile(requestPath, 'M0_DEMO');
        for (const status of ['INPUT_VALIDATING', 'WORKSPACE_PREPARING', 'PLANNING', 'READY']) {
          job = app.jobs.transition(job.id, status, { actor: 'M0_DEMO', reason: 'M0 skeleton demonstration' });
        }
        job = app.jobs.pause(job.id, 'Demonstrate persisted pause state', 'M0_DEMO');
        job = app.jobs.resume(job.id, 'Demonstrate resume to previous state', 'M0_DEMO');
        output({ job, events: app.jobs.events(job.id) });
        break;
      }
      default:
        throw new Error(`Unknown command: ${command}`);
    }
  } finally {
    if (!keepAlive) app.close();
  }
}

// M2 demo: builds the seed (inquiry-organizer) job through WORKSPACE_PREPARING ->
// PLANNING, then drives PlanningService.plan() with the default `fake` provider
// (scripted via config.providers.fake.script_path, seed-cases/inquiry-organizer/
// fake-plan-script.json) so the whole thing runs offline and deterministically.
async function runM2Demo(app: any): Promise<void> {
  app.recovery.recover();
  const requestPath = resolve(process.cwd(), 'examples/m2-build-request.json');
  const job = app.jobs.createFromFile(requestPath, 'M2_DEMO');
  app.jobs.transition(job.id, 'INPUT_VALIDATING', { actor: 'M2_DEMO', reason: 'demo' });
  app.jobs.transition(job.id, 'WORKSPACE_PREPARING', { actor: 'M2_DEMO', reason: 'demo' });
  await app.workspaces.prepare(job.id, 'M2_DEMO'); // leaves job at PLANNING
  await app.planning.plan(job.id, 'M2_DEMO');
  output({
    job: app.jobs.get(job.id),
    tasks: app.tasks.list(job.id),
    agent_runs: app.store.listAgentRuns(job.id)
  });
}

// M2 smoke: a single real Anthropic API call (opt-in, requires ANTHROPIC_API_KEY).
// No job/plan is created or persisted — this only verifies connectivity + the
// forced tool_choice contract against the live API.
async function runM2Smoke(app: any): Promise<void> {
  const { AnthropicAdapter } = await import('./providers/anthropic-adapter.js');
  const provider = new AnthropicAdapter(app.config);
  const outputSchema = {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok']
  };
  const result = await provider.generate({
    role: 'PLANNING',
    system: 'You are a smoke-test agent. Call submit_plan with {"ok": true} and nothing else.',
    user: 'Respond by calling submit_plan with ok=true.',
    outputSchema,
    maxOutputTokens: 256,
    timeoutSeconds: 30,
    metadata: { jobId: 'M2-SMOKE' }
  });
  output({ status: 'ok', model: result.model, usage: result.usage, parsed: result.parsed });
}

function required(value: string | undefined, label: string): string {
  if (!value) throw new Error(`${label} is required`);
  return value;
}

function stringFlag(value: string | boolean | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

main().catch(fail);
