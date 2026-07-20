// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApplication } from '../src/app.js';
import { assertTaskTransition, canTaskTransition, TASK_STATUSES } from '../src/domain/task.js';
import { matchesAny, matchesGlob } from '../src/domain/glob.js';
import { GitRunner, resolveGitBinary } from '../src/git/git-runner.js';
import { CommandRunner } from '../src/commands/command-runner.js';

export function harness() {
  const root = mkdtempSync(join(tmpdir(), 'orchestrator-m1-'));
  mkdirSync(join(root, 'config'), { recursive: true });
  mkdirSync(join(root, 'templates', 'm1-fixture-sample', 'src'), { recursive: true });
  mkdirSync(join(root, 'templates', 'm1-fixture-sample', 'tests'), { recursive: true });
  mkdirSync(join(root, 'examples', 'm1-fixtures'), { recursive: true });

  writeFileSync(join(root, 'config/default.json'), JSON.stringify({
    schema_version: '0.1',
    storage: { home_dir: '.data', database_filename: 'test.sqlite' },
    runtime: {
      max_concurrent_jobs: 1,
      max_concurrent_writers: 1,
      max_parallel_readers: 2,
      max_task_attempts: 3,
      command_timeout_seconds: 60
    },
    currency: {
      billing_currency: 'JPY',
      provider_currency: 'USD',
      usd_jpy_rate: 160,
      rate_source: 'test-config'
    },
    git: { binary: 'git' }
  }, null, 2));

  // M1 サンプルテンプレート(依存ゼロの極小 Node パッケージ)
  writeFileSync(join(root, 'templates/m1-fixture-sample/package.json'), JSON.stringify({
    name: 'm1-fixture-sample', private: true, type: 'module'
  }, null, 2));
  writeFileSync(join(root, 'templates/m1-fixture-sample/src/index.js'),
    'export function add(a, b) {\n  return a + b;\n}\n');
  writeFileSync(join(root, 'templates/m1-fixture-sample/tests/index.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/index.js';\n\ntest('add', () => {\n  assert.equal(add(1, 2), 3);\n});\n");
  writeFileSync(join(root, 'templates/m1-fixture-sample/network-allowlist.json'), JSON.stringify({ hosts: [] }));
  writeFileSync(join(root, 'examples/project_spec.json'), JSON.stringify({
    schema_version: '0.1', project: { id: 'PRJ-M1' }, acceptance_tests: [], out_of_scope: []
  }));

  // フィクスチャ: 成功2件 + 意図的失敗1件
  writeFileSync(join(root, 'examples/m1-fixtures/fixture-greet.json'), JSON.stringify({
    fixture_version: '0.1',
    title: 'Add greet module',
    files: [
      { path: 'src/greet.js', content: 'export function greet(name) {\n  return `Hello, ${name}!`;\n}\n' },
      { path: 'tests/greet.test.js', content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet } from '../src/greet.js';\n\ntest('greet', () => {\n  assert.equal(greet('World'), 'Hello, World!');\n});\n" }
    ],
    allowed_write_globs: ['src/**', 'tests/**'],
    forbidden_globs: [],
    completion_commands: ['node --check src/greet.js', 'node --test tests/*.test.js']
  }, null, 2));
  writeFileSync(join(root, 'examples/m1-fixtures/fixture-farewell.json'), JSON.stringify({
    fixture_version: '0.1',
    title: 'Add farewell module',
    files: [
      { path: 'src/farewell.js', content: 'export function farewell(name) {\n  return `Goodbye, ${name}.`;\n}\n' },
      { path: 'tests/farewell.test.js', content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { farewell } from '../src/farewell.js';\n\ntest('farewell', () => {\n  assert.equal(farewell('World'), 'Goodbye, World.');\n});\n" }
    ],
    allowed_write_globs: ['src/**', 'tests/**'],
    forbidden_globs: [],
    completion_commands: ['node --test tests/*.test.js']
  }, null, 2));
  writeFileSync(join(root, 'examples/m1-fixtures/fixture-broken.json'), JSON.stringify({
    fixture_version: '0.1',
    title: 'Broken change (intentional)',
    files: [
      { path: 'tests/broken.test.js', content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('intentionally broken', () => {\n  assert.equal(1, 2);\n});\n" }
    ],
    allowed_write_globs: ['src/**', 'tests/**'],
    forbidden_globs: [],
    completion_commands: ['node --test tests/*.test.js']
  }, null, 2));

  const app = createApplication({ cwd: root, homeDir: '.data' });
  return {
    root,
    app,
    request(overrides = {}) {
      return {
        schema_version: '0.1',
        project_id: 'PRJ-M1',
        project_name: 'm1-test-project',
        source_spec_path: 'examples/project_spec.json',
        docs_root: 'docs',
        template_id: 'm1-fixture-sample',
        delivery_mode: 'ZIP_ONLY',
        sale_price_jpy: 100000,
        cost_policy: { target_jpy: 7000, warning_jpy: 10000, hard_limit_jpy: 15000, integration_repair_reserve_jpy: 2000 },
        currency_policy: { billing_currency: 'JPY', provider_currency: 'USD', usd_jpy_rate: 160, rate_source: 'test' },
        runtime_policy: { max_wall_clock_minutes: 360, max_task_attempts: 3, max_concurrent_writers: 1 },
        network_policy: {
          mode: 'TEMPLATE_ALLOWLIST',
          allowlist_path: 'templates/m1-fixture-sample/network-allowlist.json',
          deny_unlisted: true
        },
        requested_gates: ['BUILD'],
        ...overrides
      };
    },
    close() {
      app.close();
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('M1 store: task / checkpoint / intervention CRUD with transactional events', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const now = new Date().toISOString();

    assert.equal(h.app.store.nextTaskSeq(job.id), 1);
    h.app.store.insertTask({
      job_id: job.id, id: 'TASK-001', type: 'FEATURE', title: 'first',
      status: 'PENDING', dependencies: [], allowed_write_globs: ['src/**'],
      forbidden_globs: [], completion_commands: ['node --version'],
      fixture_path: 'examples/m1-fixtures/fixture-greet.json',
      max_attempts: 3, attempt_count: 0, cost_budget: null, actual_cost: 0,
      checkpoint_id: null, created_at: now, updated_at: now
    }, { job_id: job.id, task_id: 'TASK-001', type: 'TASK_CREATED', actor: 'TEST', timestamp: now, metadata: {} });

    const task = h.app.store.getTask(job.id, 'TASK-001');
    assert.equal(task.status, 'PENDING');
    assert.deepEqual(task.allowed_write_globs, ['src/**']);
    assert.equal(h.app.store.nextTaskSeq(job.id), 2);

    assert.equal(h.app.store.nextCheckpointSeq(job.id), 1);
    h.app.store.insertCheckpoint({
      job_id: job.id, checkpoint_id: 'CP-0001', task_id: null,
      commit_sha: 'abc123', gate_status: 'SEED', created_at: now
    }, { job_id: job.id, type: 'CHECKPOINT_CREATED', actor: 'TEST', timestamp: now, metadata: {} });
    assert.equal(h.app.store.latestCheckpoint(job.id).checkpoint_id, 'CP-0001');

    h.app.store.insertIntervention({
      id: 'HI-1', job_id: job.id, task_id: 'TASK-001', reason: 'REPEATED_FAILURE',
      resolution: null, checkpoint_id: null, direct_code_edit: 0,
      note: null, operator: null, created_at: now, resolved_at: null
    }, { job_id: job.id, type: 'HUMAN_INTERVENTION', actor: 'TEST', timestamp: now, metadata: {} });
    assert.equal(h.app.store.latestOpenIntervention(job.id).id, 'HI-1');
    h.app.store.resolveIntervention(
      { id: 'HI-1', resolution: 'CANCEL', note: 'test', operator: 'TEST', resolved_at: now },
      { job_id: job.id, type: 'HUMAN_INTERVENTION', actor: 'TEST', timestamp: now, metadata: { resolution: 'CANCEL' } }
    );
    assert.equal(h.app.store.latestOpenIntervention(job.id), null);
    assert.equal(h.app.store.listInterventions(job.id)[0].resolution, 'CANCEL');
  } finally { h.close(); }
});

test('M1 task state machine allows spec transitions and rejects others', () => {
  assert.ok(TASK_STATUSES.includes('PENDING'));
  assert.ok(canTaskTransition('PENDING', 'READY'));
  assert.ok(canTaskTransition('READY', 'RUNNING'));
  assert.ok(canTaskTransition('RUNNING', 'VERIFYING'));
  assert.ok(canTaskTransition('VERIFYING', 'PASSED'));
  assert.ok(canTaskTransition('VERIFYING', 'FAILED'));
  assert.ok(canTaskTransition('PASSED', 'COMMITTED'));
  assert.ok(canTaskTransition('FAILED', 'READY'));
  assert.ok(canTaskTransition('FAILED', 'ESCALATED'));
  assert.ok(canTaskTransition('ESCALATED', 'READY'));
  assert.ok(!canTaskTransition('COMMITTED', 'RUNNING'));
  assert.ok(!canTaskTransition('PENDING', 'COMMITTED'));
  assert.throws(() => assertTaskTransition('COMMITTED', 'READY'), /Invalid task transition/);
});

test('M1 glob matcher supports * and **', () => {
  assert.ok(matchesGlob('src/greet.js', 'src/**'));
  assert.ok(matchesGlob('src/a/b/greet.js', 'src/**'));
  assert.ok(matchesGlob('src/a/b/x.js', 'src/**/x.js'));
  assert.ok(matchesGlob('src/x.js', 'src/**/x.js'));
  assert.ok(matchesGlob('src/greet.js', 'src/*.js'));
  assert.ok(!matchesGlob('src/a/greet.js', 'src/*.js'));
  assert.ok(!matchesGlob('lib/greet.js', 'src/**'));
  assert.ok(matchesGlob('.env.local', '.env*'));
  assert.ok(matchesAny('tests/x.test.js', ['src/**', 'tests/**']));
  assert.ok(!matchesAny('orchestrator/config.json', ['src/**', 'tests/**']));
  assert.ok(matchesGlob('a?.txt', 'a?.txt'));
  assert.ok(!matchesGlob('a.txt', 'a?.txt'));
});

test('M1 git runner resolves a working binary and performs basic operations', () => {
  const binary = resolveGitBinary({});
  assert.ok(binary.length > 0);
  const git = new GitRunner({});
  assert.match(git.version(), /git version/);

  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-git-'));
  try {
    git.init(dir);
    writeFileSync(join(dir, 'a.txt'), 'hello\n');
    git.addAll(dir);
    git.commit(dir, 'chore: first');
    const sha = git.revParse(dir);
    assert.match(sha, /^[0-9a-f]{40}$/);
    writeFileSync(join(dir, 'b.txt'), 'untracked\n');
    assert.equal(git.statusPorcelain(dir).length, 1);
    git.resetHard(dir, sha);
    git.clean(dir);
    assert.equal(git.statusPorcelain(dir).length, 0);
    assert.ok(!existsSync(join(dir, 'b.txt')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M1-AT-005/006: command allowlist denial and timeout enforcement', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const runner = new CommandRunner(h.app.store, h.app.config);

    const denied = runner.run({
      jobId: job.id, taskId: 'TASK-001', cwd: h.root,
      command: 'rm -rf /', timeoutSeconds: 5,
      allowedCommands: ['node --version'], actor: 'TEST'
    });
    assert.equal(denied.status, 'DENIED');

    const ok = runner.run({
      jobId: job.id, taskId: 'TASK-001', cwd: h.root,
      command: 'node --version', timeoutSeconds: 5,
      allowedCommands: ['node --version'], actor: 'TEST'
    });
    assert.equal(ok.status, 'OK');
    assert.equal(ok.exitCode, 0);
    assert.match(ok.stdout, /^v\d+/);

    const timedOut = runner.run({
      jobId: job.id, taskId: 'TASK-001', cwd: h.root,
      command: 'node --eval setInterval(()=>{},1000)', timeoutSeconds: 1,
      allowedCommands: ['node --eval'], actor: 'TEST'
    });
    assert.equal(timedOut.status, 'TIMEOUT');

    const signalKilled = runner.run({
      jobId: job.id, taskId: 'TASK-001', cwd: h.root,
      command: "node --eval process.kill(process.pid,'SIGTERM')", timeoutSeconds: 5,
      allowedCommands: ['node --eval'], actor: 'TEST'
    });
    assert.equal(signalKilled.status, 'FAILED');

    const types = h.app.jobs.events(job.id).map((event) => event.type);
    assert.ok(types.includes('TOOL_CALL_DENIED'));
    assert.ok(types.includes('TOOL_CALL_ALLOWED'));
  } finally { h.close(); }
});

test('M1-AT-001: workspace created from template with branch, tag, and SEED checkpoint', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const { job: updated, workspace_path } = h.app.workspaces.create(job.id, 'TEST');

    assert.equal(updated.status, 'READY');
    assert.equal(updated.branch_name, `build/${job.id}`);
    assert.match(updated.current_commit, /^[0-9a-f]{40}$/);
    assert.ok(existsSync(join(workspace_path, 'package.json')));
    assert.ok(existsSync(join(workspace_path, 'src/index.js')));
    assert.ok(existsSync(join(workspace_path, '.git')));

    const checkpoints = h.app.store.listCheckpoints(job.id);
    assert.equal(checkpoints.length, 1);
    assert.equal(checkpoints[0].checkpoint_id, 'CP-0001');
    assert.equal(checkpoints[0].gate_status, 'SEED');
    assert.equal(checkpoints[0].commit_sha, updated.current_commit);

    const types = h.app.jobs.events(job.id).map((event) => event.type);
    assert.ok(types.includes('WORKSPACE_CREATED'));
    assert.ok(types.includes('CHECKPOINT_CREATED'));

    assert.throws(() => h.app.workspaces.create(job.id, 'TEST'), /already exists|cannot be created/);
  } finally { h.close(); }
});

test('M1 task service: fixture task creation, ordering, and scope-checked apply', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const { workspace_path } = h.app.workspaces.create(job.id, 'TEST');

    const t1 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-greet.json'), { actor: 'TEST' });
    assert.equal(t1.id, 'TASK-001');
    assert.equal(t1.status, 'PENDING');
    assert.equal(t1.max_attempts, 3);
    const t2 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-farewell.json'), {
      actor: 'TEST', dependencies: [t1.id], maxAttempts: 2
    });
    assert.equal(t2.id, 'TASK-002');
    assert.equal(t2.max_attempts, 2);

    // t1 が先に READY 昇格、t2 は依存未達で BLOCKED
    const first = h.app.tasks.nextRunnable(job.id);
    assert.equal(first.id, 'TASK-001');
    assert.equal(first.status, 'READY');
    assert.equal(h.app.tasks.get(job.id, 'TASK-002').status, 'BLOCKED');

    // フィクスチャ適用: 許可範囲内に書き込まれる
    h.app.tasks.setStatus(job.id, 'TASK-001', 'RUNNING', { actor: 'TEST' });
    const written = h.app.tasks.applyFixture(job.id, 'TASK-001', workspace_path, 'TEST');
    assert.deepEqual(written.sort(), ['src/greet.js', 'tests/greet.test.js']);
    assert.ok(existsSync(join(workspace_path, 'src/greet.js')));

    // 範囲外フィクスチャは拒否される
    writeFileSync(join(h.root, 'examples/m1-fixtures/fixture-out-of-scope.json'), JSON.stringify({
      fixture_version: '0.1', title: 'escape attempt',
      files: [{ path: 'orchestrator/hack.js', content: 'x' }],
      allowed_write_globs: ['src/**'], forbidden_globs: [],
      completion_commands: ['node --version']
    }));
    const t3 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-out-of-scope.json'), { actor: 'TEST' });
    assert.throws(
      () => h.app.tasks.applyFixture(job.id, t3.id, workspace_path, 'TEST'),
      /outside allowed write scope/
    );

    // 許可 glob が全許可でも DEFAULT_FORBIDDEN_GLOBS で拒否される
    writeFileSync(join(h.root, 'examples/m1-fixtures/fixture-forbidden.json'), JSON.stringify({
      fixture_version: '0.1', title: 'forbidden target',
      files: [{ path: 'orchestrator/hack.js', content: 'x' }],
      allowed_write_globs: ['**'], forbidden_globs: [],
      completion_commands: ['node --version']
    }));
    const t4 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-forbidden.json'), { actor: 'TEST' });
    assert.throws(
      () => h.app.tasks.applyFixture(job.id, t4.id, workspace_path, 'TEST'),
      /outside allowed write scope/
    );
  } finally { h.close(); }
});

test('M1-AT-002/003/007: task commit creates checkpoint; empty diff rejected; rollback restores state', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const { workspace_path } = h.app.workspaces.create(job.id, 'TEST');
    const t1 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-greet.json'), { actor: 'TEST' });

    h.app.tasks.nextRunnable(job.id);
    h.app.tasks.setStatus(job.id, t1.id, 'RUNNING', { actor: 'TEST' });

    // diff なしで PASSED → commit は拒否される
    h.app.tasks.setStatus(job.id, t1.id, 'VERIFYING', { actor: 'TEST' });
    h.app.tasks.setStatus(job.id, t1.id, 'PASSED', { actor: 'TEST' });
    assert.throws(() => h.app.checkpoints.commitTask(job.id, t1.id, 'TEST'), /no changes to commit/);

    // フィクスチャ適用後は commit 成功
    h.app.tasks.applyFixture(job.id, t1.id, workspace_path, 'TEST');
    const checkpoint = h.app.checkpoints.commitTask(job.id, t1.id, 'TEST');
    assert.equal(checkpoint.checkpoint_id, 'CP-0002');
    assert.equal(checkpoint.gate_status, 'TASK_GREEN');
    const committedTask = h.app.tasks.get(job.id, t1.id);
    assert.equal(committedTask.status, 'COMMITTED');
    assert.equal(committedTask.checkpoint_id, 'CP-0002');
    assert.equal(h.app.jobs.get(job.id).current_commit, checkpoint.commit_sha);

    // rollback: 汚れたワークスペースが checkpoint へ戻り、証拠が保存される
    writeFileSync(join(workspace_path, 'src/greet.js'), 'broken content\n');
    writeFileSync(join(workspace_path, 'src/junk.js'), 'untracked junk\n');
    const result = h.app.checkpoints.rollback(job.id, {
      taskId: t1.id, checkpointId: 'CP-0002', reason: 'test rollback', attempt: 1, actor: 'TEST'
    });
    assert.equal(h.app.git.statusPorcelain(workspace_path).length, 0);
    assert.equal(h.app.git.revParse(workspace_path), checkpoint.commit_sha);
    assert.ok(!existsSync(join(workspace_path, 'src/junk.js')));
    assert.match(readFileSync(join(workspace_path, 'src/greet.js'), 'utf8'), /Hello/);
    assert.ok(existsSync(join(result.evidence_path, 'diff.patch')));
    assert.ok(existsSync(join(result.evidence_path, 'untracked.txt')));
    assert.ok(existsSync(join(result.evidence_path, 'meta.json')));

    const types = h.app.jobs.events(job.id).map((event) => event.type);
    assert.ok(types.includes('ROLLBACK_STARTED'));
    assert.ok(types.includes('ROLLBACK_COMPLETED'));
  } finally { h.close(); }
});

