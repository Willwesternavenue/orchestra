# M1: Workspace・Git・自律Runner・管理画面 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** テンプレート展開・Git checkpoint・rollback・自律Runner・管理画面を実装し、「サンプルRepoで Task Commit と Rollback 成功」(仕様§28 M1)を無人デモで実証する。

**Architecture:** M0 の Control Plane(JobService/Store/SQLite)の上に Execution Plane(WorkspaceManager → CommandRunner → CheckpointService → BuildRunner)を薄い独立モジュールとして積む。すべて class ベース + 同一トランザクションでのイベント記録という M0 パターンを踏襲。git はシステム git を `spawnSync` で呼ぶ。

**Tech Stack:** TypeScript(`// @ts-nocheck` パターン)、Node.js 22.5+ 組込みのみ(`node:sqlite`, `node:http`, `node:child_process`)、system git。**外部 npm 依存ゼロを維持。**

**Spec:** `docs/superpowers/specs/2026-07-18-m1-workspace-git-design.md`

## Global Constraints

- Node.js `>=22.5.0`、TypeScript `tsc` ビルド、ESM(import は `.js` 拡張子)
- 外部 npm runtime dependency **ゼロ**(M0 からの継承)
- 全ソースファイル先頭に `// @ts-nocheck`(既存パターン)
- CLI 出力は JSON(`output()` / `fail()` ヘルパー使用)
- `max_concurrent_writers = 1` / `max_concurrent_jobs = 1` を維持
- DB 書込み+イベント記録は同一 `BEGIN IMMEDIATE` トランザクション(`store.database.transaction`)
- git 呼出しは必ず GitRunner 経由(バイナリ自動解決: `ORCH_GIT_PATH` env → config → `git` → `/opt/homebrew/bin/git` → `/usr/local/bin/git`。この Mac は `/usr/bin/git` が Xcode ライセンス未同意でブロックされているため自動プローブが必須)
- HTTP サーバーは `127.0.0.1` バインドのみ
- テストは `node:test` + 一時ディレクトリ harness(`tests/m0.test.ts` パターン)
- コミットは各タスク末尾で実行。メッセージ末尾に `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`
- **設計書からの意図的変更1点**: 設計書§5 は `tasks.id TEXT PRIMARY KEY` / `checkpoints.checkpoint_id TEXT PRIMARY KEY` だが、Job ごとに `TASK-001` / `CP-0001` の読みやすい連番を使うため **複合主キー `(job_id, id)` / `(job_id, checkpoint_id)`** に変更する(単独 PK だと Job 間で連番が衝突するため。設計書のバグ修正)

---

### Task 1: Migration v2 + Store CRUD(tasks / checkpoints / human_interventions)

**Files:**
- Modify: `src/db/database.ts`(MIGRATIONS 配列に version 2 を追加)
- Modify: `src/storage/orchestrator-store.ts`(CRUD メソッド追加)
- Test: `tests/m1.test.ts`(新規作成)

**Interfaces:**
- Consumes: 既存 `OrchestratorDatabase.transaction()`, `store.insertEvent()`
- Produces(後続タスクが依存する Store API):
  - `insertTask(task, event)` / `getTask(jobId, taskId)` / `listTasks(jobId)` / `updateTask(update, event?)` / `nextTaskSeq(jobId): number`
  - `insertCheckpoint(cp, event)` / `getCheckpoint(jobId, checkpointId)` / `listCheckpoints(jobId)` / `latestCheckpoint(jobId)` / `nextCheckpointSeq(jobId): number`
  - `updateJobGitInfo(update, event?)`
  - `insertIntervention(row, event)` / `latestOpenIntervention(jobId)` / `resolveIntervention(update, event)` / `listInterventions(jobId)`
  - task row の JSON カラムは map 時に配列へパースされる: `dependencies`, `allowed_write_globs`, `forbidden_globs`, `completion_commands`

- [ ] **Step 1: 失敗するテストを書く**

`tests/m1.test.ts` を新規作成。harness は `tests/m0.test.ts` と同じ構造だが、M1 用テンプレートを含む:

```ts
// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApplication } from '../src/app.js';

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
    completion_commands: ['node --check src/greet.js', 'node --test tests/']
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
    completion_commands: ['node --test tests/']
  }, null, 2));
  writeFileSync(join(root, 'examples/m1-fixtures/fixture-broken.json'), JSON.stringify({
    fixture_version: '0.1',
    title: 'Broken change (intentional)',
    files: [
      { path: 'tests/broken.test.js', content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('intentionally broken', () => {\n  assert.equal(1, 2);\n});\n" }
    ],
    allowed_write_globs: ['src/**', 'tests/**'],
    forbidden_globs: [],
    completion_commands: ['node --test tests/']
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
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `npm test`
Expected: FAIL — `h.app.store.nextTaskSeq is not a function`

- [ ] **Step 3: Migration v2 を実装**

`src/db/database.ts` の `MIGRATIONS` 配列(version 1 の後)に追加:

```ts
  {
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS tasks (
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        dependencies_json TEXT NOT NULL,
        allowed_write_globs_json TEXT NOT NULL,
        forbidden_globs_json TEXT NOT NULL,
        completion_commands_json TEXT NOT NULL,
        fixture_path TEXT,
        max_attempts INTEGER NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        cost_budget REAL,
        actual_cost REAL NOT NULL DEFAULT 0,
        checkpoint_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (job_id, id)
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_job_status ON tasks(job_id, status);

      CREATE TABLE IF NOT EXISTS checkpoints (
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        checkpoint_id TEXT NOT NULL,
        task_id TEXT,
        commit_sha TEXT NOT NULL,
        gate_status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (job_id, checkpoint_id)
      );

      CREATE TABLE IF NOT EXISTS human_interventions (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        task_id TEXT,
        reason TEXT NOT NULL,
        resolution TEXT,
        checkpoint_id TEXT,
        direct_code_edit INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        operator TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_interventions_job ON human_interventions(job_id, created_at);
    `
  }
```

- [ ] **Step 4: Store メソッドを実装**

`src/storage/orchestrator-store.ts` に mapper と CRUD を追加(class 内、`insertEvent` の後):

```ts
function mapTask(row: any): any {
  if (!row) return null;
  return {
    job_id: row.job_id,
    id: row.id,
    type: row.type,
    title: row.title,
    status: row.status,
    dependencies: parseJson(row.dependencies_json),
    allowed_write_globs: parseJson(row.allowed_write_globs_json),
    forbidden_globs: parseJson(row.forbidden_globs_json),
    completion_commands: parseJson(row.completion_commands_json),
    fixture_path: row.fixture_path,
    max_attempts: row.max_attempts,
    attempt_count: row.attempt_count,
    cost_budget: row.cost_budget,
    actual_cost: row.actual_cost,
    checkpoint_id: row.checkpoint_id,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function mapCheckpoint(row: any): any {
  if (!row) return null;
  return {
    job_id: row.job_id,
    checkpoint_id: row.checkpoint_id,
    task_id: row.task_id,
    commit_sha: row.commit_sha,
    gate_status: row.gate_status,
    created_at: row.created_at
  };
}

function mapIntervention(row: any): any {
  if (!row) return null;
  return {
    id: row.id,
    job_id: row.job_id,
    task_id: row.task_id,
    reason: row.reason,
    resolution: row.resolution,
    checkpoint_id: row.checkpoint_id,
    direct_code_edit: row.direct_code_edit,
    note: row.note,
    operator: row.operator,
    created_at: row.created_at,
    resolved_at: row.resolved_at
  };
}
```

class メソッド:

```ts
  insertTask(task: any, event: any): any {
    return this.database.transaction(() => {
      this.db.prepare(`
        INSERT INTO tasks(
          job_id, id, type, title, status, dependencies_json,
          allowed_write_globs_json, forbidden_globs_json, completion_commands_json,
          fixture_path, max_attempts, attempt_count, cost_budget, actual_cost,
          checkpoint_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        task.job_id, task.id, task.type, task.title, task.status,
        JSON.stringify(task.dependencies), JSON.stringify(task.allowed_write_globs),
        JSON.stringify(task.forbidden_globs), JSON.stringify(task.completion_commands),
        task.fixture_path, task.max_attempts, task.attempt_count,
        task.cost_budget, task.actual_cost, task.checkpoint_id,
        task.created_at, task.updated_at
      );
      this.insertEvent(event);
      return this.getTask(task.job_id, task.id);
    });
  }

  getTask(jobId: string, taskId: string): any {
    return mapTask(this.db.prepare('SELECT * FROM tasks WHERE job_id = ? AND id = ?').get(jobId, taskId));
  }

  listTasks(jobId: string): any[] {
    return this.db.prepare('SELECT * FROM tasks WHERE job_id = ? ORDER BY id ASC').all(jobId).map(mapTask);
  }

  nextTaskSeq(jobId: string): number {
    return Number(this.db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE job_id = ?').get(jobId).count) + 1;
  }

  updateTask(update: any, event?: any): any {
    return this.database.transaction(() => {
      const result = this.db.prepare(`
        UPDATE tasks SET status = ?, attempt_count = ?, checkpoint_id = ?, updated_at = ?
        WHERE job_id = ? AND id = ?
      `).run(update.status, update.attempt_count, update.checkpoint_id, update.updated_at, update.job_id, update.id);
      if (Number(result.changes) !== 1) throw new Error(`Task not found: ${update.job_id}/${update.id}`);
      if (event) this.insertEvent(event);
      return this.getTask(update.job_id, update.id);
    });
  }

  insertCheckpoint(cp: any, event: any): any {
    return this.database.transaction(() => {
      this.db.prepare(`
        INSERT INTO checkpoints(job_id, checkpoint_id, task_id, commit_sha, gate_status, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(cp.job_id, cp.checkpoint_id, cp.task_id, cp.commit_sha, cp.gate_status, cp.created_at);
      this.insertEvent(event);
      return this.getCheckpoint(cp.job_id, cp.checkpoint_id);
    });
  }

  getCheckpoint(jobId: string, checkpointId: string): any {
    return mapCheckpoint(this.db.prepare('SELECT * FROM checkpoints WHERE job_id = ? AND checkpoint_id = ?').get(jobId, checkpointId));
  }

  listCheckpoints(jobId: string): any[] {
    return this.db.prepare('SELECT * FROM checkpoints WHERE job_id = ? ORDER BY checkpoint_id ASC').all(jobId).map(mapCheckpoint);
  }

  latestCheckpoint(jobId: string): any {
    return mapCheckpoint(this.db.prepare('SELECT * FROM checkpoints WHERE job_id = ? ORDER BY checkpoint_id DESC LIMIT 1').get(jobId));
  }

  nextCheckpointSeq(jobId: string): number {
    return Number(this.db.prepare('SELECT COUNT(*) AS count FROM checkpoints WHERE job_id = ?').get(jobId).count) + 1;
  }

  updateJobGitInfo(update: any, event?: any): any {
    return this.database.transaction(() => {
      const result = this.db.prepare(`
        UPDATE jobs SET branch_name = ?, current_commit = ?, updated_at = ? WHERE id = ?
      `).run(update.branch_name, update.current_commit, update.updated_at, update.id);
      if (Number(result.changes) !== 1) throw new Error(`Job not found: ${update.id}`);
      if (event) this.insertEvent(event);
      return this.getJob(update.id);
    });
  }

  insertIntervention(row: any, event: any): any {
    return this.database.transaction(() => {
      this.db.prepare(`
        INSERT INTO human_interventions(
          id, job_id, task_id, reason, resolution, checkpoint_id,
          direct_code_edit, note, operator, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        row.id, row.job_id, row.task_id, row.reason, row.resolution, row.checkpoint_id,
        row.direct_code_edit, row.note, row.operator, row.created_at, row.resolved_at
      );
      this.insertEvent(event);
      return mapIntervention(this.db.prepare('SELECT * FROM human_interventions WHERE id = ?').get(row.id));
    });
  }

  latestOpenIntervention(jobId: string): any {
    return mapIntervention(this.db.prepare(`
      SELECT * FROM human_interventions WHERE job_id = ? AND resolution IS NULL
      ORDER BY created_at DESC LIMIT 1
    `).get(jobId));
  }

  resolveIntervention(update: any, event: any): any {
    return this.database.transaction(() => {
      const result = this.db.prepare(`
        UPDATE human_interventions SET resolution = ?, note = ?, operator = ?, resolved_at = ?
        WHERE id = ?
      `).run(update.resolution, update.note, update.operator, update.resolved_at, update.id);
      if (Number(result.changes) !== 1) throw new Error(`Intervention not found: ${update.id}`);
      this.insertEvent(event);
      return mapIntervention(this.db.prepare('SELECT * FROM human_interventions WHERE id = ?').get(update.id));
    });
  }

  listInterventions(jobId: string): any[] {
    return this.db.prepare('SELECT * FROM human_interventions WHERE job_id = ? ORDER BY created_at ASC').all(jobId).map(mapIntervention);
  }
```

- [ ] **Step 5: テストが通ることを確認**

Run: `npm test`
Expected: PASS(M0 の9件 + M1 store テスト1件)

- [ ] **Step 6: Commit**

```bash
git add src/db/database.ts src/storage/orchestrator-store.ts tests/m1.test.ts
git commit -m "feat(m1): add migration v2 and store CRUD for tasks, checkpoints, interventions"
```

---

### Task 2: Task 状態機械(domain)

**Files:**
- Create: `src/domain/task.ts`
- Modify: `src/events/event-types.ts`
- Test: `tests/m1.test.ts`(追記)

**Interfaces:**
- Produces:
  - `TASK_STATUSES`, `isTaskStatus(v): boolean`, `assertTaskTransition(from, to): void`, `canTaskTransition(from, to): boolean`
  - `TASK_STATUS_EVENT_TYPES: Record<string,string>`(event-types.ts)

- [ ] **Step 1: 失敗するテストを書く**

`tests/m1.test.ts` に追記:

```ts
import { assertTaskTransition, canTaskTransition, TASK_STATUSES } from '../src/domain/task.js';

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
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `npm test`
Expected: FAIL — モジュールが存在しない

- [ ] **Step 3: 実装**

`src/domain/task.ts`:

```ts
// @ts-nocheck

export const TASK_STATUSES = [
  'PENDING', 'BLOCKED', 'READY', 'RUNNING', 'VERIFYING',
  'PASSED', 'FAILED', 'COMMITTED', 'ESCALATED'
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

const TASK_TRANSITIONS: Record<string, string[]> = {
  PENDING: ['READY', 'BLOCKED'],
  BLOCKED: ['READY'],
  READY: ['RUNNING'],
  RUNNING: ['VERIFYING', 'FAILED'],
  VERIFYING: ['PASSED', 'FAILED'],
  PASSED: ['COMMITTED'],
  FAILED: ['READY', 'ESCALATED'],
  COMMITTED: [],
  ESCALATED: ['READY']
};

export function isTaskStatus(value: string): boolean {
  return TASK_STATUSES.includes(value);
}

export function canTaskTransition(from: string, to: string): boolean {
  return (TASK_TRANSITIONS[from] ?? []).includes(to);
}

export function assertTaskTransition(from: string, to: string): void {
  if (!canTaskTransition(from, to)) {
    throw new Error(`Invalid task transition: ${from} -> ${to}`);
  }
}
```

`src/events/event-types.ts` に追記:

```ts
export const TASK_STATUS_EVENT_TYPES: Record<string, string> = {
  BLOCKED: 'TASK_BLOCKED',
  READY: 'TASK_READY',
  RUNNING: 'TASK_STARTED',
  VERIFYING: 'TASK_VERIFICATION_STARTED',
  PASSED: 'TASK_PASSED',
  FAILED: 'TASK_FAILED',
  COMMITTED: 'TASK_COMMITTED',
  ESCALATED: 'TASK_ESCALATED'
};
```

- [ ] **Step 4: テストが通ることを確認**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/domain/task.ts src/events/event-types.ts tests/m1.test.ts
git commit -m "feat(m1): add task state machine and task event types"
```

---

### Task 3: 最小 glob マッチャ

**Files:**
- Create: `src/domain/glob.ts`
- Test: `tests/m1.test.ts`(追記)

**Interfaces:**
- Produces: `matchesGlob(path, pattern): boolean`, `matchesAny(path, patterns): boolean`
- サポート: `**`(セグメント跨ぎ)と `*`(セグメント内)。それ以外のワイルドカードは非対応(YAGNI)

- [ ] **Step 1: 失敗するテストを書く**

```ts
import { matchesAny, matchesGlob } from '../src/domain/glob.js';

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
});
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `npm test`
Expected: FAIL — モジュールが存在しない

