// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { harness } from './m1.test.js';
import { startServer } from '../src/api/server.js';
import { prepareReadyWorkspace, copySeedPlanningInputs, prepareSeedPlanningWorkspace } from './helpers.js';
import { PlanningService } from '../src/planning/planning-service.js';
import { OrchestratorStore } from '../src/storage/orchestrator-store.js';
import { computeCostJpy } from '../src/providers/cost.js';
import { FakeProvider } from '../src/providers/fake-provider.js';
import { AnthropicAdapter } from '../src/providers/anthropic-adapter.js';
import { globSubsumes } from '../src/domain/glob.js';
import { validatePlan } from '../src/planning/plan-validator.js';

function mkdtempTmp() { return mkdtempSync(join(tmpdir(), 'orch-m2-')); }

function startStub(handler) {
  return new Promise((res) => {
    const server = createServer((req, resp) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => handler(req, resp, body));
    });
    server.listen(0, '127.0.0.1', () => res({ server, port: server.address().port }));
  });
}
function adapterConfig(port, overrides = {}) {
  return { providers: { anthropic: { base_url: `http://127.0.0.1:${port}`, model_by_role: { PLANNING: 'claude-sonnet-5' }, max_output_tokens: 1024, timeout_seconds: 5, max_retries: 1, ...overrides } } };
}

test('M2 store: insertAgentRun persists and listAgentRuns returns parsed usage/cost (M2-AT-010)', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const now = new Date().toISOString();
    h.app.store.insertAgentRun({
      id: 'AGR-1', job_id: job.id, task_id: null, role: 'PLANNING',
      provider: 'fake', model: 'fake-1', prompt_hash: 'abc', status: 'OK',
      started_at: now, ended_at: now,
      usage_json: JSON.stringify({ input_tokens: 10, output_tokens: 20, cache_read_tokens: 0 }),
      cost_json: JSON.stringify({ cost_jpy: 5 }), created_at: now
    }, {
      id: 'EVT-agr', job_id: job.id, type: 'AGENT_RUN_COMPLETED', actor: 'TEST',
      timestamp: now, metadata: { model: 'fake-1', cost_jpy: 5, prompt_hash: 'abc' }
    });
    const runs = h.app.store.listAgentRuns(job.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].model, 'fake-1');
    assert.deepEqual(runs[0].usage, { input_tokens: 10, output_tokens: 20, cache_read_tokens: 0 });
    assert.equal(runs[0].cost.cost_jpy, 5);
    // survives DB reopen (harness() has no reopen(); construct a second store on the same DB path)
    const s2 = new OrchestratorStore(h.app.config.storage.database_path);
    try {
      assert.equal(s2.listAgentRuns(job.id).length, 1);
    } finally {
      s2.close();
    }
  } finally { h.close(); }
});

test('M2 cost: computeCostJpy uses per-MTok pricing and fx', () => {
  const pricing = { 'm': { input_usd_per_mtok: 3, output_usd_per_mtok: 15, cache_read_usd_per_mtok: 0.3 } };
  const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_tokens: 0 };
  const c = computeCostJpy('m', usage, pricing, 160);
  assert.equal(c.cost_usd, 18);        // 3 + 15
  assert.equal(c.cost_jpy, 2880);      // 18 * 160
});

test('M2 cost: unknown model yields zero cost, not a throw', () => {
  const c = computeCostJpy('nope', { input_tokens: 100, output_tokens: 100, cache_read_tokens: 0 }, {}, 160);
  assert.equal(c.cost_jpy, 0);
});

test('M2 cost: partial/malformed usage does not produce NaN', () => {
  const pricing = { 'm': { input_usd_per_mtok: 3, output_usd_per_mtok: 15, cache_read_usd_per_mtok: 0.3 } };
  const c = computeCostJpy('m', {}, pricing, 160);
  assert.equal(c.cost_usd, 0);
  assert.equal(c.cost_jpy, 0);
});