test('M1-AT-004: out-of-scope changes are rejected at commit', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const { workspace_path } = h.app.workspaces.create(job.id, 'TEST');
    const t1 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-greet.json'), { actor: 'TEST' });
    h.app.tasks.nextRunnable(job.id);
    h.app.tasks.setStatus(job.id, t1.id, 'RUNNING', { actor: 'TEST' });
    h.app.tasks.setStatus(job.id, t1.id, 'VERIFYING', { actor: 'TEST' });
    h.app.tasks.setStatus(job.id, t1.id, 'PASSED', { actor: 'TEST' });

    writeFileSync(join(workspace_path, 'rogue.txt'), 'outside scope\n');
    assert.throws(() => h.app.checkpoints.commitTask(job.id, t1.id, 'TEST'), /outside allowed write scope/);
  } finally { h.close(); }
});

test('M1 checkpoint: staged rename commits both paths and leaves workspace clean', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const { workspace_path } = h.app.workspaces.create(job.id, 'TEST');
    const t1 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-greet.json'), { actor: 'TEST' });
    h.app.tasks.nextRunnable(job.id);
    h.app.tasks.setStatus(job.id, t1.id, 'RUNNING', { actor: 'TEST' });
    h.app.tasks.setStatus(job.id, t1.id, 'VERIFYING', { actor: 'TEST' });
    h.app.tasks.setStatus(job.id, t1.id, 'PASSED', { actor: 'TEST' });

    // テンプレート由来の追跡ファイルを rename して staged R 行を作る
    h.app.git.run(workspace_path, ['mv', 'src/index.js', 'src/renamed.js']);
    const checkpoint = h.app.checkpoints.commitTask(job.id, t1.id, 'TEST');
    assert.equal(h.app.git.statusPorcelain(workspace_path).length, 0);
    assert.equal(h.app.git.revParse(workspace_path), checkpoint.commit_sha);
    assert.ok(!existsSync(join(workspace_path, 'src/index.js')));
    assert.ok(existsSync(join(workspace_path, 'src/renamed.js')));
  } finally { h.close(); }
});

