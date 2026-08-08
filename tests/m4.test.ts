// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { harness } from './m1.test.js';
import { classifyFailure } from '../src/repair/error-classifier.js';
import { computeFingerprint, normalizeMessage, extractStackFrames } from '../src/repair/fingerprint.js';
import { CostLedger } from '../src/cost/cost-ledger.js';
import { BuilderService } from '../src/builder/builder-service.js';
import { FakeProvider } from '../src/providers/fake-provider.js';
import { executeTool } from '../src/builder/builder-tools.js';
import { prepareReadyWorkspace, copySeedPlanningInputs, prepareSeedPlanningWorkspace } from './helpers.js';
import { BuildRunner } from '../src/execution-plane/build-runner.js';
import { PlanningService } from '../src/planning/planning-service.js';
import { startServer } from '../src/api/server.js';

function tmpRoot() { return mkdtempSync(join(tmpdir(), 'orch-m4-')); }

test('M4 store: task_failures round-trip and fingerprint counting', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const now = new Date().toISOString();
    const row = (id, fp, attempt) => ({
      id, job_id: job.id, task_id: 'TASK-001', attempt,
      error_class: 'UNIT_TEST_FAILURE', fingerprint: fp, command_id: 'verify_tests',
      message: 'greet test failed', evidence_path: null, created_at: now
    });
    h.app.store.insertTaskFailure(row('TF-1', 'fp-aaa', 1), {
      id: 'EVT-tf1', job_id: job.id, task_id: 'TASK-001', type: 'TASK_FAILURE_CLASSIFIED',
      actor: 'TEST', timestamp: now, metadata: { error_class: 'UNIT_TEST_FAILURE', fingerprint: 'fp-aaa' }
    });
    h.app.store.insertTaskFailure(row('TF-2', 'fp-aaa', 2));
    h.app.store.insertTaskFailure(row('TF-3', 'fp-bbb', 3));

    assert.equal(h.app.store.listTaskFailures(job.id).length, 3);
    assert.equal(h.app.store.listTaskFailures(job.id, 'TASK-001').length, 3);
    assert.equal(h.app.store.countFailuresByFingerprint(job.id, 'TASK-001', 'fp-aaa'), 2);
    assert.equal(h.app.store.countFailuresByFingerprint(job.id, 'TASK-001', 'fp-bbb'), 1);
    assert.equal(h.app.store.countFailuresByFingerprint(job.id, 'TASK-001', 'fp-zzz'), 0);
    assert.ok(h.app.jobs.events(job.id).map((e) => e.type).includes('TASK_FAILURE_CLASSIFIED'));
  } finally { h.close(); }
});

test('M4 store: cost_events round-trip, sum and job cost update', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const now = new Date().toISOString();
    const event = (id, jpy) => ({
      id, job_id: job.id, task_id: 'TASK-001', agent_role: 'BUILDER',
      provider: 'fake', model: 'claude-sonnet-5',
      input_tokens: 100, output_tokens: 50, cache_read_tokens: 0,
      tool_runtime_seconds: 0, provider_cost_usd: jpy / 160,
      fx_rate_to_jpy: 160, fx_rate_source: 'test-config',
      infra_cost_jpy: 0, model_cost_jpy: jpy, total_cost_jpy: jpy,
      attempt: 1, recorded_at: now
    });
    h.app.store.insertCostEvent(event('CE-1', 10));
    h.app.store.insertCostEvent(event('CE-2', 15.5));

    assert.equal(h.app.store.listCostEvents(job.id).length, 2);
    assert.equal(h.app.store.sumCostJpy(job.id), 25.5);
    assert.equal(h.app.store.sumCostJpy('JOB-NONE'), 0);

    h.app.store.updateJobCost(job.id, 25.5, 'WARNING');
    const updated = h.app.jobs.get(job.id);
    assert.equal(updated.actual_cost, 25.5);
    assert.equal(updated.cost_mode, 'WARNING');
  } finally { h.close(); }
});

