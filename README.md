# Autonomous Development Orchestrator — M0 / M1 / M1.5

`自律開発オーケストレーター仕様書 v0.2` の Phase 0A / M0、Phase 0B / M1、および M1詳細仕様 v0.1 への収束実装(M1.5 Hardening)です。

M0の完了条件は、空のBuild Jobを作成し、SQLiteへ永続化された状態遷移とイベントログをCLIから確認できることです。
M1の完了条件は、Workspace(git worktree)上でTaskをFixture適用→コマンド実行→Checkpointコミットまで自律的に進め、失敗時はRollbackし、繰り返し失敗はHuman Interventionへエスカレーションして、HTTP API経由の解決(RESUME / ROLLBACK_AND_RESUME / CANCEL)で無人完走できることです。
M1.5は、M1詳細仕様 v0.1(`docs/AUTONOMOUS_ORCHESTRATOR_M1_SPEC_v0.1.md`)が正本と定める挙動へ実装を収束させるHardeningです。Workspace Lock付きAtomic展開、`command_id`方式のCommand Runner、filesystem-test-db、条件付きCheckpoint、証拠保存付き完全Rollback(untracked除去・DB再構築・Smoke検証)、Operation/Crash Recovery、RESUME理由ゲート、Happy/Exceptionデモ分離、管理画面・APIのToken/Host/Content-Type防御を実装しています。

## 実装済み

### M0

- TypeScriptプロジェクト
- バージョン管理された設定
- Node.js組込みSQLiteによる永続化
- DBマイグレーション
- Build Requestの最小検証
- Job作成・取得・一覧
- 決定論的な状態遷移
- Pause / Clock Stop / Resume / Cancel
- 状態変更とイベントの同一トランザクション記録
- JSON出力CLI
- M0受入テスト

### M1

- Workspace(git worktree + build branch)の作成
- Command Runner(allowlist・timeout・出力キャプチャ)
- Checkpoint(タスク完了ごとのコミット + SEEDコミット)
- Rollback(直前Checkpointへの巻き戻し + 証拠保存)
- 自律Runner(Task依存解決→Fixture適用→検証→Checkpoint→次Taskを無人で連続実行、繰り返し失敗でHuman Interventionへエスカレーション)
- Human Intervention解決(RESUME / ROLLBACK_AND_RESUME / CANCELの3種)
- HTTP管理API(`serve`)と管理画面(`/admin`)
- M1受入テスト

### M1.5(Hardening)

- Workspace Lock付きAtomic展開(tmpへ展開・検証してからrename。失敗時は未完成Workspaceに触れない)
- `command_id`方式のCommand Runner(生コマンド不可。allowlistされた`executable + fixed_args`のみをshellを介さず非同期`spawn`実行。env allowlist、`network: false`のcommandのみ実行対象)
- filesystem-test-dbアダプタ(`.orchestrator-test-db/`をmigrationsから決定論的に再構築)
- 条件付きCheckpoint作成(Lock保持・clean tree・untracked無し・branch一致・smoke成功・DB adapter対応・重複無し)
- 証拠保存付き完全Rollback(reset→検証済み安全clean→DB再構築→Smoke Command→clean/HEAD検証)
- Operation Record + Crash Recovery(`recover`コマンドと主要CLIコマンド前段での自動復旧)
- RESUME理由ゲート(`PROCESS_RESTART` / `TRANSIENT_ENV_FAILURE` / `OPERATOR_FIXED_EXTERNAL`)とROLLBACK_AND_RESUMEの`additional_attempts`予算
- `job:validate → workspace:prepare → fixture-plan:apply → job:run`の新フロー(`workspace:create`は廃止)
- Happy / Exceptionデモの分離(`m1:demo:happy` / `m1:demo:exception`)
- 管理画面・内部APIのハード化(Token / Host / Content-Type検査)
- M1.5受入テスト(M1-AT-001〜022 + H1〜H6。対応表は`docs/M1_5_ACCEPTANCE.md`)

## 必要環境

- Node.js 22.5以上
- TypeScript 5.8以上 (`tsc`)

外部npmのruntime依存はありません(`node:sqlite`など Node.js組込みモジュールのみを使用します)。ただしビルド(`npm ci`)にはdev依存の`@types/node`が必要です。

## 確認

```bash
npm test
npm run m0:demo
npm run m1:demo:happy
npm run m1:demo:exception
```

まとめて実行:

```bash
npm run m0:verify
npm run m1:verify
```