test('M1-AT-008: runner completes multi-task job autonomously in dependency order', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    h.app.workspaces.create(job.id, 'TEST');
    const t1 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-greet.json'), { actor: 'TEST' });
    const t2 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-farewell.json'), {
      actor: 'TEST', dependencies: [t1.id]
    });

    const result = h.app.runner.runJob(job.id, 'TEST');
    assert.deepEqual(result.completed, [t1.id, t2.id]);
    assert.equal(result.escalated, null);
    assert.equal(result.job.status, 'TASK_COMMITTED');
    assert.ok(h.app.tasks.allCommitted(job.id));
    assert.equal(h.app.store.listCheckpoints(job.id).length, 3); // SEED + 2 tasks

    const types = h.app.jobs.events(job.id).map((event) => event.type);
    assert.ok(types.includes('ALL_TASKS_COMPLETED'));
  } finally { h.close(); }
});

test('M1-AT-009: failing task rolls back, retries, then escalates to human intervention', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const { workspace_path } = h.app.workspaces.create(job.id, 'TEST');
    const t1 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-broken.json'), {
      actor: 'TEST', maxAttempts: 2
    });

    const result = h.app.runner.runJob(job.id, 'TEST');
    assert.equal(result.escalated, t1.id);
    assert.equal(result.job.status, 'HUMAN_INTERVENTION_REQUIRED');
    const task = h.app.tasks.get(job.id, t1.id);
    assert.equal(task.status, 'ESCALATED');
    assert.equal(task.attempt_count, 2);
    // ワークスペースは SEED checkpoint へ復元済み(壊れたテストは残っていない)
    assert.equal(h.app.git.statusPorcelain(workspace_path).length, 0);
    assert.ok(!existsSync(join(workspace_path, 'tests/broken.test.js')));

    const intervention = h.app.store.latestOpenIntervention(job.id);
    assert.equal(intervention.reason, 'REPEATED_FAILURE');
    assert.equal(intervention.task_id, t1.id);

    const types = h.app.jobs.events(job.id).map((event) => event.type);
    assert.ok(types.filter((type) => type === 'ROLLBACK_COMPLETED').length >= 2);
  } finally { h.close(); }
});