- [ ] **Step 3: 実装**

`src/domain/glob.ts`:

```ts
// @ts-nocheck

const REGEX_SPECIALS = /[.+^${}()|[\]\\]/g;

export function globToRegExp(pattern: string): RegExp {
  const parts = pattern.split('/');
  let source = '';
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const last = i === parts.length - 1;
    if (part === '**') {
      source += last ? '.*' : '(?:[^/]+/)*';
      continue;
    }
    source += part.replace(REGEX_SPECIALS, '\\$&').replace(/\*/g, '[^/]*');
    if (!last) source += '/';
  }
  return new RegExp(`^${source}$`);
}

export function matchesGlob(path: string, pattern: string): boolean {
  return globToRegExp(pattern).test(path);
}

export function matchesAny(path: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchesGlob(path, pattern));
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/domain/glob.ts tests/m1.test.ts
git commit -m "feat(m1): add minimal glob matcher for write-scope validation"
```

---

### Task 4: GitRunner(バイナリ自動解決付き)

**Files:**
- Create: `src/git/git-runner.ts`
- Modify: `config/default.json`(`"git": { "binary": "git" }` を追加)
- Test: `tests/m1.test.ts`(追記)

**Interfaces:**
- Produces:
  - `resolveGitBinary(config?): string` — 候補 `[process.env.ORCH_GIT_PATH, config?.git?.binary, 'git', '/opt/homebrew/bin/git', '/usr/local/bin/git']` を `--version` でプローブし最初に成功したものを返す。全滅なら明確なエラー
  - `class GitRunner { constructor(config = {}) }` メソッド:
    - `run(cwd, args: string[], opts?: { allowFailure?: boolean }): { stdout, stderr, code }` — 非0終了で throw(allowFailure 時は返す)
    - `version(): string` / `init(cwd)` / `addAll(cwd)` / `add(cwd, paths: string[])` / `commit(cwd, message)` / `revParse(cwd, ref = 'HEAD'): string` / `statusPorcelain(cwd): string[]`(行配列)/ `diffHead(cwd): string` / `resetHard(cwd, sha)` / `clean(cwd)`(`clean -fd`)/ `tag(cwd, name)` / `checkoutNewBranch(cwd, name)` / `logOneline(cwd): string`
  - git 設定注入: `commit` は `-c user.name=orchestrator -c user.email=orchestrator@local` を必ず付ける(グローバル git 設定に依存しない)

- [ ] **Step 1: 失敗するテストを書く**

```ts
import { GitRunner, resolveGitBinary } from '../src/git/git-runner.js';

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
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `npm test`
Expected: FAIL — モジュールが存在しない

- [ ] **Step 3: 実装**

`src/git/git-runner.ts`:

```ts
// @ts-nocheck
import { spawnSync } from 'node:child_process';

const CANDIDATE_BINARIES = ['git', '/opt/homebrew/bin/git', '/usr/local/bin/git'];
let cachedBinary: string | null = null;

function probe(binary: string): boolean {
  try {
    const result = spawnSync(binary, ['--version'], { encoding: 'utf8' });
    return result.status === 0;
  } catch {
    return false;
  }
}

export function resolveGitBinary(config: any = {}): string {
  if (cachedBinary) return cachedBinary;
  const candidates = [process.env.ORCH_GIT_PATH, config?.git?.binary, ...CANDIDATE_BINARIES]
    .filter((value, index, list) => value && list.indexOf(value) === index);
  for (const candidate of candidates) {
    if (probe(candidate)) {
      cachedBinary = candidate;
      return candidate;
    }
  }
  throw new Error(
    `No working git binary found (tried: ${candidates.join(', ')}). ` +
    'Install git, agree to the Xcode license (sudo xcodebuild -license), or set ORCH_GIT_PATH.'
  );
}

export class GitRunner {
  binary: string;

  constructor(config: any = {}) {
    this.binary = resolveGitBinary(config);
  }

  run(cwd: string, args: string[], opts: any = {}): any {
    const result = spawnSync(this.binary, args, { cwd, encoding: 'utf8' });
    const outcome = {
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      code: result.status ?? -1
    };
    if (outcome.code !== 0 && !opts.allowFailure) {
      throw new Error(`git ${args.join(' ')} failed (${outcome.code}): ${outcome.stderr.trim()}`);
    }
    return outcome;
  }

  version(): string {
    return this.run(process.cwd(), ['--version']).stdout.trim();
  }

  init(cwd: string): void {
    this.run(cwd, ['init', '-b', 'main']);
  }

  addAll(cwd: string): void {
    this.run(cwd, ['add', '-A']);
  }

  add(cwd: string, paths: string[]): void {
    this.run(cwd, ['add', '--', ...paths]);
  }

  commit(cwd: string, message: string): void {
    this.run(cwd, ['-c', 'user.name=orchestrator', '-c', 'user.email=orchestrator@local', 'commit', '-m', message]);
  }

  revParse(cwd: string, ref = 'HEAD'): string {
    return this.run(cwd, ['rev-parse', ref]).stdout.trim();
  }

  statusPorcelain(cwd: string): string[] {
    return this.run(cwd, ['status', '--porcelain']).stdout.split('\n').filter((line) => line.trim() !== '');
  }

  diffHead(cwd: string): string {
    return this.run(cwd, ['diff', 'HEAD'], { allowFailure: true }).stdout;
  }

