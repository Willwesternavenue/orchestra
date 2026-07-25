// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { harness } from './m1.test.js';
import { OrchestratorStore } from '../src/storage/orchestrator-store.js';
import { computeCostJpy } from '../src/providers/cost.js';
import { FakeProvider } from '../src/providers/fake-provider.js';

function mkdtempTmp() { return mkdtempSync(join(tmpdir(), 'orch-m2-')); }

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