test('M1-AT-010: paused job does not execute tasks', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    h.app.workspaces.create(job.id, 'TEST');
    h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-greet.json'), { actor: 'TEST' });
    h.app.jobs.pause(job.id, 'operator hold', 'TEST');

    const result = h.app.runner.runJob(job.id, 'TEST');
    assert.deepEqual(result.completed, []);
    assert.equal(h.app.tasks.get(job.id, 'TASK-001').status, 'PENDING');
  } finally { h.close(); }
});

test('M1-AT-011: resolutions RESUME and CANCEL after escalation', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    h.app.workspaces.create(job.id, 'TEST');
    const t1 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-broken.json'), {
      actor: 'TEST', maxAttempts: 1
    });
    h.app.runner.runJob(job.id, 'TEST');
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');

    // RESUME: タスクは READY に戻り attempt リセット、Job は READY
    let resolved = h.app.runner.resolve(job.id, { resolution: 'RESUME', note: 'try again', operator: 'TEST' });
    assert.equal(resolved.status, 'READY');
    assert.equal(h.app.tasks.get(job.id, t1.id).status, 'READY');
    assert.equal(h.app.tasks.get(job.id, t1.id).attempt_count, 0);
    assert.equal(h.app.store.latestOpenIntervention(job.id), null);

    // 再実行 → 再びエスカレーション → CANCEL で Job 終了
    h.app.runner.runJob(job.id, 'TEST');
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');
    resolved = h.app.runner.resolve(job.id, { resolution: 'CANCEL', note: 'give up', operator: 'TEST' });
    assert.equal(resolved.status, 'CANCELLED');
    assert.equal(h.app.store.listInterventions(job.id).length, 2);
    assert.ok(h.app.store.listInterventions(job.id).every((row) => row.resolution));
  } finally { h.close(); }
});