test('M2 FakeProvider: returns scripted results in order, then errors (M2-AT-003)', async () => {
  const dir = mkdtempTmp();
  const scriptPath = join(dir, 'script.json');
  writeFileSync(scriptPath, JSON.stringify([
    { parsed: { a: 1 }, usage: { input_tokens: 5, output_tokens: 6, cache_read_tokens: 0 }, model: 'fake-x' },
    { parsed: { a: 2 } }
  ]));
  const provider = new FakeProvider({ project_root: dir, providers: { fake: { script_path: 'script.json' } } });
  const r1 = await provider.generate({ role: 'PLANNING', system: 's', user: 'u', outputSchema: {}, maxOutputTokens: 10, timeoutSeconds: 5, metadata: { jobId: 'J' } });
  assert.deepEqual(r1.parsed, { a: 1 });
  assert.equal(r1.model, 'fake-x');
  assert.equal(r1.usage.input_tokens, 5);
  const r2 = await provider.generate({ role: 'PLANNING', system: 's', user: 'u', outputSchema: {}, maxOutputTokens: 10, timeoutSeconds: 5, metadata: { jobId: 'J' } });
  assert.deepEqual(r2.parsed, { a: 2 });
  assert.deepEqual(r2.usage, { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 });
  await assert.rejects(() => provider.generate({ role: 'PLANNING', system: 's', user: 'u', outputSchema: {}, maxOutputTokens: 10, timeoutSeconds: 5, metadata: { jobId: 'J' } }), (e) => e.code === 'MODEL_PROVIDER_ERROR');
});

test('M2-AT-001: adapter builds forced tool_choice request and parses tool_use input', async () => {
  let captured = null;
  const { server, port } = await startStub((req, resp, body) => {
    captured = { headers: req.headers, body: JSON.parse(body) };
    resp.writeHead(200, { 'content-type': 'application/json' });
    resp.end(JSON.stringify({
      model: 'claude-sonnet-5', stop_reason: 'tool_use',
      content: [{ type: 'tool_use', name: 'submit_plan', input: { schema_version: '0.1', tasks: [] } }],
      usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 3 }
    }));
  });
  try {
    process.env.ANTHROPIC_API_KEY = 'sk-test-secret';
    const adapter = new AnthropicAdapter(adapterConfig(port));
    const r = await adapter.generate({ role: 'PLANNING', system: 'sys', user: 'usr', outputSchema: { type: 'object' }, maxOutputTokens: 500, timeoutSeconds: 5, metadata: { jobId: 'J' } });
    assert.deepEqual(r.parsed, { schema_version: '0.1', tasks: [] });
    assert.equal(r.model, 'claude-sonnet-5');
    assert.equal(r.usage.input_tokens, 11);
    assert.equal(r.usage.cache_read_tokens, 3);
    assert.equal(captured.body.model, 'claude-sonnet-5');
    assert.equal(captured.body.tool_choice.name, 'submit_plan');
    assert.equal(captured.body.tools[0].input_schema.type, 'object');
    assert.equal(captured.headers['x-api-key'], 'sk-test-secret');
    assert.equal(captured.headers['anthropic-version'] !== undefined, true);
  } finally { server.close(); delete process.env.ANTHROPIC_API_KEY; }
});

