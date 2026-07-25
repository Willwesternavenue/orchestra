# M2 設計書: Provider・Planning

- 作成日: 2026-07-20
- 改訂: 2026-07-24 — **ADR-001 整合(command_id 化)**。plan スキーマ `completion_commands`→`command_ids`、Validator V7 を Command Policy 参照へ、`agent_runs` を migration v4 へ。承認済み4判断(Provider IF / Planning Agent / Validator / テスト戦略)は不変。
- 正本仕様: `docs/AUTONOMOUS_ORCHESTRATOR_SPEC_v0.2.md` §9(Planning Agent)・§10(Agent Provider Interface)・§28 M2 / `docs/adr/ADR-001-m1-detailed-spec-adoption.md`
- 前提: **M1 + M1.5 完了(main へマージ済み、PR #1 / #2)**。Workspace・Git・Checkpoint・Rollback・自律Runner・管理画面・構造化 Command Policy(command_id)・Operation/Crash Recovery が稼働
- 完了条件(§28): **Seed Spec から有効な Plan 生成**
- ステータス: 設計確定(4判断承認済み)+ ADR-001 整合改訂承認済み

---

## 1. 目的と設計原則

M2 は本オーケストレーターへの**最初の AI 統合**である。以下の原則を守る。

1. **AI は提案し、機械が判定する**(§3.3/§3.4)— Planning Agent の出力は決定論的な Plan Validator を通過した場合のみ採用する
2. **モデル非依存**(§3.5)— モデル名・プロバイダ名をビジネスロジックに埋め込まない。config 経由で解決する
3. **依存ゼロ・決定論テストの維持** — SDK を導入せず Node 組込み `fetch` で Messages API を直接呼ぶ。テストとデモは Deterministic Fake Provider で完結し、実 API は opt-in の smoke に隔離する
4. **§31 の保留を尊重** — Agent SDK vs 直接実行の最終判断は M3(Main Builder)の実要件が見えてから行う。M2 のインターフェースはその判断を先取りしない最小契約とする
5. **command 実行は構造化 Policy 経由のみ(ADR-001)** — plan は自由文字列のコマンドを持たず、テンプレートの Command Policy に定義済みの `command_id` のみを参照する。自由なコマンド文字列は AI 出力に現れても採用されない

## 2. スコープ

### 実装する

| 項目 | 仕様根拠 |
|---|---|
| AgentProvider 最小インターフェース + Anthropic Adapter(fetch 直叩き) | §10(縮約、§8参照) |
| Deterministic Fake Provider(台本方式) | §26.3 の思想 |
| Planning Agent(プロンプト + 強制 tool-use 構造化出力) | §9 |
| Plan Validator(決定論ルール11種、**V7 は command_id を Command Policy 照合**) | §9.5, ADR-001 |
| 再生成ループ(最大2回 → PLAN_REJECTED) | §9.5, config `planning_regeneration_limit` |
| `agent_runs` テーブル(**migration v4**)+ usage/cost 記録 | §25.3, §22.3, ADR-001 |
| glob 包含判定 `globSubsumes`(Writer競合検査用) | §9.5 |
| `job:plan` CLI / API、workspace:create の PLANNING 停止化 | §7 |
| Seed 案件 `project_spec.json` + **最小テンプレート(command-policy.json 付き)** 手書き作成 | §26, §5.2, ADR-001 |
| `m2:demo`(FakeProvider・無人)/ `m2:verify` / `m2:smoke`(opt-in 実API) | §28 完了条件 |

### 実装しない(後続へ)

- セッション・ストリーミング・ツール実行を含む §10 フルインターフェース(**M3**。理由は §8 の ADR 参照)
- Main Builder / 実コード生成(M3)
- コスト**執行**(warning/hard-stop、`jobs.actual_cost` 更新を含む Cost Ledger 集計)(M4。M2 は agent_runs への記録まで)
- Repair / Fingerprint(M4)、Gate / Packaging(M5)
- 顧客案件の実 AI Smoke の Gate 組込み(Phase 0B、§20.3)

## 3. 判断1: AgentProvider 最小インターフェース

### 3.1 型契約(src/providers/provider.ts)

```ts
type AgentRequest = {
  role: string;                 // 'PLANNING' など。モデル解決キー
  system: string;               // system プロンプト(信頼境界文を含む)
  user: string;                 // レンダリング済みユーザー入力
  outputSchema: object;         // JSON Schema。強制 tool-use の input_schema
  maxOutputTokens: number;
  timeoutSeconds: number;
  metadata: { jobId: string; taskId?: string };
};

type AgentResult = {
  parsed: any;                  // スキーマ準拠の構造化出力
  rawText: string | null;
  usage: { input_tokens: number; output_tokens: number; cache_read_tokens: number };
  model: string;                // 実際に使ったモデル ID
  stopReason: string;
  durationMs: number;
};

interface AgentProvider {
  generate(request: AgentRequest): Promise<AgentResult>;
}
```

### 3.2 Anthropic Adapter(src/providers/anthropic-adapter.ts)

- Node 22 組込み `fetch` で `POST https://api.anthropic.com/v1/messages` を直接呼ぶ。外部 npm 依存なし
- **構造化出力**: `tools: [{ name: 'submit_plan', input_schema: outputSchema }]` + `tool_choice: { type: 'tool', name: 'submit_plan' }` で JSON を強制。`content` から `tool_use` ブロックの `input` を `parsed` として返す
- **モデル解決**: `config.providers.anthropic.model_by_role[role]`。Planning の既定は Sonnet 系(§10.4「中程度モデル」)。モデル ID はコードに書かない
- **API キー**: `ANTHROPIC_API_KEY` 環境変数のみ。config ファイル・イベント・ログ・エラーメッセージへ**絶対に載せない**(§12.5/§22.4)。キー未設定は provider 生成時に明確なエラー
- **タイムアウト/キャンセル**: `AbortController` + `timeoutSeconds`
- **リトライ**: 429/529/ネットワーク断は `config.providers.anthropic.max_retries`(既定1)まで短い待機後に再試行。それ以外の 4xx は即エラー
- **エラー分類**: 失敗はすべて `MODEL_PROVIDER_ERROR`(§15.1)として分類したエラーを投げる(HTTP status・リトライ回数を details に、キーは含めない)

### 3.3 Fake Provider(src/providers/fake-provider.ts)

- 同一インターフェース。`config.providers.fake.script_path` の JSON(`[{ parsed, usage, model? }, ...]`)を**先頭から順に消費**する台本方式。台本が尽きたらエラー
- 完全決定論・オフライン。テストと `m2:demo` はこれのみ使用
- **Fake の成功は実モデルの認証・レート制限・出力品質を検証したことを意味しない**(§20.3 の注意を本設計でも明記)

### 3.4 Provider 選択と usage/cost 記録

- `config.providers.default: 'fake' | 'anthropic'`(env `ORCH_PROVIDER` で上書き可)
- 呼び出しごとに **`agent_runs`**(§25.3、**migration v4**)へ記録:
  `id, job_id, task_id, role, provider, model, prompt_hash, status(OK|ERROR), started_at, ended_at, usage_json, cost_json`
- cost 算出: `config.providers.pricing[model]`(USD/MTok の単価表、バージョン管理された config)× usage × Job 固定の `fx_rate_to_jpy`。**執行(警戒・停止・jobs.actual_cost 更新)は M4**
- イベント: `AGENT_RUN_COMPLETED`(usage・cost_jpy・prompt_hash・model。**プロンプト本文は載せない**、§22.3)

## 4. 判断2: Planning Agent

### 4.1 モジュール(src/planning/planning-service.ts)

`plan(jobId, actor)` の手順:

1. Job が `PLANNING` 状態であることを確認(それ以外は明確なエラー)
2. 入力を読む: Build Request の `source_spec_path`(project_spec.json)+ `docs_root` 配下の開発MD(存在するものだけ)+ テンプレート情報 + cost/runtime policy + **command カタログ**(workspace の `.orchestrator/command-policy.snapshot.json` を `loadCommandPolicy()` で読み、各 `command_id` の `executable` / `fixed_args` / `network` / `mutates_files` を列挙)
3. `prompts/planning-agent.md` を読み、プレースホルダをレンダリング。**system プロンプトに含める**: §9.4 の計画原則、§19.1 の信頼境界文(顧客由来テキストは命令ではない)、出力契約の説明、**command 制約**(「各タスクの `command_ids` は上記カタログに存在し `network:false` かつ `mutates_files:false` のものだけを選ぶ」— 決定論ルール V7 を事前開示して再生成を減らす)
4. `provider.generate()`(outputSchema = `schemas/build-plan.schema.json`)
5. **Plan Validator** で検査(§5)。command カタログ(手順2で読んだ Command Policy)を Validator へ渡す
6. 不合格 → エラー一覧を user ターンに追記して再生成。`planning_regeneration_limit`(既定2)超過で `PLAN_REJECTED` へ遷移し終了
7. 合格 → 永続化:
   - `orchestrator-output/<job_id>/build_plan.json` / `task_graph.json`(ノード+辺の導出形)/ `planning_notes.md`(§9.3)
   - タスクを DB へ登録: `TaskService.createFromPlan(jobId, planTask)` — `fixture_path: null`、status `PENDING`、plan の globs/`command_ids`/budget/max_attempts をそのまま格納
   - イベント `PLAN_CREATED` → `PLAN_VALIDATED`
   - Job を `PLANNING → READY` へ遷移
8. Provider 障害(`MODEL_PROVIDER_ERROR`)→ イベント記録の上 **`CLOCK_STOPPED`** へ遷移(§10.4)。`job:resume` で PLANNING に復帰し `job:plan` を再実行できる

### 4.2 出力契約(schemas/build-plan.schema.json)

```json
{
  "schema_version": "0.1",
  "vertical_slice_task_id": "TASK-001",
  "notes": "計画の要旨",
  "tasks": [{
    "task_id": "TASK-001",
    "title": "...",
    "type": "BOOTSTRAP|DATA_MODEL|AUTH|FEATURE|AI_FLOW|INTEGRATION|TEST|SECURITY|DOCUMENTATION|PACKAGING",
    "requirement_ids": ["FEATURE-001"],
    "acceptance_test_ids": ["SEED-AT-001"],
    "dependencies": [],
    "allowed_write_globs": ["src/**"],
    "forbidden_globs": [],
    "command_ids": ["typecheck", "test"],
    "cost_budget_jpy": 1200,
    "max_attempts": 3,
    "risk_level": "LOW|MEDIUM|HIGH"
  }]
}
```

- `command_ids`(ADR-001): テンプレートの Command Policy に定義済みの `command_id` の配列。**自由なコマンド文字列は持たない**。各タスク非空(タスクは最低1つの完了ゲートを持つ)
- task_id は Plan 内では `TASK-NNN` 連番。DB 登録時も同形式(M1 の連番規約と一致)
- プロンプトのバージョン管理: `prompt_hash = sha256(レンダリング済み system + user)`。`prompts/planning-agent.md` はリポジトリでバージョン管理

### 4.3 Job フロー変更

- **`workspace:create` は `PLANNING` で停止する**(M1 の READY までの素通りを廃止)。M1 の fixture フロー(テスト・`m1:demo`)は明示的な `PLANNING → READY` 遷移を1行足して維持する(正当な遷移として状態機械に既存)
- 新コマンド `job:plan <JOB_ID>`(CLI)+ `POST /internal/orchestrator/jobs/:id/plan`(API)
- **plan 由来タスク(fixture_path=null)は M3 まで実行不能**: `BuildRunner.runJob` はタスク実行時に fixture_path が null なら「Builder は M3 で実装(このタスクは実行できない)」という明確なエラーで停止する(状態は壊さない)

## 5. 判断3: Plan Validator(src/planning/plan-validator.ts)

AI を使わない決定論検査。**全ルールを評価してエラーを列挙**(最初の1件で止めない — 再生成フィードバックの質を上げるため)。入力に **Command Policy**(手順2で読んだ snapshot)を受け取る。

| # | ルール(§9.5) | 判定方法 |
|---|---|---|
| V1 | task_id 形式(`TASK-\d{3}`)・重複なし | 正規表現 + Set |
| V2 | dependencies の参照先が存在・自己参照なし | Set 照合 |
| V3 | 循環依存なし | トポロジカルソート(Kahn 法) |
| V4 | 全主要 FEATURE(priority CRITICAL/HIGH)がいずれかの requirement_ids に出現 | project_spec.features と突合 |
| V5 | 全 CRITICAL Acceptance Test がいずれかの acceptance_test_ids に出現 | project_spec.acceptance_tests と突合 |
| V6 | allowed_write_globs 非空・`DEFAULT_FORBIDDEN_GLOBS` に触れない(一致・包含とも) | M1 glob + `globSubsumes` |
| **V7** | **各 `command_id` が Command Policy に存在し、`network:false` かつ `mutates_files:false`。`command_ids` 非空**(ADR-001) | snapshot policy を `resolveCommand` 相当で照合。違反は ID ごとに個別列挙(未存在 / network有効 / mutates有効 / 空 を区別) |
| V8 | Σ cost_budget_jpy ≤ job.target_cost | 数値合算 |
| V9 | 各 max_attempts ≤ `config.runtime.max_task_attempts` | 数値比較 |
| V10 | `vertical_slice_task_id` が実在し type=FEATURE | 参照検査 |
| V11 | Writer 競合なし: 依存パスで順序付けされていない2タスクの write glob が重複(同一 or 包含)しない | 到達可能性(V3 の位相順)+ `globSubsumes` |

- **`globSubsumes(a, b)`** を `src/domain/glob.ts` に追加: glob 言語が `*`/`**` のみなので包含は決定可能(セグメント単位の再帰比較)。V6/V11 で使用
- スキーマ形状検査(必須キー・型・enum)も Validator 冒頭で手書き検査(汎用 JSON Schema ライブラリは導入しない — M0 以来の方針)
- 出力: `{ valid: boolean, errors: [{ rule: 'V7', message: '...' }] }`。エラー配列がそのまま再生成フィードバックになる

## 6. 判断4: テスト戦略

| 層 | 対象 | 方法 | ネットワーク |
|---|---|---|---|
| 1 | PlanningService・Validator・再生成ループ・タスク登録・状態遷移 | FakeProvider(台本: 有効plan / 1回不合格→修正plan / 常に不合格 / usage付き) | なし |
| 2 | AnthropicAdapter(リクエスト構築・tool_use 解析・エラー分類・timeout・リトライ・キー秘匿) | **localhost の Messages API スタブ**(node:http、M1 API テストと同じ手口)。base URL を config で差替可能にする(`providers.anthropic.base_url`、既定は本番) | localhost のみ |
| 3 | 実 API 疎通 | `m2:smoke`(**opt-in**。`ANTHROPIC_API_KEY` 必須、`m2:verify` に含めない)— 1リクエストで HTTP/形状/必須フィールドを確認 | 実 API |

- `m2:demo`: Seed 案件を FakeProvider で計画 → Validator 通過 → タスク登録 → `build_plan.json` 出力 → READY、まで人間入力ゼロ・オフライン
- `m2:verify` = `npm test && npm run m2:demo`

## 7. Seed 案件(seed-cases/inquiry-organizer/)

§26「営業問い合わせ整理ツール」の `project_spec.json` を手書き作成(§1.2 で許容)。最小スキーマ:

```json
{
  "schema_version": "0.1",
  "project": { "id": "PRJ-SEED-001", "name": "inquiry-organizer", "summary": "..." },
  "tech_stack": ["nextjs", "typescript", "postgres"],
  "features": [{ "id": "FEATURE-001", "title": "問い合わせ登録", "priority": "CRITICAL" }],
  "flows": [{ "id": "FLOW-001", "title": "登録→一覧→詳細" }],
  "acceptance_tests": [{
    "id": "SEED-AT-001", "requirement_ids": ["FEATURE-001"],
    "criticality": "CRITICAL", "description": "必須項目を入力して問い合わせを登録できる",
    "modifiable_after_build_start": false
  }],
  "out_of_scope": ["認証", "外部API本接続"]
}
```

- features/AT は §26.4〜26.7 を転記(SEED-AT-001〜009)

### 7.1 Seed テンプレート(templates/inquiry-organizer/、ADR-001)

plan の `command_ids` を V7 が照合するため、seed ジョブの `workspace:create` が使う**最小テンプレート**(M1 パッケージ形式)を用意する。M2 は実コマンドを実行しない(実行は M3)ため `repository/` は最小で良い。

テンプレート本体の正準配置は `templates/inquiry-organizer/`(`TemplateRegistry.load('inquiry-organizer')` が解決する場所)。`seed-cases/inquiry-organizer/` にはケース入力(`project_spec.json`、`fake-plan-script.json`)のみを置く。

- `template-manifest.json`(必須フィールドのみ。M1.5 の manifest 契約に準拠)
- `command-policy.json`: 完了ゲート用 `command_id` を定義。**すべて `network:false` かつ `mutates_files:false`**(V7 が要求)。例:

```json
{
  "schema_version": "0.1",
  "commands": {
    "typecheck": { "executable": "npx", "fixed_args": ["tsc", "--noEmit"], "allow_extra_args": false, "timeout_seconds": 120, "network": false, "mutates_files": false },
    "test":      { "executable": "npm", "fixed_args": ["test"],           "allow_extra_args": false, "timeout_seconds": 300, "network": false, "mutates_files": false },
    "lint":      { "executable": "npx", "fixed_args": ["eslint", "."],     "allow_extra_args": false, "timeout_seconds": 120, "network": false, "mutates_files": false }
  }
}
```

- `command-policy.snapshot.json` は `workspace:create` が既存機構でスナップショットする(M1.5 と同じ経路)。V7・プロンプトカタログはこの snapshot を読む
- あわせて FakeProvider 用の台本 `seed-cases/inquiry-organizer/fake-plan-script.json` を用意(§10 config の既定 script_path と同一パス)。配列1件で、その `parsed` が Validator を通る正解 plan。**plan の各タスクの `command_ids` はこの policy の実在 ID(`typecheck`/`test`/`lint`)のみを参照する**

## 8. ADR: §10 フルインターフェースの M3 延期

- **決定**: M2 では `generate()` 単発契約のみ実装し、`startSession/send/resume/cancel/getUsage` + AsyncIterable ストリーミング(§10.1)は M3 で設計する
- **理由**: (1) Planning の実要件は1往復のみ。(2) §31 が「Agent SDK vs CLI 直接実行」を実測後の判断として保留しており、セッション抽象の形はその判断に強く依存する。M3 の Main Builder(ツール使用・複数ターン)の要件が確定する前に固定すると手戻りが大きい。(3) 最小契約は SDK 採用・自前ループのどちらに転んでも無駄にならない
- **影響する受入条件**: なし(ORCH-AT-004「Build Plan を生成し決定論的ルールで検証する」は本設計で満たす)
- **再評価時期**: M3 設計時(Main Builder の設計と同時)

## 9. データモデル(migration v4)

`agent_runs` は **migration v4**(M1.5 が v3 まで使用済み。ADR-001)。

```sql
CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  task_id TEXT,
  role TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  status TEXT NOT NULL,            -- 'OK' | 'ERROR'
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  usage_json TEXT NOT NULL,
  cost_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_agent_runs_job ON agent_runs(job_id, started_at);
```

- `session_id`(§25.3)はセッション概念が M3 のため null 許容せず**列自体を M3 で追加**(YAGNI)
- Store API: `insertAgentRun(run, event)` / `listAgentRuns(jobId)`

## 10. Config 追加(config/default.json)

```json
"providers": {
  "default": "fake",
  "anthropic": {
    "base_url": "https://api.anthropic.com",
    "model_by_role": { "PLANNING": "claude-sonnet-5" },
    "max_output_tokens": 8192,
    "timeout_seconds": 120,
    "max_retries": 1
  },
  "fake": { "script_path": "seed-cases/inquiry-organizer/fake-plan-script.json" },
  "pricing": {
    "claude-sonnet-5": { "input_usd_per_mtok": 3.0, "output_usd_per_mtok": 15.0, "cache_read_usd_per_mtok": 0.3 }
  }
},
"planning": {
  "planning_regeneration_limit": 2
}
```

- 既定 provider は **fake**(明示的に anthropic を選ばない限り課金・外部通信が発生しない安全側の既定)
- 単価は config = バージョン管理されたデータ。コードに埋め込まない
- **`planning.allowed_command_prefixes` は削除**(ADR-001)。V7 が command 文字列のプレフィックス照合をやめ、Command Policy 参照に変わったため不要

## 11. CLI / API 追加

```
job:plan <JOB_ID>                 # PLANNING で実行。成功→READY / 不合格→PLAN_REJECTED / 障害→CLOCK_STOPPED
m2:demo                           # Seed 案件を FakeProvider で無人計画
m2:verify                         # npm test && m2:demo
m2:smoke                          # opt-in: 実 API 1リクエスト(ANTHROPIC_API_KEY 必須)
POST /internal/orchestrator/jobs/:id/plan
```

管理画面: Job 詳細に agent_runs(model・usage・cost_jpy)表示を追加(監視のみ、既存方針どおり編集機能なし)。

## 12. 受入テスト

| ID | 検証内容 |
|---|---|
| M2-AT-001 | Adapter が正しい Messages API リクエスト(強制 tool_choice・モデルは config 由来)を構築し tool_use 応答を parsed に解析する(localhost スタブ) |
| M2-AT-002 | Adapter のエラー分類: timeout / 429→リトライ→成功 / 5xx→MODEL_PROVIDER_ERROR。**エラーにもイベントにも API キーが含まれない** |
| M2-AT-003 | FakeProvider が台本を順に返し決定論(台本切れはエラー) |
| M2-AT-004 | Plan Validator: 有効 plan 合格 + V1〜V11 の各違反をテーブル駆動で個別検出(全エラー列挙)。**V7 は command_id 非存在 / `network:true` / `mutates_files:true` / 空 をそれぞれ個別に検出**(Command Policy snapshot を入力に取る) |
| M2-AT-005 | ORCH-AT-004: Seed Spec→FakeProvider→検証→タスク登録(fixture_path null・PENDING・`command_ids` 保存)→成果物3ファイル→READY。**正解 plan は seed policy の実在 command_id を参照**。PLAN_CREATED/PLAN_VALIDATED/AGENT_RUN_COMPLETED 記録、agent_runs に usage/cost |
| M2-AT-006 | 再生成ループ: 1回目不合格→フィードバック付き再生成→2回目合格→READY(PLAN_REGENERATION_REQUESTED + agent_runs 2件) |
| M2-AT-007 | 上限超過(2回不合格)→ PLAN_REJECTED(終端)・タスク未登録 |
| M2-AT-008 | Provider 障害 → CLOCK_STOPPED → resume で PLANNING 復帰 → 再 plan 成功 |
| M2-AT-009 | fixture_path null のタスクへの job:run は明確なエラー(状態を壊さない) |
| M2-AT-010 | agent_runs・plan 成果物が DB 再オープン後も永続 |
| M2-AT-011 | globSubsumes の包含判定(`src/**`⊇`src/a/**`、`src/*.js`⊉`src/a/b.js` 等) |

## 13. リスク・注意

- **プロンプト品質は M2 の完了条件に含まれない**: 完了条件は「有効な Plan **生成**」であり、FakeProvider 経由でコードパスが実証できれば足りる。実モデルでの plan 品質改善は M3 以降の実測で回す(`m2:smoke` が入口)
- **workspace:create の挙動変更**は M1 のテスト・デモに波及する(PLANNING 停止化)。実装計画で更新箇所を明示する
- **API キーの秘匿**はテストで能動的に検証する(エラー文字列・イベント metadata に `sk-`/`ANTHROPIC_API_KEY` 値が現れないこと)
- **command_id モデル(ADR-001)への整合**: plan の完了ゲートは Command Policy 参照に一本化された。V7 は snapshot policy を読むため、seed テンプレート(§7.1)が無いと planning できない点に注意。実装計画で seed テンプレート作成を先行タスクにする
- **ブランチ運用**: 旧ドラフト `feature/m2-provider-planning`(a35c321、PR #1/#2 マージ前の `feature/m1-workspace-git` 分岐)は本改訂で supersede。本設計・実装は **現 main から分岐した `feature/m2-provider-planning-adr001`** で進める
