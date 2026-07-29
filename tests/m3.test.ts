// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { FakeProvider } from '../src/providers/fake-provider.js';
import { AnthropicAdapter } from '../src/providers/anthropic-adapter.js';
import { executeTool, TOOL_DEFINITIONS } from '../src/builder/builder-tools.js';
import { isForbiddenPath, DEFAULT_FORBIDDEN_GLOBS } from '../src/domain/glob.js';
import { BuilderService } from '../src/builder/builder-service.js';
import { BuildRunner } from '../src/execution-plane/build-runner.js';
import { validatePlan } from '../src/planning/plan-validator.js';
import { harness } from './m1.test.js';
import { prepareReadyWorkspace } from './helpers.js';

function tmpRoot() { return mkdtempSync(join(tmpdir(), 'orch-m3-')); }

test('M3-AT-003: FakeProvider.converse replays builder turns in order then errors', async () => {
  const root = tmpRoot();
  writeFileSync(join(root, 'plan.json'), '[]');
  writeFileSync(join(root, 'builder.json'), JSON.stringify([
    { text: 'writing', toolUses: [{ name: 'write_file', input: { path: 'src/a.js', content: 'x' } }], usage: { input_tokens: 7, output_tokens: 8, cache_read_tokens: 0 }, stopReason: 'tool_use' },
    { text: null, toolUses: [{ name: 'finish', input: { summary: 'done' } }] }
  ]));
  const provider = new FakeProvider({
    project_root: root,
    providers: { fake: { script_path: 'plan.json', builder_script_path: 'builder.json' } }
  });
  const req = { role: 'BUILDER', system: 's', messages: [], tools: [], maxOutputTokens: 100, timeoutSeconds: 5, metadata: { jobId: 'J' } };

  const t1 = await provider.converse(req);
  assert.equal(t1.text, 'writing');
  assert.equal(t1.toolUses.length, 1);
  assert.equal(t1.toolUses[0].name, 'write_file');
  assert.ok(t1.toolUses[0].id, 'tool use must carry a synthesized id');
  assert.equal(t1.usage.input_tokens, 7);
  assert.equal(t1.stopReason, 'tool_use');
  assert.ok(Array.isArray(t1.content) && t1.content.some((b) => b.type === 'tool_use'));

  const t2 = await provider.converse(req);
  assert.equal(t2.toolUses[0].name, 'finish');
  assert.deepEqual(t2.usage, { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 });

  await assert.rejects(() => provider.converse(req), (e) => e.code === 'MODEL_PROVIDER_ERROR');
});

test('M3 config: builder block and BUILDER model are configured', () => {
  const cfg = JSON.parse(readFileSync(join(process.cwd(), 'config/default.json'), 'utf8'));
  assert.ok(cfg.builder.max_turns > 0);
  assert.ok(cfg.builder.max_read_bytes > 0);
  assert.ok(cfg.providers.anthropic.model_by_role.BUILDER);
  assert.ok(cfg.providers.fake.builder_script_path);
  // the BUILDER model must be priced so builder cost is never silently zero
  assert.ok(cfg.providers.pricing[cfg.providers.anthropic.model_by_role.BUILDER]);
});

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
  return { providers: { anthropic: { base_url: `http://127.0.0.1:${port}`, model_by_role: { BUILDER: 'claude-sonnet-5' }, max_output_tokens: 1024, timeout_seconds: 5, max_retries: 0, ...overrides } } };
}

test('M3-AT-001: converse builds a multi-tool request and parses text + tool_use', async () => {
  let captured = null;
  const { server, port } = await startStub((req, resp, body) => {
    captured = JSON.parse(body);
    resp.writeHead(200, { 'content-type': 'application/json' });
    resp.end(JSON.stringify({
      model: 'claude-sonnet-5', stop_reason: 'tool_use',
      content: [
        { type: 'text', text: 'I will write the file' },
        { type: 'tool_use', id: 'tu_1', name: 'write_file', input: { path: 'src/a.js', content: 'x' } }
      ],
      usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 5 }
    }));
  });
  try {
    process.env.ANTHROPIC_API_KEY = 'sk-m3-secret';
    const adapter = new AnthropicAdapter(adapterConfig(port));
    const turn = await adapter.converse({
      role: 'BUILDER', system: 'sys',
      messages: [{ role: 'user', content: 'build it' }],
      tools: [{ name: 'write_file', description: 'write', input_schema: { type: 'object' } }],
      maxOutputTokens: 500, timeoutSeconds: 5, metadata: { jobId: 'J', taskId: 'TASK-001' }
    });
    assert.equal(turn.text, 'I will write the file');
    assert.equal(turn.toolUses.length, 1);
    assert.equal(turn.toolUses[0].name, 'write_file');
    assert.equal(turn.toolUses[0].id, 'tu_1');
    assert.equal(turn.usage.cache_read_tokens, 5);
    assert.equal(turn.stopReason, 'tool_use');
    assert.equal(turn.content.length, 2);
    assert.equal(captured.model, 'claude-sonnet-5');
    assert.equal(captured.tool_choice.type, 'auto');
    assert.equal(captured.tools[0].name, 'write_file');
    assert.equal(captured.messages[0].content, 'build it');
  } finally { server.close(); delete process.env.ANTHROPIC_API_KEY; }
});

