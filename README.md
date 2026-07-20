# Autonomous Development Orchestrator — M0 / M1

`自律開発オーケストレーター仕様書 v0.2` の Phase 0A / M0 と Phase 0B / M1 の実装です。

M0の完了条件は、空のBuild Jobを作成し、SQLiteへ永続化された状態遷移とイベントログをCLIから確認できることです。
M1の完了条件は、Workspace(git worktree)上でTaskをFixture適用→コマンド実行→Checkpointコミットまで自律的に進め、失敗時はRollbackし、繰り返し失敗はHuman Interventionへエスカレーションして、HTTP API経由の解決(RESUME / ROLLBACK_AND_RESUME / CANCEL)で無人完走できることです。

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

## 必要環境

- Node.js 22.5以上
- TypeScript 5.8以上 (`tsc`)

外部npm依存はありません。M0ではNode.js組込みの`node:sqlite`を利用しています。

## 確認

```bash
npm test
npm run m0:demo
npm run m1:demo
```

まとめて実行:

```bash
npm run m0:verify
npm run m1:verify
```

`m1:demo`はJob作成→Workspace作成→Task 3件登録(うち1件は意図的に壊れておりmax-attempts=2)→`job:run`による無人実行→HTTP API経由でのCANCEL解決までを全自動で行い、結果(Job状態、完了/エスカレーションしたTask、Checkpoint、Intervention、イベント種別、git log)をJSONで出力します。`m1:verify`はテスト全件(M0 9件 + M1 全件)実行後に`m1:demo`を実行します。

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

# M1
npm run cli -- workspace:create <JOB_ID>
npm run cli -- task:create <JOB_ID> --fixture examples/m1-fixtures/fixture-1-greet.json
npm run cli -- task:list <JOB_ID>
npm run cli -- checkpoint:list <JOB_ID>
npm run cli -- job:run <JOB_ID>
npm run cli -- job:resolve <JOB_ID> --resolution RESUME
npm run cli -- job:resolve <JOB_ID> --resolution ROLLBACK_AND_RESUME --checkpoint <CHECKPOINT_ID>
npm run cli -- job:resolve <JOB_ID> --resolution CANCEL --note "abandon task"
npm run cli -- serve --port 4600
```

`serve`はHTTP管理API(内部エンドポイント`/internal/orchestrator/jobs/...`)を起動し、ブラウザで`http://127.0.0.1:4600/admin`を開くとJob一覧・詳細・イベント・Checkpoint・Interventionを確認し、Pause/Resume/Cancel/Resolutionを操作できます。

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
ORCH_GIT_PATH=/opt/homebrew/bin/git npm run cli -- workspace:create <JOB_ID>
```

## M2以降

Provider Adapter、Planning、Builder、Test Runner、Repair、GateはM2以降で実装します。
