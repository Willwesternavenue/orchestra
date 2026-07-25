// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { harness } from './m1.test.js';
import { OrchestratorStore } from '../src/storage/orchestrator-store.js';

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