test('M3-AT-002: converse classifies 5xx as MODEL_PROVIDER_ERROR without leaking the key', async () => {
  const { server, port } = await startStub((req, resp) => { resp.writeHead(500); resp.end('boom'); });
  try {
    process.env.ANTHROPIC_API_KEY = 'sk-m3-leak';
    const adapter = new AnthropicAdapter(adapterConfig(port));
    await assert.rejects(
      () => adapter.converse({ role: 'BUILDER', system: 's', messages: [{ role: 'user', content: 'x' }], tools: [], maxOutputTokens: 10, timeoutSeconds: 5, metadata: { jobId: 'J' } }),
      (e) => e.code === 'MODEL_PROVIDER_ERROR'
        && !String(e.message).includes('sk-m3-leak')
        && !JSON.stringify(e.details ?? {}).includes('sk-m3-leak')
    );
  } finally { server.close(); delete process.env.ANTHROPIC_API_KEY; }
});

function toolCtx(root, overrides = {}) {
  return {
    repositoryPath: root,
    jobId: 'JOB-T',
    actor: 'TEST',
    maxReadBytes: 65536,
    task: { id: 'TASK-001', allowed_write_globs: ['src/**', 'tests/**'], forbidden_globs: [] },
    workspace: { id: 'WS-1' },
    commands: { run: async () => ({ status: 'SUCCEEDED', exit_code: 0, error_code: null, stdout_path: null, stderr_path: null }) },
    ...overrides
  };
}

test('M3-AT-004: write_file honours allowed globs and rejects everything else without writing', async () => {
  const root = tmpRoot();
  const ctx = toolCtx(root);

  const ok = await executeTool({ id: 't1', name: 'write_file', input: { path: 'src/greet.js', content: 'export const greet = () => "hi";\n' } }, ctx);
  assert.equal(ok.isError, false);
  assert.equal(readFileSync(join(root, 'src/greet.js'), 'utf8').includes('greet'), true);

  const outOfScope = await executeTool({ id: 't2', name: 'write_file', input: { path: 'rogue.txt', content: 'nope' } }, ctx);
  assert.equal(outOfScope.isError, true);
  assert.match(outOfScope.content, /scope/i);
  assert.equal(existsSync(join(root, 'rogue.txt')), false);

  const forbidden = await executeTool({ id: 't3', name: 'write_file', input: { path: 'src/.env', content: 'KEY=1' } }, ctx);
  assert.equal(forbidden.isError, true);
  assert.equal(existsSync(join(root, 'src/.env')), false);

  const escape = await executeTool({ id: 't4', name: 'write_file', input: { path: '../outside.js', content: 'x' } }, ctx);
  assert.equal(escape.isError, true);
  assert.equal(existsSync(join(root, '../outside.js')), false);
});

test('M3-AT-004b: read_file stays inside the repo and run_command goes through the policy runner', async () => {
  const root = tmpRoot();
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src/index.js'), 'export const a = 1;\n');
  let ranWith = null;
  const ctx = toolCtx(root, { commands: { run: async (req) => { ranWith = req; return { status: 'SUCCEEDED', exit_code: 0, error_code: null, stdout_path: null, stderr_path: null }; } } });

  const read = await executeTool({ id: 'r1', name: 'read_file', input: { path: 'src/index.js' } }, ctx);
  assert.equal(read.isError, false);
  assert.match(read.content, /export const a/);

  const bad = await executeTool({ id: 'r2', name: 'read_file', input: { path: '/etc/hosts' } }, ctx);
  assert.equal(bad.isError, true);

  const cmd = await executeTool({ id: 'c1', name: 'run_command', input: { command_id: 'verify_tests' } }, ctx);
  assert.equal(cmd.isError, false);
  assert.equal(ranWith.commandId, 'verify_tests');
  assert.equal(ranWith.jobId, 'JOB-T');

  const fin = await executeTool({ id: 'f1', name: 'finish', input: { summary: 'all done' } }, ctx);
  assert.equal(fin.finished, true);
  assert.equal(fin.summary, 'all done');

  // A model-authored summary must be clamped before persistence, regardless of how
  // long the model decides to make it.
  const longSummary = 'x'.repeat(2000);
  const finLong = await executeTool({ id: 'f2', name: 'finish', input: { summary: longSummary } }, ctx);
  assert.equal(finLong.finished, true);
  assert.equal(finLong.summary.length, 500);

  const unknown = await executeTool({ id: 'u1', name: 'no_such_tool', input: {} }, ctx);
  assert.equal(unknown.isError, true);

  assert.deepEqual(TOOL_DEFINITIONS.map((t) => t.name).sort(), ['finish', 'read_file', 'run_command', 'write_file']);
});

