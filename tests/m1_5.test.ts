// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApplication } from '../src/app.js';
import { harness } from './m1.test.js';
import { safeJobId, assertSafeRelativePath, assertInsideRoot, assertRegularEntry } from '../src/workspace/path-safety.js';
import { OrchestratorError } from '../src/domain/errors.js';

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