`m1:demo:happy`はJob作成→`job:validate`相当の遷移→`workspace:prepare`→fixture plan(greet→farewellの依存チェーン)適用→`job:run`による全Task成功・Checkpoint→意図的な破壊(追跡ファイル改変+未追跡ファイル作成+fake DB汚染)→最新Checkpointへのrollback→クリーン確認までを全自動で行い、結果(Job、Task、Checkpoint、rollback_run、Workspace、worktree_clean、git log、イベント種別)をJSONで出力します。終了状態はJob `TASK_COMMITTED`・Workspace `READY`・Working Tree Cleanです。

`m1:demo:exception`はgreet(成功)→broken(max-attempts 2、依存greet)の2 Taskを登録し、`job:run`の自動rollback×2→エスカレーション→HTTP API(token付き)経由のCANCEL解決までを全自動で行います。終了状態はJob `CANCELLED`です。

`m1:verify`はテスト全件(M0 9件 + M1/M1.5全件)実行後に`m1:demo:happy`と`m1:demo:exception`の両方を実行します。

## CLI

```bash
npm run cli -- init
npm run cli -- config
npm run cli -- job:create --request examples/empty-build-request.json
npm run cli -- job:list
npm run cli -- job:get <JOB_ID>
npm run cli -- job:transition <JOB_ID> INPUT_VALIDATING
npm run cli -- job:pause <JOB_ID> --reason "operator check"
npm run cli -- job:resume <JOB_ID>
npm run cli -- job:events <JOB_ID>

# M1 / M1.5: job:validate → workspace:prepare → fixture-plan:apply → job:run
npm run cli -- job:validate <JOB_ID>
npm run cli -- workspace:prepare <JOB_ID>
npm run cli -- fixture-plan:apply <JOB_ID> --fixture examples/m1-fixtures/fixture-1-greet.json --fixture examples/m1-fixtures/fixture-2-farewell.json
npm run cli -- task:list <JOB_ID>
npm run cli -- checkpoint:list <JOB_ID>
npm run cli -- job:run <JOB_ID>
npm run cli -- command:run <JOB_ID> <COMMAND_ID>
npm run cli -- rollback <JOB_ID> <CHECKPOINT_ID> --reason "manual rollback"
npm run cli -- recover
npm run cli -- job:resolve <JOB_ID> --resolution RESUME --reason PROCESS_RESTART
npm run cli -- job:resolve <JOB_ID> --resolution ROLLBACK_AND_RESUME --checkpoint <CHECKPOINT_ID> --reason "fixed externally" --additional-attempts 2
npm run cli -- job:resolve <JOB_ID> --resolution CANCEL --note "abandon task"
npm run cli -- serve --port 4600
```

`workspace:create`(旧M1のコマンド名)は廃止され`workspace:prepare`に統合されました。`fixture-plan:apply`は「M2 Planning Agentの固定Task登録をM1が代替する」ものです。

`serve`はHTTP管理API(内部エンドポイント`/internal/orchestrator/jobs/...`)を起動し、起動時に発行されるadmin tokenを`X-Orch-Token`ヘッダで要求します(Host/Content-Type検査もあります)。ブラウザで`http://127.0.0.1:4600/admin`を開くとJob一覧・詳細・イベント・Checkpoint・Interventionを確認し、Pause/Resume/Cancel/Resolutionを操作できます。

Commandは`command-policy.json`に登録された`command_id`のみを実行できます(生コマンド文字列は受け付けません)。Allowlistは`network: false`のcommandのみが実行対象で、それ以外のnetwork設定は監査情報として記録されるのみです。

## データ保存先

標準では以下です。

```text
.orchestrator-data/orchestrator.sqlite
```

変更する場合:

```bash
ORCH_HOME=/private/path npm run cli -- init
ORCH_DB_PATH=/private/path/orchestrator.sqlite npm run cli -- init
```

M1のCheckpoint/Rollback証拠は`<home_path>/orchestrator-output/<job_id>/attempts/`配下に保存されます(`home_path`は上記`ORCH_HOME`で変更した保存ディレクトリ)。

### gitバイナリの解決

`git`コマンドは`ORCH_GIT_PATH`環境変数、設定ファイルの`git.binary`、既定の候補パスの順で解決します。macOSでXcodeのgitライセンスに同意していない環境などでは`ORCH_GIT_PATH=/path/to/git`を指定してください。

```bash
ORCH_GIT_PATH=/opt/homebrew/bin/git npm run cli -- workspace:prepare <JOB_ID>
```

## M2以降

Provider Adapter、Planning、Builder、Test Runner、Repair、GateはM2以降で実装します。