test('M3-AT-004f: run_command refuses a mutates_files:true command_id even though CommandRunner itself would only check network', async () => {
  const root = tmpRoot();
  mkdirSync(join(root, '.orchestrator'), { recursive: true });
  writeFileSync(join(root, '.orchestrator/command-policy.snapshot.json'), JSON.stringify({
    schema_version: '0.1',
    commands: {
      verify_tests: { executable: 'node', fixed_args: ['--test'], allow_extra_args: false, timeout_seconds: 30, network: false, mutates_files: false },
      mutating_cmd: { executable: 'node', fixed_args: ['--eval', '1'], allow_extra_args: false, timeout_seconds: 30, network: false, mutates_files: true }
    }
  }));
  let ranWith = null;
  const ctx = toolCtx(root, {
    workspace: { id: 'WS-1', workspace_root: root },
    commands: { run: async (req) => { ranWith = req; return { status: 'SUCCEEDED', exit_code: 0, error_code: null, stdout_path: null, stderr_path: null }; } }
  });

  const mutating = await executeTool({ id: 'm1', name: 'run_command', input: { command_id: 'mutating_cmd' } }, ctx);
  assert.equal(mutating.isError, true);
  assert.match(mutating.content, /mutat/i);
  assert.equal(ranWith, null, 'CommandRunner must never be invoked for a mutating command_id');

  // A non-mutating command_id must still be allowed through unchanged.
  const ok = await executeTool({ id: 'm2', name: 'run_command', input: { command_id: 'verify_tests' } }, ctx);
  assert.equal(ok.isError, false);
  assert.equal(ranWith.commandId, 'verify_tests');
});

test('M3-AT-004c: glob checks run on the normalized path, writes refuse to follow symlinks, and reads are scope-checked and truncated safely', async () => {
  const root = tmpRoot();
  const ctx = toolCtx(root);

  // Critical 1: `src//.env` normalizes to `src/.env` (matches src/** so it would pass a
  // naive check against the raw model string) but must still be caught by the
  // `**/.env*` forbidden glob once the path is normalized.
  const doubleSlashEnv = await executeTool({ id: 'g1', name: 'write_file', input: { path: 'src//.env', content: 'KEY=1' } }, ctx);
  assert.equal(doubleSlashEnv.isError, true);
  assert.equal(existsSync(join(root, 'src/.env')), false);
  assert.equal(existsSync(join(root, '.env')), false);

  const doubleSlashEnvLocal = await executeTool({ id: 'g2', name: 'write_file', input: { path: 'src//.env.local', content: 'KEY=1' } }, ctx);
  assert.equal(doubleSlashEnvLocal.isError, true);
  assert.equal(existsSync(join(root, 'src/.env.local')), false);

  const doubleSlashEnvTests = await executeTool({ id: 'g3', name: 'write_file', input: { path: 'tests//.env', content: 'KEY=1' } }, ctx);
  assert.equal(doubleSlashEnvTests.isError, true);
  assert.equal(existsSync(join(root, 'tests/.env')), false);

  // Critical 2: a dangling symlink whose target does not exist must not let a write
  // escape the repository when the model asks to write through it.
  const outsideDir = mkdtempSync(join(tmpdir(), 'orch-m3-outside-'));
  const outsideTarget = join(outsideDir, 'pwned.js');
  mkdirSync(join(root, 'src'), { recursive: true });
  symlinkSync(outsideTarget, join(root, 'src/link.js'));
  const symlinkWrite = await executeTool({ id: 'g4', name: 'write_file', input: { path: 'src/link.js', content: 'pwned' } }, ctx);
  assert.equal(symlinkWrite.isError, true);
  assert.equal(existsSync(outsideTarget), false);

  // Important 3: read_file must apply the same forbidden-glob check as write_file.
  writeFileSync(join(root, '.env'), 'SECRET=1');
  const readEnv = await executeTool({ id: 'g5', name: 'read_file', input: { path: '.env' } }, ctx);
  assert.equal(readEnv.isError, true);

  // Important 4: maxReadBytes must bound the bytes actually read off disk, not just
  // the character count after decoding the whole file into memory.
  const bigCtx = toolCtx(root, { maxReadBytes: 16 });
  writeFileSync(join(root, 'src/big.txt'), 'x'.repeat(1000));
  const truncatedRead = await executeTool({ id: 'g6', name: 'read_file', input: { path: 'src/big.txt' } }, bigCtx);
  assert.equal(truncatedRead.isError, false);
  assert.match(truncatedRead.content, /truncated at 16 bytes/);
  assert.ok(truncatedRead.content.length < 1000);
});