  resetHard(cwd: string, sha: string): void {
    this.run(cwd, ['reset', '--hard', sha]);
  }

  clean(cwd: string): void {
    this.run(cwd, ['clean', '-fd']);
  }

  tag(cwd: string, name: string): void {
    this.run(cwd, ['tag', name]);
  }

  checkoutNewBranch(cwd: string, name: string): void {
    this.run(cwd, ['checkout', '-b', name]);
  }

  logOneline(cwd: string): string {
    return this.run(cwd, ['log', '--oneline']).stdout.trim();
  }
}
```

`config/default.json` の `currency` の後に追加:

```json
  "git": {
    "binary": "git"
  }
```

- [ ] **Step 4: テストが通ることを確認**

Run: `npm test`
Expected: PASS(この Mac では自動プローブで `/opt/homebrew/bin/git` が選ばれる)

- [ ] **Step 5: Commit**

```bash
git add src/git/git-runner.ts config/default.json tests/m1.test.ts
git commit -m "feat(m1): add git runner with binary auto-resolution"
```

---

### Task 5: CommandRunner(allowlist・timeout・イベント記録)

**Files:**
- Create: `src/commands/command-runner.ts`
- Test: `tests/m1.test.ts`(追記)

**Interfaces:**
- Consumes: `store.insertEvent(event)`(Task 1)
- Produces: `class CommandRunner { constructor(store, config) }`:
  - `run({ jobId, taskId, cwd, command, timeoutSeconds, allowedCommands, actor }): { status: 'OK'|'FAILED'|'TIMEOUT'|'DENIED', exitCode, stdout, stderr, durationMs, command }`
  - allowlist 判定: `command === entry || command.startsWith(entry + ' ')`(完全一致 or トークン境界の前方一致)
  - DENIED → 実行せず `TOOL_CALL_DENIED` イベント。許可 → 実行して `TOOL_CALL_ALLOWED` イベント(exit_code, duration_ms, status を metadata に)
  - command 文字列は空白 split で argv 化(フィクスチャ管理下のためクォート非対応で可)

- [ ] **Step 1: 失敗するテストを書く**

```ts
import { CommandRunner } from '../src/commands/command-runner.js';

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

    const types = h.app.jobs.events(job.id).map((event) => event.type);
    assert.ok(types.includes('TOOL_CALL_DENIED'));
    assert.ok(types.includes('TOOL_CALL_ALLOWED'));
  } finally { h.close(); }
});
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `npm test`
Expected: FAIL — モジュールが存在しない

- [ ] **Step 3: 実装**

`src/commands/command-runner.ts`:

```ts
// @ts-nocheck
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

function isAllowed(command: string, allowedCommands: string[]): boolean {
  return allowedCommands.some((entry) => command === entry || command.startsWith(`${entry} `));
}

export class CommandRunner {
  store: any;
  config: any;

  constructor(store: any, config: any) {
    this.store = store;
    this.config = config;
  }

  run(input: any): any {
    const { jobId, taskId, cwd, command, actor } = input;
    const timeoutSeconds = input.timeoutSeconds ?? this.config.runtime.command_timeout_seconds ?? 600;
    const allowedCommands = input.allowedCommands ?? [];
    const now = () => new Date().toISOString();

    if (!isAllowed(command, allowedCommands)) {
      this.store.insertEvent({
        id: `EVT-${randomUUID()}`,
        job_id: jobId,
        task_id: taskId ?? null,
        type: 'TOOL_CALL_DENIED',
        actor,
        timestamp: now(),
        metadata: { command, allowed_commands: allowedCommands }
      });
      return { status: 'DENIED', exitCode: null, stdout: '', stderr: '', durationMs: 0, command };
    }

    const argv = command.split(/\s+/);
    const startedAt = Date.now();
    const result = spawnSync(argv[0], argv.slice(1), {
      cwd,
      encoding: 'utf8',
      timeout: timeoutSeconds * 1000,
      killSignal: 'SIGKILL'
    });
    const durationMs = Date.now() - startedAt;
    const timedOut = result.error?.code === 'ETIMEDOUT' || (result.signal != null && result.status == null);
    const status = timedOut ? 'TIMEOUT' : result.status === 0 ? 'OK' : 'FAILED';

    this.store.insertEvent({
      id: `EVT-${randomUUID()}`,
      job_id: jobId,
      task_id: taskId ?? null,
      type: 'TOOL_CALL_ALLOWED',
      actor,
      timestamp: now(),
      metadata: { command, status, exit_code: result.status ?? null, duration_ms: durationMs }
    });

    return {
      status,
      exitCode: result.status ?? null,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      durationMs,
      command
    };
  }
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/commands/command-runner.ts tests/m1.test.ts
git commit -m "feat(m1): add command runner with allowlist and timeout enforcement"
```

---

### Task 6: M1 サンプルテンプレート・フィクスチャ・Build Request(リポジトリ実ファイル)

**Files:**
- Create: `templates/m1-fixture-sample/package.json`
- Create: `templates/m1-fixture-sample/src/index.js`
- Create: `templates/m1-fixture-sample/tests/index.test.js`
- Create: `templates/m1-fixture-sample/network-allowlist.json`
- Create: `examples/m1-build-request.json`
- Create: `examples/m1-fixtures/fixture-1-greet.json`
- Create: `examples/m1-fixtures/fixture-2-farewell.json`
- Create: `examples/m1-fixtures/fixture-3-broken.json`

**Interfaces:**
- Produces: `m1:demo`(Task 14)と手動 CLI 操作が参照する実ファイル群。内容は Task 1 harness に書いたものと同一(harness はテスト用の複製)
- フィクスチャ schema: `{ fixture_version: '0.1', title, files: [{path, content}], allowed_write_globs, forbidden_globs, completion_commands }`

- [ ] **Step 1: テンプレートを作成**

`templates/m1-fixture-sample/package.json`:

```json
{
  "name": "m1-fixture-sample",
  "private": true,
  "type": "module"
}
```

`templates/m1-fixture-sample/src/index.js`:

```js
export function add(a, b) {
  return a + b;
}
```

`templates/m1-fixture-sample/tests/index.test.js`:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/index.js';

test('add', () => {
  assert.equal(add(1, 2), 3);
});
```

`templates/m1-fixture-sample/network-allowlist.json`:

```json
{
  "hosts": []
}
```

- [ ] **Step 2: Build Request を作成**

`examples/m1-build-request.json`(`examples/empty-build-request.json` を元に `project_id: "PRJ-M1-SAMPLE"`, `project_name: "m1-fixture-run"`, `template_id: "m1-fixture-sample"`, `network_policy.allowlist_path: "templates/m1-fixture-sample/network-allowlist.json"` に変更。他フィールドは同一):

```json
{
  "schema_version": "0.1",
  "project_id": "PRJ-M1-SAMPLE",
  "project_name": "m1-fixture-run",
  "source_spec_path": "examples/project_spec.empty.json",
  "docs_root": "docs",
  "template_id": "m1-fixture-sample",
  "delivery_mode": "ZIP_ONLY",
  "sale_price_jpy": 100000,
  "cost_policy": {
    "target_jpy": 7000,
    "warning_jpy": 10000,
    "hard_limit_jpy": 15000,
    "integration_repair_reserve_jpy": 2500
  },
  "currency_policy": {
    "billing_currency": "JPY",
    "provider_currency": "USD",
    "usd_jpy_rate": 160,
    "rate_source": "config/default.json"
  },
  "runtime_policy": {
    "max_wall_clock_minutes": 360,
    "max_task_attempts": 3,
    "max_same_error_fingerprint": 2,
    "max_integration_repair_tasks": 3,
    "max_parallel_readers": 2,
    "max_concurrent_writers": 1,
    "flake_retries": 2
  },
  "network_policy": {
    "mode": "TEMPLATE_ALLOWLIST",
    "allowlist_path": "templates/m1-fixture-sample/network-allowlist.json",
    "deny_unlisted": true
  },
  "requested_gates": ["BUILD", "FUNCTIONAL", "VISUAL", "SECURITY", "DELIVERY"]
}
```

- [ ] **Step 3: フィクスチャ3件を作成**

`examples/m1-fixtures/fixture-1-greet.json` / `fixture-2-farewell.json` / `fixture-3-broken.json` — 内容は Task 1 Step 1 の harness 内で `fixture-greet.json` / `fixture-farewell.json` / `fixture-broken.json` として記載した JSON と完全に同一(タイトル・files・globs・completion_commands をそのままコピー)。

- [ ] **Step 4: 検証(build request が通ること)**

Run: `npm run cli -- job:create --request examples/m1-build-request.json`
Expected: `"status": "JOB_CREATED"` の Job JSON が出力される

- [ ] **Step 5: Commit**

```bash
git add templates/m1-fixture-sample examples/m1-build-request.json examples/m1-fixtures
git commit -m "feat(m1): add fixture sample template, build request, and task fixtures"
```

---

### Task 7: WorkspaceManager

**Files:**
- Create: `src/workspace/workspace-manager.ts`
- Modify: `src/app.ts`(git / workspaces を wire)
- Test: `tests/m1.test.ts`(追記)

**Interfaces:**
- Consumes: `JobService.get/transition`(M0)、`GitRunner`(Task 4)、`store.insertCheckpoint / updateJobGitInfo / nextCheckpointSeq`(Task 1)
- Produces:
  - `class WorkspaceManager { constructor({ store, config, jobs, git }) }`:
    - `pathFor(jobId): string` — `<home_path>/workspaces/<jobId>/repo`
    - `create(jobId, actor = 'CLI'): { job, workspace_path }` — JOB_CREATED 状態必須。INPUT_VALIDATING → WORKSPACE_PREPARING → (展開+git) → PLANNING → READY と遷移
  - checkpoint_id フォーマット: `CP-${String(seq).padStart(4, '0')}`(SEED は CP-0001)
  - `app.git`(GitRunner)、`app.workspaces`(WorkspaceManager)が createApplication で利用可能になる

- [ ] **Step 1: 失敗するテストを書く**

```ts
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
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `npm test`
Expected: FAIL — `h.app.workspaces` が undefined

- [ ] **Step 3: 実装**

`src/workspace/workspace-manager.ts`:

```ts
// @ts-nocheck
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export class WorkspaceManager {
  store: any;
  config: any;
  jobs: any;
  git: any;

  constructor(options: any) {
    this.store = options.store;
    this.config = options.config;
    this.jobs = options.jobs;
    this.git = options.git;
  }

  pathFor(jobId: string): string {
    return join(this.config.storage.home_path, 'workspaces', jobId, 'repo');
  }

  create(jobId: string, actor = 'CLI'): any {
    const job = this.jobs.get(jobId);
    if (job.status !== 'JOB_CREATED') {
      throw new Error(`Workspace cannot be created from status ${job.status}`);
    }
    const templateDir = resolve(this.config.project_root, 'templates', job.template_id);
    if (!existsSync(templateDir)) throw new Error(`Template not found: ${templateDir}`);
    const repoPath = this.pathFor(jobId);
    if (existsSync(repoPath)) throw new Error(`Workspace already exists: ${repoPath}`);

    this.jobs.transition(jobId, 'INPUT_VALIDATING', { actor, reason: 'M1 workspace creation' });
    this.jobs.transition(jobId, 'WORKSPACE_PREPARING', { actor, reason: 'M1 workspace creation' });

    mkdirSync(repoPath, { recursive: true });
    cpSync(templateDir, repoPath, { recursive: true });

    this.git.init(repoPath);
    this.git.addAll(repoPath);
    this.git.commit(repoPath, `chore: template seed (${job.template_id})\n\nJob: ${jobId}`);
    this.git.tag(repoPath, 'seed/template-created');
    const branch = `build/${jobId}`;
    this.git.checkoutNewBranch(repoPath, branch);
    const sha = this.git.revParse(repoPath);
    const now = new Date().toISOString();

    const checkpointId = `CP-${String(this.store.nextCheckpointSeq(jobId)).padStart(4, '0')}`;
    this.store.insertCheckpoint({
      job_id: jobId, checkpoint_id: checkpointId, task_id: null,
      commit_sha: sha, gate_status: 'SEED', created_at: now
    }, {
      id: `EVT-${randomUUID()}`, job_id: jobId, type: 'CHECKPOINT_CREATED',
      actor, timestamp: now,
      metadata: { checkpoint_id: checkpointId, commit_sha: sha, gate_status: 'SEED' }
    });

    this.store.updateJobGitInfo({
      id: jobId, branch_name: branch, current_commit: sha, updated_at: now
    }, {
      id: `EVT-${randomUUID()}`, job_id: jobId, type: 'WORKSPACE_CREATED',
      actor, timestamp: now,
      metadata: { workspace_path: repoPath, branch, template_id: job.template_id }
    });

    this.jobs.transition(jobId, 'PLANNING', { actor, reason: 'M1 pass-through (planning arrives in M2)' });
    this.jobs.transition(jobId, 'READY', { actor, reason: 'M1 pass-through (planning arrives in M2)' });

    return { job: this.jobs.get(jobId), workspace_path: repoPath };
  }
}
```

`src/app.ts` を差し替え:

```ts
// @ts-nocheck
import { loadConfig } from './config/load-config.js';
import { OrchestratorStore } from './storage/orchestrator-store.js';
import { JobService } from './control-plane/job-service.js';
import { GitRunner } from './git/git-runner.js';
import { WorkspaceManager } from './workspace/workspace-manager.js';

export function createApplication(options: any = {}): any {
  const config = loadConfig(options);
  const store = new OrchestratorStore(config.storage.database_path);
  const jobs = new JobService(store, config);
  const git = new GitRunner(config);
  const workspaces = new WorkspaceManager({ store, config, jobs, git });
  return {
    config,
    store,
    jobs,
    git,
    workspaces,
    close: () => store.close()
  };
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `npm test`
Expected: PASS(M0 テストも含め全件)

- [ ] **Step 5: Commit**

```bash
git add src/workspace/workspace-manager.ts src/app.ts tests/m1.test.ts
git commit -m "feat(m1): add workspace manager with template expansion and seed checkpoint"
```

---

### Task 8: TaskService(作成・状態遷移・フィクスチャ適用・実行順)

**Files:**
- Create: `src/tasks/task-service.ts`
- Modify: `src/app.ts`(tasks を wire)
- Test: `tests/m1.test.ts`(追記)

**Interfaces:**
- Consumes: Store task API(Task 1)、`assertTaskTransition` / `TASK_STATUS_EVENT_TYPES`(Task 2)、`matchesAny`(Task 3)
- Produces: `class TaskService { constructor({ store, config, jobs }) }`:
  - `createFromFixture(jobId, fixturePath, { maxAttempts?, dependencies?, actor? }): task` — fixture JSON を検証し `TASK-001` 形式 ID・status PENDING で作成。`TASK_CREATED` イベント
  - `get(jobId, taskId)` / `list(jobId)`
  - `setStatus(jobId, taskId, to, { actor, metadata? }): task` — 遷移検証 + `TASK_STATUS_EVENT_TYPES[to]` イベント(同一トランザクション)
  - `incrementAttempt(jobId, taskId): task` / `resetAttempts(jobId, taskId): task`
  - `setCheckpoint(jobId, taskId, checkpointId): task`(COMMITTED 化は setStatus と分離せず `commitTask` 側で setStatus + これを併用)
  - `applyFixture(jobId, taskId, workspacePath, actor): string[]` — 書込んだ path 配列を返す。全 path が `allowed_write_globs` 内・forbidden(タスク定義 + 既定 `['.git/**', '.env*', 'orchestrator/**']`)外・`..`/絶対パスなしを検証。`FIXTURE_APPLIED` イベント
  - `nextRunnable(jobId): task | null` — READY タスク優先。なければ依存(dependencies)が全て COMMITTED の PENDING/BLOCKED を READY へ昇格して返す。依存未達 PENDING は BLOCKED 化。実行可能なしなら null
  - `allCommitted(jobId): boolean`

- [ ] **Step 1: 失敗するテストを書く**

```ts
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
  } finally { h.close(); }
});
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `npm test`
Expected: FAIL — `h.app.tasks` が undefined

- [ ] **Step 3: 実装**

`src/tasks/task-service.ts`:

```ts
// @ts-nocheck
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertTaskTransition } from '../domain/task.js';
import { TASK_STATUS_EVENT_TYPES } from '../events/event-types.js';
import { matchesAny } from '../domain/glob.js';

const DEFAULT_FORBIDDEN_GLOBS = ['.git/**', '.env*', 'orchestrator/**'];

function readFixture(fixturePath: string): any {
  const resolved = resolve(fixturePath);
  if (!existsSync(resolved)) throw new Error(`Fixture not found: ${resolved}`);
  const fixture = JSON.parse(readFileSync(resolved, 'utf8'));
  if (fixture.fixture_version !== '0.1') throw new Error('fixture_version must be 0.1');
  if (typeof fixture.title !== 'string' || fixture.title.trim() === '') throw new Error('fixture title is required');
  if (!Array.isArray(fixture.files) || fixture.files.length === 0) throw new Error('fixture files must be non-empty');
  for (const file of fixture.files) {
    if (typeof file.path !== 'string' || typeof file.content !== 'string') {
      throw new Error('fixture files must have path and content');
    }
  }
  if (!Array.isArray(fixture.allowed_write_globs) || fixture.allowed_write_globs.length === 0) {
    throw new Error('fixture allowed_write_globs must be non-empty');
  }
  if (!Array.isArray(fixture.completion_commands) || fixture.completion_commands.length === 0) {
    throw new Error('fixture completion_commands must be non-empty');
  }
  return fixture;
}

export class TaskService {
  store: any;
  config: any;
  jobs: any;

  constructor(options: any) {
    this.store = options.store;
    this.config = options.config;
    this.jobs = options.jobs;
  }

  createFromFixture(jobId: string, fixturePath: string, options: any = {}): any {
    const job = this.jobs.get(jobId);
    const fixture = readFixture(fixturePath);
    const id = `TASK-${String(this.store.nextTaskSeq(jobId)).padStart(3, '0')}`;
    const now = new Date().toISOString();
    return this.store.insertTask({
      job_id: jobId,
      id,
      type: 'FEATURE',
      title: fixture.title,
      status: 'PENDING',
      dependencies: options.dependencies ?? [],
      allowed_write_globs: fixture.allowed_write_globs,
      forbidden_globs: fixture.forbidden_globs ?? [],
      completion_commands: fixture.completion_commands,
      fixture_path: resolve(fixturePath),
      max_attempts: options.maxAttempts ?? this.config.runtime.max_task_attempts,
      attempt_count: 0,
      cost_budget: null,
      actual_cost: 0,
      checkpoint_id: null,
      created_at: now,
      updated_at: now
    }, {
      id: `EVT-${randomUUID()}`,
      job_id: jobId,
      task_id: id,
      type: 'TASK_CREATED',
      actor: options.actor ?? 'CLI',
      timestamp: now,
      metadata: { title: fixture.title, fixture_path: resolve(fixturePath), dependencies: options.dependencies ?? [] }
    });
  }

  get(jobId: string, taskId: string): any {
    const task = this.store.getTask(jobId, taskId);
    if (!task) throw new Error(`Task not found: ${jobId}/${taskId}`);
    return task;
  }

  list(jobId: string): any[] {
    return this.store.listTasks(jobId);
  }

  setStatus(jobId: string, taskId: string, to: string, options: any = {}): any {
    const task = this.get(jobId, taskId);
    assertTaskTransition(task.status, to);
    const now = new Date().toISOString();
    return this.store.updateTask({
      job_id: jobId, id: taskId, status: to,
      attempt_count: task.attempt_count, checkpoint_id: task.checkpoint_id, updated_at: now
    }, {
      id: `EVT-${randomUUID()}`,
      job_id: jobId,
      task_id: taskId,
      type: TASK_STATUS_EVENT_TYPES[to] ?? 'TASK_STATUS_CHANGED',
      actor: options.actor ?? 'CLI',
      timestamp: now,
      metadata: { from_status: task.status, to_status: to, ...(options.metadata ?? {}) }
    });
  }

  incrementAttempt(jobId: string, taskId: string): any {
    const task = this.get(jobId, taskId);
    return this.store.updateTask({
      job_id: jobId, id: taskId, status: task.status,
      attempt_count: task.attempt_count + 1, checkpoint_id: task.checkpoint_id,
      updated_at: new Date().toISOString()
    });
  }

  resetAttempts(jobId: string, taskId: string): any {
    const task = this.get(jobId, taskId);
    return this.store.updateTask({
      job_id: jobId, id: taskId, status: task.status,
      attempt_count: 0, checkpoint_id: task.checkpoint_id,
      updated_at: new Date().toISOString()
    });
  }

  setCheckpoint(jobId: string, taskId: string, checkpointId: string): any {
    const task = this.get(jobId, taskId);
    return this.store.updateTask({
      job_id: jobId, id: taskId, status: task.status,
      attempt_count: task.attempt_count, checkpoint_id: checkpointId,
      updated_at: new Date().toISOString()
    });
  }

  applyFixture(jobId: string, taskId: string, workspacePath: string, actor = 'CLI'): string[] {
    const task = this.get(jobId, taskId);
    const fixture = readFixture(task.fixture_path);
    const forbidden = [...task.forbidden_globs, ...DEFAULT_FORBIDDEN_GLOBS];
    const written: string[] = [];
    for (const file of fixture.files) {
      const path = file.path;
      if (isAbsolute(path) || path.split('/').includes('..')) {
        throw new Error(`Fixture path is not a safe relative path: ${path}`);
      }
      if (!matchesAny(path, task.allowed_write_globs) || matchesAny(path, forbidden)) {
        throw new Error(`Fixture path is outside allowed write scope: ${path}`);
      }
      const target = join(workspacePath, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.content);
      written.push(path);
    }
    this.store.insertEvent({
      id: `EVT-${randomUUID()}`,
      job_id: jobId,
      task_id: taskId,
      type: 'FIXTURE_APPLIED',
      actor,
      timestamp: new Date().toISOString(),
      metadata: { files: written }
    });
    return written;
  }

  nextRunnable(jobId: string): any {
    const tasks = this.list(jobId);
    const committed = new Set(tasks.filter((task) => task.status === 'COMMITTED').map((task) => task.id));
    const ready = tasks.find((task) => task.status === 'READY');
    if (ready) return ready;
    for (const task of tasks) {
      if (task.status !== 'PENDING' && task.status !== 'BLOCKED') continue;
      const depsMet = task.dependencies.every((dep) => committed.has(dep));
      if (depsMet) return this.setStatus(jobId, task.id, 'READY', { actor: 'RUNNER' });
      if (task.status === 'PENDING') this.setStatus(jobId, task.id, 'BLOCKED', { actor: 'RUNNER' });
    }
    return null;
  }

  allCommitted(jobId: string): boolean {
    const tasks = this.list(jobId);
    return tasks.length > 0 && tasks.every((task) => task.status === 'COMMITTED');
  }
}
```