test('M4-AT-001: classifyFailure maps failures to §15.1 classes deterministically', () => {
  const base = { errorCode: 'COMMAND_FAILED', commandId: 'verify_tests', status: 'FAILED', stdout: '', stderr: '' };
  const cls = (over) => classifyFailure({ ...base, ...over }).errorClass;

  assert.equal(cls({ status: 'TIMED_OUT', errorCode: 'COMMAND_TIMEOUT' }), 'TIMEOUT');
  assert.equal(cls({ status: 'BUILDER_ERROR', errorCode: 'MODEL_PROVIDER_ERROR' }), 'MODEL_PROVIDER_ERROR');
  assert.equal(cls({ status: 'DENIED', errorCode: 'COMMAND_NOT_ALLOWED' }), 'PERMISSION_VIOLATION');
  assert.equal(cls({ status: 'CHECKPOINT_REJECTED', errorCode: 'CHECKPOINT_INVALID', stderr: 'Change is outside allowed write scope: rogue.txt' }), 'PERMISSION_VIOLATION');
  assert.equal(cls({ stderr: 'SyntaxError: Unexpected token }' }), 'SYNTAX_ERROR');
  assert.equal(cls({ stderr: "TypeError: greet is not a function" }), 'TYPE_ERROR');
  assert.equal(cls({ stderr: 'src/a.ts(3,5): error TS2345: Argument of type ...' }), 'TYPE_ERROR');
  assert.equal(cls({ stderr: "Cannot find module '../src/greet.js'" }), 'DEPENDENCY_ERROR');
  assert.equal(cls({ stderr: 'ERR_MODULE_NOT_FOUND' }), 'DEPENDENCY_ERROR');
  assert.equal(cls({ commandId: 'migrate_db', stderr: 'migration 002 failed' }), 'MIGRATION_ERROR');
  assert.equal(cls({ stdout: 'not ok 1 - greet\n# fail 1' }), 'UNIT_TEST_FAILURE');
  assert.equal(cls({ stdout: 'AssertionError [ERR_ASSERTION]: expected Hello' }), 'UNIT_TEST_FAILURE');
  assert.equal(cls({ commandId: 'build_app', stdout: 'something odd', stderr: '' }), 'BUILD_ERROR');
  assert.equal(cls({ stdout: 'nothing recognizable', stderr: '' }), 'UNKNOWN');

  // ordering is part of the contract: a timeout that also printed an assertion is still TIMEOUT
  assert.equal(cls({ status: 'TIMED_OUT', errorCode: 'COMMAND_TIMEOUT', stdout: 'AssertionError: x' }), 'TIMEOUT');
  // message carries evidence, not the whole log
  const out = classifyFailure({ ...base, stderr: 'SyntaxError: Unexpected token }\n  at foo' });
  assert.match(out.message, /SyntaxError/);
  assert.ok(!out.message.includes('\n'), 'message must be a single line');
});

test('M4-AT-002: fingerprint strips volatile values (line numbers always)', () => {
  const fp = (message, over = {}) => computeFingerprint({
    errorClass: 'UNIT_TEST_FAILURE', commandId: 'verify_tests', message, ...over
  });

  // THE critical property: same bug, one line moved -> same fingerprint.
  assert.equal(
    fp("AssertionError: expected 'Hello' at /repo/src/greet.js:12:5"),
    fp("AssertionError: expected 'Hello' at /repo/src/greet.js:47:9")
  );
  // the 999 -> 1000 digit-width boundary must not leak through as a "port": the
  // position-stripping rules run before the port rule now, so both a 3-digit and
  // a 4-digit line number are removed outright, not reinterpreted as ":<PORT>".
  assert.equal(
    fp('at /repo/src/greet.js:999:5'),
    fp('at /repo/src/greet.js:1000:5')
  );
  // a genuine host:port is still normalized away: two different real ports on an
  // otherwise-identical message must still collapse to the same fingerprint.
  assert.equal(
    fp('failed to connect to http://localhost:51234/x'),
    fp('failed to connect to http://localhost:8080/x')
  );
  // timestamps, temp paths, ports, uuids, durations and token counts are absorbed
  assert.equal(
    fp('2026-07-29T10:00:00Z failed in /var/folders/ab/T/orch-1/repo on port 51234 (id 3f2504e0-4f89-11d3-9a0c-0305e82c3301) after 1234ms using 512 tokens'),
    fp('2026-07-30T23:59:59Z failed in /var/folders/zz/T/orch-9/repo on port 8080 (id 7a1b2c3d-0000-1111-2222-333344445555) after 7ms using 99 tokens')
  );
  // genuinely different errors stay different
  assert.notEqual(fp('AssertionError: expected Hello'), fp('AssertionError: expected Goodbye'));
  assert.notEqual(
    computeFingerprint({ errorClass: 'UNIT_TEST_FAILURE', commandId: 'verify_tests', message: 'x' }),
    computeFingerprint({ errorClass: 'TYPE_ERROR', commandId: 'verify_tests', message: 'x' })
  );
  assert.notEqual(
    computeFingerprint({ errorClass: 'UNIT_TEST_FAILURE', commandId: 'verify_tests', message: 'x' }),
    computeFingerprint({ errorClass: 'UNIT_TEST_FAILURE', commandId: 'lint', message: 'x' })
  );
  // failing test id and route participate
  assert.notEqual(
    computeFingerprint({ errorClass: 'UNIT_TEST_FAILURE', commandId: 'verify_tests', message: 'x', failingTestId: 'greet' }),
    computeFingerprint({ errorClass: 'UNIT_TEST_FAILURE', commandId: 'verify_tests', message: 'x', failingTestId: 'farewell' })
  );
  // fingerprints are stable hex digests
  assert.match(fp('anything'), /^[0-9a-f]{64}$/);
});