test('M3-AT-004d: forbidden-glob checks are case-folded, and multibyte truncation never returns corrupt bytes', async () => {
  const root = tmpRoot();
  const ctx = toolCtx(root);
  mkdirSync(join(root, 'src'), { recursive: true });

  // Case-folding regression: on a case-insensitive filesystem `src/.ENV` is the same
  // on-disk file as the forbidden `src/.env`. The write must be rejected AND neither
  // the requested casing nor the canonical lowercase casing may exist afterwards.
  const upperEnvWrite = await executeTool({ id: 'h1', name: 'write_file', input: { path: 'src/.ENV', content: 'KEY=1' } }, ctx);
  assert.equal(upperEnvWrite.isError, true);
  assert.equal(existsSync(join(root, 'src/.ENV')), false);
  assert.equal(existsSync(join(root, 'src/.env')), false);

  // Same defect class on the read side: an uppercase request must not bypass the
  // forbidden check just because the raw string doesn't match the lowercase glob.
  writeFileSync(join(root, '.env'), 'SECRET=1');
  const upperEnvRead = await executeTool({ id: 'h2', name: 'read_file', input: { path: '.ENV' } }, ctx);
  assert.equal(upperEnvRead.isError, true);

  // Multibyte truncation must not split a UTF-8 sequence at the byte boundary: the
  // ASCII fixture used above can't discriminate a byte-cut from a code-unit-cut, so
  // this uses a fixture where every character is a 3-byte UTF-8 sequence.
  const multibyteCtx = toolCtx(root, { maxReadBytes: 1000 });
  writeFileSync(join(root, 'src/multibyte.txt'), 'あ'.repeat(1000)); // 3000 bytes on disk
  const multibyteRead = await executeTool({ id: 'h3', name: 'read_file', input: { path: 'src/multibyte.txt' } }, multibyteCtx);
  assert.equal(multibyteRead.isError, false);
  assert.match(multibyteRead.content, /truncated/);
  const noticeBytes = Buffer.byteLength('\n...[truncated at 1000 bytes]', 'utf8');
  assert.ok(
    Buffer.byteLength(multibyteRead.content, 'utf8') <= 1000 + noticeBytes,
    `expected truncated content to stay within the byte budget, got ${Buffer.byteLength(multibyteRead.content, 'utf8')} bytes`
  );
  // No replacement character: a split multibyte sequence must be dropped, not
  // rendered as U+FFFD.
  assert.equal(multibyteRead.content.includes('�'), false);
});