`src/app.ts` に wire(WorkspaceManager の後):

```ts
import { TaskService } from './tasks/task-service.js';
// ...
  const tasks = new TaskService({ store, config, jobs });
  return {
    config, store, jobs, git, workspaces, tasks,
    close: () => store.close()
  };
```

- [ ] **Step 4: テストが通ることを確認**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/tasks/task-service.ts src/app.ts tests/m1.test.ts
git commit -m "feat(m1): add task service with fixture apply and dependency ordering"
```

---

### Task 9: CheckpointService(commitTask + rollback)

**Files:**
- Create: `src/git/checkpoint-service.ts`
- Modify: `src/app.ts`(checkpoints を wire)
- Test: `tests/m1.test.ts`(追記)

**Interfaces:**
- Consumes: `GitRunner`(Task 4)、`TaskService.get/setStatus/setCheckpoint`(Task 8)、`WorkspaceManager.pathFor`(Task 7)、Store checkpoint API(Task 1)、`matchesAny`(Task 3)
- Produces: `class CheckpointService { constructor({ store, config, jobs, git, tasks, workspaces }) }`:
  - `commitTask(jobId, taskId, actor = 'RUNNER'): checkpoint` — 前提: task status PASSED。porcelain 空なら throw `/no changes to commit/`。範囲外変更があれば throw `/outside allowed write scope/`。成功で commit・checkpoint 記録・`jobs.current_commit` 更新・task COMMITTED + checkpoint_id 設定
  - `rollback(jobId, { taskId, checkpointId, reason, attempt, actor }): { evidence_path, commit_sha }` — 証拠保存 → reset --hard → clean → 検証。失敗時 `ROLLBACK_FAILED` イベント + throw
  - 証拠パス: `<home_path>/orchestrator-output/<jobId>/attempts/<taskId>-<attempt>/`(`diff.patch`, `untracked.txt`, `meta.json`)

- [ ] **Step 1: 失敗するテストを書く**

```ts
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
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `npm test`
Expected: FAIL — `h.app.checkpoints` が undefined

- [ ] **Step 3: 実装**

`src/git/checkpoint-service.ts`:

```ts
// @ts-nocheck
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { matchesAny } from '../domain/glob.js';

const DEFAULT_FORBIDDEN_GLOBS = ['.git/**', '.env*', 'orchestrator/**'];

function porcelainPaths(lines: string[]): string[] {
  // porcelain 形式: "XY path" または "XY old -> new"
  return lines.map((line) => {
    const body = line.slice(3);
    const arrow = body.indexOf(' -> ');
    return arrow === -1 ? body : body.slice(arrow + 4);
  });
}

export class CheckpointService {
  store: any;
  config: any;
  jobs: any;
  git: any;
  tasks: any;
  workspaces: any;

  constructor(options: any) {
    this.store = options.store;
    this.config = options.config;
    this.jobs = options.jobs;
    this.git = options.git;
    this.tasks = options.tasks;
    this.workspaces = options.workspaces;
  }

  commitTask(jobId: string, taskId: string, actor = 'RUNNER'): any {
    const task = this.tasks.get(jobId, taskId);
    if (task.status !== 'PASSED') throw new Error(`Task must be PASSED to commit, was ${task.status}`);
    const workspacePath = this.workspaces.pathFor(jobId);

    const changes = porcelainPaths(this.git.statusPorcelain(workspacePath));
    if (changes.length === 0) throw new Error(`Task ${taskId} has no changes to commit`);
    const forbidden = [...task.forbidden_globs, ...DEFAULT_FORBIDDEN_GLOBS];
    for (const path of changes) {
      if (!matchesAny(path, task.allowed_write_globs) || matchesAny(path, forbidden)) {
        throw new Error(`Change is outside allowed write scope: ${path}`);
      }
    }

    this.git.add(workspacePath, changes);
    this.git.commit(workspacePath, `feat(${taskId}): ${task.title}\n\nJob: ${jobId}\nTask: ${taskId}`);
    const sha = this.git.revParse(workspacePath);
    const now = new Date().toISOString();

    const checkpointId = `CP-${String(this.store.nextCheckpointSeq(jobId)).padStart(4, '0')}`;
    const checkpoint = this.store.insertCheckpoint({
      job_id: jobId, checkpoint_id: checkpointId, task_id: taskId,
      commit_sha: sha, gate_status: 'TASK_GREEN', created_at: now
    }, {
      id: `EVT-${randomUUID()}`, job_id: jobId, task_id: taskId,
      type: 'CHECKPOINT_CREATED', actor, timestamp: now,
      metadata: { checkpoint_id: checkpointId, commit_sha: sha, gate_status: 'TASK_GREEN' }
    });

    this.store.updateJobGitInfo({
      id: jobId,
      branch_name: this.jobs.get(jobId).branch_name,
      current_commit: sha,
      updated_at: now
    });
    this.tasks.setStatus(jobId, taskId, 'COMMITTED', {
      actor, metadata: { checkpoint_id: checkpointId, commit_sha: sha }
    });
    this.tasks.setCheckpoint(jobId, taskId, checkpointId);
    return checkpoint;
  }

  rollback(jobId: string, options: any): any {
    const { taskId, checkpointId, reason, attempt, actor = 'RUNNER' } = options;
    const checkpoint = this.store.getCheckpoint(jobId, checkpointId);
    if (!checkpoint) throw new Error(`Checkpoint not found: ${jobId}/${checkpointId}`);
    const workspacePath = this.workspaces.pathFor(jobId);
    const now = () => new Date().toISOString();

    const evidencePath = join(
      this.config.storage.home_path, 'orchestrator-output', jobId,
      'attempts', `${taskId ?? 'job'}-${attempt ?? 0}`
    );
    mkdirSync(evidencePath, { recursive: true });
    writeFileSync(join(evidencePath, 'diff.patch'), this.git.diffHead(workspacePath));
    writeFileSync(join(evidencePath, 'untracked.txt'), this.git.statusPorcelain(workspacePath).join('\n'));
    writeFileSync(join(evidencePath, 'meta.json'), JSON.stringify({
      job_id: jobId, task_id: taskId ?? null, checkpoint_id: checkpointId,
      commit_sha: checkpoint.commit_sha, reason: reason ?? null,
      attempt: attempt ?? null, created_at: now()
    }, null, 2));

    this.store.insertEvent({
      id: `EVT-${randomUUID()}`, job_id: jobId, task_id: taskId ?? null,
      type: 'ROLLBACK_STARTED', actor, timestamp: now(),
      metadata: { checkpoint_id: checkpointId, commit_sha: checkpoint.commit_sha, reason: reason ?? null }
    });

    try {
      this.git.resetHard(workspacePath, checkpoint.commit_sha);
      this.git.clean(workspacePath);
      const clean = this.git.statusPorcelain(workspacePath).length === 0;
      const head = this.git.revParse(workspacePath);
      if (!clean || head !== checkpoint.commit_sha) {
        throw new Error(`Rollback verification failed: clean=${clean} head=${head}`);
      }
    } catch (error) {
      this.store.insertEvent({
        id: `EVT-${randomUUID()}`, job_id: jobId, task_id: taskId ?? null,
        type: 'ROLLBACK_FAILED', actor, timestamp: now(),
        metadata: { checkpoint_id: checkpointId, error: error.message }
      });
      throw error;
    }

    this.store.insertEvent({
      id: `EVT-${randomUUID()}`, job_id: jobId, task_id: taskId ?? null,
      type: 'ROLLBACK_COMPLETED', actor, timestamp: now(),
      metadata: { checkpoint_id: checkpointId, commit_sha: checkpoint.commit_sha, evidence_path: evidencePath }
    });
    return { evidence_path: evidencePath, commit_sha: checkpoint.commit_sha };
  }
}
```

`src/app.ts` に wire:

```ts
import { CheckpointService } from './git/checkpoint-service.js';
// ...
  const checkpoints = new CheckpointService({ store, config, jobs, git, tasks, workspaces });
  return {
    config, store, jobs, git, workspaces, tasks, checkpoints,
    close: () => store.close()
  };
```

- [ ] **Step 4: テストが通ることを確認**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/git/checkpoint-service.ts src/app.ts tests/m1.test.ts
git commit -m "feat(m1): add checkpoint service with scoped commit and verified rollback"
```

---

### Task 10: BuildRunner(自律実行ループ + エスカレーション + resolution)

**Files:**
- Create: `src/execution-plane/build-runner.ts`
- Modify: `src/app.ts`(commands / runner を wire)
- Test: `tests/m1.test.ts`(追記)

**Interfaces:**
- Consumes: 全先行モジュール
- Produces: `class BuildRunner { constructor({ store, config, jobs, tasks, checkpoints, commands, workspaces }) }`:
  - `runJob(jobId, actor = 'RUNNER'): { job, completed: string[], escalated: string | null }`
  - `resolve(jobId, { resolution, checkpointId?, note?, operator? }): job` — resolution は `RESUME` | `ROLLBACK_AND_RESUME` | `CANCEL`
  - Job 状態遷移パス: 初回 attempt `READY|TASK_COMMITTED → TASK_RUNNING → TASK_VERIFYING`、リトライ `TASK_VERIFYING → TASK_REPAIRING → TASK_VERIFYING`、成功 `→ TASK_COMMITTED`、エスカレーション `TASK_VERIFYING → HUMAN_INTERVENTION_REQUIRED`
  - `app.commands`(CommandRunner)、`app.runner`(BuildRunner)が wire される

- [ ] **Step 1: 失敗するテストを書く**

```ts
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
```

`tests/m1.test.ts` にさらに追記(M1-AT-013 永続性):

```ts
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
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `npm test`
Expected: FAIL — `h.app.runner` が undefined

- [ ] **Step 3: 実装**

`src/execution-plane/build-runner.ts`:

```ts
// @ts-nocheck
import { randomUUID } from 'node:crypto';

const HALT_STATUSES = new Set([
  'PAUSED', 'CLOCK_STOPPED', 'HUMAN_INTERVENTION_REQUIRED',
  'INPUT_REJECTED', 'PLAN_REJECTED', 'COMPLETED', 'COST_LIMIT_REACHED', 'CANCELLED', 'FAILED_SAFE'
]);

export class BuildRunner {
  store: any;
  config: any;
  jobs: any;
  tasks: any;
  checkpoints: any;
  commands: any;
  workspaces: any;

  constructor(options: any) {
    this.store = options.store;
    this.config = options.config;
    this.jobs = options.jobs;
    this.tasks = options.tasks;
    this.checkpoints = options.checkpoints;
    this.commands = options.commands;
    this.workspaces = options.workspaces;
  }

  runJob(jobId: string, actor = 'RUNNER'): any {
    const workspacePath = this.workspaces.pathFor(jobId);
    const completed: string[] = [];
    let escalated: string | null = null;

    for (;;) {
      const job = this.jobs.get(jobId);
      if (HALT_STATUSES.has(job.status)) break;

      const task = this.tasks.nextRunnable(jobId);
      if (!task) {
        if (this.tasks.allCommitted(jobId)) {
          this.store.insertEvent({
            id: `EVT-${randomUUID()}`, job_id: jobId, type: 'ALL_TASKS_COMPLETED',
            actor, timestamp: new Date().toISOString(),
            metadata: { completed_tasks: completed }
          });
        }
        break;
      }

      const attempt = task.attempt_count + 1;
      const retry = attempt > 1;
      if (!retry) {
        // READY または TASK_COMMITTED から TASK_RUNNING へ
        this.jobs.transition(jobId, 'TASK_RUNNING', { actor, reason: `start ${task.id}` });
      }
      this.tasks.incrementAttempt(jobId, task.id);
      this.tasks.setStatus(jobId, task.id, 'RUNNING', { actor, metadata: { attempt } });
      this.tasks.applyFixture(jobId, task.id, workspacePath, actor);

      this.jobs.transition(jobId, 'TASK_VERIFYING', { actor, reason: `verify ${task.id} attempt ${attempt}` });
      this.tasks.setStatus(jobId, task.id, 'VERIFYING', { actor, metadata: { attempt } });

      let failure: any = null;
      for (const command of task.completion_commands) {
        const result = this.commands.run({
          jobId, taskId: task.id, cwd: workspacePath, command,
          timeoutSeconds: this.config.runtime.command_timeout_seconds,
          allowedCommands: task.completion_commands, actor
        });
        if (result.status !== 'OK') {
          failure = { command, status: result.status, exit_code: result.exitCode };
          break;
        }
      }

      if (!failure) {
        this.tasks.setStatus(jobId, task.id, 'PASSED', { actor, metadata: { attempt } });
        this.checkpoints.commitTask(jobId, task.id, actor);
        this.jobs.transition(jobId, 'TASK_COMMITTED', { actor, reason: `${task.id} committed` });
        completed.push(task.id);
        continue;
      }

      this.tasks.setStatus(jobId, task.id, 'FAILED', { actor, metadata: { attempt, ...failure } });
      const checkpoint = this.store.latestCheckpoint(jobId);
      this.checkpoints.rollback(jobId, {
        taskId: task.id, checkpointId: checkpoint.checkpoint_id,
        reason: `attempt ${attempt} failed: ${failure.command}`, attempt, actor
      });

      if (attempt < task.max_attempts) {
        this.jobs.transition(jobId, 'TASK_REPAIRING', { actor, reason: `retry ${task.id}` });
        this.tasks.setStatus(jobId, task.id, 'READY', { actor, metadata: { attempt } });
        // リトライは TASK_REPAIRING → TASK_VERIFYING パスで継続
        continue;
      }

      this.tasks.setStatus(jobId, task.id, 'ESCALATED', { actor, metadata: { attempt } });
      const now = new Date().toISOString();
      this.store.insertIntervention({
        id: `HI-${randomUUID()}`, job_id: jobId, task_id: task.id,
        reason: 'REPEATED_FAILURE', resolution: null, checkpoint_id: checkpoint.checkpoint_id,
        direct_code_edit: 0, note: `${failure.command} failed ${attempt} times`, operator: null,
        created_at: now, resolved_at: null
      }, {
        id: `EVT-${randomUUID()}`, job_id: jobId, task_id: task.id,
        type: 'HUMAN_INTERVENTION', actor, timestamp: now,
        metadata: { reason: 'REPEATED_FAILURE', attempts: attempt }
      });
      this.jobs.transition(jobId, 'HUMAN_INTERVENTION_REQUIRED', {
        actor, reason: `${task.id} failed ${attempt} attempts`
      });
      escalated = task.id;
      break;
    }

    return { job: this.jobs.get(jobId), completed, escalated };
  }

  resolve(jobId: string, options: any): any {
    const { resolution, checkpointId, note, operator = 'CLI' } = options;
    const job = this.jobs.get(jobId);
    if (job.status !== 'HUMAN_INTERVENTION_REQUIRED') {
      throw new Error(`Job is not awaiting intervention: ${job.status}`);
    }
    const intervention = this.store.latestOpenIntervention(jobId);
    if (!intervention) throw new Error(`No open intervention for job: ${jobId}`);
    const now = new Date().toISOString();

    if (resolution === 'RESUME') {
      this.tasks.setStatus(jobId, intervention.task_id, 'READY', { actor: operator, metadata: { resolution } });
      this.tasks.resetAttempts(jobId, intervention.task_id);
      this.jobs.transition(jobId, 'READY', { actor: operator, reason: note ?? 'resolution: RESUME' });
    } else if (resolution === 'ROLLBACK_AND_RESUME') {
      if (!checkpointId) throw new Error('checkpointId is required for ROLLBACK_AND_RESUME');
      this.checkpoints.rollback(jobId, {
        taskId: intervention.task_id, checkpointId,
        reason: note ?? 'resolution: ROLLBACK_AND_RESUME', attempt: 'resolution', actor: operator
      });
      const checkpoint = this.store.getCheckpoint(jobId, checkpointId);
      this.store.updateJobGitInfo({
        id: jobId, branch_name: job.branch_name, current_commit: checkpoint.commit_sha, updated_at: now
      });
      this.tasks.setStatus(jobId, intervention.task_id, 'READY', { actor: operator, metadata: { resolution } });
      this.tasks.resetAttempts(jobId, intervention.task_id);
      this.jobs.transition(jobId, 'READY', { actor: operator, reason: note ?? 'resolution: ROLLBACK_AND_RESUME' });
    } else if (resolution === 'CANCEL') {
      this.jobs.cancel(jobId, note ?? 'resolution: CANCEL', operator);
    } else {
      throw new Error(`Unknown resolution: ${resolution}`);
    }

    this.store.resolveIntervention({
      id: intervention.id, resolution, note: note ?? null, operator, resolved_at: now
    }, {
      id: `EVT-${randomUUID()}`, job_id: jobId, task_id: intervention.task_id,
      type: 'HUMAN_INTERVENTION', actor: operator, timestamp: now,
      metadata: { resolution, intervention_id: intervention.id }
    });
    return this.jobs.get(jobId);
  }
}
```

`src/app.ts` 最終形:

```ts
// @ts-nocheck
import { loadConfig } from './config/load-config.js';
import { OrchestratorStore } from './storage/orchestrator-store.js';
import { JobService } from './control-plane/job-service.js';
import { GitRunner } from './git/git-runner.js';
import { WorkspaceManager } from './workspace/workspace-manager.js';
import { TaskService } from './tasks/task-service.js';
import { CheckpointService } from './git/checkpoint-service.js';
import { CommandRunner } from './commands/command-runner.js';
import { BuildRunner } from './execution-plane/build-runner.js';

export function createApplication(options: any = {}): any {
  const config = loadConfig(options);
  const store = new OrchestratorStore(config.storage.database_path);
  const jobs = new JobService(store, config);
  const git = new GitRunner(config);
  const workspaces = new WorkspaceManager({ store, config, jobs, git });
  const tasks = new TaskService({ store, config, jobs });
  const checkpoints = new CheckpointService({ store, config, jobs, git, tasks, workspaces });
  const commands = new CommandRunner(store, config);
  const runner = new BuildRunner({ store, config, jobs, tasks, checkpoints, commands, workspaces });
  return {
    config,
    store,
    jobs,
    git,
    workspaces,
    tasks,
    checkpoints,
    commands,
    runner,
    close: () => store.close()
  };
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `npm test`
Expected: PASS(全件)

- [ ] **Step 5: Commit**

```bash
git add src/execution-plane/build-runner.ts src/app.ts tests/m1.test.ts
git commit -m "feat(m1): add autonomous build runner with escalation and resolutions"
```

---

### Task 11: CLI コマンド追加

**Files:**
- Modify: `src/cli.ts`
- Modify: `package.json`(scripts)
- Test: 手動確認(CLI は薄い wrapper のため。ロジックはユニットテスト済み)

**Interfaces:**
- Consumes: `app.workspaces / tasks / checkpoints / runner`(Task 7-10)
- Produces: CLI コマンド `workspace:create` `task:create` `task:list` `checkpoint:list` `job:run` `job:resolve`

- [ ] **Step 1: cli.ts の switch に case を追加**

`help()` に追記:

```ts
  process.stdout.write(`  workspace:create <job-id>\n`);
  process.stdout.write(`  task:create <job-id> --fixture <path> [--max-attempts <n>] [--depends <id,id>]\n`);
  process.stdout.write(`  task:list <job-id>\n`);
  process.stdout.write(`  checkpoint:list <job-id>\n`);
  process.stdout.write(`  job:run <job-id>\n`);
  process.stdout.write(`  job:resolve <job-id> --resolution <RESUME|ROLLBACK_AND_RESUME|CANCEL> [--checkpoint <id>] [--note <text>]\n`);
  process.stdout.write(`  serve [--port <n>]\n`);
  process.stdout.write(`  m1:demo\n`);
```

switch に追加(`job:events` の後):

```ts
      case 'workspace:create':
        output(app.workspaces.create(required(positionals[0], 'job-id')));
        break;
      case 'task:create': {
        const fixture = flags.fixture;
        if (typeof fixture !== 'string') throw new Error('--fixture <path> is required');
        output(app.tasks.createFromFixture(required(positionals[0], 'job-id'), resolve(String(fixture)), {
          maxAttempts: typeof flags['max-attempts'] === 'string' ? Number(flags['max-attempts']) : undefined,
          dependencies: typeof flags.depends === 'string' ? String(flags.depends).split(',') : []
        }));
        break;
      }
      case 'task:list':
        output(app.tasks.list(required(positionals[0], 'job-id')));
        break;
      case 'checkpoint:list':
        output(app.store.listCheckpoints(required(positionals[0], 'job-id')));
        break;
      case 'job:run':
        output(app.runner.runJob(required(positionals[0], 'job-id')));
        break;
      case 'job:resolve':
        output(app.runner.resolve(required(positionals[0], 'job-id'), {
          resolution: String(flags.resolution ?? ''),
          checkpointId: stringFlag(flags.checkpoint),
          note: stringFlag(flags.note)
        }));
        break;