test('M1-AT-013: tasks, checkpoints, and interventions survive database reopen', () => {
  const h = harness();
  const job = h.app.jobs.create(h.request());
  h.app.workspaces.create(job.id, 'TEST');
  h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-broken.json'), {
    actor: 'TEST', maxAttempts: 1
  });
  h.app.runner.runJob(job.id, 'TEST');
  const root = h.root;
  h.app.close();

  const reopened = createApplication({ cwd: root, homeDir: '.data' });
  try {
    assert.equal(reopened.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');
    assert.equal(reopened.tasks.get(job.id, 'TASK-001').status, 'ESCALATED');
    assert.equal(reopened.store.listCheckpoints(job.id).length, 1);
    assert.equal(reopened.store.latestOpenIntervention(job.id).reason, 'REPEATED_FAILURE');
  } finally {
    reopened.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('M1 security: nested .env path is rejected by applyFixture even with permissive globs', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const { workspace_path } = h.app.workspaces.create(job.id, 'TEST');
    writeFileSync(join(h.root, 'examples/m1-fixtures/fixture-nested-env.json'), JSON.stringify({
      fixture_version: '0.1', title: 'nested env',
      files: [{ path: 'config/.env', content: 'SECRET=x' }],
      allowed_write_globs: ['**'], forbidden_globs: [],
      completion_commands: ['node --version']
    }));
    const t = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-nested-env.json'), { actor: 'TEST' });
    assert.throws(() => h.app.tasks.applyFixture(job.id, t.id, workspace_path, 'TEST'), /outside allowed write scope/);
  } finally { h.close(); }
});