test('M4-AT-002b: normalizeMessage and extractStackFrames drop positions', () => {
  assert.equal(
    normalizeMessage('failed at line 12, column 5'),
    normalizeMessage('failed at line 900, column 1')
  );
  const frames = extractStackFrames([
    'AssertionError: nope',
    '    at greet (/repo/src/greet.js:12:5)',
    '    at Object.<anonymous> (/repo/tests/greet.test.js:7:1)',
    '    at run (node:internal/test_runner:22:9)'
  ].join('\n'));
  assert.ok(frames.length >= 2);
  for (const frame of frames) {
    assert.ok(!/:\d+/.test(frame), `frame must not carry line/column: ${frame}`);
  }
  assert.match(frames[0], /greet/);
});

function ledgerHarness(costPolicy = { target_jpy: 100, warning_jpy: 150, hard_limit_jpy: 200 }) {
  const h = harness();
  const job = h.app.jobs.create(h.request({ cost_policy: costPolicy }));
  const ledger = new CostLedger({ store: h.app.store, config: h.app.config, jobs: h.app.jobs });
  return { h, job, ledger };
}
const USAGE = { input_tokens: 1000000, output_tokens: 0, cache_read_tokens: 0 };  // 3 USD at sonnet pricing

test('M4-AT-007: record writes a cost_event, updates jobs.actual_cost and uses the job-fixed fx rate', () => {
  const { h, job, ledger } = ledgerHarness();
  try {
    const out = ledger.record({ jobId: job.id, taskId: 'TASK-001', agentRole: 'BUILDER', provider: 'fake', model: 'claude-sonnet-5', usage: USAGE, attempt: 1 });
    const events = h.app.store.listCostEvents(job.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].agent_role, 'BUILDER');
    assert.equal(events[0].fx_rate_to_jpy, h.app.jobs.get(job.id).fx_rate_to_jpy);
    assert.equal(events[0].fx_rate_source, h.app.jobs.get(job.id).fx_rate_source);
    assert.ok(events[0].total_cost_jpy > 0);
    assert.equal(h.app.jobs.get(job.id).actual_cost, out.total_jpy);
  } finally { h.close(); }
});

test('M4-AT-007b: an unpriced model records zero cost but is not silent', () => {
  const { h, job, ledger } = ledgerHarness();
  try {
    ledger.record({ jobId: job.id, agentRole: 'BUILDER', provider: 'fake', model: 'model-not-in-pricing', usage: USAGE });
    assert.equal(h.app.store.sumCostJpy(job.id), 0);
    assert.ok(h.app.jobs.events(job.id).map((e) => e.type).includes('COST_MODEL_UNPRICED'));
  } finally { h.close(); }
});

test('M4-AT-008: warning flips cost_mode without changing job status', () => {
  const { h, job, ledger } = ledgerHarness();
  try {
    const before = h.app.jobs.get(job.id).status;
    ledger.record({ jobId: job.id, agentRole: 'PLANNING', provider: 'fake', model: 'claude-sonnet-5', usage: USAGE });
    const after = h.app.jobs.get(job.id);
    assert.equal(after.cost_mode, 'WARNING');
    assert.equal(after.status, before, 'warning must not change the job status');
    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(types.includes('COST_WARNING'));
    assert.ok(types.includes('COST_HARD_LIMIT_REACHED'));
  } finally { h.close(); }
});