```

- [ ] **Step 2: package.json scripts を追加**

```json
    "m1:demo": "npm run build --silent && node dist/src/cli.js m1:demo",
    "m1:verify": "npm test && npm run m1:demo",
    "serve": "npm run build --silent && node dist/src/cli.js serve"
```

(`m1:demo` / `serve` の CLI case は Task 12・14 で実装。この時点では未定義コマンドとしてエラーになるが CLI 配線を先に済ませる)

- [ ] **Step 3: ビルドと手動確認**

```bash
npm run build
npm run cli -- job:create --request examples/m1-build-request.json
# 出力された JOB_ID で:
npm run cli -- workspace:create <JOB_ID>
npm run cli -- task:create <JOB_ID> --fixture examples/m1-fixtures/fixture-1-greet.json
npm run cli -- job:run <JOB_ID>
npm run cli -- task:list <JOB_ID>
npm run cli -- checkpoint:list <JOB_ID>
```

Expected: task:list で `"status": "COMMITTED"`、checkpoint:list で SEED + TASK_GREEN の2件

- [ ] **Step 4: Commit**

```bash
git add src/cli.ts package.json
git commit -m "feat(m1): add workspace, task, run, and resolve CLI commands"
```

---

### Task 12: HTTP API サーバー

**Files:**
- Create: `src/api/server.ts`
- Modify: `src/cli.ts`(`serve` case 追加)
- Test: `tests/m1.test.ts`(追記)

**Interfaces:**
- Consumes: `app`(createApplication の戻り値全体)
- Produces:
  - `createOrchestratorServer(app): http.Server`(listen は呼び出し側)
  - `startServer(app, port): Promise<http.Server>` — `127.0.0.1` に listen
  - ルート一覧(全て JSON、エラーは `{ error, code }` + 4xx/5xx):
    - `GET /internal/orchestrator/jobs` / `GET /internal/orchestrator/jobs/:id`
    - `GET /internal/orchestrator/jobs/:id/events` / `/tasks` / `/checkpoints` / `/interventions`
    - `POST /internal/orchestrator/jobs/:id/pause` / `/resume` / `/cancel`(body: `{ reason? }`)
    - `POST /internal/orchestrator/jobs/:id/resolutions`(body: `{ resolution, checkpoint_id?, note? }`)
    - `GET /admin` → `src/api/admin.html`(Task 13。存在しない間は 404)

- [ ] **Step 1: 失敗するテストを書く**

```ts
import { startServer } from '../src/api/server.js';

test('M1-AT-012: HTTP API exposes jobs and accepts control actions', async () => {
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

    const missing = await fetch(`${base}/jobs/JOB-NOPE`);
    assert.equal(missing.status, 404);
  } finally {
    if (server) server.close();
    h.close();
  }
});
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `npm test`
Expected: FAIL — モジュールが存在しない

- [ ] **Step 3: 実装**

`src/api/server.ts`:

```ts
// @ts-nocheck
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function sendJson(res: any, status: number, body: any): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(payload);
}

function readBody(req: any): Promise<any> {
  return new Promise((resolvePromise, rejectPromise) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      try {
        resolvePromise(data.trim() === '' ? {} : JSON.parse(data));
      } catch (error) {
        rejectPromise(new Error(`Invalid JSON body: ${error.message}`));
      }
    });
    req.on('error', rejectPromise);
  });
}

export function createOrchestratorServer(app: any): any {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;

      if (req.method === 'GET' && path === '/admin') {
        const adminPath = resolve(app.config.project_root, 'src/api/admin.html');
        if (!existsSync(adminPath)) return sendJson(res, 404, { error: 'admin.html not found' });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(readFileSync(adminPath, 'utf8'));
      }

      const match = path.match(/^\/internal\/orchestrator\/jobs(?:\/([^/]+))?(?:\/([^/]+))?$/);
      if (!match) return sendJson(res, 404, { error: `Not found: ${path}` });
      const [, jobId, sub] = match;

      if (req.method === 'GET') {
        if (!jobId) return sendJson(res, 200, app.jobs.list());
        if (!sub) return sendJson(res, 200, app.jobs.get(jobId));
        if (sub === 'events') return sendJson(res, 200, app.jobs.events(jobId));
        if (sub === 'tasks') { app.jobs.get(jobId); return sendJson(res, 200, app.tasks.list(jobId)); }
        if (sub === 'checkpoints') { app.jobs.get(jobId); return sendJson(res, 200, app.store.listCheckpoints(jobId)); }
        if (sub === 'interventions') { app.jobs.get(jobId); return sendJson(res, 200, app.store.listInterventions(jobId)); }
        return sendJson(res, 404, { error: `Not found: ${path}` });
      }

      if (req.method === 'POST' && jobId && sub) {
        const body = await readBody(req);
        const actor = 'API';
        if (sub === 'pause') return sendJson(res, 200, app.jobs.pause(jobId, body.reason, actor));
        if (sub === 'resume') return sendJson(res, 200, app.jobs.resume(jobId, body.reason, actor));
        if (sub === 'cancel') return sendJson(res, 200, app.jobs.cancel(jobId, body.reason, actor));
        if (sub === 'resolutions') {
          return sendJson(res, 200, app.runner.resolve(jobId, {
            resolution: body.resolution,
            checkpointId: body.checkpoint_id,
            note: body.note,
            operator: actor
          }));
        }
        return sendJson(res, 404, { error: `Not found: ${path}` });
      }

      return sendJson(res, 405, { error: `Method not allowed: ${req.method} ${path}` });
    } catch (error) {
      const status = /not found/i.test(error.message) ? 404 : 400;
      sendJson(res, status, { error: error.message, code: error.code ?? 'ORCHESTRATOR_ERROR' });
    }
  });
}

export function startServer(app: any, port: number): Promise<any> {
  const server = createOrchestratorServer(app);
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, '127.0.0.1', () => resolvePromise(server));
  });
}
```

`src/cli.ts` に `serve` case を追加。serve はプロセスを維持するため `app.close()` を呼ばない — `main()` の `finally` を次のように変更:

```ts
  const app = createApplication({ cwd: process.cwd() });
  let keepAlive = false;
  try {
    switch (command) {
      // ... 既存 case ...
      case 'serve': {
        const { startServer } = await import('./api/server.js');
        const port = typeof flags.port === 'string' ? Number(flags.port) : 4600;
        const server = await startServer(app, port);
        keepAlive = true;
        output({ status: 'listening', url: `http://127.0.0.1:${server.address().port}/admin` });
        break;
      }
      // ...
    }
  } finally {
    if (!keepAlive) app.close();
  }
```

- [ ] **Step 4: テストが通ることを確認**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/api/server.ts src/cli.ts tests/m1.test.ts
git commit -m "feat(m1): add internal HTTP API with control actions"
```

---

### Task 13: 管理画面(admin.html)

**Files:**
- Create: `src/api/admin.html`
- Test: 手動確認(`npm run serve` → ブラウザで `http://127.0.0.1:4600/admin`)

**Interfaces:**
- Consumes: Task 12 の全 GET/POST エンドポイント
- Produces: 依存ゼロ・ビルド不要の単一 HTML。2秒ポーリング。HIR Job を最上部に強調。pause/resume/cancel/resolution ボタンのみ(編集機能なし)

- [ ] **Step 1: admin.html を作成**

`src/api/admin.html`(完全なコード):

