// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FakeProvider } from '../src/providers/fake-provider.js';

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
