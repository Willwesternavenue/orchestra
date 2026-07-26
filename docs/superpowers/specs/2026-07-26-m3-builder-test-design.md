# M3 設計書: Builder・Test(Main Builder)

- 作成日: 2026-07-26
- 正本仕様: `docs/AUTONOMOUS_ORCHESTRATOR_SPEC_v0.2.md` §11.2(Main Builder)・§10(Agent Provider Interface)・§28 M3・§31(判断保留)
- 前提: **M1 + M1.5 + M2 完了(main へマージ済み、PR #1 / #2 / #4)**。Workspace・Git・Checkpoint・Rollback・自律 Runner・Command Policy(command_id)・Operation/Crash Recovery・AgentProvider(Fake/Anthropic)・Planning/Validator・agent_runs(migration v4)が稼働。
- 完了条件(§28 M3): **1 Task を自動実装して Commit**。
- ステータス: 設計確定(3判断承認済み)。

---

## 1. 目的と設計原則

M3 は **Main Builder** — plan 由来タスク(`fixture_path=null`)を実 AI で自動実装する最初のマイルストーン。M1 の fixture 機構(`applyFixture`)を実 AI 生成に置き換える。既存の検証(targeted test)・commit(checkpoint)・rollback・retry・escalate はすべて再利用する。

1. **AI は提案し、機械が判定する**(§3.3/§3.4)— Builder の tool_use 提案(ファイル書込・コマンド実行)は**機械側が許可境界を強制して実行**する。完成判定は AI の自己申告ではなく、機械が回す targeted test(`command_ids`)。
2. **一つの Writer**(§3.1)— Main Builder は単一 Writer。同時実行しない(既存の workspace lock + 単一 runJob ループが担保)。
3. **依存ゼロ・決定論テストの維持** — SDK を使わず Node 組込み `fetch` でマルチターンを回す。テストと `m3:demo` は Deterministic Fake Provider(台本方式)で完結。実 API は opt-in の `m3:smoke` に隔離。
4. **§31 の直接実行判断を確定** — Agent SDK / CLI 直接呼び出しではなく **直接実行ループ(自前の agentic loop)** を採用する(§8 ADR)。

## 2. スコープ

### 実装する

| 項目 | 仕様根拠 |
|---|---|
| `AgentProvider.converse()`(1ターン。マルチツール、強制 tool_choice なし)+ Anthropic/Fake 実装 | §10.1(直接ループ向け最小化) |
| BuilderService(agentic loop・ツール実行・許可境界強制・usage 集計) | §11.2 |
| Builder ツール4種(read_file / write_file / run_command / finish) | §11.2, §12.2/§12.3 |
| `BuildRunner.runJob` の `applyFixture` 経路を Builder へ分岐(M2 の BUILDER_NOT_IMPLEMENTED ガードを置換) | §8.3 |
| `agent_runs`(role=BUILDER)への usage/cost 記録 + `AGENT_RUN_COMPLETED` | §25.3, §22.3 |
| 決定論デモ土台(greet 系テンプレート)+ Fake plan + Fake builder 台本 | §26.3, §28 |
| `job:build`(相当)/ `m3:demo`(FakeProvider・無人)/ `m3:verify` / `m3:smoke`(opt-in 実 API) | §28 完了条件 |

### 実装しない(後続へ)

- 自動修復ループ(Error Classifier / Fingerprint / Repair Agent)(**M4**)。M3 は失敗タスクを**既存の rollback→retry→escalate** に委ね、新規修復ロジックを足さない。
- Cost 執行(warning/hard-stop)(**M4**。M3 は agent_runs 記録まで)。
- Test / Review / Security / Documentation / Release エージェント(**M4/M5**)。§11.3 の Test Agent(テスト生成)は M3 では Main Builder がタスク範囲内でテストも書く形に留める(独立エージェント化しない)。
- Gate / Packaging(**M5**)。
- inquiry-organizer(nextjs/ts)の実ビルド — 実 API smoke 向け(`m3:smoke`)。決定論デモは greet 系。
- §10.1 のフル `startSession/send/resume/cancel/getUsage` + AsyncIterable ストリーミング。M3 は `converse()` 単ターン契約で足りる(セッション状態はサービス側の `messages[]` が保持)。ストリーミングは UX 要件が出るまで不要(YAGNI)。

## 3. 判断1: Provider サーフェス(converse)

### 3.1 型契約(src/providers/provider.ts へ追加)

```ts
type ToolDefinition = { name: string; description: string; input_schema: object };
type ToolUse = { id: string; name: string; input: any };
type ConverseRequest = {
  role: string;              // 'BUILDER'
  system: string;
  messages: any[];           // Anthropic messages 形式(user/assistant/tool_result を積む)
  tools: ToolDefinition[];
  maxOutputTokens: number;
  timeoutSeconds: number;
  metadata: { jobId: string; taskId?: string };
};
type AssistantTurn = {
  text: string | null;
  toolUses: ToolUse[];       // このターンでモデルが要求したツール呼び出し(0個以上)
  usage: { input_tokens: number; output_tokens: number; cache_read_tokens: number };
  model: string;
  stopReason: string;        // 'tool_use' | 'end_turn' | ...
};
interface AgentProvider {
  generate(request: AgentRequest): Promise<AgentResult>;   // M2(Planning。既存)
  converse(request: ConverseRequest): Promise<AssistantTurn>; // M3(Builder。新規)
}
```

ループは**サービス(BuilderService)が所有**する。provider は「メッセージ列 + ツール定義 → 1 アシスタントターン」を返すだけ(薄い)。これにより Fake で完全決定論テストが可能で、許可境界の強制はすべて機械(サービス)側に残る。

### 3.2 AnthropicAdapter.converse(src/providers/anthropic-adapter.ts)

- M2 の `generate()` と同じ `fetch`/リトライ/タイムアウト/キー秘匿/エラー分類基盤を共有(共通ヘルパへ抽出)。
- リクエスト: `model`(config 由来)、`system`、`messages`、`tools`(渡された定義)、`tool_choice: { type: 'auto' }`(強制しない)、`max_tokens`。
- レスポンス: `content` から `text` ブロックを連結して `text`、`tool_use` ブロックを `toolUses` に、`usage`(cache_read_input_tokens→cache_read_tokens)を返す。`stop_reason` をそのまま `stopReason`。
- **キー秘匿は M2 と同一保証**(エラー message/details に `ANTHROPIC_API_KEY` を載せない)。

### 3.3 FakeProvider.converse(src/providers/fake-provider.ts)

- `config.providers.fake.builder_script_path` の JSON 配列を**1ターンずつ順に消費**する。各エントリ = 1 アシスタントターン:
  ```json
  { "text": null, "toolUses": [{ "name": "write_file", "input": { "path": "src/greet.js", "content": "..." } }],
    "usage": { "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0 }, "stopReason": "tool_use" }
  ```
  `toolUses[].id` は Fake 側で連番付与(`tu-1` 等)。台本が尽きたら `MODEL_PROVIDER_ERROR`。
- `generate()` 用台本(`script_path`)と **別ファイル**(`builder_script_path`)。M2 の `generate()` は不変。

## 4. 判断2: BuilderService(src/builder/builder-service.ts、新規)

`build({ jobId, task, workspace, actor })` の手順:

1. system プロンプト(`prompts/builder-agent.md`、module 相対で解決 — server.ts/planning-service.ts と同方式)をレンダリング。含める: §11.2 の禁止事項(テスト削除・AT 緩和・.env 実キー・履歴改変・push・許可外ネットワーク・orchestrator 自身の変更)、信頼境界文、`allowed_write_globs` と利用可能 `command_ids` カタログ、出力契約(finish で終える)。
2. 初期 user メッセージ: タスク要約(title/type/requirement_ids/acceptance_test_ids)+ 目標(「allowed_write_globs 内に実装し、command_ids が通る状態にして finish せよ」)。
3. ループ(最大 `config.builder.max_turns`、既定 12):
   - `provider.converse({ role:'BUILDER', system, messages, tools, ... })`。
   - assistant ターンを `messages` に追記。`toolUses` を**順に機械実行**し、各結果を1つの user メッセージ(`tool_result` ブロック配列)に束ねて追記。
   - `finish` が呼ばれた/`toolUses` が空で `stopReason==='end_turn'`/`maxTurns` 到達 でループ終了。
4. usage をターン横断で集計 → `agent_runs`(role=BUILDER, provider, model, prompt_hash=sha256(system+初期user), usage_json, cost_json[computeCostJpy])+ `AGENT_RUN_COMPLETED`(usage/cost/model/prompt_hash、**本文は載せない**)。
5. **戻り値は「作業ツリーに変更を残す」ことのみ**。PASS/FAIL 判定・commit は行わない — runJob 既存の VERIFYING(`command_ids` 実行)→ commit 経路がそのまま担う。maxTurns 到達や finish は「実装完了の宣言」に過ぎず、合否は機械の targeted test が決める(§3.3)。

### 4.1 ツールと機械側の強制

| tool | input | 機械の実行/強制 |
|---|---|---|
| `read_file` | `{ path }` | workspace repo 内に正規化(`..`/絶対/シンボリックエスケープ拒否 — M1.5 path-safety 再利用)。内容を返す(先頭 N KB に上限、既定 64KB)。 |
| `write_file` | `{ path, content }` | path が `task.allowed_write_globs` に一致 ∧ `[...task.forbidden_globs, ...DEFAULT_FORBIDDEN_GLOBS]` 非該当(commitTask/applyFixture と同一判定)。違反 → **書込まず** tool_result にエラー文字列(モデルが自己修正)。正当なら repo 相対に書込み。 |
| `run_command` | `{ command_id }` | workspace policy に存在する command_id のみ。`this.commands.run({ jobId, workspace, commandId, actor, reason:'builder' })`(既存。`network:false` は policy が担保、`TOOL_CALL_ALLOWED/DENIED`・`command_runs` も既存記録)。tool_result に status/exit_code/stdout・stderr 抜粋。 |
| `finish` | `{ summary }` | ループ終了。summary をイベントに記録。 |

- **write_file の scope 判定は commit 前の助言的ガード**(モデルに即フィードバック)。最終バックストップは `commitTask` の scope 検査(範囲外変更があれば commit を拒否 → タスク FAILED → 既存 rollback)。二層で保証。
- ツール入力の形状が不正(必須キー欠落等)→ tool_result にエラー(モデル自己修正)。

### 4.2 runJob 統合(src/execution-plane/build-runner.ts)

現行 `runJob` の 1 箇所だけを分岐にする(M2 で置いた `BUILDER_NOT_IMPLEMENTED` ガードを削除):

```ts
// 現行: this.tasks.applyFixture(jobId, task.id, workspacePath, actor);
if (task.fixture_path) {
  this.tasks.applyFixture(jobId, task.id, workspacePath, actor);   // M1 経路を温存
} else {
  await this.builder.build({ jobId, task, workspace, actor });     // M3: 実 AI 実装
}
```

以降(TASK_VERIFYING → `for command_ids` 実行[既存 :90-98]→ PASSED → `commitTask` → 失敗時 rollback→retry→escalate)は**一切変更しない**。`BuildRunner` の deps に `builder` を追加、`app.ts` で配線。Builder の provider は M2 と同じく**遅延生成**(`this.provider ?? createProvider(config)`)で、app 初期化では provider を作らない(全テスト非破壊の M2 seam を踏襲)。

- リトライ時(attempt>1)は rollback 後に再度 `builder.build` を呼ぶ(実 provider は再試行、Fake は台本次第)。M3 の決定論デモは初回成功(retry なし)。

## 5. 判断3: 決定論デモ/テスト(greet 系)

- **テンプレート**: `templates/m1-fixture-sample`(既存。`verify_tests` = `node --test tests/*.test.js`、ツールチェーン/ネットワーク不要)を再利用。M3 デモ用に seed 相当の入力を追加。
- **`m3:demo`(無人・オフライン)**:
  1. Build Request(template=m1-fixture-sample、source_spec_path=greet 用 project_spec)で Job 作成 → workspace prepare(PLANNING 停止)。
  2. `planning.plan()`(Fake plan 台本。タスク `command_ids=[verify_tests]`、`allowed_write_globs=[src/**,tests/**]`)→ READY。
  3. `runner.runJob()` — 各タスクを **Fake builder 台本**(`write_file src/greet.js` + `write_file tests/greet.test.js` → `finish`)でビルド → 既存 verify が `verify_tests` を実行 → PASSED → commit。
  - 出力: job COMPLETED 手前(ALL_TASKS_COMPLETED)/ タスク COMMITTED / checkpoint / agent_runs(PLANNING + BUILDER)。
- **`m3:verify`** = `npm test && npm run m3:demo`。
- **`m3:smoke`**(opt-in、`ANTHROPIC_API_KEY` 必須、m3:verify 非包含)= 実 API で converse を1タスク回す最小確認。

### テスト層

| 層 | 対象 | 方法 |
|---|---|---|
| 1 | BuilderService ループ(finish/maxTurns/空ターン終了)、ツール実行、usage 集計、agent_runs 記録 | FakeProvider(builder 台本) |
| 2 | 許可境界: write_file scope 違反 → 書込まれず tool_result エラー・作業ツリー不変;read_file の path エスケープ拒否;run_command は policy 経由 | FakeProvider(違反台本) |
| 3 | AnthropicAdapter.converse: マルチツールリクエスト構築・tool_use/text/usage 解析・エラー分類・**キー秘匿** | localhost の Messages API スタブ(M2 と同手口) |
| 4 | through-runJob: **1 タスクを Fake builder で自動実装 → verify_tests → commit(= M3 完了条件)**、および複数タスク plan の全ビルド、失敗タスクの escalate(既存経路) | FakeProvider + 既存ハーネス |

## 6. データモデル / Config

- **migration 追加なし**。`agent_runs`(v4)が BUILDER role を収容。ツール実行のうち run_command は既存 `command_runs`、write_file は git(checkpoint)で捕捉。
- **config 追加**(`config/default.json`):
  ```json
  "builder": { "max_turns": 12, "max_read_bytes": 65536 }
  ```
  `providers.fake` に `builder_script_path`(デモ既定は greet 用 builder 台本のパス)を追加。`providers.anthropic.model_by_role` に `BUILDER`(高能力モデル、§10.4)を追加。

## 7. CLI / API 追加

```
m3:demo                   # greet 案件を FakeProvider(plan+builder)で無人ビルド
m3:verify                 # npm test && m3:demo
m3:smoke                  # opt-in: 実 API で converse 1タスク(ANTHROPIC_API_KEY 必須)
```

- **既存 `job:run <JOB_ID>` CLI(runJob 呼び出し)がそのまま Builder 経由になる** — runJob 内部で fixture_path=null のタスクが Builder に流れるため、新規の `job:build` は不要。M3 の新規 CLI は `m3:demo` / `m3:smoke` のみ。
- HTTP API: 新規エンドポイント不要。管理画面も既存の Tasks / Checkpoints / Agent Runs パネルで Builder の進行(タスク状態遷移・checkpoint・agent_runs)を観測できるため新規パネル不要。

## 8. ADR: §10 フルセッション/ストリーミングの見送り(継続)と直接実行の確定

- **決定**: §31 の「Agent SDK vs CLI 直接実行」を **直接実行ループ**に確定。§10.1 のフル `startSession/send/resume/cancel/getUsage` + AsyncIterable ストリーミングは実装せず、`converse()` 単ターン契約 + サービス側ループで代替する。
- **理由**: (1) 依存ゼロ・決定論 Fake テストを維持できる(SDK/CLI は外部依存・非決定・sandbox/許可制御の統制が難しい)。(2) 許可境界の強制を機械側(サービス)に完全に残せる(§3.4)。(3) セッション状態は `messages[]` で足り、ストリーミング UX 要件は未発生(YAGNI)。(4) M2 の `generate()` と基盤(fetch/リトライ/キー秘匿)を共有できる。
- **再評価**: ストリーミング UI 要件、または長時間セッションの中断/再開要件が出た時点。

## 9. リスク・注意

- **Fake の成功は実モデルの品質を意味しない**(§20.3)。M3 完了条件はコードパスの実証であり、実 plan 品質は `m3:smoke`/以降で計測。
- **write_file の二層ガード**(サービス助言 + commitTask バックストップ)を両方テストする。scope 逸脱が commit をすり抜けないことは M1.5 で担保済み・M3 でも回帰確認。
- **maxTurns 枯渇**は失敗ではなく「未完成のまま verify に進む」→ targeted test が落ちれば既存の FAILED 経路。無限ループ防止のため maxTurns を必ず enforce。
- **agent_runs のプロンプト秘匿**(本文不記録、prompt_hash のみ)を M2 同様テストで能動確認。
- **リトライと Fake 台本**: 決定論デモは初回成功で retry を発生させない。失敗→escalate のテストは専用台本で。
- **§11.2 の禁止事項**はプロンプトで開示しつつ、機械側でも強制可能なもの(書込スコープ・ネットワーク・コマンド許可・orchestrator 自身の保護=DEFAULT_FORBIDDEN_GLOBS)はツール実行で強制する。

## 10. 受入テスト

| ID | 検証内容 |
|---|---|
| M3-AT-001 | AnthropicAdapter.converse が正しいマルチツールリクエスト(tool_choice auto、tools 定義、config 由来モデル)を構築し、tool_use/text/usage を解析(localhost スタブ) |
| M3-AT-002 | converse のエラー分類(timeout / 5xx→MODEL_PROVIDER_ERROR)で **キーが message/details に出ない** |
| M3-AT-003 | FakeProvider.converse が builder 台本を順に返し決定論(台本切れ→MODEL_PROVIDER_ERROR) |
| M3-AT-004 | BuilderService: write_file が scope 内なら書込み、scope 外は**書込まず** tool_result エラー(作業ツリー不変);read_file の `..`/絶対パス拒否;run_command は policy 経由(不在 command_id は DENIED) |
| M3-AT-005 | BuilderService ループ終了条件(finish / maxTurns / 空 end_turn)と usage 集計 → agent_runs(role=BUILDER, 本文なし)+ AGENT_RUN_COMPLETED |
| M3-AT-006 | **§28 完了条件**: fixture_path=null の 1 タスクを Fake builder で自動実装 → verify_tests 実行 → PASSED → commitTask で checkpoint 生成 → TASK_COMMITTED |
| M3-AT-007 | 複数タスク plan を runJob が Builder で全ビルド → ALL_TASKS_COMPLETED、各タスク COMMITTED |
| M3-AT-008 | Builder が範囲外へ書いて finish しても commitTask が拒否 → タスク FAILED → 既存 rollback→retry/escalate(状態非破壊) |
| M3-AT-009 | fixture 経路(fixture_path あり)が M1 と同一挙動を維持(回帰なし) |
| M3-AT-010 | `m3:demo` がオフライン・無人で job を ALL_TASKS_COMPLETED まで進める(agent_runs に PLANNING+BUILDER) |
