# M1.5 Completion Report

- 実装日: 2026-07-22
- 正本仕様: `docs/AUTONOMOUS_ORCHESTRATOR_M1_SPEC_v0.1.md`(M1詳細仕様 v0.1)
- 対象: M1.5 Hardening(M1 詳細仕様への収束)
- 判定: **PASS**

## M1.5の目的

M1(`0.1.0`)は Phase 0B の骨格実装であり、`docs/AUTONOMOUS_ORCHESTRATOR_M1_SPEC_v0.1.md` が正本と定めるWorkspace Lock、`command_id`方式のCommand Policy、filesystem-test-db、条件付きCheckpoint、証拠保存付き完全Rollback、Operation/Crash Recovery、RESUME理由ゲート、Happy/Exceptionデモ分離、管理画面ハード化の各挙動には未収束の部分があった。M1.5はこのギャップを埋め、詳細仕様の受入テスト(M1-AT-001〜022)と本設計書追加要件(H1〜H6)を全件満たすことを目的とする。

## §28 M1完了判定(18項目)チェックリスト

| # | 項目 | 判定 |
|---|---|---|
| 1 | M1-AT-001〜022が成功 | PASS(`docs/M1_5_ACCEPTANCE.md`参照) |
| 2 | M0の全テストが成功 | PASS(`tests/m0.test.ts` 9件、`npm test`に常時包含) |
| 3 | M1 Smoke TemplateからWorkspaceを生成 | PASS(`workspace:prepare`。`m1:demo:happy`で確認) |
| 4 | Build Branch、Baseline Commit、Tagを生成 | PASS(`M1-AT-001/006/007`テスト) |
| 5 | 許可Commandを実行 | PASS(`M1-AT-008/009/011`テスト) |
| 6 | 許可外CommandをProcess生成前に拒否 | PASS(`M1.5 command runner never throws`テスト。DENIEDはプロセス生成前) |
| 7 | Task相当CommitとCheckpointを作成 | PASS(`m1.test.ts`のcommitTask経路、`m1:demo:happy`のCP-0002/CP-0003) |
| 8 | 追跡済みファイルをCheckpointへ復元 | PASS(`M1-AT-014〜017`テスト、`m1:demo:happy`のsrc/greet.js復元) |
| 9 | 未追跡ファイルとDirectoryを安全に除去 | PASS(同上、`m1:demo:happy`のdemo-junk/除去) |
| 10 | 保護パスを維持 | PASS(`.git` / `.orchestrator-test-db`を`rollback-service.ts`のprotected pathsへ明記。`M1-AT-014〜017`テスト) |
| 11 | Test Database Adapterを再構築 | PASS(`M1.5 filesystem-test-db`テスト、`m1:demo:happy`の`.orchestrator-test-db/schema-version.txt`汚染からの復旧) |
| 12 | Rollback後Verify成功 | PASS(`ROLLBACK_SMOKE_STARTED`→`ROLLBACK_COMPLETED`、`m1:demo:happy`の`rollback_run.status: COMPLETED`) |
| 13 | Rollback Smoke失敗を成功扱いしない | PASS(`M1-AT-018`テスト。`ROLLBACK_VALIDATION_FAILED`+Workspace `BROKEN`) |
| 14 | 同一WorkspaceへのWriter Lock競合を防止 | PASS(`M1-AT-019`テスト、実2プロセスでの検証を含む) |
| 15 | Process再起動後にWorkspaceとCheckpointを再取得 | PASS(`M1-AT-021/§16.3`テスト、`recover`コマンド) |
| 16 | 全操作がSQLite Event Logへ保存 | PASS(各テストのevent assertion、`m1:demo:happy`/`m1:demo:exception`の`event_types`出力) |
| 17 | 人間による成果物コードの直接修正なし | PASS(全実装はFixture・Command Policy・Rollback経由。手動でのコミット済み成果物編集なし) |
| 18 | M1 ZIPとSHA-256を生成 | PASS(`scripts/package-m1.sh` / `npm run m1:package`) |

## 自動テスト

```text
Tests: 74
Passed: 74
Failed: 0
```

内訳(各ファイルを`node --test`で単独実行したときの`tests`件数。`node:test`の`t.test`サブテストを含む。合計74件):

- `tests/m0.test.ts`: 9件(M0受入テスト)
- `tests/m1.test.ts`: 17件(M1骨格テスト。うち`M1-AT-013: tasks, checkpoints, and interventions survive database reopen`はrestart後永続性を検証)
- `tests/m1_5.test.ts`: 48件(M1.5受入テスト。M1-AT-001〜022の収束分 + H1〜H6)