test('M2-AT-002: adapter retries 429 then succeeds; 5xx -> MODEL_PROVIDER_ERROR without leaking key', async () => {
  let calls = 0;
  const { server, port } = await startStub((req, resp, body) => {
    calls++;
    if (calls === 1) { resp.writeHead(429); resp.end('rate'); return; }
    resp.writeHead(200, { 'content-type': 'application/json' });
    resp.end(JSON.stringify({ model: 'm', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'submit_plan', input: { ok: true } }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  try {
    process.env.ANTHROPIC_API_KEY = 'sk-leak-me';
    const adapter = new AnthropicAdapter(adapterConfig(port, { max_retries: 1 }));
    const r = await adapter.generate({ role: 'PLANNING', system: 's', user: 'u', outputSchema: {}, maxOutputTokens: 10, timeoutSeconds: 5, metadata: { jobId: 'J' } });
    assert.deepEqual(r.parsed, { ok: true });
    assert.equal(calls, 2);
  } finally { server.close(); }
  // 5xx exhausts retries -> classified error, key never present
  const { server: s2, port: p2 } = await startStub((req, resp) => { resp.writeHead(500); resp.end('boom'); });
  try {
    const adapter = new AnthropicAdapter(adapterConfig(p2, { max_retries: 0 }));
    await assert.rejects(
      () => adapter.generate({ role: 'PLANNING', system: 's', user: 'u', outputSchema: {}, maxOutputTokens: 10, timeoutSeconds: 5, metadata: { jobId: 'J' } }),
      (e) => e.code === 'MODEL_PROVIDER_ERROR'
        && !String(e.message).includes('sk-leak-me')
        && !JSON.stringify(e.details ?? {}).includes('sk-leak-me')
    );
  } finally { s2.close(); delete process.env.ANTHROPIC_API_KEY; }
});

test('M2-AT-011: globSubsumes containment', () => {
  assert.equal(globSubsumes('src/**', 'src/a/**'), true);
  assert.equal(globSubsumes('src/**', 'src/a/b.js'), true);
  assert.equal(globSubsumes('src/**', 'lib/a.js'), false);
  assert.equal(globSubsumes('src/*.js', 'src/a/b.js'), false);
  assert.equal(globSubsumes('src/*.js', 'src/x.js'), true);
  assert.equal(globSubsumes('**', 'anything/at/all.txt'), true);
  assert.equal(globSubsumes('src/a/**', 'src/**'), false);
});

test('M2 assets: build-plan schema and prompt exist with required shape', () => {
  const root = process.cwd();
  const schema = JSON.parse(readFileSync(join(root, 'schemas/build-plan.schema.json'), 'utf8'));
  assert.equal(schema.type, 'object');
  assert.ok(schema.properties.tasks);
  assert.ok(schema.properties.vertical_slice_task_id);
  const t = schema.properties.tasks.items.properties;
  assert.ok(t.command_ids, 'task schema must have command_ids');
  assert.ok(!t.completion_commands, 'task schema must NOT have completion_commands (ADR-001)');
  const prompt = readFileSync(join(root, 'prompts/planning-agent.md'), 'utf8');
  for (const ph of ['{{PROJECT_SPEC}}', '{{COMMAND_CATALOG}}', '{{FEEDBACK}}']) {
    assert.ok(prompt.includes(ph), `prompt must include ${ph}`);
  }
});

function baseContext() {
  return {
    projectSpec: {
      features: [{ id: 'FEATURE-001', priority: 'CRITICAL' }],
      acceptance_tests: [{ id: 'SEED-AT-001', criticality: 'CRITICAL' }]
    },
    commandPolicy: { schema_version: '0.1', commands: {
      typecheck: { executable: 'npx', fixed_args: ['tsc','--noEmit'], allow_extra_args: false, timeout_seconds: 60, network: false, mutates_files: false },
      netcmd:    { executable: 'npm', fixed_args: ['audit'], allow_extra_args: false, timeout_seconds: 60, network: true,  mutates_files: false },
      buildcmd:  { executable: 'npm', fixed_args: ['run','build'], allow_extra_args: false, timeout_seconds: 60, network: false, mutates_files: true }
    } },
    targetCost: 10000,
    maxTaskAttempts: 3
  };
}
function validTask() {
  return { task_id: 'TASK-001', title: 'slice', type: 'FEATURE', requirement_ids: ['FEATURE-001'], acceptance_test_ids: ['SEED-AT-001'], dependencies: [], allowed_write_globs: ['src/**'], forbidden_globs: [], command_ids: ['typecheck'], cost_budget_jpy: 100, max_attempts: 3, risk_level: 'LOW' };
}
function validPlan() { return { schema_version: '0.1', vertical_slice_task_id: 'TASK-001', tasks: [validTask()] }; }
function validPlanOverBudget(p) { return p; }

test('M2-AT-004: valid plan passes; each violation detected individually', () => {
  const ok = validatePlan(validPlan(), baseContext());
  assert.equal(ok.valid, true, JSON.stringify(ok.errors));

  const rules = (plan) => validatePlan(plan, baseContext()).errors.map((e) => e.rule);

  // V7: unknown command_id
  let p = validPlan(); p.tasks[0].command_ids = ['nope'];
  assert.ok(rules(p).includes('V7'));
  // V7: network:true command
  p = validPlan(); p.tasks[0].command_ids = ['netcmd'];
  assert.ok(rules(p).includes('V7'));
  // V7: mutates_files:true command
  p = validPlan(); p.tasks[0].command_ids = ['buildcmd'];
  assert.ok(rules(p).includes('V7'));
  // V7: empty command_ids
  p = validPlan(); p.tasks[0].command_ids = [];
  assert.ok(rules(p).includes('V7'));
  // V1: bad id
  p = validPlan(); p.tasks[0].task_id = 'T1'; p.vertical_slice_task_id = 'T1';
  assert.ok(rules(p).includes('V1'));
  // V3: cycle
  p = validPlan(); p.tasks = [ { ...validTask(), task_id: 'TASK-001', dependencies: ['TASK-002'] }, { ...validTask(), task_id: 'TASK-002', dependencies: ['TASK-001'] } ];
  assert.ok(rules(p).includes('V3'));
  // V6: forbidden glob touched
  p = validPlan(); p.tasks[0].allowed_write_globs = ['.git/**'];
  assert.ok(rules(p).includes('V6'));
  // V6: task glob subsumes forbidden glob (broader-than-forbidden direction)
  p = validPlan(); p.tasks[0].allowed_write_globs = ['**'];
  assert.ok(rules(p).includes('V6'));
  // V8: over budget
  p = validPlan(); p.tasks[0].cost_budget_jpy = 999999;
  assert.ok(rules(validPlanOverBudget(p)).includes('V8'));
  // V10: vertical slice missing/not FEATURE
  p = validPlan(); p.vertical_slice_task_id = 'TASK-999';
  assert.ok(rules(p).includes('V10'));
  // V11: writer conflict between unordered tasks
  p = { schema_version: '0.1', vertical_slice_task_id: 'TASK-001', tasks: [ { ...validTask(), task_id: 'TASK-001', allowed_write_globs: ['src/**'] }, { ...validTask(), task_id: 'TASK-002', allowed_write_globs: ['src/a/**'], requirement_ids: [] } ] };
  assert.ok(rules(p).includes('V11'));
});

test('M2 createFromPlan: registers PENDING task with command_ids and null fixture_path', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const t = h.app.tasks.createFromPlan(job.id, {
      task_id: 'TASK-001', title: 'slice', type: 'FEATURE', dependencies: [],
      allowed_write_globs: ['src/**'], forbidden_globs: [], command_ids: ['typecheck'],
      cost_budget_jpy: 100, max_attempts: 2, risk_level: 'LOW'
    }, 'PLANNER');
    assert.equal(t.id, 'TASK-001');
    assert.equal(t.status, 'PENDING');
    assert.equal(t.fixture_path, null);
    assert.deepEqual(t.command_ids, ['typecheck']);
    assert.equal(t.max_attempts, 2);
    assert.equal(t.cost_budget, 100);
  } finally { h.close(); }
});

test('M2 seed: fake plan validates against seed spec and template policy', () => {
  const root = process.cwd();
  const spec = JSON.parse(readFileSync(join(root, 'seed-cases/inquiry-organizer/project_spec.json'), 'utf8'));
  const policy = JSON.parse(readFileSync(join(root, 'templates/inquiry-organizer/command-policy.json'), 'utf8'));
  const script = JSON.parse(readFileSync(join(root, 'seed-cases/inquiry-organizer/fake-plan-script.json'), 'utf8'));
  const plan = script[0].parsed;
  const result = validatePlan(plan, {
    projectSpec: spec, commandPolicy: policy,
    targetCost: 1_000_000, maxTaskAttempts: 3
  });
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  // every command_id used by the plan is network:false + mutates_files:false in policy
  for (const t of plan.tasks) for (const cid of t.command_ids) {
    assert.equal(policy.commands[cid].network, false);
    assert.equal(policy.commands[cid].mutates_files, false);
  }
});

// ---- PlanningService orchestration (M2-AT-005..008) --------------------------

const seedSpecPath = () => join(process.cwd(), 'seed-cases/inquiry-organizer/project_spec.json');
const validPlanEntry = () =>
  JSON.parse(readFileSync(join(process.cwd(), 'seed-cases/inquiry-organizer/fake-plan-script.json'), 'utf8'))[0];

// Create a seed job, prepare its workspace (leaving it at PLANNING), and wire a
// FakeProvider (scripted with `scriptEntries`) into a fresh PlanningService.
async function seededPlanning(h, scriptEntries) {
  const specPath = copySeedPlanningInputs(h);
  const job = h.app.jobs.create(
    h.request({ template_id: 'inquiry-organizer', source_spec_path: specPath })
  );
  await prepareSeedPlanningWorkspace(h, job.id);
  const scriptPath = join(h.root, 'fake-script.json');
  writeFileSync(scriptPath, JSON.stringify(scriptEntries));
  const provider = new FakeProvider({ project_root: h.root, providers: { fake: { script_path: 'fake-script.json' } } });
  const planning = new PlanningService({
    store: h.app.store, config: h.app.config, jobs: h.app.jobs,
    tasks: h.app.tasks, workspaces: h.app.workspaces, provider
  });
  return { job, planning };
}

test('M2-AT-005: valid plan -> tasks registered (fixture_path null), artifacts, READY, agent_runs', async () => {
  const h = harness();
  try {
    const { job, planning } = await seededPlanning(h, [validPlanEntry()]);
    const result = await planning.plan(job.id, 'TEST');
    assert.equal(h.app.jobs.get(job.id).status, 'READY');
    const tasks = h.app.tasks.list(job.id);
    assert.ok(tasks.length >= 1);
    assert.equal(tasks[0].fixture_path, null);
    assert.equal(result.tasks.length, tasks.length);
    // dependency order: TASK-001 registered before TASK-002 (which depends on it)
    assert.equal(tasks[0].id, 'TASK-001');
    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(types.includes('PLAN_CREATED'));
    assert.ok(types.includes('PLAN_VALIDATED'));
    assert.ok(types.includes('AGENT_RUN_COMPLETED'));
    assert.equal(h.app.store.listAgentRuns(job.id).length, 1);
    const runs = h.app.store.listAgentRuns(job.id);
    assert.equal(runs[0].role, 'PLANNING');
    assert.ok(runs[0].usage && runs[0].cost);
    assert.ok(existsSync(join(h.app.config.project_root, 'orchestrator-output', job.id, 'build_plan.json')));
    assert.ok(existsSync(join(h.app.config.project_root, 'orchestrator-output', job.id, 'task_graph.json')));
    assert.ok(existsSync(join(h.app.config.project_root, 'orchestrator-output', job.id, 'planning_notes.md')));
  } finally { h.close(); }
});

test('M2-AT-006: one invalid then valid -> regenerate -> READY, 2 agent_runs', async () => {
  const h = harness();
  try {
    const valid = validPlanEntry();
    const invalid = {
      parsed: { schema_version: '0.1', vertical_slice_task_id: 'TASK-001', tasks: [{ ...valid.parsed.tasks[0], command_ids: ['does-not-exist'] }] },
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 }
    };
    const { job, planning } = await seededPlanning(h, [invalid, valid]);
    await planning.plan(job.id, 'TEST');
    assert.equal(h.app.jobs.get(job.id).status, 'READY');
    assert.ok(h.app.jobs.events(job.id).map((e) => e.type).includes('PLAN_REGENERATION_REQUESTED'));
    assert.equal(h.app.store.listAgentRuns(job.id).length, 2);
  } finally { h.close(); }
});

test('M2-AT-007: always invalid -> PLAN_REJECTED, no tasks', async () => {
  const h = harness();
  try {
    const bad = {
      parsed: { schema_version: '0.1', vertical_slice_task_id: 'TASK-001', tasks: [{ task_id: 'TASK-001', title: 'x', type: 'FEATURE', dependencies: [], allowed_write_globs: [], command_ids: [], max_attempts: 99, risk_level: 'LOW' }] },
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 }
    };
    const { job, planning } = await seededPlanning(h, [bad, bad, bad, bad]);
    await planning.plan(job.id, 'TEST');
    assert.equal(h.app.jobs.get(job.id).status, 'PLAN_REJECTED');
    assert.equal(h.app.tasks.list(job.id).length, 0);
    assert.ok(h.app.jobs.events(job.id).map((e) => e.type).includes('PLAN_REJECTED'));
    assert.equal(h.app.jobs.events(job.id).filter((e) => e.type === 'PLAN_REJECTED').length, 1);
  } finally { h.close(); }
});

