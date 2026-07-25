// @ts-nocheck
import { join } from 'node:path';
import { mkdirSync, writeFileSync, cpSync } from 'node:fs';
import { computeTemplateHash } from '../src/workspace/template-validator.js';

export function writeTemplatePackage(root, templateId, { forbiddenFile = null, badHash = false } = {}) {
  const base = join(root, 'templates', templateId);
  mkdirSync(join(base, 'repository', 'src'), { recursive: true });
  mkdirSync(join(base, 'repository', 'tests'), { recursive: true });
  mkdirSync(join(base, 'repository', 'migrations'), { recursive: true });
  writeFileSync(join(base, 'repository/package.json'), JSON.stringify({ name: templateId, private: true, type: 'module', scripts: { verify: 'node --test tests/*.test.js' } }, null, 2));
  writeFileSync(join(base, 'repository/src/index.js'), 'export function add(a, b) {\n  return a + b;\n}\n');
  writeFileSync(join(base, 'repository/tests/index.test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/index.js';\n\ntest('add', () => {\n  assert.equal(add(1, 2), 3);\n});\n");
  writeFileSync(join(base, 'repository/migrations/001_initial.json'), JSON.stringify({ id: '001_initial', schema_version: 'm1-fake-db-v1', seed: {} }));
  writeFileSync(join(base, 'repository/.gitignore'), '.orchestrator-test-db/\n');
  if (forbiddenFile) writeFileSync(join(base, 'repository', forbiddenFile), 'SECRET');
  writeFileSync(join(base, 'network-allowlist.json'), '{"hosts":[]}');
  writeFileSync(join(base, 'approved-install-scripts.json'), '{"scripts":[]}');
  writeFileSync(join(base, 'command-policy.json'), JSON.stringify({
    schema_version: '0.1',
    commands: {
      node_version: { executable: 'node', fixed_args: ['--version'], allow_extra_args: false, timeout_seconds: 30, network: false, mutates_files: false },
      check_greet: { executable: 'node', fixed_args: ['--check', 'src/greet.js'], allow_extra_args: false, timeout_seconds: 30, network: false, mutates_files: false },
      verify_tests: { executable: 'node', fixed_args: ['--test', 'tests/*.test.js'], allow_extra_args: false, timeout_seconds: 120, network: false, mutates_files: false },
      hang: { executable: 'node', fixed_args: ['--eval', 'setInterval(() => {}, 1000)'], allow_extra_args: false, timeout_seconds: 1, network: false, mutates_files: false },
      dump_env: { executable: 'node', fixed_args: ['--eval', 'console.log(JSON.stringify(Object.keys(process.env).sort()))'], allow_extra_args: false, timeout_seconds: 30, network: false, mutates_files: false },
      net_cmd: { executable: 'node', fixed_args: ['--version'], allow_extra_args: false, timeout_seconds: 30, network: true, mutates_files: false },
      bad_exec: { executable: 'definitely-not-allowed-xyz', fixed_args: [], allow_extra_args: false, timeout_seconds: 30, network: false, mutates_files: false }
    }
  }, null, 2));
  const hash = badHash ? 'deadbeef' : computeTemplateHash(join(base, 'repository'), '1.0.0');
  writeFileSync(join(base, 'template-manifest.json'), JSON.stringify({
    schema_version: '0.1', template_id: templateId, template_version: '1.0.0',
    display_name: templateId, repository_root: 'repository', default_branch: 'main',
    required_files: ['package.json', 'src/index.js'],
    forbidden_patterns: ['.env', '.env.*', '**/.env', '**/.env.*', 'node_modules/**', '.git/**', '*.pem', '*.key'],
    baseline_commands: ['verify_tests'], rollback_smoke_commands: ['verify_tests'],
    database_adapter: 'filesystem-test-db', content_sha256: hash
  }, null, 2));
  return base;
}

export async function prepareReadyWorkspace(h, jobId, actor = 'TEST') {
  h.app.jobs.transition(jobId, 'INPUT_VALIDATING', { actor });
  h.app.jobs.transition(jobId, 'WORKSPACE_PREPARING', { actor });
  const ws = await h.app.workspaces.prepare(jobId, actor);
  h.app.jobs.transition(jobId, 'READY', { actor, reason: 'fixture flow (M1 stand-in for planning)' });
  return ws;
}

// Copy the repo seed template + seed spec into the test root so the registry can
// load 'inquiry-organizer' and the Build Request's source_spec_path resolves.
// Must run BEFORE jobs.create() because validateBuildRequest checks that
// source_spec_path exists. Returns the project-root-relative spec path.
export function copySeedPlanningInputs(h) {
  cpSync(
    join(process.cwd(), 'templates/inquiry-organizer'),
    join(h.root, 'templates/inquiry-organizer'),
    { recursive: true }
  );
  mkdirSync(join(h.root, 'examples'), { recursive: true });
  cpSync(
    join(process.cwd(), 'seed-cases/inquiry-organizer/project_spec.json'),
    join(h.root, 'examples/inquiry-organizer-spec.json')
  );
  return 'examples/inquiry-organizer-spec.json';
}

// Drive an already-created seed job through workspace preparation, leaving it at
// PLANNING (does NOT transition to READY — that is PlanningService's job).
export async function prepareSeedPlanningWorkspace(h, jobId, actor = 'TEST') {
  h.app.jobs.transition(jobId, 'INPUT_VALIDATING', { actor });
  h.app.jobs.transition(jobId, 'WORKSPACE_PREPARING', { actor });
  return h.app.workspaces.prepare(jobId, actor);
}