test('M4-AT-009: assertCanSpend throws COST_LIMIT once the hard limit is passed', () => {
  const { h, job, ledger } = ledgerHarness();
  try {
    ledger.assertCanSpend(job.id);
    ledger.record({ jobId: job.id, agentRole: 'BUILDER', provider: 'fake', model: 'claude-sonnet-5', usage: USAGE });
    assert.throws(() => ledger.assertCanSpend(job.id), (e) => e.code === 'COST_LIMIT');
  } finally { h.close(); }
});

function repairProvider(root, turns) {
  writeFileSync(join(root, 'plan-empty.json'), '[]');
  writeFileSync(join(root, 'repair-turns.json'), JSON.stringify(turns));
  return new FakeProvider({
    project_root: root,
    providers: { fake: { script_path: 'plan-empty.json', builder_script_path: 'repair-turns.json' } }
  });
}

test('M4-AT-004: a REPAIR build uses the repair prompt and records role=REPAIR', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);
    const task = h.app.tasks.createFromPlan(job.id, {
      task_id: 'TASK-001', title: 'greet', type: 'FEATURE', dependencies: [],
      allowed_write_globs: ['src/**', 'tests/**'], forbidden_globs: [],
      command_ids: ['verify_tests'], cost_budget_jpy: 100, max_attempts: 3, risk_level: 'LOW'
    }, 'PLANNER');

    let capturedSystem = null;
    let capturedRole = null;
    const provider = repairProvider(h.root, [
      { text: null, toolUses: [{ name: 'finish', input: { summary: 'fixed' } }] }
    ]);
    const originalConverse = provider.converse.bind(provider);
    provider.converse = async (req) => { capturedSystem = req.system; capturedRole = req.role; return originalConverse(req); };

    const builder = new BuilderService({ store: h.app.store, config: h.app.config, jobs: h.app.jobs, commands: h.app.commands, workspaces: h.app.workspaces, provider });
    await builder.build({
      jobId: job.id, task, workspace: ws, actor: 'TEST', role: 'REPAIR',
      failure: { errorClass: 'UNIT_TEST_FAILURE', fingerprint: 'fp-aaa', commandId: 'verify_tests', message: 'greet failed', logExcerpt: '# fail 1', diff: '--- a/src/greet.js' }
    });

    assert.match(capturedSystem, /Repair/i, 'REPAIR must render the repair prompt');
    assert.ok(capturedSystem.includes('fp-aaa') && capturedSystem.includes('UNIT_TEST_FAILURE'), 'the failure must reach the prompt');
    assert.equal(capturedRole, 'REPAIR');
    const runs = h.app.store.listAgentRuns(job.id).filter((r) => r.role === 'REPAIR');
    assert.equal(runs.length, 1);
  } finally { h.close(); }
});

test('M4-AT-005: the repair changed-file cap is enforced by the machine', async () => {
  const root = tmpRoot();
  const ctx = {
    repositoryPath: root, jobId: 'J', actor: 'T', maxReadBytes: 65536,
    maxChangedFiles: 2, changedFiles: new Set(),
    task: { id: 'TASK-001', allowed_write_globs: ['src/**'], forbidden_globs: [] },
    workspace: { id: 'W' }, commands: { run: async () => ({ status: 'SUCCEEDED', exit_code: 0, error_code: null, stdout_path: null, stderr_path: null }) }
  };
  const write = (path) => executeTool({ id: 't', name: 'write_file', input: { path, content: 'x' } }, ctx);

  assert.equal((await write('src/a.js')).isError, false);
  assert.equal((await write('src/b.js')).isError, false);
  assert.equal((await write('src/a.js')).isError, false, 'rewriting an already-counted file is allowed');
  const third = await write('src/c.js');
  assert.equal(third.isError, true);
  assert.match(third.content, /chang/i);
  assert.equal(existsSync(join(root, 'src/c.js')), false, 'a capped write must not reach disk');
});

const GREET_OK = 'export function greet(name) {\n  return `Hello, ${name}!`;\n}\n';
const GREET_BROKEN = 'export function greet(name) {\n  return `Goodbye, ${name}!`;\n}\n';
const GREET_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet } from '../src/greet.js';\n\ntest('greet', () => {\n  assert.equal(greet('World'), 'Hello, World!');\n});\n";

