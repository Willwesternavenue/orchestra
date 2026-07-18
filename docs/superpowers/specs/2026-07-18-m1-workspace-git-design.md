# M1 設計書: Workspace・Git・自律Runner・管理画面

- 作成日: 2026-07-18
- 正本仕様: `docs/AUTONOMOUS_ORCHESTRATOR_SPEC_v0.2.md` §28 M1
- 前提: M0 完了(Job状態機械・SQLite永続化・イベントログ・CLI)
- ステータス: 設計確定待ち

---

## 1. 目的と設計原則

M1 の仕様上の完了条件は「サンプルRepoで Task Commit と Rollback 成功」(§28)。

本設計ではこれに加え、以下を M1 の設計原則として明文化する。

**Management by Exception(例外による管理)**

- 平常時: オーケストレーターは人間の承認なしで全タスクを自律実行する
- 例外時のみ停止: 再試行上限到達・rollback失敗・状態不整合のとき `HUMAN_INTERVENTION_REQUIRED` へ遷移し、ワークスペースを保存して安全停止する
- 人間は管理画面または CLI から状況を確認し、resolution(再開・ロールバック再開・中止)を入力する
- 承認ゲートは置かない。問題がない限り止まらない

この原則は仕様 §3.3(AI自己申告を使わない)、§7(状態機械)、§23(人間介入)と整合する。

## 2. スコープ

### 実装する

| 項目 | 仕様根拠 |
|---|---|
| Template 展開・隔離ワークスペース作成 | §12.1, §28 |
| Branch 作成(`build/<job_id>`)・初期タグ | §13.1, §13.2 |
| Command Runner(allowlist・timeout・イベント記録) | §12.3 |
| Task Commit・Checkpoint 記録 | §13.3, §13.4 |
| Rollback(reset + 保護パス除外 clean + 証拠保存) | §13.5 |
| Task 状態機械(M1 サブセット) | §8 |
| 自律 Runner(`job:run`: 全タスク無人実行・失敗時自動復旧・上限でエスカレーション) | §3.2, §16.3, §23 |
| 薄い HTTP API + 管理画面(監視・介入のみ) | §24 |
| `human_interventions` 記録 | §25.8 |
| フィクスチャ適用型サンプルテンプレート + 全自動デモ | §28 完了条件 |

### 実装しない(後続へ)

- AI Agent・Planning・Plan Validator(M2)
- 実 AI Builder・Test Runner のサービス/DB ライフサイクル(M3)
- エラー分類・Fingerprint・Repair Agent・Cost Ledger(M4)
- Gate Engine・Security Scan・Packaging(M5)
- ネットワークの OS レベル強制(§31 保留事項。M1 は allowlist をポリシーとして記録・判定するのみ)
- Rollback 手順のうちテスト用 DB 破棄・再構築(§13.5 手順4-5。アプリ DB が M3 まで存在しないため。**M3 で必ず追加する**)
- 実テンプレート(nextjs-supabase-standard-v1)の npm ci 展開(ネットワーク前提のため M3 以降)

## 3. 運用モデル

```
job:create → workspace:create → task:create(×N) → job:run
                                                    │
                          ┌─────────────────────────┤
                          │ タスクごとのループ        │
                          │  PAUSED確認 → フィクスチャ適用
                          │  → completion command 実行
                          │  → 成功: commit + checkpoint → 次タスクへ
                          │  → 失敗: 証拠保存 → rollback → 再試行
                          │     attempt上限到達 → HUMAN_INTERVENTION_REQUIRED で停止
                          └─────────────────────────┘
                                                    │
        全タスク COMMITTED → イベント ALL_TASKS_COMPLETED を記録し終了
        (Job 状態は TASK_COMMITTED のまま。INTEGRATION_TESTING 以降は M2+)
```