test('M1 ROLLBACK_AND_RESUME reopens tasks committed after the target checkpoint', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const { workspace_path } = h.app.workspaces.create(job.id, 'TEST');
    const t1 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-greet.json'), { actor: 'TEST' });
    const t2 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-broken.json'), { actor: 'TEST', dependencies: [t1.id], maxAttempts: 1 });
    h.app.runner.runJob(job.id, 'TEST');
    // t1 committed at CP-0002, t2 escalated -> HIR
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');
    assert.equal(h.app.tasks.get(job.id, t1.id).status, 'COMMITTED');
    assert.ok(existsSync(join(workspace_path, 'src/greet.js')));
    // roll back to SEED (CP-0001), older than t1's CP-0002
    h.app.runner.resolve(job.id, { resolution: 'ROLLBACK_AND_RESUME', checkpointId: 'CP-0001', note: 'reset to seed', operator: 'TEST' });
    // t1 must be reopened (its code was reset away), t2 readied, job READY
    assert.equal(h.app.jobs.get(job.id).status, 'READY');
    assert.equal(h.app.tasks.get(job.id, t1.id).status, 'PENDING');
    assert.equal(h.app.tasks.get(job.id, t1.id).checkpoint_id, null);
    assert.ok(!existsSync(join(workspace_path, 'src/greet.js')));
    // and the runner can now re-run t1 from scratch
    const runnable = h.app.tasks.nextRunnable(job.id);
    assert.equal(runnable.id, t1.id);
  } finally { h.close(); }
});