function m4Runner(h, provider, costs) {
  const builder = new BuilderService({ store: h.app.store, config: h.app.config, jobs: h.app.jobs, commands: h.app.commands, workspaces: h.app.workspaces, provider, costs });
  return new BuildRunner({
    store: h.app.store, config: h.app.config, jobs: h.app.jobs, tasks: h.app.tasks,
    checkpoints: h.app.checkpoints, commands: h.app.commands, workspaces: h.app.workspaces,
    rollbacks: h.app.rollbacks, builder, costs
  });
}

async function planTask(h, jobId, over = {}) {
  return h.app.tasks.createFromPlan(jobId, {
    task_id: 'TASK-001', title: 'greet', type: 'FEATURE', dependencies: [],
    allowed_write_globs: ['src/**', 'tests/**'], forbidden_globs: [],
    command_ids: ['verify_tests'], cost_budget_jpy: 100, max_attempts: 3, risk_level: 'LOW', ...over
  }, 'PLANNER');
}

test('M4-AT-010: fault injection is repaired — broken build, classified failure, repair, commit', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    await prepareReadyWorkspace(h, job.id);
    await planTask(h, job.id);
    const costs = new CostLedger({ store: h.app.store, config: h.app.config, jobs: h.app.jobs });

    // Turn 1-2: builder writes a WRONG greet (test will fail). Turn 3-4: repair fixes it.
    // The first turn carries a priced model/usage so this task actually accrues
    // cost_events (§5.4: tasks.actual_cost must reflect them once committed).
    const provider = repairProvider(h.root, [
      { text: null, model: 'claude-sonnet-5', usage: { input_tokens: 1000, output_tokens: 0, cache_read_tokens: 0 }, toolUses: [
        { name: 'write_file', input: { path: 'src/greet.js', content: GREET_BROKEN } },
        { name: 'write_file', input: { path: 'tests/greet.test.js', content: GREET_TEST } }
      ] },
      { text: null, toolUses: [{ name: 'finish', input: { summary: 'implemented' } }] },
      { text: 'Hypothesis: greet returns the wrong greeting.', toolUses: [
        { name: 'write_file', input: { path: 'src/greet.js', content: GREET_OK } }
      ] },
      { text: null, toolUses: [{ name: 'finish', input: { summary: 'fixed the greeting' } }] }
    ]);

    const result = await m4Runner(h, provider, costs).runJob(job.id, 'TEST');
    assert.deepEqual(result.completed, ['TASK-001']);
    assert.equal(h.app.tasks.get(job.id, 'TASK-001').status, 'COMMITTED');

    const failures = h.app.store.listTaskFailures(job.id, 'TASK-001');
    assert.equal(failures.length, 1, 'the first attempt must be recorded as a classified failure');
    assert.equal(failures[0].error_class, 'UNIT_TEST_FAILURE');
    assert.match(failures[0].fingerprint, /^[0-9a-f]{64}$/);
    const roles = h.app.store.listAgentRuns(job.id).map((r) => r.role);
    assert.deepEqual(roles, ['BUILDER', 'REPAIR'], 'attempt 2 must run as a repair');
    assert.ok(h.app.jobs.events(job.id).map((e) => e.type).includes('TASK_FAILURE_CLASSIFIED'));

    // §5.4: tasks.actual_cost must be persisted, not just emitted as an event.
    const committedTask = h.app.tasks.get(job.id, 'TASK-001');
    const summedTaskCost = h.app.store.listCostEvents(job.id)
      .filter((e) => e.task_id === 'TASK-001')
      .reduce((sum, e) => sum + Number(e.total_cost_jpy ?? 0), 0);
    assert.ok(summedTaskCost > 0, 'the priced turn must have accrued real cost');
    assert.equal(committedTask.actual_cost, summedTaskCost);
  } finally { h.close(); }
});

