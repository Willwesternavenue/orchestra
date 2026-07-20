#!/usr/bin/env node
// @ts-nocheck
import { resolve } from 'node:path';
import { createApplication } from './app.js';
import { JOB_STATUSES, allowedTransitions } from './domain/job.js';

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
    if (next && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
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
  process.stdout.write(`  workspace:create <job-id>\n`);
  process.stdout.write(`  task:create <job-id> --fixture <path> [--max-attempts <n>] [--depends <id,id>]\n`);
  process.stdout.write(`  task:list <job-id>\n`);
  process.stdout.write(`  checkpoint:list <job-id>\n`);
  process.stdout.write(`  job:run <job-id>\n`);
  process.stdout.write(`  job:resolve <job-id> --resolution <RESUME|ROLLBACK_AND_RESUME|CANCEL> [--checkpoint <id>] [--note <text>]\n`);
  process.stdout.write(`  serve [--port <n>]\n`);
  process.stdout.write(`  m1:demo\n`);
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
      case 'workspace:create':
        output(app.workspaces.create(required(positionals[0], 'job-id')));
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
      case 'checkpoint:list':
        output(app.store.listCheckpoints(required(positionals[0], 'job-id')));
        break;
      case 'job:run':
        output(app.runner.runJob(required(positionals[0], 'job-id')));
        break;
      case 'job:resolve':
        output(app.runner.resolve(required(positionals[0], 'job-id'), {
          resolution: String(flags.resolution ?? ''),
          checkpointId: stringFlag(flags.checkpoint),
          note: stringFlag(flags.note)
        }));
        break;
      case 'serve': {
        const { startServer } = await import('./api/server.js');
        const port = typeof flags.port === 'string' ? Number(flags.port) : 4600;
        const server = await startServer(app, port);
        keepAlive = true;
        output({ status: 'listening', url: `http://127.0.0.1:${server.address().port}/admin` });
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

function required(value: string | undefined, label: string): string {
  if (!value) throw new Error(`${label} is required`);
  return value;
}

function stringFlag(value: string | boolean | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

main().catch(fail);