```html
<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Orchestrator Admin</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, "Hiragino Sans", sans-serif; }
  body { margin: 0; padding: 16px; background: Canvas; color: CanvasText; }
  h1 { font-size: 18px; margin: 0 0 12px; }
  h2 { font-size: 14px; margin: 16px 0 6px; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; }
  th, td { border: 1px solid color-mix(in srgb, CanvasText 20%, transparent); padding: 4px 8px; text-align: left; vertical-align: top; }
  tr.hir { background: color-mix(in srgb, red 18%, Canvas); font-weight: 600; }
  tr.selected { outline: 2px solid color-mix(in srgb, CanvasText 50%, transparent); }
  tr.job-row { cursor: pointer; }
  .status { font-family: ui-monospace, monospace; }
  button { font-size: 12px; margin-right: 6px; padding: 4px 10px; cursor: pointer; }
  #detail { margin-top: 20px; }
  #message { color: color-mix(in srgb, red 70%, CanvasText); font-size: 12px; min-height: 16px; }
  .muted { opacity: 0.65; }
  #events td { font-size: 11px; }
</style>
</head>
<body>
<h1>Autonomous Development Orchestrator — Admin</h1>
<div id="message"></div>
<h2>Jobs(HUMAN_INTERVENTION_REQUIRED を優先表示)</h2>
<table>
  <thead><tr><th>Job</th><th>Project</th><th>Status</th><th>Cost Mode</th><th>Commit</th><th>Updated</th></tr></thead>
  <tbody id="jobs"></tbody>
</table>
<div id="detail" hidden>
  <h2 id="detail-title"></h2>
  <div id="actions"></div>
  <h2>Tasks</h2>
  <table><thead><tr><th>Task</th><th>Title</th><th>Status</th><th>Attempts</th><th>Checkpoint</th></tr></thead><tbody id="tasks"></tbody></table>
  <h2>Checkpoints</h2>
  <table><thead><tr><th>ID</th><th>Task</th><th>Gate</th><th>Commit</th><th>Created</th></tr></thead><tbody id="checkpoints"></tbody></table>
  <h2>Interventions</h2>
  <table><thead><tr><th>Reason</th><th>Task</th><th>Note</th><th>Resolution</th><th>Resolved</th></tr></thead><tbody id="interventions"></tbody></table>
  <h2>Events(直近30件)</h2>
  <table id="events-table"><thead><tr><th>Time</th><th>Type</th><th>Task</th><th>Actor</th><th>Detail</th></tr></thead><tbody id="events"></tbody></table>
</div>
<script>
const BASE = '/internal/orchestrator';
let selectedJobId = null;
let latestCheckpoints = [];

function el(id) { return document.getElementById(id); }
function esc(value) {
  return String(value ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
async function api(path, options) {
  const response = await fetch(BASE + path, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || response.statusText);
  return body;
}
async function post(path, payload) {
  el('message').textContent = '';
  try {
    await api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload || {})
    });
    await refresh();
  } catch (error) {
    el('message').textContent = error.message;
  }
}
function actionButtons(job) {
  const actions = [];
  const terminal = ['INPUT_REJECTED', 'PLAN_REJECTED', 'COMPLETED', 'COST_LIMIT_REACHED', 'CANCELLED', 'FAILED_SAFE'];
  if (job.status === 'HUMAN_INTERVENTION_REQUIRED') {
    actions.push(`<button onclick="post('/jobs/${job.id}/resolutions', {resolution:'RESUME', note:'admin resume'})">RESUME</button>`);
    const options = latestCheckpoints.map((cp) => `<option value="${cp.checkpoint_id}">${cp.checkpoint_id} (${cp.gate_status})</option>`).join('');
    actions.push(`<select id="cp-select">${options}</select>
      <button onclick="post('/jobs/${job.id}/resolutions', {resolution:'ROLLBACK_AND_RESUME', checkpoint_id: el('cp-select').value, note:'admin rollback'})">ROLLBACK &amp; RESUME</button>`);
    actions.push(`<button onclick="post('/jobs/${job.id}/resolutions', {resolution:'CANCEL', note:'admin cancel'})">CANCEL TASK &amp; JOB</button>`);
  } else if (job.status === 'PAUSED' || job.status === 'CLOCK_STOPPED') {
    actions.push(`<button onclick="post('/jobs/${job.id}/resume', {reason:'admin resume'})">RESUME</button>`);
  } else if (!terminal.includes(job.status)) {
    actions.push(`<button onclick="post('/jobs/${job.id}/pause', {reason:'admin pause'})">PAUSE</button>`);
    actions.push(`<button onclick="post('/jobs/${job.id}/cancel', {reason:'admin cancel'})">CANCEL</button>`);
  }
  return actions.join(' ');
}
async function refresh() {
  try {
    const jobs = await api('/jobs');
    jobs.sort((a, b) => {
      const aHir = a.status === 'HUMAN_INTERVENTION_REQUIRED' ? 0 : 1;
      const bHir = b.status === 'HUMAN_INTERVENTION_REQUIRED' ? 0 : 1;
      return aHir - bHir || (a.created_at < b.created_at ? 1 : -1);
    });
    el('jobs').innerHTML = jobs.map((job) => `
      <tr class="job-row ${job.status === 'HUMAN_INTERVENTION_REQUIRED' ? 'hir' : ''} ${job.id === selectedJobId ? 'selected' : ''}"
          onclick="selectJob('${job.id}')">
        <td>${esc(job.id)}</td><td>${esc(job.project_name)}</td>
        <td class="status">${esc(job.status)}</td><td>${esc(job.cost_mode)}</td>
        <td class="status">${esc((job.current_commit || '').slice(0, 8))}</td>
        <td class="muted">${esc(job.updated_at)}</td>
      </tr>`).join('');
    if (selectedJobId) await refreshDetail();
  } catch (error) {
    el('message').textContent = error.message;
  }
}
async function selectJob(jobId) {
  selectedJobId = jobId;
  await refresh();
}
async function refreshDetail() {
  const [job, tasks, checkpoints, interventions, events] = await Promise.all([
    api(`/jobs/${selectedJobId}`),
    api(`/jobs/${selectedJobId}/tasks`),
    api(`/jobs/${selectedJobId}/checkpoints`),
    api(`/jobs/${selectedJobId}/interventions`),
    api(`/jobs/${selectedJobId}/events`)
  ]);
  latestCheckpoints = checkpoints;
  el('detail').hidden = false;
  el('detail-title').textContent = `${job.id} — ${job.status}(実費 ¥${job.actual_cost} / 上限 ¥${job.hard_limit})`;
  el('actions').innerHTML = actionButtons(job);
  el('tasks').innerHTML = tasks.map((task) => `
    <tr><td>${esc(task.id)}</td><td>${esc(task.title)}</td><td class="status">${esc(task.status)}</td>
    <td>${task.attempt_count}/${task.max_attempts}</td><td>${esc(task.checkpoint_id ?? '')}</td></tr>`).join('');
  el('checkpoints').innerHTML = checkpoints.map((cp) => `
    <tr><td>${esc(cp.checkpoint_id)}</td><td>${esc(cp.task_id ?? '')}</td><td>${esc(cp.gate_status)}</td>
    <td class="status">${esc(cp.commit_sha.slice(0, 8))}</td><td class="muted">${esc(cp.created_at)}</td></tr>`).join('');
  el('interventions').innerHTML = interventions.map((row) => `
    <tr><td>${esc(row.reason)}</td><td>${esc(row.task_id ?? '')}</td><td>${esc(row.note ?? '')}</td>
    <td>${esc(row.resolution ?? '(未解決)')}</td><td class="muted">${esc(row.resolved_at ?? '')}</td></tr>`).join('');
  el('events').innerHTML = events.slice(-30).reverse().map((event) => `
    <tr><td class="muted">${esc(event.timestamp)}</td><td>${esc(event.type)}</td>
    <td>${esc(event.task_id ?? '')}</td><td>${esc(event.actor)}</td>
    <td class="muted">${esc(JSON.stringify(event.metadata))}</td></tr>`).join('');
}
refresh();
setInterval(refresh, 2000);
</script>
</body>
</html>
```

- [ ] **Step 2: 手動確認**

```bash
npm run serve
```

ブラウザで `http://127.0.0.1:4600/admin` を開き:
- Job 一覧が表示・2秒ごとに更新される
- Job クリックで詳細(tasks/checkpoints/interventions/events)が出る
- PAUSE → RESUME が動く
- (Task 14 のデモ実行後)HIR Job が最上部に赤系強調で表示され、RESUME / ROLLBACK & RESUME / CANCEL が動く

- [ ] **Step 3: Commit**

```bash
git add src/api/admin.html
git commit -m "feat(m1): add zero-dependency admin page for monitoring and intervention"
```

---

### Task 14: m1:demo(全自動デモ)+ ドキュメント更新

**Files:**
- Modify: `src/cli.ts`(`m1:demo` case)
- Modify: `README.md`(M1 セクション追記)
- Modify: `docs/OPERATIONS.md`(M1 運用コマンド追記)
- Test: `npm run m1:verify` がグリーンで完走すること

**Interfaces:**
- Consumes: 全モジュール + HTTP API(resolution はデモ内でも API 経由で投入し、設計書§13 の「API 経由」を満たす)

- [ ] **Step 1: m1:demo を実装**

`src/cli.ts` の switch に追加:

```ts
      case 'm1:demo': {
        const { startServer } = await import('./api/server.js');
        const requestPath = resolve(process.cwd(), 'examples/m1-build-request.json');
        const job = app.jobs.createFromFile(requestPath, 'M1_DEMO');
        const { workspace_path } = app.workspaces.create(job.id, 'M1_DEMO');
        const t1 = app.tasks.createFromFixture(job.id, resolve('examples/m1-fixtures/fixture-1-greet.json'), { actor: 'M1_DEMO' });
        const t2 = app.tasks.createFromFixture(job.id, resolve('examples/m1-fixtures/fixture-2-farewell.json'), {
          actor: 'M1_DEMO', dependencies: [t1.id]
        });
        const t3 = app.tasks.createFromFixture(job.id, resolve('examples/m1-fixtures/fixture-3-broken.json'), {
          actor: 'M1_DEMO', dependencies: [t1.id, t2.id], maxAttempts: 2
        });

        const runResult = app.runner.runJob(job.id, 'M1_DEMO');

        // 人間介入を HTTP API 経由で解決(管理画面と同じ経路)
        const server = await startServer(app, 0);
        const port = server.address().port;
        const response = await fetch(`http://127.0.0.1:${port}/internal/orchestrator/jobs/${job.id}/resolutions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ resolution: 'CANCEL', note: 'M1 demo: cancel intentionally broken task' })
        });
        const resolved = await response.json();
        server.close();

        output({
          job: resolved,
          run_result: { completed: runResult.completed, escalated: runResult.escalated },
          tasks: app.tasks.list(job.id),
          checkpoints: app.store.listCheckpoints(job.id),
          interventions: app.store.listInterventions(job.id),
          event_types: app.jobs.events(job.id).map((event) => event.type),
          git_log: app.git.logOneline(workspace_path)
        });
        break;
      }
```

- [ ] **Step 2: デモを実行して全経路を確認**

Run: `npm run m1:demo`
Expected 出力に含まれること:
- `run_result.completed` = `["TASK-001", "TASK-002"]`、`run_result.escalated` = `"TASK-003"`
- `job.status` = `"CANCELLED"`
- checkpoints 3件(`CP-0001` SEED + `CP-0002` / `CP-0003` TASK_GREEN)
- interventions 1件(reason `REPEATED_FAILURE`、resolution `CANCEL`)
- `event_types` に `ROLLBACK_COMPLETED` ×2、`HUMAN_INTERVENTION` ×2、`TOOL_CALL_ALLOWED` 含む
- `git_log` に seed + feat(TASK-001) + feat(TASK-002) の3コミット(TASK-003 のコミットは無い)

- [ ] **Step 3: m1:verify 全体を確認**

Run: `npm run m1:verify`
Expected: テスト全件 PASS(M0 9件 + M1 全件)+ 上記デモ出力

- [ ] **Step 4: README.md / OPERATIONS.md を更新**

`README.md`: 「実装済み」リストに M1 項目(Workspace・Branch・Command Runner・Checkpoint・Rollback・自律Runner・管理画面)を追記し、「確認」セクションに `npm run m1:verify`、「CLI」セクションに Task 11 のコマンド、`serve` と `http://127.0.0.1:4600/admin` の説明、「M0の範囲外」を「M2以降(Provider Adapter・Planning・Builder…)」へ書き換え。git バイナリ解決(`ORCH_GIT_PATH`)の注記を追加。

`docs/OPERATIONS.md`: 「M1 Operations」セクションを追加 — workspace:create → task:create → job:run の流れ、エスカレーション時の `job:resolve` 3種、`serve` + 管理画面、証拠の場所(`<home>/orchestrator-output/<job_id>/attempts/`)。

- [ ] **Step 5: Commit**

```bash
git add src/cli.ts README.md docs/OPERATIONS.md
git commit -m "feat(m1): add fully automated m1:demo and update docs"
```

---

## 受入テスト対応表(設計書§15)

| ID | 実装タスク |
|---|---|
| M1-AT-001(workspace) | Task 7 |
| M1-AT-002(commit + checkpoint) | Task 9 |
| M1-AT-003(diff なし拒否) | Task 9 |
| M1-AT-004(範囲外拒否) | Task 9 |
| M1-AT-005(allowlist 拒否) | Task 5 |
| M1-AT-006(timeout) | Task 5 |
| M1-AT-007(rollback + 証拠) | Task 9 |
| M1-AT-008(無人完走) | Task 10 |
| M1-AT-009(自動復旧→エスカレーション) | Task 10 |
| M1-AT-010(pause 尊重) | Task 10 |
| M1-AT-011(resolution 3種) | Task 10(ROLLBACK_AND_RESUME は RESUME/CANCEL テストに準ずる実装。resolve 内で実装済み) |
| M1-AT-012(HTTP API) | Task 12 |
| M1-AT-013(永続性) | Task 10(DB 再オープンテストをテストコード付きで含む) |

## 実行順序と依存

```
Task 1(DB/Store) → Task 2(task domain) → Task 3(glob) → Task 4(git)
  → Task 5(commands) → Task 6(fixtures) → Task 7(workspace)
  → Task 8(tasks) → Task 9(checkpoints) → Task 10(runner)
  → Task 11(CLI) → Task 12(API) → Task 13(admin) → Task 14(demo/docs)
```

直列実行を前提とする(各タスクが前タスクの Produces に依存)。