test('M4-AT-006: the same fingerprint recurring stops the loop instead of retrying', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    await prepareReadyWorkspace(h, job.id);
    await planTask(h, job.id, { max_attempts: 3 });

    // Every attempt writes the SAME broken code → same failure → same fingerprint.
    const brokenTurns = [
      { text: null, toolUses: [
        { name: 'write_file', input: { path: 'src/greet.js', content: GREET_BROKEN } },
        { name: 'write_file', input: { path: 'tests/greet.test.js', content: GREET_TEST } }
      ] },
      { text: null, toolUses: [{ name: 'finish', input: { summary: 'done' } }] }
    ];
    const provider = repairProvider(h.root, [...brokenTurns, ...brokenTurns, ...brokenTurns]);

    const result = await m4Runner(h, provider).runJob(job.id, 'TEST');
    assert.deepEqual(result.completed, []);
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');
    const intervention = h.app.store.latestOpenIntervention(job.id);
    assert.equal(intervention.reason, 'SAME_FINGERPRINT_RECURRED');
    // stopped at the limit (2), not after burning all 3 attempts
    assert.equal(h.app.store.listTaskFailures(job.id, 'TASK-001').length, 2);
  } finally { h.close(); }
});

test('M4-AT-013: a builder provider error classifies and fingerprints from the real error, not a stale command log', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    await prepareReadyWorkspace(h, job.id);
    await planTask(h, job.id, { max_attempts: 3 });

    // Empty builder script: every builder.build() call throws MODEL_PROVIDER_ERROR
    // before the task ever runs its own verify_tests command. Each failed attempt
    // is followed by a rollback whose smoke command (verify_tests, against the
    // clean baseline) DOES run and DOES succeed — so "the job's last command run"
    // changes between attempt 1 and attempt 2 even though the two provider errors
    // are identical. The old recordFailure read that unrelated, changing log for
    // its message; the fix must use the failure's own message instead.
    const provider = repairProvider(h.root, []);

    const result = await m4Runner(h, provider).runJob(job.id, 'TEST');
    assert.deepEqual(result.completed, []);
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');
    const intervention = h.app.store.latestOpenIntervention(job.id);
    assert.equal(intervention.reason, 'SAME_FINGERPRINT_RECURRED', 'recurrence-stop must fire on the <builder> path');

    const failures = h.app.store.listTaskFailures(job.id, 'TASK-001');
    assert.equal(failures.length, 2, 'stopped at the fingerprint limit (2), not after burning all 3 attempts');
    assert.equal(failures[0].error_class, 'MODEL_PROVIDER_ERROR');
    assert.equal(failures[1].error_class, 'MODEL_PROVIDER_ERROR');
    assert.equal(failures[0].command_id, '<builder>');
    assert.match(failures[0].message, /fake builder script exhausted/, 'the message must be the real provider error');
    assert.equal(
      failures[0].fingerprint, failures[1].fingerprint,
      'two identical provider errors must fingerprint identically even though a rollback smoke command ran in between'
    );
  } finally { h.close(); }
});

test('M4-AT-011: hitting the hard limit settles the job at COST_LIMIT_REACHED', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request({ cost_policy: { target_jpy: 1, warning_jpy: 2, hard_limit_jpy: 3 } }));
    const ws = await prepareReadyWorkspace(h, job.id);
    await planTask(h, job.id);
    const costs = new CostLedger({ store: h.app.store, config: h.app.config, jobs: h.app.jobs });

    // One expensive turn blows the 3 JPY limit; the next assertCanSpend refuses.
    // model must be a priced key (the FakeProvider's own default 'fake-builder-model'
    // is intentionally unpriced elsewhere) so the ledger actually accrues real JPY.
    const provider = repairProvider(h.root, [
      { text: null, toolUses: [{ name: 'write_file', input: { path: 'src/greet.js', content: GREET_BROKEN } }],
        model: 'claude-sonnet-5', usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0 } },
      { text: null, toolUses: [{ name: 'finish', input: { summary: 'x' } }] }
    ]);

    const result = await m4Runner(h, provider, costs).runJob(job.id, 'TEST');
    assert.deepEqual(result.completed, []);
    assert.equal(h.app.jobs.get(job.id).status, 'COST_LIMIT_REACHED');
    assert.ok(h.app.store.sumCostJpy(job.id) > 0, 'cost incurred before the stop is still recorded');
    // the workspace is left clean by the existing rollback
    assert.equal(h.app.git.statusPorcelain(ws.repository_path).length, 0);
  } finally { h.close(); }
});