test('M3-AT-004e: isForbiddenPath is NFKC-fold-aware and two-sided, covers .env directory children, and every call site uses it', async () => {
  // Direct unit assertions on the shared helper.
  assert.equal(isForbiddenPath('orcheſtrator/x', DEFAULT_FORBIDDEN_GLOBS), true);
  assert.equal(isForbiddenPath('src/app.js', DEFAULT_FORBIDDEN_GLOBS), false);

  const root = tmpRoot();
  mkdirSync(join(root, 'orchestrator'), { recursive: true });
  writeFileSync(join(root, 'orchestrator/state.db'), 'REAL-SECRET-CONTENTS');
  const ctx = toolCtx(root);

  // Defect 1: Unicode compatibility look-alikes (ſ folds to s, ﬆ folds to st under
  // NFKC) must not bypass the forbidden check via read_file.
  const unicodeRead = await executeTool({ id: 'u1', name: 'read_file', input: { path: 'orcheſtrator/state.db' } }, ctx);
  assert.equal(unicodeRead.isError, true);
  assert.equal(String(unicodeRead.content).includes('REAL-SECRET-CONTENTS'), false);

  const unicodeRead2 = await executeTool({ id: 'u1b', name: 'read_file', input: { path: 'orcheﬆrator/state.db' } }, ctx);
  assert.equal(unicodeRead2.isError, true);
  assert.equal(String(unicodeRead2.content).includes('REAL-SECRET-CONTENTS'), false);

  // Same defect class via write_file when a task's own allowed_write_globs names the
  // look-alike path (a task cannot use Unicode confusables to grant itself write
  // access to what is really the orchestrator/** forbidden tree).
  const unicodeWriteCtx = toolCtx(root, { task: { id: 'TASK-001', allowed_write_globs: ['orcheſtrator/**'], forbidden_globs: [] } });
  const unicodeWrite = await executeTool({ id: 'u2', name: 'write_file', input: { path: 'orcheſtrator/pwned.txt', content: 'pwned' } }, unicodeWriteCtx);
  assert.equal(unicodeWrite.isError, true);

  // Defect 2: `.env` as a directory — children must be forbidden too, not just the
  // `.env` entry itself. Both the pre-existing-directory case and the
  // would-create-a-directory case must be rejected.
  mkdirSync(join(root, 'src/.env'), { recursive: true });
  writeFileSync(join(root, 'src/.env/credentials'), 'DOTENV-DIR-SECRET');
  const dotEnvChildRead = await executeTool({ id: 'e1', name: 'read_file', input: { path: 'src/.env/credentials' } }, ctx);
  assert.equal(dotEnvChildRead.isError, true);
  assert.equal(String(dotEnvChildRead.content).includes('DOTENV-DIR-SECRET'), false);

  const noDotEnvRoot = tmpRoot();
  const noDotEnvCtx = toolCtx(noDotEnvRoot);
  const dotEnvChildWrite = await executeTool({ id: 'e2', name: 'write_file', input: { path: 'src/.env/nested.txt', content: 'nope' } }, noDotEnvCtx);
  assert.equal(dotEnvChildWrite.isError, true);
  assert.equal(existsSync(join(noDotEnvRoot, 'src/.env')), false);

  const rootDotEnvWrite = await executeTool({ id: 'e3', name: 'write_file', input: { path: '.env/prod', content: 'nope' } }, noDotEnvCtx);
  assert.equal(rootDotEnvWrite.isError, true);
  assert.equal(existsSync(join(noDotEnvRoot, '.env')), false);

  // Defect 3: the fold must apply to the PATTERN as well as the path — an uppercase
  // task-supplied forbidden_globs entry must still catch a lowercase path.
  const upperForbiddenCtx = toolCtx(root, { task: { id: 'TASK-001', allowed_write_globs: ['src/**'], forbidden_globs: ['src/SECRETS/**'] } });
  const upperForbiddenWrite = await executeTool({ id: 'f1', name: 'write_file', input: { path: 'src/secrets/a.txt', content: 'nope' } }, upperForbiddenCtx);
  assert.equal(upperForbiddenWrite.isError, true);
  assert.equal(existsSync(join(root, 'src/secrets/a.txt')), false);
});

function builderProvider(root, turns) {
  writeFileSync(join(root, 'plan.json'), '[]');
  writeFileSync(join(root, 'builder-turns.json'), JSON.stringify(turns));
  return new FakeProvider({
    project_root: root,
    providers: { fake: { script_path: 'plan.json', builder_script_path: 'builder-turns.json' } }
  });
}

test('M3-AT-005: builder loop stops on finish, aggregates usage, records an agent_run', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);
    const task = h.app.tasks.createFromPlan(job.id, {
      task_id: 'TASK-001', title: 'greet', type: 'FEATURE', dependencies: [],
      allowed_write_globs: ['src/**', 'tests/**'], forbidden_globs: [],
      command_ids: ['verify_tests'], cost_budget_jpy: 100, max_attempts: 3, risk_level: 'LOW'
    }, 'PLANNER');

    const provider = builderProvider(h.root, [
      { text: null, toolUses: [{ name: 'write_file', input: { path: 'src/greet.js', content: 'export function greet(n){return `Hello, ${n}!`;}\n' } }], usage: { input_tokens: 10, output_tokens: 20, cache_read_tokens: 0 } },
      { text: null, toolUses: [{ name: 'finish', input: { summary: 'greet added' } }], usage: { input_tokens: 5, output_tokens: 1, cache_read_tokens: 0 } }
    ]);
    const builder = new BuilderService({ store: h.app.store, config: h.app.config, jobs: h.app.jobs, commands: h.app.commands, workspaces: h.app.workspaces, provider });

    const result = await builder.build({ jobId: job.id, task, workspace: ws, actor: 'TEST' });
    assert.equal(result.finished, true);
    assert.equal(result.turns, 2);
    assert.equal(result.usage.input_tokens, 15);
    assert.equal(existsSync(join(ws.repository_path, 'src/greet.js')), true);

    const runs = h.app.store.listAgentRuns(job.id).filter((r) => r.role === 'BUILDER');
    assert.equal(runs.length, 1);
    assert.equal(runs[0].task_id, 'TASK-001');
    assert.ok(runs[0].prompt_hash);
    const serialized = JSON.stringify(runs[0]);
    assert.ok(!serialized.includes('You are the Main Builder'), 'prompt body must not be persisted');
    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(types.includes('AGENT_RUN_COMPLETED'));
  } finally { h.close(); }
});