test('M1-AT-012: HTTP API exposes jobs and accepts control actions', async () => {
  const { startServer } = await import('../src/api/server.js');
  const h = harness();
  let server = null;
  try {
    const job = h.app.jobs.create(h.request());
    server = await startServer(h.app, 0);
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}/internal/orchestrator`;

    const listResponse = await fetch(`${base}/jobs`);
    assert.equal(listResponse.status, 200);
    const jobsList = await listResponse.json();
    assert.equal(jobsList.length, 1);
    assert.equal(jobsList[0].id, job.id);

    const pauseResponse = await fetch(`${base}/jobs/${job.id}/pause`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'api pause' })
    });
    assert.equal(pauseResponse.status, 200);
    assert.equal((await pauseResponse.json()).status, 'PAUSED');

    const resumeResponse = await fetch(`${base}/jobs/${job.id}/resume`, { method: 'POST', body: '{}' });
    assert.equal((await resumeResponse.json()).status, 'JOB_CREATED');

    const eventsResponse = await fetch(`${base}/jobs/${job.id}/events`);
    const events = await eventsResponse.json();
    assert.ok(events.some((event) => event.type === 'JOB_PAUSED'));

    // 不正な JSON body はクライアントエラー(4xx)として扱われ 5xx にならない
    const badBody = await fetch(`${base}/jobs/${job.id}/pause`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json'
    });
    assert.equal(badBody.status, 400);
    // 状態不整合(未介入 Job への resolutions)もクライアントエラー
    const badState = await fetch(`${base}/jobs/${job.id}/resolutions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resolution: 'RESUME' })
    });
    assert.equal(badState.status, 400);

    const missing = await fetch(`${base}/jobs/JOB-NOPE`);
    assert.equal(missing.status, 404);
  } finally {
    if (server) server.close();
    h.close();
  }
});