test('M4-AT-014: a COST_LIMIT during planning settles the job at COST_LIMIT_REACHED, not CLOCK_STOPPED', async () => {
  const h = harness();
  try {
    const specPath = copySeedPlanningInputs(h);
    const job = h.app.jobs.create(h.request({
      template_id: 'inquiry-organizer', source_spec_path: specPath,
      cost_policy: { target_jpy: 1, warning_jpy: 2, hard_limit_jpy: 3 }
    }));
    await prepareSeedPlanningWorkspace(h, job.id);
    const costs = new CostLedger({ store: h.app.store, config: h.app.config, jobs: h.app.jobs });
    // Blow past the hard limit before plan() ever gets to call the provider.
    costs.record({ jobId: job.id, agentRole: 'PLANNING', provider: 'fake', model: 'claude-sonnet-5', usage: USAGE });
    assert.ok(h.app.store.sumCostJpy(job.id) >= 3);

    const validEntry = JSON.parse(readFileSync(join(process.cwd(), 'seed-cases/inquiry-organizer/fake-plan-script.json'), 'utf8'))[0];
    writeFileSync(join(h.root, 'fake-plan-script.json'), JSON.stringify([validEntry]));
    const provider = new FakeProvider({ project_root: h.root, providers: { fake: { script_path: 'fake-plan-script.json' } } });
    const planning = new PlanningService({
      store: h.app.store, config: h.app.config, jobs: h.app.jobs,
      tasks: h.app.tasks, workspaces: h.app.workspaces, provider, costs
    });

    const result = await planning.plan(job.id, 'TEST');
    assert.equal(h.app.jobs.get(job.id).status, 'COST_LIMIT_REACHED');
    assert.equal(result.costLimitReached, true);
    assert.equal(h.app.store.listAgentRuns(job.id).length, 0, 'the provider must never have been called');
    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(!types.includes('AGENT_RUN_FAILED'), 'a hard cost limit is not a provider error');
    assert.ok(types.includes('COST_LIMIT_REACHED'));
  } finally { h.close(); }
});

test('M4 API: cost_events and failures are exposed behind the token gate', async () => {
  const h = harness();
  let server = null;
  try {
    const job = h.app.jobs.create(h.request());
    const started = await startServer(h.app, 0);
    server = started.server;
    const base = `http://127.0.0.1:${server.address().port}/internal/orchestrator`;
    const headers = { 'x-orch-token': started.token };

    assert.equal((await fetch(`${base}/jobs/${job.id}/cost_events`)).status, 401);
    assert.equal((await fetch(`${base}/jobs/${job.id}/failures`)).status, 401);
    const costs = await fetch(`${base}/jobs/${job.id}/cost_events`, { headers });
    assert.equal(costs.status, 200);
    assert.ok(Array.isArray(await costs.json()));
    const failures = await fetch(`${base}/jobs/${job.id}/failures`, { headers });
    assert.equal(failures.status, 200);
    assert.ok(Array.isArray(await failures.json()));
  } finally { if (server) server.close(); h.close(); }
});

test('M4 demo assets: the broken/repair scripts drive fault injection and its fix', () => {
  const root = process.cwd();
  const broken = JSON.parse(readFileSync(join(root, 'seed-cases/greet-demo/fake-builder-broken-script.json'), 'utf8'));
  const repair = JSON.parse(readFileSync(join(root, 'seed-cases/greet-demo/fake-repair-script.json'), 'utf8'));
  const writes = (turns) => turns.flatMap((t) => (t.toolUses ?? []).filter((u) => u.name === 'write_file'));

  const brokenGreet = writes(broken).find((w) => w.input.path === 'src/greet.js');
  assert.ok(brokenGreet, 'the broken script must write src/greet.js');
  assert.ok(!brokenGreet.input.content.includes('Hello,'), 'the injected fault must make the greet test fail');
  const repairGreet = writes(repair).find((w) => w.input.path === 'src/greet.js');
  assert.ok(repairGreet && repairGreet.input.content.includes('Hello,'), 'the repair must restore the correct greeting');
  assert.equal(broken[broken.length - 1].toolUses[0].name, 'finish');
  assert.equal(repair[repair.length - 1].toolUses[0].name, 'finish');
  // every scripted write stays inside the demo task's globs
  for (const w of [...writes(broken), ...writes(repair)]) {
    assert.ok(/^(src|tests)\//.test(w.input.path), `scripted write outside globs: ${w.input.path}`);
  }
});