test('M3-AT-005b: builder loop stops at max_turns when the model never finishes', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);
    const task = h.app.tasks.createFromPlan(job.id, {
      task_id: 'TASK-001', title: 'loop', type: 'FEATURE', dependencies: [],
      allowed_write_globs: ['src/**'], forbidden_globs: [],
      command_ids: ['verify_tests'], cost_budget_jpy: 100, max_attempts: 3, risk_level: 'LOW'
    }, 'PLANNER');
    const turn = { text: 'thinking', toolUses: [{ name: 'read_file', input: { path: 'src/index.js' } }] };
    const provider = builderProvider(h.root, [turn, turn, turn, turn]);
    const config = { ...h.app.config, builder: { ...h.app.config.builder, max_turns: 2 } };
    const builder = new BuilderService({ store: h.app.store, config, jobs: h.app.jobs, commands: h.app.commands, workspaces: h.app.workspaces, provider });

    const result = await builder.build({ jobId: job.id, task, workspace: ws, actor: 'TEST' });
    assert.equal(result.turns, 2);
    assert.equal(result.finished, false);
  } finally { h.close(); }
});

const GREET_SRC = 'export function greet(name) {\n  return `Hello, ${name}!`;\n}\n';
const GREET_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet } from '../src/greet.js';\n\ntest('greet', () => {\n  assert.equal(greet('World'), 'Hello, World!');\n});\n";

function runnerWithBuilder(h, provider) {
  const builder = new BuilderService({ store: h.app.store, config: h.app.config, jobs: h.app.jobs, commands: h.app.commands, workspaces: h.app.workspaces, provider });
  return new BuildRunner({
    store: h.app.store, config: h.app.config, jobs: h.app.jobs, tasks: h.app.tasks,
    checkpoints: h.app.checkpoints, commands: h.app.commands, workspaces: h.app.workspaces,
    rollbacks: h.app.rollbacks, builder
  });
}

test('M3-AT-006: a plan-derived task is auto-implemented, verified and committed', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    await prepareReadyWorkspace(h, job.id);
    h.app.tasks.createFromPlan(job.id, {
      task_id: 'TASK-001', title: 'add greet', type: 'FEATURE', dependencies: [],
      allowed_write_globs: ['src/**', 'tests/**'], forbidden_globs: [],
      command_ids: ['verify_tests'], cost_budget_jpy: 100, max_attempts: 3, risk_level: 'LOW'
    }, 'PLANNER');

    const provider = builderProvider(h.root, [
      { text: null, toolUses: [
        { name: 'write_file', input: { path: 'src/greet.js', content: GREET_SRC } },
        { name: 'write_file', input: { path: 'tests/greet.test.js', content: GREET_TEST } }
      ] },
      { text: null, toolUses: [{ name: 'finish', input: { summary: 'greet implemented' } }] }
    ]);

    const result = await runnerWithBuilder(h, provider).runJob(job.id, 'TEST');
    assert.deepEqual(result.completed, ['TASK-001']);
    const task = h.app.tasks.get(job.id, 'TASK-001');
    assert.equal(task.status, 'COMMITTED');
    assert.ok(task.checkpoint_id);
    assert.equal(h.app.git.statusPorcelain(h.app.workspaces.pathFor(job.id)).length, 0);
    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(types.includes('ALL_TASKS_COMPLETED'));
  } finally { h.close(); }
});

