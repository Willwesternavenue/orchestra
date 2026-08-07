// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { harness } from './m1.test.js';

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
