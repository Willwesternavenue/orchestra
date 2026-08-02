# M4 設計書: Repair・Cost

- 作成日: 2026-07-29
- 正本仕様: `docs/AUTONOMOUS_ORCHESTRATOR_SPEC_v0.2.md` §11.5(Repair Agent)・§15(エラー分類・Fingerprint)・§16(自動修復ループ)・§17(原価管理)・§28 M4
- 前提: **M0〜M3 完了(main へマージ済み、PR #1 / #2 / #4 / #5)**。Workspace・Git・Checkpoint・Rollback・自律 Runner・Command Policy・Operation/Crash Recovery・AgentProvider(generate/converse)・Planning/Validator・**Main Builder(agentic loop + 強制境界)**・agent_runs(migration v4)が稼働。
- 完了条件(§28 M4): **Fault Injection を修復** + **Cost Limit で安全停止**。
- ステータス: 設計確定(3判断承認済み)。

---

## 1. 目的と設計原則

M3 までで、失敗したタスクは「rollback → retry → escalate」に到達する。ただし現在の retry は**同じ入力で Builder をもう一度回すだけ**で、失敗から学ばない。M4 が足すのは次の2つである。

1. **失敗を理解して直す** — 失敗を決定論的に分類し、可変値を除いた Fingerprint で同一性を判定し、Repair Agent が原因仮説を立てて限定修正する。同じ Fingerprint が再発したら止める(§15.3)。
2. **原価を数えて止める** — 呼び出しごとに Cost Event を記録し、Warning で運転モードを絞り、Hard Limit で新規 AI 呼び出しを止めて `COST_LIMIT_REACHED` へ安全停止する(§17)。

設計原則:

1. **分類と Fingerprint は決定論** — AI を使わない。§3.4 の「機械の役割」に属する。同一エラー判定が AI 依存だと再発停止が信頼できない。
2. **Repair も「AI は提案し、機械が判定する」** — Repair Agent の出力も、合否は機械が回す `command_ids` が決める。修復できたと自己申告しても、テストが通らなければ失敗である。
3. **強制境界は M3 のものをそのまま使う** — Repair は Builder と同じツール・同じ write-scope/path-safety/command-policy 強制を通る。M3 で三度の敵対的レビューを経た境界を二重化しない。
4. **Cost の執行は AI 呼び出しの前後** — §17.5 の「新規 AI 呼出しを停止」を字義どおり実装する。エージェントループの途中でも次のターンに入る前に止まる。
5. **停止は安全に** — Hard Limit 後も rollback・ログ保存・状態保存は動く(§17.5 の「停止処理に必要な小額インフラ処理は許可」)。これらは AI 呼び出しではないため自然に満たされる。

## 2. スコープ

### 実装する

| 項目 | 仕様根拠 |
|---|---|
| Error Classifier(§15.1 の20分類、決定論) | §15.1 |
| Fingerprint(可変値除去、行番号は常に完全除去) | §15.2 |
| `task_failures` テーブル(migration v5)+ 同一 Fingerprint 再発停止 | §15.3, §16.1 |
| Repair Agent(BuilderService を `role: 'REPAIR'` へ拡張、専用プロンプト、原因仮説必須) | §11.5, §16 |
| runJob の retry を Repair 経路へ(2回目以降は失敗情報を渡す) | §16.3 |
| 修復制約の機械強制(変更ファイル数上限) | §16.2 |
| `cost_events` テーブル(migration v5)+ CostLedger(記録・集計) | §17.1, §17.2, §25.5 |
| Warning 執行(`cost_mode: NORMAL→WARNING`、Job 状態は変えない) | §17.4 |
| Hard Limit 執行(新規 AI 呼出し停止 → `COST_LIMIT_REACHED`) | §17.5 |
| `planned_cost` / `actual_cost` / `variance` の記録 | §17.6 |
| `m4:demo:repair`(Fault Injection 修復)/ `m4:demo:cost`(安全停止)/ `m4:verify` | §28 完了条件 |

### 実装しない(後続へ)

- **合成 Repair Task**(§16 の INTEGRATION_TESTING 由来、`REPAIR-INT-001` 形式)— **M5**。INTEGRATION_TESTING フェーズ自体が M5 スコープであり、使い道のない機構を先に作らない。
- Gate Engine / Security Agent / Packaging(**M5**)。
- Test Agent・Review Agent・Documentation Agent・Release Agent(**M5**)。
- **フレーク再試行機構**(§16.4)— 本 M4 では「Repair は必ずコード変更を伴う。コード無変更の再実行は Repair ではない」ことを明記するに留め、独立したフレーク検出・再試行は作らない。
- §17.6 の variance **分析**(Phase 0B へのフィードバック)— M4 は数値の記録まで。
- 実 AI での修復品質の計測 — `m4:smoke` は作らない(M3 の `m3:smoke` が provider 疎通を担保済み)。

## 3. 判断1: Error Classifier と Fingerprint(src/repair/)

### 3.1 Error Classifier(src/repair/error-classifier.ts)

```ts
export function classifyFailure(input: {
  errorCode: string | null;      // command_runs.error_code(COMMAND_FAILED / COMMAND_TIMEOUT / …)
  commandId: string;             // 失敗した command_id、または '<builder>' / '<checkpoint>'
  status: string;                // FAILED / TIMED_OUT / CANCELLED / DENIED / BUILDER_ERROR / CHECKPOINT_REJECTED
  stdout: string;                // ログ抜粋(既存 command_runs.stdout_path から読む)
  stderr: string;
}): { errorClass: ErrorClass; message: string };
```

- 決定論的なパターン照合のみ。上から順に最初に一致した分類を返す(順序が仕様である)。
- `ErrorClass` は §15.1 の20値の union 型。判定できないものは `UNKNOWN`。
- 主要な判定規則(Phase 0A の Node/TypeScript テンプレートに合わせた最小構成):
  | 分類 | 判定 |
  |---|---|
  | `TIMEOUT` | status が `TIMED_OUT`、または error_code が `COMMAND_TIMEOUT` |
  | `MODEL_PROVIDER_ERROR` | status が `BUILDER_ERROR`(provider 由来)、または error_code が `MODEL_PROVIDER_ERROR` |
  | `PERMISSION_VIOLATION` | status が `DENIED`、または error_code が `COMMAND_NOT_ALLOWED` / `WORKSPACE_PATH_ESCAPE`、または CHECKPOINT_REJECTED で「outside allowed write scope」 |
  | `SYNTAX_ERROR` | stderr に `SyntaxError` |
  | `TYPE_ERROR` | stderr に `TypeError`、または `error TS\d+` |
  | `DEPENDENCY_ERROR` | `Cannot find module` / `ERR_MODULE_NOT_FOUND` / `npm ERR!` |
  | `MIGRATION_ERROR` | commandId か message に `migrat` |
  | `UNIT_TEST_FAILURE` | テストランナーの失敗痕跡(`# fail 1` 以上 / `AssertionError` / `not ok `) |
  | `BUILD_ERROR` | commandId に `build`、かつ上記いずれにも当たらない |
  | `UNKNOWN` | 上記以外 |
- `message` は正規化前の生メッセージから抜き出した1行(証跡用)。Fingerprint 用の正規化は §3.2 が行う。

### 3.2 Fingerprint(src/repair/fingerprint.ts)

```ts
export function normalizeMessage(raw: string): string;
export function extractStackFrames(raw: string, limit = 3): string[];
export function computeFingerprint(input: {
  errorClass: string;
  commandId: string;
  message: string;
  stackFrames?: string[];
  failingTestId?: string | null;
  affectedRoute?: string | null;
}): string;   // sha256 hex
```

§15.2 の合成要素は `error_class + command + normalized_message + top_stack_frames + failing_test_id + affected_route`。可変値の除去は**すべて必須**:

| 可変値 | 正規化 |
|---|---|
| 行番号・列番号 | **常に完全除去**(`:12:5` → 除去、`line 12` → 除去)。stack frame も関数名 + 正規化パスのみ |
| タイムスタンプ | ISO8601 / `HH:MM:SS` / epoch ミリ秒 → `<TS>` |
| 一時パス | `/var/folders/...`・`/tmp/...`・workspace 絶対パス → `<TMP>` / repo 相対へ |
| ポート | `:\d{4,5}` → `<PORT>` |
| ランダム ID | UUID / 16進16文字以上 → `<ID>` |
| 実行時間・トークン数 | `\d+(\.\d+)?ms` / `\d+ tokens` → `<N>` |
| 連続空白 | 単一スペースへ畳む |

- **行番号を完全除去する理由**(仕様の意図): 同じバグを直そうとして1行ずらしただけの失敗を「別のエラー」と誤認すると、再発停止(§15.3)が機能しない。
- `computeFingerprint` は上記6要素を `\n` 連結して sha256。要素が無い場合は空文字で埋める(位置は固定)。

### 3.3 `task_failures`(migration v5)

```sql
CREATE TABLE task_failures (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  task_id TEXT,
  attempt INTEGER NOT NULL,
  error_class TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  command_id TEXT,
  message TEXT NOT NULL,
  evidence_path TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_task_failures_fp ON task_failures(job_id, task_id, fingerprint);
```

Store API: `insertTaskFailure(row, event)` / `listTaskFailures(jobId, taskId?)` / `countFailuresByFingerprint(jobId, taskId, fingerprint)`。
イベント: `TASK_FAILURE_CLASSIFIED`(error_class・fingerprint・command_id。**ログ本文は載せない**、`evidence_path` で参照)。

## 4. 判断2: Repair Agent(BuilderService の role 拡張)

### 4.1 契約変更(src/builder/builder-service.ts)

```ts
build(input: {
  jobId: string; task: any; workspace: any; actor?: string;
  role?: 'BUILDER' | 'REPAIR';        // 既定 'BUILDER'(既存呼び出しは無変更)
  failure?: {                          // role==='REPAIR' のとき必須
    errorClass: string; fingerprint: string; commandId: string;
    message: string; logExcerpt: string; diff: string;
  };
}): Promise<{ turns; finished; summary; usage; model }>
```

- `role` に応じて **プロンプトだけ**が変わる: `prompts/builder-agent.md` / `prompts/repair-agent.md`。ツール定義・ループ・強制境界・agent_runs 記録は完全に共有する。
- モデル解決は `config.providers.anthropic.model_by_role.REPAIR`(§10.4 に従い Builder と同等以上)。`agent_runs.role` に `'REPAIR'` を記録し、Builder 実行と区別できるようにする。
- `prompts/repair-agent.md` の要点(§11.5):
  - **原因仮説を1つ以上、修正の前に述べる**(出力契約として明示)。
  - 変更対象を限定する。**Acceptance Test を変更しない**。テストの期待値を下げない。
  - 修正後に対象テスト、その後に回帰テスト(いずれも機械が回すため、エージェントは `run_command` で自己確認してよい)。
  - 大規模リファクタリング禁止、成功済み機能の全面書換え禁止(§16.2)。
  - 与えられる情報: error_class / fingerprint / 失敗ログ抜粋 / 直前 diff / タスクの allowed_write_globs / command カタログ。

### 4.2 修復制約の機械強制(§16.2)

プロンプトで伝えるだけでなく、機械側でも縛る:

- **変更ファイル数上限**: `config.repair.max_changed_files`(既定 5)。REPAIR ロールの `write_file` は、そのビルド中に書き込んだ**相異なるパス数**が上限を超えたら `fail(...)` を返す(ツール層で拒否、モデルは tool_result で理由を受け取る)。カウントは `BuilderService.build` のスコープ内に閉じる。
- write-scope / path-safety / command policy は M3 の `builder-tools.ts` をそのまま通る(追加実装なし)。
- Acceptance Test の変更禁止は、タスクの `allowed_write_globs` の設計と `commitTask` のスコープ検査で担保する(Phase 0A のテンプレートでは AT に相当する固定テストはタスクの write scope 外に置く)。M4 で追加の専用ガードは作らない(YAGNI)。

### 4.3 runJob の retry を Repair にする(src/execution-plane/build-runner.ts)

現在の失敗経路は「失敗 → 状態 FAILED → rollback → `attempt < max_attempts` なら `TASK_REPAIRING` → 再度先頭から」。ここに3点だけ足す:

1. **失敗を分類して記録**(rollback の前): `classifyFailure` → `computeFingerprint` → `insertTaskFailure` + `TASK_FAILURE_CLASSIFIED`。ログは既存 `command_runs.stdout_path/stderr_path` から読む。`<builder>` / `<checkpoint>` 失敗も同じ経路で分類する。
2. **同一 Fingerprint 再発停止**(retry 判定の前、§15.3): `countFailuresByFingerprint(jobId, taskId, fp) >= config.runtime.max_same_error_fingerprint`(既定2)なら **retry せずエスカレーション**。介入理由は `SAME_FINGERPRINT_RECURRED`(既存の `REPEATED_FAILURE` と区別する。オペレーターが「同じ壁に当たり続けている」ことを一目で分かるようにするため)。
3. **2回目以降は Repair で実行**: タスク実行時、`attempt > 1` かつ plan 由来タスクなら `builder.build({ ..., role: 'REPAIR', failure })`。`failure` はその タスクの直近 `task_failures` 行 + ログ抜粋 + 直前 diff(`git.diffAgainst(checkpoint)` 相当。既存 `rollback-service` が evidence として `diff.patch` を保存しているので、その内容を読む)。
   - fixture 由来タスク(M1 経路)は従来どおり `applyFixture` を繰り返す(fixture には修復の余地がないため)。

**Attempt の意味は §16.3 のまま**: Initial Build = Attempt 1、Repair 1 = Attempt 2、Repair 2 = Attempt 3。`max_attempts=3` なら修復は最大2回。

## 5. 判断3: Cost Ledger と執行(src/cost/)

### 5.1 `cost_events`(migration v5)

```sql
CREATE TABLE cost_events (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  task_id TEXT,
  agent_role TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  tool_runtime_seconds REAL NOT NULL DEFAULT 0,
  provider_cost_usd REAL NOT NULL DEFAULT 0,
  fx_rate_to_jpy REAL NOT NULL,
  fx_rate_source TEXT NOT NULL,
  infra_cost_jpy REAL NOT NULL DEFAULT 0,
  model_cost_jpy REAL NOT NULL DEFAULT 0,
  total_cost_jpy REAL NOT NULL DEFAULT 0,
  attempt INTEGER,
  recorded_at TEXT NOT NULL
);
CREATE INDEX idx_cost_events_job ON cost_events(job_id, recorded_at);
```

§17.2 の集計軸(Job / Task / Agent Role / Attempt / Provider / Model)は上記列で満たす。Test / Repair / Flake Retry / Packaging 軸は `agent_role` と `attempt` から導出する(専用列は作らない)。`infra_cost_jpy` は Phase 0A では 0 固定(実測基盤がないため。列は将来のために持つ)。

### 5.2 CostLedger(src/cost/cost-ledger.ts)

```ts
export class CostLedger {
  constructor(deps: { store; config; jobs });
  record(input: { jobId; taskId?; agentRole; provider; model; usage; attempt? }): CostEventRecord;
  totalJpy(jobId: string): number;
  assertCanSpend(jobId: string): void;   // Hard Limit 超過なら OrchestratorError('COST_LIMIT') を投げる
}
```

- `record()` は **1トランザクションで** cost_event を insert し、`jobs.actual_cost` を更新し、閾値判定を行う:
  - `total >= job.hard_limit` → `cost_mode` はそのまま、呼び出し元へ返した上で**次回の `assertCanSpend` が投げる**(記録は必ず残す。§17.5 は「新規呼出しの停止」であり、発生済みコストの記録は止めない)。加えて `COST_HARD_LIMIT_REACHED` イベント。
  - `total >= job.warning_cost` かつ `cost_mode === 'NORMAL'` → `cost_mode = 'WARNING'` + `COST_WARNING` イベント。**Job 状態は変更しない**(§17.4)。
- fx レートは **Job 固定**(`jobs.fx_rate_to_jpy` / `fx_rate_source`。M0 から Job 作成時に固定済み)。実行中に再読込しない(§17.1)。
- モデル単価は `config.providers.pricing`(M2 の `computeCostJpy` を再利用)。未登録モデルは 0 円(M2 の既定動作)だが、`COST_MODEL_UNPRICED` イベントを記録して沈黙させない。

### 5.3 執行点(AI 呼び出しの前後)

`PlanningService.callProvider` と `BuilderService` のターンループ、両方に同じ2行を入れる:

```ts
this.costs.assertCanSpend(jobId);            // 呼び出し前: Hard Limit 超過なら COST_LIMIT を投げる
const turn = await provider.converse(...);   // または provider.generate(...)
this.costs.record({ ...usage, agentRole: role, taskId, attempt });  // 呼び出し後: 記録 + 閾値判定
```

- **Builder のループ内**では毎ターン `assertCanSpend` を呼ぶ。これにより長いエージェントループの途中でも、次のターンに入る前に止まる。
- `COST_LIMIT` は provider エラーと同様に `build()` から throw され、**M3 で作った runJob の catch が受ける**。runJob は `error.code === 'COST_LIMIT'` を特別扱いし、rollback を行った上で **Job を `COST_LIMIT_REACHED`(終端)へ遷移**させて break する(retry も escalate もしない — 人間判断なしに再開しない、§17.5)。
- `COST_LIMIT_REACHED` は既存の Job 状態機械にあり、`canPause` 経由で終端として扱われる。追加の状態は不要。
- Warning 到達時の運転制限(§17.4「高額モデル利用を制限 / Reader 並列停止 / 新規任意機能禁止 / 未着手 Task 再評価 / 同一エラーの追加試行禁止)は、Phase 0A の M4 では**「同一エラーの追加試行を禁止」のみを機械強制**する(`cost_mode === 'WARNING'` のとき、同一 Fingerprint 再発上限を 2 → 1 に引き下げる)。残りは並列 Reader も任意機能も未実装のため該当がなく、モデル選択は config 由来で M4 では切り替え機構を作らない(YAGNI)。この限定は spec からの意図的な縮約として記録する。

### 5.4 planned / actual / variance(§17.6)

- `tasks.cost_budget`(= plan の `cost_budget_jpy`)を `planned_cost` とみなす。
- タスク完了時(COMMITTED / ESCALATED)に、そのタスクの cost_events 合計を `tasks.actual_cost` へ書き、`variance = actual - planned` をイベント `TASK_COST_RECORDED` に残す。`variance_reason` は Phase 0A では自動判定せず、`attempt` 数と `error_class` を metadata に添えるに留める。

## 6. データモデルまとめ(migration v5)

1つの migration v5 に `task_failures` と `cost_events` の両テーブルを入れる(同じマイルストーンで導入され、片方だけ適用された中間状態に意味がないため)。既存テーブルへの列追加はない。

## 7. Config 追加(config/default.json)

```json
"repair": { "max_changed_files": 5, "log_excerpt_bytes": 4000, "diff_excerpt_bytes": 8000 }
```

- `providers.anthropic.model_by_role` に `"REPAIR"` を追加(価格表に載っているモデルを指定する。未登録モデルはコストが 0 円計上になり原価管理が壊れるため)。
- `providers.fake` に `repair_script_path` を追加(Repair 用の Fake 台本。Builder 台本と分けることで、デモが「1回目は壊す / 2回目は直す」を明示的に表現できる)。
- 既存の `runtime.max_same_error_fingerprint`(既定 2)をそのまま使う。

## 8. CLI / API 追加

```
m4:demo:repair    # Fault Injection を修復(オフライン)
m4:demo:cost      # Cost Hard Limit で安全停止(オフライン)
m4:verify         # npm test && m4:demo:repair && m4:demo:cost
```

- 管理画面: Job 詳細に **Cost**(actual / target / warning / hard_limit / cost_mode)と **Failures**(error_class / fingerprint 先頭8桁 / attempt)の表示を追加(読み取り専用、既存の DOM ヘルパーで構築)。
- HTTP API: `GET /internal/orchestrator/jobs/:id/cost_events` と `.../failures` を追加(既存の token ゲート内)。

## 9. テスト戦略

すべて決定論・オフライン(FakeProvider)。実 API は使わない。

| 層 | 対象 |
|---|---|
| 1 | Error Classifier のテーブル駆動(20分類のうち Phase 0A で判定可能なものを網羅、順序依存も含む) |
| 2 | Fingerprint の可変値除去(**行番号違いが同一 fingerprint になること**、時刻/一時パス/ポート/UUID/トークン数の差異が吸収されること、別エラーは別 fingerprint になること) |
| 3 | Repair ループ(REPAIR ロールでプロンプトと model_by_role が切り替わる、agent_runs.role='REPAIR'、変更ファイル数上限の機械強制) |
| 4 | 再発停止(同一 fingerprint 2回で retry せず `SAME_FINGERPRINT_RECURRED` エスカレーション、異なる fingerprint なら通常 retry) |
| 5 | CostLedger(記録・集計・fx 固定・未登録モデルのイベント、Warning で cost_mode 遷移かつ Job 状態不変、Hard Limit で assertCanSpend が投げる) |
| 6 | through-runJob: **Fault Injection 修復**(1回目の builder 台本が壊れたコード → verify 失敗 → 分類 → rollback → REPAIR 台本が修正 → PASSED → commit)= 完了条件前半 |
| 7 | through-runJob: **Cost 安全停止**(hard_limit 極小 → 2回目の呼び出し前に停止 → `COST_LIMIT_REACHED`、ワークスペース無傷、rollback は完了している)= 完了条件後半 |
| 8 | 回帰: M1 fixture 経路・M2 planning・M3 builder が不変 |

## 10. 受入テスト

| ID | 検証内容 |
|---|---|
| M4-AT-001 | Error Classifier が §15.1 の分類を決定論的に返す(テーブル駆動。TIMEOUT / MODEL_PROVIDER_ERROR / PERMISSION_VIOLATION / SYNTAX_ERROR / TYPE_ERROR / DEPENDENCY_ERROR / UNIT_TEST_FAILURE / BUILD_ERROR / UNKNOWN) |
| M4-AT-002 | Fingerprint が可変値を除去する: **行番号のみ異なる2つの失敗が同一 fingerprint**、時刻・一時パス・ポート・UUID・トークン数の差異も吸収、別 error_class は別 fingerprint |
| M4-AT-003 | 失敗時に `task_failures` 行と `TASK_FAILURE_CLASSIFIED` イベントが記録される(ログ本文はイベントに載らない) |
| M4-AT-004 | 2回目の attempt が `role:'REPAIR'` で実行され、`agent_runs.role='REPAIR'` が記録され、repair プロンプトが使われる |
| M4-AT-005 | REPAIR の変更ファイル数上限を超える `write_file` が機械拒否される(tool_result エラー、ファイルは書かれない) |
| M4-AT-006 | 同一 fingerprint が上限回数再発 → retry せず `SAME_FINGERPRINT_RECURRED` でエスカレーション(異なる fingerprint なら通常どおり retry) |
| M4-AT-007 | CostLedger が cost_event を記録し `jobs.actual_cost` を更新する。fx レートは Job 固定値を使う。未登録モデルは `COST_MODEL_UNPRICED` |
| M4-AT-008 | Warning 到達で `cost_mode: NORMAL→WARNING` + `COST_WARNING`、**Job 状態は不変** |
| M4-AT-009 | Hard Limit 到達後、`assertCanSpend` が `COST_LIMIT` を投げ、新規 provider 呼び出しが発生しない |
| M4-AT-010 | **§28 完了条件前半**: Fault Injection(壊れたコードを書く builder)→ 分類 → rollback → REPAIR が修正 → verify 通過 → commit |
| M4-AT-011 | **§28 完了条件後半**: Hard Limit 到達 → rollback 完了 → Job `COST_LIMIT_REACHED`(終端)→ 以降 runJob は何も実行しない。ワークスペースは無傷 |
| M4-AT-012 | 回帰: M1 fixture 経路・M2 planning・M3 builder の挙動が不変 |

## 11. リスク・注意

- **Fingerprint の安定性が再発停止の前提**。行番号を残すと「1行ずらしただけ」で別エラーと誤認し、無限に修復を試みる。M4-AT-002 で能動的に検証する。
- **Repair は必ずコード変更を伴う**(§16.4)。コード無変更の再実行は Repair ではない。M4 ではフレーク再試行機構を作らないため、この区別は運用ルールとして明記するに留める。
- **Cost の記録は止めない**。Hard Limit で止めるのは「新規 AI 呼び出し」であり、発生済みコストの記録・rollback・状態保存は続行する(§17.5)。
- **未登録モデルのコスト 0 計上**は原価管理の穴になる。`COST_MODEL_UNPRICED` イベントで可視化し、config に価格を入れる運用を促す。
- **§17.4 の Warning 制限を意図的に縮約**している(同一エラー追加試行の禁止のみ機械強制)。該当機能が未実装であるため。M5 以降で Reader 並列や任意機能が入った時点で再評価する。
- **Repair の実品質は未計測**。M4 の完了条件は決定論 Fake でのコードパス実証であり、実モデルが実際にバグを直せるかは M6 の実案件実行で初めて分かる。