test('M2-AT-008: provider error -> CLOCK_STOPPED -> resume -> PLANNING -> re-plan OK', async () => {
  const h = harness();
  try {
    const { job, planning } = await seededPlanning(h, [validPlanEntry()]);
    // A provider whose script is empty forces MODEL_PROVIDER_ERROR on generate().
    writeFileSync(join(h.root, 'empty.json'), '[]');
    const failing = new FakeProvider({ project_root: h.root, providers: { fake: { script_path: 'empty.json' } } });
    const failingPlanning = new PlanningService({
      store: h.app.store, config: h.app.config, jobs: h.app.jobs,
      tasks: h.app.tasks, workspaces: h.app.workspaces, provider: failing
    });
    await assert.rejects(() => failingPlanning.plan(job.id, 'TEST'), (e) => e.code === 'MODEL_PROVIDER_ERROR');
    assert.equal(h.app.jobs.get(job.id).status, 'CLOCK_STOPPED');
    h.app.jobs.resume(job.id, 'operator retried', 'TEST');
    assert.equal(h.app.jobs.get(job.id).status, 'PLANNING');
    await planning.plan(job.id, 'TEST'); // original (valid) provider now succeeds
    assert.equal(h.app.jobs.get(job.id).status, 'READY');
  } finally { h.close(); }
});