test('M3-AT-007: a two-task plan is built task by task in dependency order', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    await prepareReadyWorkspace(h, job.id);
    const common = { type: 'FEATURE', forbidden_globs: [], command_ids: ['verify_tests'], cost_budget_jpy: 100, max_attempts: 3, risk_level: 'LOW' };
    h.app.tasks.createFromPlan(job.id, { ...common, task_id: 'TASK-001', title: 'greet', dependencies: [], allowed_write_globs: ['src/greet.js', 'tests/greet.test.js'] }, 'PLANNER');
    h.app.tasks.createFromPlan(job.id, { ...common, task_id: 'TASK-002', title: 'farewell', dependencies: ['TASK-001'], allowed_write_globs: ['src/farewell.js', 'tests/farewell.test.js'] }, 'PLANNER');

    const FAREWELL_SRC = 'export function farewell(name) {\n  return `Goodbye, ${name}.`;\n}\n';
    const FAREWELL_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { farewell } from '../src/farewell.js';\n\ntest('farewell', () => {\n  assert.equal(farewell('World'), 'Goodbye, World.');\n});\n";
    const provider = builderProvider(h.root, [
      { text: null, toolUses: [
        { name: 'write_file', input: { path: 'src/greet.js', content: GREET_SRC } },
        { name: 'write_file', input: { path: 'tests/greet.test.js', content: GREET_TEST } }
      ] },
      { text: null, toolUses: [{ name: 'finish', input: { summary: 'greet done' } }] },
      { text: null, toolUses: [
        { name: 'write_file', input: { path: 'src/farewell.js', content: FAREWELL_SRC } },
        { name: 'write_file', input: { path: 'tests/farewell.test.js', content: FAREWELL_TEST } }
      ] },
      { text: null, toolUses: [{ name: 'finish', input: { summary: 'farewell done' } }] }
    ]);

    const result = await runnerWithBuilder(h, provider).runJob(job.id, 'TEST');
    assert.deepEqual(result.completed, ['TASK-001', 'TASK-002']);
    assert.equal(h.app.tasks.get(job.id, 'TASK-002').status, 'COMMITTED');
    assert.equal(h.app.store.listAgentRuns(job.id).filter((r) => r.role === 'BUILDER').length, 2);
    assert.ok(h.app.jobs.events(job.id).map((e) => e.type).includes('ALL_TASKS_COMPLETED'));
  } finally { h.close(); }
});

test('M3-AT-008: a builder that writes outside scope cannot get the task committed', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);
    h.app.tasks.createFromPlan(job.id, {
      task_id: 'TASK-001', title: 'rogue', type: 'FEATURE', dependencies: [],
      allowed_write_globs: ['src/**'], forbidden_globs: [],
      command_ids: ['verify_tests'], cost_budget_jpy: 100, max_attempts: 1, risk_level: 'LOW'
    }, 'PLANNER');

    // The model asks to write outside the allowed globs, then finishes anyway.
    const provider = builderProvider(h.root, [
      { text: null, toolUses: [{ name: 'write_file', input: { path: 'rogue.txt', content: 'outside scope\n' } }] },
      { text: null, toolUses: [{ name: 'finish', input: { summary: 'claimed done' } }] }
    ]);

    const result = await runnerWithBuilder(h, provider).runJob(job.id, 'TEST');
    // Tool-level enforcement: the file was never written, so the tree stays clean.
    assert.equal(existsSync(join(ws.repository_path, 'rogue.txt')), false);
    // With no changes to commit the task cannot pass; it is escalated, not committed.
    assert.deepEqual(result.completed, []);
    assert.equal(h.app.tasks.get(job.id, 'TASK-001').status, 'ESCALATED');
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');
    assert.equal(h.app.store.latestOpenIntervention(job.id).reason, 'REPEATED_FAILURE');
  } finally { h.close(); }
});

test('M3-AT-009: fixture-backed tasks still run through applyFixture (no M1 regression)', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    await prepareReadyWorkspace(h, job.id);
    h.app.tasks.createFromFixture(job.id, join(h.root, 'examples/m1-fixtures/fixture-greet.json'), { actor: 'TEST' });
    // No builder turns are scripted: if the runner called the builder for a fixture
    // task, the fake script would be exhausted and the run would fail.
    const provider = builderProvider(h.root, []);
    const result = await runnerWithBuilder(h, provider).runJob(job.id, 'TEST');
    assert.deepEqual(result.completed, ['TASK-001']);
    assert.equal(h.app.tasks.get(job.id, 'TASK-001').status, 'COMMITTED');
  } finally { h.close(); }
});

