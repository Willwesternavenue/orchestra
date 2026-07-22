// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createApplication } from '../src/app.js';
import { harness } from './m1.test.js';
import { safeJobId, assertSafeRelativePath, assertInsideRoot, assertRegularEntry } from '../src/workspace/path-safety.js';
import { OrchestratorError } from '../src/domain/errors.js';
import { prepareReadyWorkspace } from './helpers.js';
import { loadCommandPolicy, resolveCommand } from '../src/commands/command-policy.js';
import { parsePorcelain } from '../src/git/git-status-parser.js';
import { runProcess } from '../src/commands/process-controller.js';
import { CommandLogWriter } from '../src/commands/log-writer.js';
import { CrashRecovery } from '../src/operations/crash-recovery.js';
import { validateTaskGraph } from '../src/domain/task-graph.js';
import { startServer } from '../src/api/server.js';
import { request as httpRequest } from 'node:http';

test('M1-AT-001/006/007: prepare creates atomic workspace, baseline commit/tag/checkpoint, ends at PLANNING', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    h.app.jobs.transition(job.id, 'INPUT_VALIDATING', { actor: 'TEST' });
    h.app.jobs.transition(job.id, 'WORKSPACE_PREPARING', { actor: 'TEST' });
    const ws = await h.app.workspaces.prepare(job.id, 'TEST');

    assert.equal(h.app.jobs.get(job.id).status, 'PLANNING');
    assert.equal(ws.status, 'READY');
    assert.equal(ws.branch_name, `build/${job.id}`);
    assert.match(ws.baseline_commit_sha, /^[0-9a-f]{40}$/);
    assert.ok(existsSync(join(ws.repository_path, 'package.json')));
    assert.ok(existsSync(join(ws.workspace_root, '.orchestrator/workspace.json')));
    assert.ok(existsSync(join(ws.workspace_root, '.orchestrator/command-policy.snapshot.json')));
    assert.ok(existsSync(join(ws.workspace_root, '.orchestrator/template-manifest.snapshot.json')));
    assert.match(h.app.git.run(ws.repository_path, ['tag', '--list']).stdout, new RegExp(`seed/template-created/${job.id}`));

    const cp = h.app.store.getCheckpoint(job.id, 'CP-0001');
    assert.equal(cp.type, 'TEMPLATE_BASELINE');
    assert.equal(cp.workspace_id, ws.id);
    assert.match(cp.git_tree_sha, /^[0-9a-f]{40}$/);

    // 冪等: 再実行は同一 Record を返し状態を壊さない
    const again = await h.app.workspaces.prepare(job.id, 'TEST');
    assert.equal(again.id, ws.id);
    assert.equal(h.app.jobs.get(job.id).status, 'PLANNING');
  } finally { h.close(); }
});

test('M1-AT-004: invalid template hash aborts atomically (no final workspace, job HIR)', async () => {
  const h = harness();
  try {
    // manifest の hash を壊す
    const manifestPath = join(h.root, 'templates/m1-fixture-sample/template-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.content_sha256 = 'deadbeef';
    writeFileSync(manifestPath, JSON.stringify(manifest));

    const job = h.app.jobs.create(h.request());
    h.app.jobs.transition(job.id, 'INPUT_VALIDATING', { actor: 'TEST' });
    h.app.jobs.transition(job.id, 'WORKSPACE_PREPARING', { actor: 'TEST' });
    await assert.rejects(() => h.app.workspaces.prepare(job.id, 'TEST'), (e) => e.code === 'TEMPLATE_HASH_MISMATCH');
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');
    assert.ok(!existsSync(h.app.workspaces.workspaceRootFor(job.id)));
    assert.equal(h.app.store.getWorkspaceByJob(job.id), null);
  } finally { h.close(); }
});

test('M1.5 store: workspaces, locks, command_runs, operations, rollback_runs CRUD', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const now = new Date().toISOString();

    h.app.store.insertWorkspace({
      id: 'WS-1', job_id: job.id, status: 'PREPARING',
      workspace_root: '/tmp/ws', repository_path: '/tmp/ws/repo',
      template_id: 'm1-fixture-sample', template_version: '1.0.0', template_sha256: 'x',
      branch_name: `build/${job.id}`, baseline_commit_sha: 'a', current_commit_sha: 'a',
      created_at: now, updated_at: now
    }, { job_id: job.id, type: 'WORKSPACE_PREPARATION_STARTED', actor: 'TEST', timestamp: now, metadata: {} });
    assert.equal(h.app.store.getWorkspaceByJob(job.id).status, 'PREPARING');
    h.app.store.updateWorkspace({ id: 'WS-1', status: 'READY', current_commit_sha: 'b', updated_at: now });
    assert.equal(h.app.store.getWorkspaceByJob(job.id).status, 'READY');

    h.app.store.insertLockRow({
      id: 'LOCK-1', job_id: job.id, workspace_id: 'WS-1',
      owner_process_id: process.pid, owner_instance_id: 'INST-1', operation: 'WORKSPACE_PREPARE',
      acquired_at: now, heartbeat_at: now, expires_at: now
    });
    assert.equal(h.app.store.getLockByJob(job.id).id, 'LOCK-1');
    h.app.store.deleteLock('LOCK-1');
    assert.equal(h.app.store.getLockByJob(job.id), null);

    h.app.store.insertCommandRun({
      id: 'CMD-1', job_id: job.id, workspace_id: 'WS-1', command_id: 'verify_tests',
      executable_path: '/usr/bin/node', args_json: JSON.stringify(['--test']), cwd: '/tmp/ws/repo',
      status: 'RUNNING', exit_code: null, signal: null, timed_out: 0, cancelled: 0,
      stdout_path: '/tmp/o.log', stderr_path: '/tmp/e.log', stdout_bytes: 0, stderr_bytes: 0,
      started_at: now, ended_at: null, duration_ms: null, error_code: null
    });
    assert.equal(h.app.store.countRunningCommands(job.id), 1);
    h.app.store.updateCommandRun({ id: 'CMD-1', status: 'SUCCEEDED', exit_code: 0, signal: null, timed_out: 0, cancelled: 0, stdout_bytes: 10, stderr_bytes: 0, ended_at: now, duration_ms: 42, error_code: null });
    assert.equal(h.app.store.getCommandRun('CMD-1').status, 'SUCCEEDED');
    assert.equal(h.app.store.countRunningCommands(job.id), 0);

    h.app.store.insertOperation({ id: 'OP-1', job_id: job.id, workspace_id: 'WS-1', type: 'WORKSPACE_PREPARE', status: 'STARTED', current_step: 'init', request_json: '{}', result_json: null, started_at: now, updated_at: now, completed_at: null, error_code: null });
    assert.equal(h.app.store.listOpenOperations().length, 1);
    h.app.store.updateOperation({ id: 'OP-1', status: 'COMPLETED', current_step: 'done', result_json: '{}', updated_at: now, completed_at: now, error_code: null });
    assert.equal(h.app.store.listOpenOperations().length, 0);

    h.app.store.insertRollbackRun({ id: 'RB-1', job_id: job.id, workspace_id: 'WS-1', checkpoint_id: 'CP-0001', source_commit_sha: 'b', target_commit_sha: 'a', status: 'STARTED', removed_untracked_json: '[]', evidence_path: 'x', started_at: now, completed_at: null, error_code: null });
    h.app.store.updateRollbackRun({ id: 'RB-1', status: 'COMPLETED', removed_untracked_json: '["a.txt"]', completed_at: now, error_code: null });
    assert.equal(h.app.store.listRollbackRuns(job.id)[0].status, 'COMPLETED');

    // checkpoint 新列
    h.app.store.insertCheckpoint({
      job_id: job.id, checkpoint_id: 'CP-0001', task_id: null, commit_sha: 'a',
      gate_status: 'SEED', workspace_id: 'WS-1', branch_name: `build/${job.id}`,
      git_tree_sha: 't', type: 'TEMPLATE_BASELINE', status: 'VALID',
      database_schema_version: 'm1-fake-db-v1', smoke_command_ids: ['verify_tests'], created_at: now
    }, { job_id: job.id, type: 'CHECKPOINT_CREATED', actor: 'TEST', timestamp: now, metadata: {} });
    const cp = h.app.store.getCheckpoint(job.id, 'CP-0001');
    assert.equal(cp.type, 'TEMPLATE_BASELINE');
    assert.deepEqual(cp.smoke_command_ids, ['verify_tests']);
  } finally { h.close(); }
});