実行: `npm test`(`npm run clean && npm run build && node --test dist/tests/*.test.js`)

## デモ結果

### `m1:demo:happy`

Job作成 → `job:validate`相当遷移(`INPUT_VALIDATING` → `WORKSPACE_PREPARING`)→ `workspace:prepare` → fixture plan(greet → farewellの依存チェーン)適用 → `READY` → `job:run`(全Task成功・Checkpoint CP-0002/CP-0003)→ 意図的破壊(`src/greet.js`改変・`demo-junk/`未追跡追加・`.orchestrator-test-db/schema-version.txt`汚染)→ 最新Checkpoint(CP-0003)へのrollback → 検証。

終了状態:

```text
job.status:            TASK_COMMITTED
workspace.status:      READY
worktree_clean:        true
rollback_run.status:   COMPLETED
git_log:
  606c2d4 feat(TASK-002): Add farewell module
  e8cfa5a feat(TASK-001): Add greet module
  c5861a5 chore(seed): initialize workspace from m1-fixture-sample@1.0.0
```

`rollback_run.removed_untracked`は`["demo-junk/"]`で、未追跡junkが安全に除去されたことを確認。`event_types`に`ROLLBACK_EVIDENCE_SAVED` → `UNTRACKED_FILES_REMOVED` → `TEST_DATABASE_RESET` → `ROLLBACK_SMOKE_STARTED` → `ROLLBACK_COMPLETED`の順序が記録された。

### `m1:demo:exception`

Job作成 → `job:validate`相当遷移 → `workspace:prepare` → greet(成功)+ broken(max-attempts 2、依存greet)のfixture plan適用 → `READY` → `job:run`。

```text
run_result.completed:   ["TASK-001"]
run_result.escalated:   "TASK-002"
rollback_runs:           ["COMPLETED", "COMPLETED"]
interventions[0].reason:      REPEATED_FAILURE
interventions[0].resolution:  CANCEL
```

自動rollback×2(TASK-002の2回のattemptそれぞれで`ROLLBACK_COMPLETED`)の後、`TASK_ESCALATED` → `HUMAN_INTERVENTION_REQUIRED`。`startServer`で起動したHTTP APIへ、発行された`X-Orch-Token`ヘッダを付けて`POST /internal/orchestrator/jobs/{id}/resolutions`に`{"resolution":"CANCEL"}`を送信し、Jobは`CANCELLED`で終了した(`REPEATED_FAILURE`由来の介入は理由なしRESUMEを拒否するためCANCELを使用)。

## `m1:verify`

```bash
npm test && npm run m1:demo:happy && npm run m1:demo:exception
```

全72テストPASSに続けて両デモが上記の終了状態で完走することを確認した。

## パッケージング

```bash
npm run m1:package
```

`scripts/package-m1.sh`が`autonomous-development-orchestrator-m1-v0.1.0.zip`と`.zip.sha256`を生成する。`src` / `tests` / `templates` / `schemas` / `examples` / `config` / `scripts` / `docs` / `prompts` / `package.json` / `package-lock.json` / `tsconfig.json` / `README.md`を含め、`.orchestrator-data`(runtime SQLite・Workspace実体・command log)・`node_modules`・`dist`・`.git`を除外する。

## M1.5で確定した技術判断

- Command実行は`command_id`のみを受理し、生コマンド文字列は受け付けない(`shell: false`)
- Workspace展開はtmp→検証→Atomic renameとし、失敗時は完成済みWorkspaceに触れない
- Rollbackは`git reset`単体では終わらせず、untracked除去・DB再構築・Smoke Command・clean検証までを1つの操作として扱う
- RESUMEは理由必須、`REPEATED_FAILURE`由来はROLLBACK_AND_RESUME(additional_attempts付き)のみ許可
- README外部依存の記述を訂正: 「外部npm依存はありません」→「runtime依存なし。ビルド(`npm ci`)にはdev依存の`@types/node`が必要」

## 次のマイルストーン

M2: Provider Adapter、Planning、Builder、Test Runner、Repair、Gate。M2は`WorkspaceManager` / `WorkspaceLock` / `RepositoryManager` / `CommandRunner` / `CheckpointService` / `RollbackService` / `OperationService`とそのEvent・Build Branch・Baseline Checkpointをそのまま利用する(§29)。Planning AgentはWorkspaceを直接作成せず、`fixture-plan:apply`相当のM1 APIを利用する。