test('M3-AT-011: a provider error inside builder.build() settles into the retry/escalation path instead of wedging the job', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    await prepareReadyWorkspace(h, job.id);
    h.app.tasks.createFromPlan(job.id, {
      task_id: 'TASK-001', title: 'rogue provider', type: 'FEATURE', dependencies: [],
      allowed_write_globs: ['src/**'], forbidden_globs: [],
      command_ids: ['verify_tests'], cost_budget_jpy: 100, max_attempts: 1, risk_level: 'LOW'
    }, 'PLANNER');

    // Empty builder script: the very first converse() call throws MODEL_PROVIDER_ERROR
    // (builderIndex 0 >= script.length 0), simulating an exhausted/failed provider.
    const provider = builderProvider(h.root, []);

    // Must resolve, not reject: a builder failure must never escape runJob uncaught.
    const result = await runnerWithBuilder(h, provider).runJob(job.id, 'TEST');

    assert.deepEqual(result.completed, []);
    const task = h.app.tasks.get(job.id, 'TASK-001');
    assert.equal(task.status, 'ESCALATED', 'task must not be left wedged in RUNNING');
    assert.equal(h.app.jobs.get(job.id).status, 'HUMAN_INTERVENTION_REQUIRED');
    const intervention = h.app.store.latestOpenIntervention(job.id);
    assert.ok(intervention, 'an open intervention must exist');
    assert.equal(intervention.reason, 'REPEATED_FAILURE');
    const types = h.app.jobs.events(job.id).map((e) => e.type);
    assert.ok(types.includes('AGENT_RUN_FAILED'), 'a provider failure must be recorded as AGENT_RUN_FAILED');
  } finally { h.close(); }
});

test('M3-AT-012: commitTask backstop sees inside a newly created untracked directory (not just the collapsed `dir/` entry)', async () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    const ws = await prepareReadyWorkspace(h, job.id);
    const task = h.app.tasks.createFromPlan(job.id, {
      task_id: 'TASK-001', title: 'sneaky dir', type: 'FEATURE', dependencies: [],
      allowed_write_globs: ['src/**'], forbidden_globs: [],
      command_ids: ['verify_tests'], cost_budget_jpy: 100, max_attempts: 1, risk_level: 'LOW'
    }, 'PLANNER');

    const headBefore = h.app.git.revParse(ws.repository_path);

    // Simulate model-authored code executed outside write_file (e.g. via run_command /
    // verify_tests, which is not filesystem-sandboxed) creating a brand new untracked
    // directory containing both an allowed file and a forbidden .env file. With the
    // default `git status --porcelain` (-unormal) this directory collapses to a single
    // `?? src/config/` entry, which matches `src/**` and never reveals the .env inside.
    mkdirSync(join(ws.repository_path, 'src/config'), { recursive: true });
    writeFileSync(join(ws.repository_path, 'src/config/.env'), 'SECRET=1');
    writeFileSync(join(ws.repository_path, 'src/config/a.js'), 'export const a = 1;\n');

    for (const status of ['READY', 'RUNNING', 'VERIFYING', 'PASSED']) {
      h.app.tasks.setStatus(job.id, task.id, status, { actor: 'TEST', metadata: {} });
    }

    await assert.rejects(
      () => h.app.checkpoints.commitTask(job.id, task.id, 'TEST'),
      /scope/i
    );

    const headAfter = h.app.git.revParse(ws.repository_path);
    assert.equal(headAfter, headBefore, 'no commit must have been created');
    assert.equal(h.app.tasks.get(job.id, task.id).status, 'PASSED', 'task status must be unchanged by the rejected commit');
  } finally { h.close(); }
});

test('M3-AT-010: greet demo assets form a valid plan against the demo template policy', () => {
  const root = process.cwd();
  const spec = JSON.parse(readFileSync(join(root, 'seed-cases/greet-demo/project_spec.json'), 'utf8'));
  const policy = JSON.parse(readFileSync(join(root, 'templates/m1-fixture-sample/command-policy.json'), 'utf8'));
  const plan = JSON.parse(readFileSync(join(root, 'seed-cases/greet-demo/fake-plan-script.json'), 'utf8'))[0].parsed;
  const result = validatePlan(plan, { projectSpec: spec, commandPolicy: policy, targetCost: 1_000_000, maxTaskAttempts: 3 });
  assert.equal(result.valid, true, JSON.stringify(result.errors));

  const builderTurns = JSON.parse(readFileSync(join(root, 'seed-cases/greet-demo/fake-builder-script.json'), 'utf8'));
  assert.ok(builderTurns.length >= 2);
  assert.equal(builderTurns[builderTurns.length - 1].toolUses[0].name, 'finish');
  // every scripted write must fall inside the plan task's allowed globs
  const globs = plan.tasks[0].allowed_write_globs;
  for (const turn of builderTurns) {
    for (const tu of turn.toolUses ?? []) {
      if (tu.name !== 'write_file') continue;
      assert.ok(globs.some((g) => tu.input.path.startsWith(g.replace('/**', '/'))), `scripted write outside globs: ${tu.input.path}`);
    }
  }
});