test('M1.5 store: task command_ids column and attempt budget update', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const now = new Date().toISOString();
    h.app.store.insertTask({
      job_id: job.id, id: 'TASK-001', type: 'FEATURE', title: 't', status: 'PENDING',
      dependencies: [], allowed_write_globs: ['src/**'], forbidden_globs: [],
      completion_commands: [], command_ids: ['verify_tests'],
      fixture_path: null, max_attempts: 2, attempt_count: 0, cost_budget: null, actual_cost: 0,
      checkpoint_id: null, created_at: now, updated_at: now
    }, { job_id: job.id, task_id: 'TASK-001', type: 'TASK_CREATED', actor: 'TEST', timestamp: now, metadata: {} });
    assert.deepEqual(h.app.store.getTask(job.id, 'TASK-001').command_ids, ['verify_tests']);
    h.app.store.updateTaskAttemptBudget(job.id, 'TASK-001', 5);
    assert.equal(h.app.store.getTask(job.id, 'TASK-001').max_attempts, 5);
  } finally { h.close(); }
});

test('M1.5 path safety: safe job id, relative paths, root escape, entry types (M1-AT-002)', () => {
  assert.equal(safeJobId('JOB-20260720-0001'), 'JOB-20260720-0001');
  assert.equal(safeJobId('a/b:c'), 'abc');
  assert.throws(() => safeJobId('///'), (e) => e instanceof OrchestratorError && e.code === 'WORKSPACE_PATH_ESCAPE');

  assert.doesNotThrow(() => assertSafeRelativePath('src/a.js'));
  assert.throws(() => assertSafeRelativePath('../etc/passwd'), /WORKSPACE_PATH_ESCAPE|escape/i);
  assert.throws(() => assertSafeRelativePath('/abs/path'), (e) => e.code === 'WORKSPACE_PATH_ESCAPE');
  assert.throws(() => assertSafeRelativePath('a\\b'), (e) => e.code === 'WORKSPACE_PATH_ESCAPE');

  const root = mkdtempSync(join(tmpdir(), 'ps-'));
  try {
    mkdirSync(join(root, 'inside'));
    writeFileSync(join(root, 'inside/f.txt'), 'x');
    assert.equal(assertInsideRoot(join(root, 'inside/f.txt'), root), realpathSync(join(root, 'inside/f.txt')));
    assert.throws(() => assertInsideRoot(join(root, '..', 'outside.txt'), root), (e) => e.code === 'WORKSPACE_PATH_ESCAPE');
    // symlink が root 外を指す場合は拒否
    symlinkSync('/etc', join(root, 'evil'));
    assert.throws(() => assertInsideRoot(join(root, 'evil'), root), (e) => e.code === 'WORKSPACE_PATH_ESCAPE');
    assert.throws(() => assertRegularEntry(join(root, 'evil')), (e) => e.code === 'TEMPLATE_SYMLINK_FORBIDDEN');
    assert.doesNotThrow(() => assertRegularEntry(join(root, 'inside/f.txt')));
    assert.doesNotThrow(() => assertRegularEntry(join(root, 'inside')));
    // 正当な未作成パス(root 配下)は許可される(macOS /var->/private/var 回帰)
    assert.doesNotThrow(() => assertInsideRoot(join(root, 'inside', 'not-created-yet.txt'), root));
    // 未作成の leaf が symlink ディレクトリ配下にある場合の脱出も拒否する
    assert.throws(() => assertInsideRoot(join(root, 'evil', 'new-file.txt'), root), (e) => e.code === 'WORKSPACE_PATH_ESCAPE');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('M1.5 template: load + validate accepts valid package, rejects missing/invalid (M1-AT-003/004/005)', async () => {
  const { TemplateRegistry } = await import('../src/workspace/template-registry.js');
  const { validateTemplate, computeTemplateHash } = await import('../src/workspace/template-validator.js');
  const { writeTemplatePackage } = await import('./helpers.js');
  const root = mkdtempSync(join(tmpdir(), 'tpl-'));
  try {
    writeTemplatePackage(root, 'tpl-ok');
    const registry = new TemplateRegistry({ project_root: root });
    const pkg = registry.load('tpl-ok');
    assert.equal(pkg.manifest.template_id, 'tpl-ok');
    assert.doesNotThrow(() => validateTemplate(pkg));

    assert.throws(() => registry.load('no-such-template'), (e) => e.code === 'TEMPLATE_NOT_FOUND');

    writeTemplatePackage(root, 'tpl-forbidden', { forbiddenFile: '.env' });
    assert.throws(() => validateTemplate(registry.load('tpl-forbidden')), (e) => e.code === 'TEMPLATE_HASH_MISMATCH' || e.code === 'TEMPLATE_FORBIDDEN_FILE');
    // hash は禁止ファイル込みで再計算されるため、manifest hash を合わせた上で禁止検査に落ちることも確認
    const base = join(root, 'templates', 'tpl-forbidden');
    const manifest = JSON.parse(readFileSync(join(base, 'template-manifest.json'), 'utf8'));
    manifest.content_sha256 = computeTemplateHash(join(base, 'repository'), '1.0.0');
    writeFileSync(join(base, 'template-manifest.json'), JSON.stringify(manifest));
    assert.throws(() => validateTemplate(registry.load('tpl-forbidden')), (e) => e.code === 'TEMPLATE_FORBIDDEN_FILE');

    writeTemplatePackage(root, 'tpl-badhash', { badHash: true });
    assert.throws(() => validateTemplate(registry.load('tpl-badhash')), (e) => e.code === 'TEMPLATE_HASH_MISMATCH');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('M1.5 template: hash is deterministic and content-sensitive (§7.4)', async () => {
  const { computeTemplateHash } = await import('../src/workspace/template-validator.js');
  const { writeTemplatePackage } = await import('./helpers.js');
  const root = mkdtempSync(join(tmpdir(), 'tplh-'));
  try {
    const base = writeTemplatePackage(root, 'tpl-h');
    const h1 = computeTemplateHash(join(base, 'repository'), '1.0.0');
    const h2 = computeTemplateHash(join(base, 'repository'), '1.0.0');
    assert.equal(h1, h2);
    writeFileSync(join(base, 'repository/src/index.js'), 'export function add(a, b) {\n  return a + b + 0;\n}\n');
    assert.notEqual(computeTemplateHash(join(base, 'repository'), '1.0.0'), h1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('M1.5 lock: acquire/deny/release, orphan recovery (M1-AT-019 in-process part)', async () => {
  const { WorkspaceLockService } = await import('../src/workspace/workspace-lock.js');
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const locks = new WorkspaceLockService(h.app.store, h.app.config);
    const lock = locks.acquire(job.id, 'WORKSPACE_PREPARE');
    assert.match(lock.id, /^LOCK-/);

    const second = new WorkspaceLockService(h.app.store, h.app.config, { instanceId: 'OTHER' });
    assert.throws(() => second.acquire(job.id, 'WORKSPACE_PREPARE'), (e) => e.code === 'WORKSPACE_LOCKED');

    locks.release(lock.id);
    assert.doesNotThrow(() => second.acquire(job.id, 'COMMAND_RUN'));
    second.release(h.app.store.getLockByJob(job.id).id);

    // Orphan: 死んだ pid + 期限切れ + heartbeat 停止 → 回収して取得成功
    const past = new Date(Date.now() - 3600_000).toISOString();
    h.app.store.insertLockRow({
      id: 'LOCK-ORPHAN', job_id: job.id, workspace_id: null,
      owner_process_id: 999999, owner_instance_id: 'DEAD-INSTANCE',
      operation: 'COMMAND_RUN', acquired_at: past, heartbeat_at: past, expires_at: past
    });
    const recovered = locks.acquire(job.id, 'WORKSPACE_PREPARE');
    assert.notEqual(recovered.id, 'LOCK-ORPHAN');
    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(types.includes('ORPHAN_LOCK_DETECTED'));
    assert.ok(types.includes('WORKSPACE_LOCK_ACQUIRED'));
    assert.ok(types.includes('WORKSPACE_LOCK_DENIED'));
    locks.release(recovered.id);
  } finally { h.close(); }
});

test('M1-AT-019: two real processes cannot hold the same workspace lock', async () => {
  const { WorkspaceLockService } = await import('../src/workspace/workspace-lock.js');
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const locks = new WorkspaceLockService(h.app.store, h.app.config);
    const lock = locks.acquire(job.id, 'WORKSPACE_PREPARE');

    // 別プロセスから同じ DB に対して取得を試みる
    const script = `
      import { OrchestratorStore } from '${process.cwd()}/dist/src/storage/orchestrator-store.js';
      import { WorkspaceLockService } from '${process.cwd()}/dist/src/workspace/workspace-lock.js';
      const store = new OrchestratorStore(process.argv[1]);
      const locks = new WorkspaceLockService(store, { locks: { ttl_seconds: 60, heartbeat_seconds: 10 } });
      try {
        locks.acquire(process.argv[2], 'WORKSPACE_PREPARE');
        console.log(JSON.stringify({ acquired: true }));
      } catch (error) {
        console.log(JSON.stringify({ acquired: false, code: error.code }));
      } finally { store.close(); }
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, h.app.config.storage.database_path, job.id], { encoding: 'utf8' });
    const parsed = JSON.parse(result.stdout.trim().split('\n').pop());
    assert.equal(parsed.acquired, false);
    assert.equal(parsed.code, 'WORKSPACE_LOCKED');
    locks.release(lock.id);
  } finally { h.close(); }
});

test('M1.5 workspace: post-rename failure leaves no orphan workspace/record/checkpoint', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    h.app.jobs.transition(job.id, 'INPUT_VALIDATING', { actor: 'TEST' });
    h.app.jobs.transition(job.id, 'WORKSPACE_PREPARING', { actor: 'TEST' });

    // inject a failure at the first post-rename DB step (insertCheckpoint)
    const original = h.app.store.insertCheckpoint.bind(h.app.store);
    let failOnce = true;
    h.app.store.insertCheckpoint = (...args) => {
      if (failOnce) { failOnce = false; throw new Error('injected post-rename failure'); }
      return original(...args);
    };

    await assert.rejects(() => h.app.workspaces.prepare(job.id, 'TEST'), /injected post-rename failure/);
    h.app.store.insertCheckpoint = original;

    // compensation must leave clean state
    assert.equal(h.app.store.getWorkspaceByJob(job.id), null);
    assert.ok(!existsSync(h.app.workspaces.workspaceRootFor(job.id)));
    assert.equal(h.app.store.listCheckpoints(job.id).length, 0);
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');
  } finally { h.close(); }
});

test('M1.5 policy: load/resolve valid policy, reject unknown command and bad shape', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pol-'));
  try {
    const policyPath = join(dir, 'command-policy.json');
    writeFileSync(policyPath, JSON.stringify({
      schema_version: '0.1',
      commands: { node_version: { executable: 'node', fixed_args: ['--version'], allow_extra_args: false, timeout_seconds: 30, network: false, mutates_files: false } }
    }));
    const policy = loadCommandPolicy(policyPath);
    assert.equal(resolveCommand(policy, 'node_version').executable, 'node');
    assert.throws(() => resolveCommand(policy, 'rm_rf'), (e) => e.code === 'COMMAND_NOT_ALLOWED');

    writeFileSync(policyPath, JSON.stringify({ schema_version: '0.1', commands: { bad: { executable: 'node', fixed_args: ['x'], allow_extra_args: true, timeout_seconds: 30, network: false, mutates_files: false } } }));
    assert.throws(() => loadCommandPolicy(policyPath), (e) => e.code === 'COMMAND_NOT_ALLOWED');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('M1.5 process controller: success, timeout kill, cancel (M1-AT-010 相当)', async () => {
  const ok = runProcess({
    executablePath: process.execPath, args: ['--eval', 'console.log("hi")'],
    cwd: tmpdir(), env: { PATH: process.env.PATH }, timeoutMs: 5000, graceMs: 500,
    onStdout: () => {}, onStderr: () => {}
  });
  const okOutcome = await ok.done;
  assert.equal(okOutcome.exit_code, 0);
  assert.equal(okOutcome.timed_out, false);

  const hang = runProcess({
    executablePath: process.execPath, args: ['--eval', 'setInterval(() => {}, 1000)'],
    cwd: tmpdir(), env: { PATH: process.env.PATH }, timeoutMs: 300, graceMs: 200,
    onStdout: () => {}, onStderr: () => {}
  });
  const hangOutcome = await hang.done;
  assert.equal(hangOutcome.timed_out, true);
  assert.notEqual(hangOutcome.exit_code, 0);

  const cancelled = runProcess({
    executablePath: process.execPath, args: ['--eval', 'setInterval(() => {}, 1000)'],
    cwd: tmpdir(), env: { PATH: process.env.PATH }, timeoutMs: 10_000, graceMs: 200,
    onStdout: () => {}, onStderr: () => {}
  });
  setTimeout(() => cancelled.cancel(), 100);
  const cancelledOutcome = await cancelled.done;
  assert.equal(cancelledOutcome.cancelled, true);
});

test('M1.5 log writer: streams to files, fires onLimit once past maxBytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'logw-'));
  try {
    let limitCalls = 0;
    const writer = new CommandLogWriter({ dir, baseName: 'CMD-TEST', maxBytes: 10, onLimit: () => { limitCalls += 1; } });
    writer.writeStdout(Buffer.from('123456'));
    writer.writeStderr(Buffer.from('789'));
    assert.equal(limitCalls, 0);
    writer.writeStdout(Buffer.from('ABCDE'));
    writer.writeStdout(Buffer.from('F'));
    assert.equal(limitCalls, 1);
    const result = await writer.close();
    assert.equal(readFileSync(result.stdout_path, 'utf8'), '123456ABCDEF');
    assert.equal(result.stdout_bytes, 12);
    assert.equal(result.stderr_bytes, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('M1-AT-008/009/011: command runner runs allowed id, denies unknown/network, persists runs+logs', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);

    const ok = await h.app.commands.run({ jobId: job.id, workspace: ws, commandId: 'node_version', actor: 'TEST' });
    assert.equal(ok.status, 'SUCCEEDED');
    assert.equal(ok.exit_code, 0);
    assert.ok(ok.executable_path && ok.executable_path.startsWith('/'));
    assert.match(readFileSync(ok.stdout_path, 'utf8'), /^v\d+/);
    assert.equal(h.app.store.getCommandRun(ok.id).status, 'SUCCEEDED');

    const denied = await h.app.commands.run({ jobId: job.id, workspace: ws, commandId: 'rm_rf', actor: 'TEST' });
    assert.equal(denied.status, 'DENIED');
    assert.equal(denied.executable_path, null);

    const netDenied = await h.app.commands.run({ jobId: job.id, workspace: ws, commandId: 'net_cmd', actor: 'TEST' });
    assert.equal(netDenied.status, 'DENIED');

    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(types.includes('TOOL_CALL_ALLOWED'));
    assert.ok(types.includes('TOOL_CALL_DENIED'));
    assert.ok(types.includes('COMMAND_STARTED'));
    assert.ok(types.includes('COMMAND_COMPLETED'));
  } finally { h.close(); }
});

test('M1.5 command runner never throws: non-allowlisted executable returns DENIED', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);
    let result;
    await assert.doesNotReject(async () => { result = await h.app.commands.run({ jobId: job.id, workspace: ws, commandId: 'bad_exec', actor: 'TEST' }); });
    assert.equal(result.status, 'DENIED');
    assert.equal(result.error_code, 'COMMAND_NOT_ALLOWED');
    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(types.includes('TOOL_CALL_DENIED'));
  } finally { h.close(); }
});

test('M1-AT-010: command timeout terminates the process group', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);
    const result = await h.app.commands.run({ jobId: job.id, workspace: ws, commandId: 'hang', actor: 'TEST' });
    assert.equal(result.status, 'TIMED_OUT');
    assert.equal(result.timed_out, true);
    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(types.includes('COMMAND_TIMED_OUT'));
  } finally { h.close(); }
});

test('H6: child commands receive allowlist env only (host env not inherited)', async () => {
  const h = harness();
  try {
    process.env.ORCH_TEST_SECRET_LEAK = 'must-not-leak';
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);
    const result = await h.app.commands.run({ jobId: job.id, workspace: ws, commandId: 'dump_env', actor: 'TEST' });
    assert.equal(result.status, 'SUCCEEDED');
    const keys = JSON.parse(readFileSync(result.stdout_path, 'utf8').trim().split('\n').pop());
    assert.ok(!keys.includes('ORCH_TEST_SECRET_LEAK'));
    assert.ok(!keys.some((k) => k.startsWith('NODE_TEST')));
    assert.ok(keys.includes('PATH'));
    assert.ok(keys.includes('CI'));
  } finally {
    delete process.env.ORCH_TEST_SECRET_LEAK;
    h.close();
  }
});

test('M1.5 filesystem-test-db: provision, mutate, reset restores deterministic state (M1-AT-017 前段)', async () => {
  const { createDatabaseAdapter } = await import('../src/database-adapters/test-database-adapter.js');
  const repo = mkdtempSync(join(tmpdir(), 'fdb-'));
  try {
    mkdirSync(join(repo, 'migrations'), { recursive: true });
    writeFileSync(join(repo, 'migrations/001_initial.json'), JSON.stringify({ id: '001_initial', schema_version: 'm1-fake-db-v1', seed: { rows: [1, 2] } }));
    const adapter = createDatabaseAdapter('filesystem-test-db');
    const ctx = { repositoryPath: repo };

    const state = await adapter.provision(ctx);
    assert.equal(state.schemaVersion, 'm1-fake-db-v1');
    assert.deepEqual(state.appliedMigrations, ['001_initial']);
    assert.equal(await adapter.currentSchemaVersion(ctx), 'm1-fake-db-v1');

    // 状態を汚す
    writeFileSync(join(repo, '.orchestrator-test-db/schema-version.txt'), 'corrupted');
    writeFileSync(join(repo, '.orchestrator-test-db/data.json'), '{"rows":[999]}');
    assert.equal(await adapter.currentSchemaVersion(ctx), 'corrupted');

    const restored = await adapter.resetFromMigrations(ctx, 'abc123');
    assert.equal(restored.schemaVersion, 'm1-fake-db-v1');
    assert.deepEqual(JSON.parse(readFileSync(join(repo, '.orchestrator-test-db/data.json'), 'utf8')), { rows: [1, 2] });

    await adapter.destroy(ctx);
    assert.ok(!existsSync(join(repo, '.orchestrator-test-db')));
    assert.equal(await adapter.currentSchemaVersion(ctx), null);

    assert.throws(() => createDatabaseAdapter('postgres'), (e) => e.code === 'ROLLBACK_DB_RESET_FAILED');
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('M1.5 status parser: plain, rename, and quoted paths', () => {
  const entries = parsePorcelain([
    ' M src/a.js',
    '?? junk.txt',
    'R  old.js -> new.js',
    '?? "sp ace.txt"',
    'R  "old dir/o.js" -> "new dir/n.js"'
  ].join('\n'));
  assert.deepEqual(entries[0], { x: ' ', y: 'M', path: 'src/a.js', origPath: null });
  assert.deepEqual(entries[2], { x: 'R', y: ' ', path: 'new.js', origPath: 'old.js' });
  assert.equal(entries[3].path, 'sp ace.txt');
  assert.equal(entries[4].origPath, 'old dir/o.js');
  assert.equal(entries[4].path, 'new dir/n.js');
});

test('M1-AT-013(詳細仕様): dirty worktree / duplicate commit / smoke failure reject checkpoint creation', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);

    // dirty tree → 拒否
    writeFileSync(join(ws.repository_path, 'src/dirty.js'), 'x');
    await assert.rejects(
      () => h.app.checkpoints.create({ jobId: job.id, taskId: null, type: 'TASK_GREEN', actor: 'TEST' }),
      (e) => e.code === 'CHECKPOINT_DIRTY_WORKTREE'
    );
    rmSync(join(ws.repository_path, 'src/dirty.js'));

    // 同一 commit の重複 → 拒否(baseline CP-0001 が同じ HEAD を指している)
    await assert.rejects(
      () => h.app.checkpoints.create({ jobId: job.id, taskId: null, type: 'TASK_GREEN', actor: 'TEST' }),
      (e) => e.code === 'CHECKPOINT_INVALID'
    );

    // smoke 失敗 → 拒否(snapshot の smoke を存在しない command へ差し替え)
    const snapPath = join(ws.workspace_root, '.orchestrator/template-manifest.snapshot.json');
    const snap = JSON.parse(readFileSync(snapPath, 'utf8'));
    snap.rollback_smoke_commands = ['no_such_command'];
    writeFileSync(snapPath, JSON.stringify(snap));
    // HEAD を進めて重複条件を回避
    writeFileSync(join(ws.repository_path, 'src/next.js'), 'export const x = 1;\n');
    h.app.git.add(ws.repository_path, ['src/next.js']);
    h.app.git.commit(ws.repository_path, 'test: advance head');
    await assert.rejects(
      () => h.app.checkpoints.create({ jobId: job.id, taskId: null, type: 'TASK_GREEN', actor: 'TEST' }),
      (e) => e.code === 'CHECKPOINT_SMOKE_FAILED'
    );
    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(types.includes('CHECKPOINT_REJECTED'));
  } finally { h.close(); }
});

test('M1.5 runner: checkpoint rejection during commit fails the task gracefully (no crash)', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    await prepareReadyWorkspace(h, job.id);
    const t1 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-greet.json'), { actor: 'TEST', maxAttempts: 1 });

    // Force the checkpoint step to reject like a real §13.5 failure (e.g. smoke fail)
    const { OrchestratorError } = await import('../src/domain/errors.js');
    const originalCommit = h.app.checkpoints.commitTask.bind(h.app.checkpoints);
    h.app.checkpoints.commitTask = async () => { throw new OrchestratorError('CHECKPOINT_SMOKE_FAILED', 'injected checkpoint rejection'); };

    let result;
    await assert.doesNotReject(async () => { result = await h.app.runner.runJob(job.id, 'TEST'); });
    h.app.checkpoints.commitTask = originalCommit;

    // task should have gone PASSED -> FAILED -> (rollback) -> ESCALATED (maxAttempts 1), job at HIR
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');
    assert.equal(h.app.tasks.get(job.id, t1.id).status, 'ESCALATED');
    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(types.includes('ROLLBACK_COMPLETED') || types.includes('ROLLBACK_STARTED'));
  } finally { h.close(); }
});

test('M1-AT-014〜017: full rollback restores tracked files, removes untracked, rebuilds fake DB, keeps protected paths', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);
    const t1 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-greet.json'), { actor: 'TEST' });
    await h.app.runner.runJob(job.id, 'TEST');
    assert.equal(h.app.tasks.get(job.id, t1.id).status, 'COMMITTED');
    const cp = h.app.store.getCheckpoint(job.id, 'CP-0002');

    // 破壊: 追跡済み変更 + 未追跡(ネスト含む)+ fake DB 汚染
    writeFileSync(join(ws.repository_path, 'src/greet.js'), 'broken\n');
    mkdirSync(join(ws.repository_path, 'junk/nested'), { recursive: true });
    writeFileSync(join(ws.repository_path, 'junk/nested/x.txt'), 'u');
    writeFileSync(join(ws.repository_path, 'junk.txt'), 'u');
    writeFileSync(join(ws.repository_path, '.orchestrator-test-db/schema-version.txt'), 'corrupted');

    const run = await h.app.rollbacks.rollback({ jobId: job.id, checkpointId: 'CP-0002', taskId: t1.id, attempt: 'manual', actor: 'TEST', reason: 'M1 rollback acceptance test' });
    assert.equal(run.status, 'COMPLETED');
    assert.ok(run.removed_untracked.includes('junk.txt'));

    assert.match(readFileSync(join(ws.repository_path, 'src/greet.js'), 'utf8'), /Hello/);
    assert.ok(!existsSync(join(ws.repository_path, 'junk')));
    assert.ok(existsSync(join(ws.repository_path, '.git')));
    assert.equal(readFileSync(join(ws.repository_path, '.orchestrator-test-db/schema-version.txt'), 'utf8').trim(), 'm1-fake-db-v1');
    assert.equal(h.app.git.revParse(ws.repository_path), cp.commit_sha);
    assert.equal(h.app.git.statusEntries(ws.repository_path).filter((e) => e.path !== '.orchestrator-test-db' && !e.path.startsWith('.orchestrator-test-db/')).length, 0);
    assert.equal(h.app.store.getWorkspaceByJob(job.id).status, 'READY');

    const types = h.app.jobs.events(job.id).map((e) => e.type);
    for (const expected of ['ROLLBACK_STARTED', 'ROLLBACK_EVIDENCE_SAVED', 'UNTRACKED_FILES_REMOVED', 'TEST_DATABASE_RESET', 'ROLLBACK_COMPLETED']) {
      assert.ok(types.includes(expected), `missing event ${expected}`);
    }
    assert.ok(existsSync(join(run.evidence_path, 'diff.patch')));
    assert.ok(existsSync(join(run.evidence_path, 'untracked.txt')));
    assert.ok(existsSync(join(run.evidence_path, 'meta.json')));
  } finally { h.close(); }
});

test('M1-AT-018: rollback smoke failure is not treated as success (workspace BROKEN, job HIR)', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);
    // smoke を DENIED になる command に差し替え(rm_rf は policy 不在)
    const snapPath = join(ws.workspace_root, '.orchestrator/template-manifest.snapshot.json');
    const snap = JSON.parse(readFileSync(snapPath, 'utf8'));
    snap.rollback_smoke_commands = ['rm_rf'];
    writeFileSync(snapPath, JSON.stringify(snap));

    await assert.rejects(
      () => h.app.rollbacks.rollback({ jobId: job.id, checkpointId: 'CP-0001', actor: 'TEST', reason: 'smoke failure test' }),
      (e) => e.code === 'ROLLBACK_VALIDATION_FAILED'
    );
    assert.equal(h.app.store.getWorkspaceByJob(job.id).status, 'BROKEN');
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');
    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(types.includes('ROLLBACK_VALIDATION_FAILED'));
    assert.equal(h.app.store.listRollbackRuns(job.id).at(-1).status, 'VALIDATION_FAILED');
  } finally { h.close(); }
});

test('M1-AT-021/§16.3: crash recovery settles open operations safely', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);
    const now = new Date().toISOString();

    // 1) WORKSPACE_PREPARE: 残骸 tmp だけ → 掃除して FAILED
    const tmpDir = join(h.app.config.storage.home_path, 'tmp', 'workspace-deadbeef');
    mkdirSync(tmpDir, { recursive: true });
    h.app.store.insertOperation({ id: 'OP-P', job_id: job.id, workspace_id: null, type: 'WORKSPACE_PREPARE', status: 'STARTED', current_step: 'expand', request_json: '{}', result_json: null, started_at: now, updated_at: now, completed_at: null, error_code: null });

    // 2) COMMAND_RUN: RUNNING のまま + 死んだ pid → FAILED 確定
    h.app.store.insertCommandRun({ id: 'CMD-ORPHAN', job_id: job.id, workspace_id: ws.id, command_id: 'verify_tests', executable_path: '/x', args_json: '[]', cwd: ws.repository_path, status: 'RUNNING', pid: 999999, exit_code: null, signal: null, timed_out: 0, cancelled: 0, stdout_path: null, stderr_path: null, stdout_bytes: null, stderr_bytes: null, started_at: now, ended_at: null, duration_ms: null, error_code: null });
    h.app.store.insertOperation({ id: 'OP-C', job_id: job.id, workspace_id: ws.id, type: 'COMMAND_RUN', status: 'STARTED', current_step: 'spawn', request_json: JSON.stringify({ command_run_id: 'CMD-ORPHAN' }), result_json: null, started_at: now, updated_at: now, completed_at: null, error_code: null });

    // 3) ROLLBACK: 開いたまま → workspace BROKEN + job HIR
    h.app.store.insertOperation({ id: 'OP-R', job_id: job.id, workspace_id: ws.id, type: 'ROLLBACK', status: 'APPLYING', current_step: 'reset', request_json: '{}', result_json: null, started_at: now, updated_at: now, completed_at: null, error_code: null });

    const recovery = new CrashRecovery({ store: h.app.store, config: h.app.config, jobs: h.app.jobs, workspaces: h.app.workspaces, locks: h.app.locks });
    const report = recovery.recover('TEST');

    assert.ok(!existsSync(tmpDir));
    assert.equal(h.app.store.getOperation('OP-P').status, 'FAILED');
    assert.equal(h.app.store.getCommandRun('CMD-ORPHAN').status, 'FAILED');
    assert.equal(h.app.store.getCommandRun('CMD-ORPHAN').error_code, 'ORPHANED_BY_RESTART');
    assert.equal(h.app.store.getOperation('OP-R').status, 'FAILED');
    assert.equal(h.app.store.getWorkspaceByJob(job.id).status, 'BROKEN');
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');
    assert.equal(report.handled.length, 3);
    assert.equal(h.app.store.listOpenOperations().length, 0);
  } finally { h.close(); }
});

test('M1.5 crash recovery: CHECKPOINT_CREATE with orphan commit -> HIR, with valid checkpoint -> COMPLETED', async () => {
  const h = harness();
  try {
    const { CrashRecovery } = await import('../src/operations/crash-recovery.js');
    const recovery = new CrashRecovery({ store: h.app.store, config: h.app.config, jobs: h.app.jobs, workspaces: h.app.workspaces, locks: h.app.locks, git: h.app.git });
    const now = new Date().toISOString();

    // --- Case A: orphan commit (real HEAD advanced with NO checkpoint) -> HIR + COMPENSATION_REQUIRED
    const jobA = h.app.jobs.create(h.request());
    const wsA = await prepareReadyWorkspace(h, jobA.id);
    // make a real git commit with no corresponding checkpoint (simulate crash mid-create)
    writeFileSync(join(wsA.repository_path, 'src/orphan.js'), 'export const x = 1;\n');
    h.app.git.add(wsA.repository_path, ['src/orphan.js']);
    h.app.git.commit(wsA.repository_path, 'orphan commit (no checkpoint)');
    h.app.store.insertOperation({ id: 'OP-CKA', job_id: jobA.id, workspace_id: wsA.id, type: 'CHECKPOINT_CREATE', status: 'STARTED', current_step: 'smoke', request_json: '{}', result_json: null, started_at: now, updated_at: now, completed_at: null, error_code: null });
    recovery.recover('TEST');
    assert.equal(h.app.store.getOperation('OP-CKA').status, 'COMPENSATION_REQUIRED');
    assert.equal(h.app.jobs.get(jobA.id).status, 'HUMAN_INTERVENTION_REQUIRED');

    // --- Case B: real HEAD has a valid checkpoint (baseline) -> confirmed-complete
    const jobB = h.app.jobs.create(h.request());
    await prepareReadyWorkspace(h, jobB.id); // HEAD = baseline, CP-0001 valid
    h.app.store.insertOperation({ id: 'OP-CKB', job_id: jobB.id, workspace_id: null, type: 'CHECKPOINT_CREATE', status: 'STARTED', current_step: 'smoke', request_json: '{}', result_json: null, started_at: now, updated_at: now, completed_at: null, error_code: null });
    recovery.recover('TEST');
    assert.equal(h.app.store.getOperation('OP-CKB').status, 'COMPLETED');
    assert.notEqual(h.app.jobs.get(jobB.id).status, 'HUMAN_INTERVENTION_REQUIRED');
  } finally { h.close(); }
});

test('M1.5 task graph: self/unknown/cycle detection', () => {
  assert.deepEqual(validateTaskGraph([{ id: 'A', dependencies: [] }, { id: 'B', dependencies: ['A'] }]), []);
  assert.ok(validateTaskGraph([{ id: 'A', dependencies: ['A'] }]).some((e) => /self/i.test(e)));
  assert.ok(validateTaskGraph([{ id: 'A', dependencies: ['NOPE'] }]).some((e) => /unknown/i.test(e)));
  assert.ok(validateTaskGraph([{ id: 'A', dependencies: ['B'] }, { id: 'B', dependencies: ['A'] }]).some((e) => /cycle/i.test(e)));
});

test('H3: runner escalates TASK_GRAPH_BLOCKED instead of silent exit', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    await prepareReadyWorkspace(h, job.id);
    // 検証を迂回して循環依存を直接挿入(将来の Planner バグへの安全網を検証)
    const now = new Date().toISOString();
    for (const [id, dep] of [['TASK-001', 'TASK-002'], ['TASK-002', 'TASK-001']]) {
      h.app.store.insertTask({
        job_id: job.id, id, type: 'FEATURE', title: id, status: 'PENDING',
        dependencies: [dep], allowed_write_globs: ['src/**'], forbidden_globs: [],
        completion_commands: [], command_ids: ['verify_tests'], fixture_path: null,
        max_attempts: 3, attempt_count: 0, cost_budget: null, actual_cost: 0,
        checkpoint_id: null, created_at: now, updated_at: now
      }, { job_id: job.id, task_id: id, type: 'TASK_CREATED', actor: 'TEST', timestamp: now, metadata: {} });
    }
    const result = await h.app.runner.runJob(job.id, 'TEST');
    assert.equal(result.job.status, 'HUMAN_INTERVENTION_REQUIRED');
    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(types.includes('TASK_GRAPH_BLOCKED'));
    assert.equal(h.app.store.latestOpenIntervention(job.id).reason, 'TASK_GRAPH_BLOCKED');
  } finally { h.close(); }
});

test('H1/H2: RESUME is reason-gated and REPEATED_FAILURE requires ROLLBACK_AND_RESUME with additional attempts', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    await prepareReadyWorkspace(h, job.id);
    const t1 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-broken.json'), { actor: 'TEST', maxAttempts: 1 });
    await h.app.runner.runJob(job.id, 'TEST');
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');

    // REPEATED_FAILURE への RESUME は理由があっても拒否
    await assert.rejects(
      () => h.app.runner.resolve(job.id, { resolution: 'RESUME', reason: 'PROCESS_RESTART', operator: 'TEST' }),
      /REPEATED_FAILURE/
    );
    // 理由なし RESUME も拒否
    await assert.rejects(
      () => h.app.runner.resolve(job.id, { resolution: 'RESUME', operator: 'TEST' }),
      /reason/i
    );
    // additionalAttempts なしの ROLLBACK_AND_RESUME は拒否
    await assert.rejects(
      () => h.app.runner.resolve(job.id, { resolution: 'ROLLBACK_AND_RESUME', checkpointId: 'CP-0001', note: 'x', operator: 'TEST' }),
      /additional/i
    );
    // 正しい ROLLBACK_AND_RESUME: 予算1回で再走 → 再失敗 → 再エスカレーション(予算消費を証明)
    await h.app.runner.resolve(job.id, { resolution: 'ROLLBACK_AND_RESUME', checkpointId: 'CP-0001', reason: 'retry with fresh budget', additionalAttempts: 1, note: 'test', operator: 'TEST' });
    assert.equal(h.app.jobs.get(job.id).status, 'READY');
    assert.equal(h.app.tasks.get(job.id, t1.id).max_attempts, 1);
    assert.equal(h.app.tasks.get(job.id, t1.id).attempt_count, 0);
    await h.app.runner.runJob(job.id, 'TEST');
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');
    assert.equal(h.app.tasks.get(job.id, t1.id).attempt_count, 1);
  } finally { h.close(); }
});

test('M1.5 API: ROLLBACK_AND_RESUME via HTTP forwards reason+additionalAttempts; RESUME without reason is 4xx', async () => {
  const { startServer } = await import('../src/api/server.js');
  const h = harness();
  let server = null;
  try {
    const job = h.app.jobs.create(h.request());
    await prepareReadyWorkspace(h, job.id);
    const t1 = h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-broken.json'), { actor: 'TEST', maxAttempts: 1 });
    await h.app.runner.runJob(job.id, 'TEST'); // -> REPEATED_FAILURE HIR
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');

    const started = await startServer(h.app, 0);
    server = started.server;
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}/internal/orchestrator/jobs/${job.id}/resolutions`;
    const headers = { 'content-type': 'application/json', 'x-orch-token': started.token };

    // RESUME without reason must be a client error (4xx), not 500
    const noReason = await fetch(base, { method: 'POST', headers, body: JSON.stringify({ resolution: 'RESUME' }) });
    assert.ok(noReason.status >= 400 && noReason.status < 500, `expected 4xx, got ${noReason.status}`);

    // ROLLBACK_AND_RESUME with the new fields succeeds -> job READY
    const ok = await fetch(base, { method: 'POST', headers, body: JSON.stringify({ resolution: 'ROLLBACK_AND_RESUME', checkpoint_id: 'CP-0001', reason: 'OPERATOR_FIXED_EXTERNAL', additional_attempts: 1 }) });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).status, 'READY');
    assert.equal(h.app.tasks.get(job.id, t1.id).max_attempts, 1);
  } finally {
    if (server) server.close();
    h.close();
  }
});

test('M1.5 operations: successful flows leave no open operations', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    await prepareReadyWorkspace(h, job.id);
    h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-greet.json'), { actor: 'TEST' });
    await h.app.runner.runJob(job.id, 'TEST');
    assert.equal(h.app.store.listOpenOperations().length, 0);
    const opTypes = h.app.store.db.prepare('SELECT DISTINCT type FROM operations WHERE job_id = ?').all(job.id).map((r) => r.type).sort();
    assert.deepEqual(opTypes, ['CHECKPOINT_CREATE', 'COMMAND_RUN', 'WORKSPACE_PREPARE']);
  } finally { h.close(); }
});

test('H4: API requires token for reads and mutations and validates Host/Origin/Content-Type', async () => {
  const h = harness();
  let server = null;
  try {
    const job = h.app.jobs.create(h.request());
    const started = await startServer(h.app, 0);
    server = started.server;
    const token = started.token;
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}/internal/orchestrator`;

    // GET も token 必須: token なし → 401 / token あり → 200(Host 検証は token 検査より前段)
    assert.equal((await fetch(`${base}/jobs`)).status, 401);
    assert.equal((await fetch(`${base}/jobs`, { headers: { 'x-orch-token': token } })).status, 200);
    // 注: undici の fetch は Host ヘッダ上書きを無視するため node:http.request で偽装 Host を送る
    const spoofedHost = await new Promise((resolvePromise, rejectPromise) => {
      const request = httpRequest(
        { host: '127.0.0.1', port, path: '/internal/orchestrator/jobs', method: 'GET', headers: { Host: 'evil.example' } },
        (response) => { response.resume(); resolvePromise(response.statusCode); }
      );
      request.on('error', rejectPromise);
      request.end();
    });
    assert.equal(spoofedHost, 403);

    // POST: token なし → 401 / 誤 token → 401 / Content-Type なし → 415 / 正しい組み合わせ → 200
    const url = `${base}/jobs/${job.id}/pause`;
    assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
    assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch-token': 'wrong' }, body: '{}' })).status, 401);
    assert.equal((await fetch(url, { method: 'POST', headers: { 'x-orch-token': token }, body: '{}' })).status, 415);
    const ok = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch-token': token }, body: JSON.stringify({ reason: 'x' }) });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).status, 'PAUSED');

    // Origin 検証
    assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch-token': token, Origin: 'http://evil.example' }, body: '{}' })).status, 403);

    // /admin は token が埋め込まれて配信される
    const admin = await (await fetch(`http://127.0.0.1:${port}/admin`)).text();
    assert.ok(admin.includes(token));
    assert.ok(!admin.includes('__ORCH_TOKEN__'));

    // 絶対パス秘匿
    const events = await (await fetch(`${base}/jobs/${job.id}/events`, { headers: { 'x-orch-token': token } })).json();
    assert.ok(!JSON.stringify(events).includes(h.app.config.storage.home_path));
  } finally {
    if (server) server.close();
    h.close();
  }
});