- Runner は各タスク開始前に Job 状態を再読込し、`PAUSED` / `CLOCK_STOPPED` / 終端状態ならループを静かに抜ける(pause の実効性)
- `HUMAN_INTERVENTION_REQUIRED` からの復帰は既存の状態機械どおり(`READY` / `TASK_RUNNING` / `CANCELLED` / `FAILED_SAFE`)
- resolution は `RESUME`(現状から再開)/ `ROLLBACK_AND_RESUME`(指定 checkpoint へ戻して再開)/ `CANCEL` の3種

## 4. モジュール構成

既存の class ベース・単一トランザクション・`// @ts-nocheck` パターンを踏襲する。

```
src/
  workspace/workspace-manager.ts    ワークスペース作成・テンプレート展開
  commands/command-runner.ts        allowlist 強制・timeout・実行イベント記録
  git/git-runner.ts                 システム git の薄いラッパ(child_process)
  git/checkpoint-service.ts         commit + checkpoint 記録 + rollback
  tasks/task-service.ts             Task CRUD・状態機械・フィクスチャ適用
  execution-plane/build-runner.ts   自律実行ループ(job:run 本体)
  api/server.ts                     Node 組込み http による内部 API
  api/admin.html                    管理画面(静的 HTML 1枚)
```

- Control Plane(JobService)と Execution Plane(build-runner 以下)はインターフェース分離を維持する(§4.2)
- git 操作は system git を `child_process.spawnSync` で呼ぶ。npm 依存を増やさない

## 5. データモデル(migration version 2)

### tasks(§25.2)

