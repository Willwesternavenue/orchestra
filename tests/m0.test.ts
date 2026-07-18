// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApplication } from '../src/app.js';

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'orchestrator-m0-'));
  mkdirSync(join(root, 'config'), { recursive: true });
  mkdirSync(join(root, 'templates', 'test-template'), { recursive: true });
  mkdirSync(join(root, 'examples'), { recursive: true });

  writeFileSync(join(root, 'config/default.json'), JSON.stringify({
    schema_version: '0.1',
    storage: { home_dir: '.data', database_filename: 'test.sqlite' },
    runtime: {
      max_concurrent_jobs: 1,
      max_concurrent_writers: 1,
      max_parallel_readers: 2,
      max_task_attempts: 3
    },
    currency: {
      billing_currency: 'JPY',
      provider_currency: 'USD',
      usd_jpy_rate: 160,
      rate_source: 'test-config'
    }
  }, null, 2));
  writeFileSync(join(root, 'templates/test-template/network-allowlist.json'), JSON.stringify({ hosts: [] }));
  writeFileSync(join(root, 'examples/project_spec.json'), JSON.stringify({
    schema_version: '0.1',
    project: { id: 'PRJ-TEST' },
    acceptance_tests: [],
    out_of_scope: []
  }));

  const app = createApplication({ cwd: root, homeDir: '.data' });
  return {
    root,
    app,
    request(overrides = {}) {
      return {
        schema_version: '0.1',
        project_id: 'PRJ-TEST',
        project_name: 'test-project',
        source_spec_path: 'examples/project_spec.json',
        docs_root: 'docs',
        template_id: 'test-template',
        delivery_mode: 'ZIP_ONLY',
        sale_price_jpy: 100000,
        cost_policy: {
          target_jpy: 7000,
          warning_jpy: 10000,
          hard_limit_jpy: 15000,
          integration_repair_reserve_jpy: 2000
        },
        currency_policy: {
          billing_currency: 'JPY',
          provider_currency: 'USD',
          usd_jpy_rate: 155,
          rate_source: 'job-test'
        },
        runtime_policy: {
          max_wall_clock_minutes: 360,
          max_task_attempts: 3,
          max_concurrent_writers: 1
        },
        network_policy: {
          mode: 'TEMPLATE_ALLOWLIST',
          allowlist_path: 'templates/test-template/network-allowlist.json',
          deny_unlisted: true
        },
        requested_gates: ['BUILD', 'FUNCTIONAL'],
        ...overrides
      };
    },
    close() {
      app.close();
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('ORCH-AT-001: valid Build Request creates a job and JOB_CREATED event', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    assert.match(job.id, /^JOB-/);
    assert.equal(job.status, 'JOB_CREATED');
    assert.equal(job.fx_rate_to_jpy, 155);
    const events = h.app.jobs.events(job.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'JOB_CREATED');
  } finally { h.close(); }
});

test('ORCH-AT-002: invalid Build Request is rejected before job persistence', () => {
  const h = harness();
  try {
    assert.throws(
      () => h.app.jobs.create(h.request({
        cost_policy: { target_jpy: 10000, warning_jpy: 10000, hard_limit_jpy: 9000 },
        runtime_policy: { max_concurrent_writers: 2 }
      })),
      /Build Request validation failed/
    );
    assert.equal(h.app.store.countJobs(), 0);
  } finally { h.close(); }
});

test('duplicate requested Job ID is rejected', () => {
  const h = harness();
  try {
    const request = h.request({ job_id: 'JOB-TEST-DUPLICATE' });
    h.app.jobs.create(request);
    assert.throws(() => h.app.jobs.create(request), /already exists/);
  } finally { h.close(); }
});

test('valid state transitions are persisted with transactional events', () => {
  const h = harness();
  try {
    let job = h.app.jobs.create(h.request());
    job = h.app.jobs.transition(job.id, 'INPUT_VALIDATING');
    job = h.app.jobs.transition(job.id, 'WORKSPACE_PREPARING');
    job = h.app.jobs.transition(job.id, 'PLANNING');
    job = h.app.jobs.transition(job.id, 'READY');
    assert.equal(job.status, 'READY');
    assert.ok(job.started_at);
    const events = h.app.jobs.events(job.id);
    assert.deepEqual(events.map((event) => event.type), [
      'JOB_CREATED',
      'INPUT_VALIDATION_STARTED',
      'WORKSPACE_PREPARATION_STARTED',
      'PLANNING_STARTED',
      'JOB_READY'
    ]);
  } finally { h.close(); }
});

test('invalid state transition is rejected without changing job or event log', () => {
  const h = harness();
  try {
    const job = h.app.jobs.create(h.request());
    assert.throws(() => h.app.jobs.transition(job.id, 'COMPLETED'), /Invalid job transition/);
    assert.equal(h.app.jobs.get(job.id).status, 'JOB_CREATED');
    assert.equal(h.app.jobs.events(job.id).length, 1);
  } finally { h.close(); }
});

test('pause and resume restore the prior state', () => {
  const h = harness();
  try {
    let job = h.app.jobs.create(h.request());
    job = h.app.jobs.transition(job.id, 'INPUT_VALIDATING');
    job = h.app.jobs.transition(job.id, 'WORKSPACE_PREPARING');
    job = h.app.jobs.pause(job.id, 'operator pause');
    assert.equal(job.status, 'PAUSED');
    assert.equal(job.previous_status, 'WORKSPACE_PREPARING');
    job = h.app.jobs.resume(job.id, 'resume');
    assert.equal(job.status, 'WORKSPACE_PREPARING');
    assert.equal(job.previous_status, null);
    const types = h.app.jobs.events(job.id).map((event) => event.type);
    assert.ok(types.includes('JOB_PAUSED'));
    assert.ok(types.includes('JOB_RESUMED'));
  } finally { h.close(); }
});

test('clock-stop and resume restore the prior state', () => {
  const h = harness();
  try {
    let job = h.app.jobs.create(h.request());
    job = h.app.jobs.transition(job.id, 'INPUT_VALIDATING');
    job = h.app.jobs.clockStop(job.id, 'provider outage');
    assert.equal(job.status, 'CLOCK_STOPPED');
    job = h.app.jobs.resume(job.id, 'provider recovered');
    assert.equal(job.status, 'INPUT_VALIDATING');
  } finally { h.close(); }
});

test('cancel is terminal and further transitions are rejected', () => {
  const h = harness();
  try {
    let job = h.app.jobs.create(h.request());
    job = h.app.jobs.cancel(job.id, 'cancelled by operator');
    assert.equal(job.status, 'CANCELLED');
    assert.throws(() => h.app.jobs.transition(job.id, 'INPUT_VALIDATING'), /Invalid job transition/);
  } finally { h.close(); }
});

test('job data and events survive database reopen', () => {
  const h = harness();
  const job = h.app.jobs.create(h.request({ job_id: 'JOB-PERSISTENCE-TEST' }));
  h.app.jobs.transition(job.id, 'INPUT_VALIDATING');
  const root = h.root;
  h.app.close();
  const reopened = createApplication({ cwd: root, homeDir: '.data' });
  try {
    assert.equal(reopened.jobs.get(job.id).status, 'INPUT_VALIDATING');
    assert.equal(reopened.jobs.events(job.id).length, 2);
  } finally {
    reopened.close();
    rmSync(root, { recursive: true, force: true });
  }
});