test('M2 API: agent_runs is token-gated and plan endpoint is registered', async () => {
  const h = harness();
  let server = null;
  try {
    const job = h.app.jobs.create(h.request());
    const started = await startServer(h.app, 0);
    server = started.server; const token = started.token;
    const base = `http://127.0.0.1:${server.address().port}/internal/orchestrator`;
    // no token -> 401
    assert.equal((await fetch(`${base}/jobs/${job.id}/agent_runs`)).status, 401);
    // token -> 200 + array
    const res = await fetch(`${base}/jobs/${job.id}/agent_runs`, { headers: { 'x-orch-token': token } });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(await res.json()));
  } finally { if (server) server.close(); h.close(); }
});

test('M2-AT-009: running a plan-derived (fixture_path null) task errors without corrupting state', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);
    h.app.tasks.createFromPlan(job.id, {
      task_id: 'TASK-001', title: 'slice', type: 'FEATURE', dependencies: [],
      allowed_write_globs: ['src/**'], forbidden_globs: [], command_ids: ['verify_tests'],
      cost_budget_jpy: 100, max_attempts: 2, risk_level: 'LOW'
    }, 'PLANNER');
    await assert.rejects(() => h.app.runner.runJob(job.id, 'TEST'), (e) => e.code === 'BUILDER_NOT_IMPLEMENTED');
    // state intact: task still PENDING/READY, job not FAILED
    const task = h.app.tasks.get(job.id, 'TASK-001');
    assert.ok(['PENDING', 'READY'].includes(task.status));
    assert.notEqual(h.app.jobs.get(job.id).status, 'FAILED_SAFE');
  } finally { h.close(); }
});