```sql
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  type TEXT NOT NULL,               -- M1 は 'FEATURE' | 'BOOTSTRAP' のみ使用
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  dependencies_json TEXT NOT NULL,  -- task_id の配列
  allowed_write_globs_json TEXT NOT NULL,
  forbidden_globs_json TEXT NOT NULL,
  completion_commands_json TEXT NOT NULL,
  fixture_path TEXT,                -- M1 固有: 適用する差分定義
  max_attempts INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  cost_budget REAL,
  actual_cost REAL NOT NULL DEFAULT 0,
  checkpoint_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

### checkpoints(§13.4, §25.6)

```sql
CREATE TABLE checkpoints (
  checkpoint_id TEXT PRIMARY KEY,   -- CP-0001 形式(Job 内連番)
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  task_id TEXT,
  commit_sha TEXT NOT NULL,
  gate_status TEXT NOT NULL,        -- M1 は 'TASK_GREEN' | 'SEED'
  created_at TEXT NOT NULL
);
```

### human_interventions(§25.8)

```sql
CREATE TABLE human_interventions (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  task_id TEXT,
  reason TEXT NOT NULL,             -- REPEATED_FAILURE | DATA_LOSS_RISK | ...(§23.1)
  resolution TEXT,                  -- RESUME | ROLLBACK_AND_RESUME | CANCEL
  checkpoint_id TEXT,
  direct_code_edit INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  operator TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
```

既存カラムの活用: `jobs.branch_name` / `jobs.current_commit` に M1 で初めて値が入る。`events.task_id` は既存。

## 6. Task 状態機械(M1 サブセット)

```
PENDING → READY → RUNNING → VERIFYING → PASSED → COMMITTED
                                └→ FAILED →(rollback)→ READY(再試行)
                                            └→ ESCALATED(attempt 上限)
```

- `BLOCKED` は依存タスクが未 COMMITTED の場合に READY への遷移を保留する形で表現(明示状態としても持つ)
- `REPAIRING` / `FLAKY` / `SKIPPED` は M4 で追加
- Task の状態遷移も Job と同様に決定論的な遷移表 + イベント記録(同一トランザクション)で管理する

## 7. Workspace Manager

- ルート: `<storage.home_path>/workspaces/<job_id>/repo`
- 手順: テンプレートディレクトリをコピー展開 → `git init` → 全ファイルを初期コミット → タグ `seed/template-created` → ブランチ `build/<job_id>` 作成・checkout → checkpoint(`gate_status: 'SEED'`)記録 → `jobs.branch_name` / `current_commit` 更新 → イベント `WORKSPACE_CREATED`
- Job 状態遷移: `INPUT_VALIDATING → WORKSPACE_PREPARING → PLANNING → READY` を workspace:create が順に進める(M1 では PLANNING は通過のみ。実 Planning は M2)
- 既存ワークスペースがある場合はエラー(上書きしない)
- 入力仕様ファイルはワークスペース外に置き読み取り専用として扱う(§12.2)

## 8. Command Runner

```ts
run({ cwd, command, args, timeoutMs, allowedCommands, jobId, taskId, actor })
```

- **allowlist 判定**: `command + args` の先頭列が許可パターンに一致しない場合、実行せず `TOOL_CALL_DENIED` イベント(コマンド・Task・actor を記録)を残しエラーを返す(§12.4)
- **許可時**: `spawnSync` で実行し stdout / stderr / exit code / 所要時間を捕捉、`TOOL_CALL_ALLOWED` イベントを記録
- **timeout**: 超過時は kill し `TIMEOUT` として失敗扱い
- **ネットワーク**: テンプレートの `network-allowlist.json` を読み込みイベント metadata に添付するのみ。OS レベルの強制はしない(§31 保留、本設計 §2 のとおり延期)
- **オーケストレーター専用操作**(`git reset --hard` / `git clean` / タグ作成)は allowlist に含めず、checkpoint-service が git-runner を直接呼ぶ(§12.3)。将来 Agent に渡す allowlist と物理的に分離しておく

## 9. Checkpoint / Commit

`commitTask(jobId, taskId)`:

1. `git status --porcelain` で変更を取得
2. **変更ファイルが `allowed_write_globs` 内に収まっているか検証**。範囲外変更があれば commit 拒否 → タスク失敗(§8.3)
3. **diff が空なら commit 拒否**(§8.3「Git diff が存在」)
4. `git add <許可範囲>` → 規約メッセージで commit(§13.3 形式: `feat(TASK-xxx): <title>` + Job ID)
5. sha 取得 → `checkpoints` 挿入 + `CHECKPOINT_CREATED` イベント + `jobs.current_commit` / `tasks.status = COMMITTED` / `tasks.checkpoint_id` 更新(DB 側は同一トランザクション)

## 10. Rollback

`rollbackToCheckpoint(jobId, checkpointId, { taskId, reason })`:

1. 失敗 Attempt の `git diff`・未追跡ファイル一覧・コマンドログを `<home>/orchestrator-output/<job_id>/attempts/<task_id>-<attempt>/` へ保存(証拠保全、§13.5 手順1)
2. `git reset --hard <checkpoint.commit_sha>`
3. 保護パス(`orchestrator-output/**` は workspace 外のため対象外、`.git/**`)を除外して `git clean -fd`
4. (M1 省略: テスト用 DB 破棄・再構築 — §2 のとおり M3 へ)
5. Smoke: `git status --porcelain` が空であること・HEAD が checkpoint sha と一致することを確認
6. イベント `ROLLBACK_STARTED` / `ROLLBACK_COMPLETED`。手順 2-5 のいずれかが失敗した場合は `ROLLBACK_FAILED` を記録し、reason `DATA_LOSS_RISK` で `HUMAN_INTERVENTION_REQUIRED` へ即遷移

## 11. 自律 Runner(build-runner)

`runJob(jobId)`:

```
loop:
  job 再読込。PAUSED / CLOCK_STOPPED / 終端状態 → return(静かに停止)
  次の実行可能タスク(依存が全て COMMITTED の READY タスク)を取得
  なければ: 全タスク COMMITTED なら ALL_TASKS_COMPLETED イベント → return
  Job を TASK_RUNNING へ、タスクを RUNNING へ
  フィクスチャ適用(fixture_path の差分を allowed_write_globs 内に書込み)
  Job を TASK_VERIFYING へ。completion_commands を Command Runner で順次実行
  全成功 → commitTask → Job を TASK_COMMITTED へ → loop 継続
  失敗 → attempt_count++
    attempt_count < max_attempts:
      rollbackToCheckpoint(直近 checkpoint) → タスクを READY に戻す → loop 継続
    attempt_count >= max_attempts:
      rollback 実行 → human_interventions へ reason REPEATED_FAILURE を記録
      → Job を HUMAN_INTERVENTION_REQUIRED へ → return
```

- 逐次実行のみ(Writer は常に1、§3.1)。並列実行はスコープ外
- resolution 処理(`resolveIntervention`): `RESUME` → Job を READY へ戻し runner 再実行可能に / `ROLLBACK_AND_RESUME` → 指定 checkpoint へ rollback 後 READY へ / `CANCEL` → CANCELLED。いずれも `human_interventions.resolution` / `resolved_at` を更新し `HUMAN_INTERVENTION` イベントを記録(§23.4 の全 Gate 再実行は Gate が存在する M5 で導入)

## 12. HTTP API + 管理画面

### API(src/api/server.ts、Node 組込み http のみ)

| Method | Path | 動作 |
|---|---|---|
| GET | `/internal/orchestrator/jobs` | Job 一覧 |
| GET | `/internal/orchestrator/jobs/:id` | Job 詳細 |
| GET | `/internal/orchestrator/jobs/:id/events` | イベント一覧 |
| GET | `/internal/orchestrator/jobs/:id/tasks` | タスク一覧 |
| GET | `/internal/orchestrator/jobs/:id/checkpoints` | checkpoint 一覧 |
| POST | `/internal/orchestrator/jobs/:id/pause` | 一時停止 |
| POST | `/internal/orchestrator/jobs/:id/resume` | 再開 |
| POST | `/internal/orchestrator/jobs/:id/cancel` | 取消し |
| POST | `/internal/orchestrator/jobs/:id/resolutions` | 人間判断入力(§24.7) |
| GET | `/admin` | 管理画面 HTML |

- バインドは `127.0.0.1` のみ。認証なし(ローカル専用、Phase 0A の範囲)
- 既存 JobService / TaskService / CheckpointService の薄い wrapper とし、業務ロジックを持たない(§24.8)
- 起動: `npm run cli -- serve --port 4600`

### 管理画面(src/api/admin.html、依存ゼロの静的 HTML 1枚)

- 2秒間隔のポーリングで API を fetch
- 表示: Job 一覧(状態・cost_mode・進捗)/ Job 詳細(タスク一覧と各状態・checkpoint 一覧・イベントタイムライン・コスト情報)
- `HUMAN_INTERVENTION_REQUIRED` の Job は一覧最上部に強調表示し、介入理由と証拠パスを表示
- 操作ボタン: pause / resume / cancel / resolution(RESUME・ROLLBACK_AND_RESUME + checkpoint 選択・CANCEL)。**コードや仕様の編集機能は置かない**(監視と介入のみ)
- フレームワーク・ビルド工程なし。React 等の導入は Phase 0B 以降の判断に委ねる

## 13. サンプルテンプレートとフィクスチャ

### templates/m1-fixture-sample/

依存ゼロの極小 Node パッケージ。`npm ci` 不要 = ネットワーク不要(M0 の「外部 npm 依存なし」方針と整合)。

```
templates/m1-fixture-sample/
  package.json          -- scripts: check(node --check), test(node --test)
  src/index.js
  tests/index.test.js
```

### フィクスチャ定義(examples/m1-fixtures/)

```json
{
  "fixture_version": "0.1",
  "description": "add greet function",
  "files": [
    { "path": "src/greet.js", "content": "..." },
    { "path": "tests/greet.test.js", "content": "..." }
  ]
}
```

- `task-service.applyFixture` が files を書込む。書込み前に全 path が `allowed_write_globs` 内であることを検証
- 成功フィクスチャ2件 + **意図的失敗フィクスチャ1件**(テストが落ちる差分)を用意

### m1:demo(全自動・人間入力ゼロ)

1. Job 作成 → workspace 作成(template 展開・branch・SEED checkpoint)
2. タスク3件登録(成功2・失敗1、失敗タスクは `max_attempts: 2`)
3. `job:run` → タスク1・2 が自律 commit、タスク3 が失敗 → 自動 rollback → 再試行 → 上限 → `HUMAN_INTERVENTION_REQUIRED`
4. デモスクリプトが resolution `CANCEL` を API 経由で投入 → Job は CANCELLED で終了(タスク単位の取消しは §23.2 にあるが M2 以降で導入)
5. 最終出力: タスク状態・checkpoint 一覧・イベントタイムライン・rollback 後の git log / status を JSON で表示

これにより「自律完走・自動復旧・エスカレーション・人間介入・監査ログ」の全経路をワンコマンドで実証する。

## 14. CLI 追加コマンド

```
workspace:create <JOB_ID>
task:create <JOB_ID> --fixture <path> [--max-attempts N] [--depends TASK-ID,...]
task:list <JOB_ID>
job:run <JOB_ID>
job:resolve <JOB_ID> --resolution RESUME|ROLLBACK_AND_RESUME|CANCEL [--checkpoint CP-xxxx] [--note "..."]
checkpoint:list <JOB_ID>
serve [--port 4600]
m1:demo
m1:verify   (= npm test && m1:demo)
```

## 15. 受入テスト(node:test、M0 と同一方式)

| ID | 検証内容 |
|---|---|
| M1-AT-001 | テンプレートから隔離ワークスペースを作成し branch・SEED checkpoint・タグが揃う(ORCH-AT-003) |
| M1-AT-002 | 成功タスクで commit・checkpoint 生成・タスク状態 COMMITTED・`jobs.current_commit` 更新 |
| M1-AT-003 | diff 無しのタスクは commit 拒否 |
| M1-AT-004 | `allowed_write_globs` 範囲外の変更は commit 拒否されタスク失敗 |
| M1-AT-005 | allowlist 外コマンドは実行されず `TOOL_CALL_DENIED` を記録 |
| M1-AT-006 | Command Runner の timeout でプロセス kill・失敗扱い |
| M1-AT-007 | rollback で checkpoint へ復元・非保護の未追跡ファイル除去・証拠が保存される(ORCH-AT-008) |
| M1-AT-008 | `job:run` が複数タスクを依存順に無人完走し ALL_TASKS_COMPLETED を記録 |
| M1-AT-009 | 失敗タスクが自動 rollback → 再試行 → 上限で HUMAN_INTERVENTION_REQUIRED へ遷移し human_interventions が記録される |
| M1-AT-010 | pause 中の Job は runner が次タスクへ進まない |
| M1-AT-011 | resolution RESUME / ROLLBACK_AND_RESUME / CANCEL がそれぞれ正しく状態を進める |
| M1-AT-012 | HTTP API が Job / tasks / events を返し、POST 操作が CLI と同一結果になる |
| M1-AT-013 | DB 再オープン後も tasks / checkpoints / human_interventions が永続 |

## 16. リスク・注意点

- **system git への依存**: 実行環境に git が必要になる(M0 は Node のみで完結していた)。`workspace:create` 実行時に `git --version` を確認し、無ければ明確なエラーを返す
- **glob 判定**: 依存ゼロ方針のため glob マッチャを自前実装する(`**` / `*` のみサポートの最小実装)。複雑なパターンは M2 以降で必要になった時に再評価
- **HTTP API の認証なし**: 127.0.0.1 バインドで許容(Phase 0A)。外部公開は明示的に禁止と README に記載
- **demo の並行実行**: SQLite WAL + busy_timeout で単一プロセス内は安全。`max_concurrent_jobs: 1` を runner でも守る(同時に別 Job を run しようとしたら拒否)

## 17. M1 完了条件(仕様 §28 との対応)

- サンプル Repo(m1-fixture-sample)で Task Commit 成功 ✅ M1-AT-002
- Rollback 成功 ✅ M1-AT-007
- 加えて本設計の追加要求: 無人完走(M1-AT-008)・例外時のみ人間介入(M1-AT-009〜011)・管理画面からの監視/介入(M1-AT-012)
