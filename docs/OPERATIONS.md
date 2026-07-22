# M0 / M1 / M1.5 Operations

## M0 Operations

### 初期化

`init`実行時、保存ディレクトリを作成し、未適用のDB migrationを適用します。

```bash
npm run cli -- init
```

### Job作成

```bash
npm run cli -- job:create --request examples/empty-build-request.json
```

入力不備はDBへJobを作成する前に拒否します。

### 状態遷移

```bash
npm run cli -- job:transition JOB-... INPUT_VALIDATING
```

許可されていない遷移は拒否され、JobとEventは変更されません。

### 停止と再開

```bash
npm run cli -- job:pause JOB-...
npm run cli -- job:resume JOB-...
```

外部障害など納期時計を止める場合:

```bash
npm run cli -- job:clock-stop JOB-... --reason "provider outage"
```

### 監査

```bash
npm run cli -- job:events JOB-...
```

イベントにはActor、時刻、遷移前後、理由が保存されます。

## M1 / M1.5 Operations

### `job:validate → workspace:prepare → fixture-plan:apply → job:run` の流れ

M1.5では旧`workspace:create`は廃止され、以下の4段フローに統一されています。`fixture-plan:apply`は「M2 Planning Agentが行う予定のTask計画確定」をM1が固定Fixtureで代替するものです。

1. **`job:validate`** — `JOB_CREATED → INPUT_VALIDATING → WORKSPACE_PREPARING`まで遷移させます。

   ```bash
   npm run cli -- job:validate JOB-...
   ```

2. **`workspace:prepare`** — Workspace Lockを取得し、Templateをtmpへ展開・検証してからAtomic renameでWorkspaceを確定します。git初期化、build branch作成、baseline commit + tag、`TEMPLATE_BASELINE` Checkpointの作成までを行い、Jobを`PLANNING`へ進めます。失敗時はtmpのみを掃除し、完成済みWorkspaceには触れません(冪等)。

   ```bash
   npm run cli -- workspace:prepare JOB-...
   ```

3. **`fixture-plan:apply`** — Fixture(適用するファイル・allowed/forbidden globs・`command_ids`)からTaskをまとめて登録し、Jobを`READY`へ進めます。依存Taskや`--max-attempts`を指定できます。

   ```bash
   npm run cli -- fixture-plan:apply JOB-... --fixture examples/m1-fixtures/fixture-1-greet.json --fixture examples/m1-fixtures/fixture-2-farewell.json
   npm run cli -- task:list JOB-...
   ```

4. **`job:run`による無人実行** — 依存が解決済みのTaskを順にFixture適用→`command_id`方式でcompletion commandを実行→成功ならCheckpointコミット、失敗なら直前Checkpointへロールバックして再試行します。`max_attempts`に達したTaskはHuman Interventionへエスカレーションし、Jobは`HUMAN_INTERVENTION_REQUIRED`へ遷移して停止します。依存が解決できないTask GraphではJobを`TASK_GRAPH_BLOCKED`経由で`HUMAN_INTERVENTION_REQUIRED`にします(静かな終了はしません)。

   ```bash
   npm run cli -- job:run JOB-...
   npm run cli -- checkpoint:list JOB-...
   ```

### `command:run` / `checkpoint` / `rollback` / `recover` CLI

```bash
# allowlistされたcommand_idを直接実行する(生コマンド文字列は受け付けない)
npm run cli -- command:run JOB-... verify_tests
npm run cli -- command:get CMD-...

npm run cli -- checkpoint:list JOB-...

# 手動rollback(証拠保存→reset→安全clean→DB再構築→Smoke Command→検証)
npm run cli -- rollback JOB-... CP-0002 --reason "manual rollback"

# 起動時に自動実行される未完了Operationの復旧を手動で走らせる
npm run cli -- recover
```

`recover`は主要CLIコマンドの前段でも自動的に呼び出され、tmpだけの中断は掃除、Final Workspace + Record不在はHuman Intervention、Commandはプロセス不存在確認後にFAILED/CANCELLED確定、Rollbackは照合の上で自動継続不能ならWorkspaceを`BROKEN`にします。

### エスカレーション時の解決(`job:resolve`)

`HUMAN_INTERVENTION_REQUIRED`になったJobは、以下3種の解決方法のいずれかで再開・終了させます。

```bash
# 現在の状態のまま再試行を再開する(理由は3種のいずれかが必須。attempt_countはリセットしない)
npm run cli -- job:resolve JOB-... --resolution RESUME --reason PROCESS_RESTART
# 許可される理由: PROCESS_RESTART / TRANSIENT_ENV_FAILURE / OPERATOR_FIXED_EXTERNAL
# REPEATED_FAILURE由来の介入では RESUME は理由を付けても拒否される。
# この場合は下記の ROLLBACK_AND_RESUME(additional-attempts 付き)を使うこと。

# 指定Checkpointまで巻き戻してから再開する(reasonとadditional-attemptsが必須。
# attempt上限は「現attempt_count + additional_attempts」として再計算する)
npm run cli -- job:resolve JOB-... --resolution ROLLBACK_AND_RESUME --checkpoint CP-0002 --reason "fixed externally" --additional-attempts 2

# Taskを断念してJobをCANCELLEDにする
npm run cli -- job:resolve JOB-... --resolution CANCEL --note "abandon broken task"
```

### `serve`と管理画面

```bash
npm run cli -- serve --port 4600
```

起動時にadmin tokenが発行され、内部API(`/internal/orchestrator/jobs/...`)への全リクエストは`X-Orch-Token`ヘッダ、許可Host、`content-type: application/json`(POST/PUT時)を要求します。ブラウザで`http://127.0.0.1:4600/admin`を開くとJob一覧・詳細・イベント・Checkpoint・Interventionの確認、およびPause/Resume/Cancel/Resolutionの操作ができます。管理画面もこのAPIを呼び出します。`m1:demo:exception`もCANCEL解決を`serve`と同じHTTP API経由で投入します。

### 証拠(evidence)・command-logsの場所

Rollback発生時、差分・未追跡ファイル一覧・メタ情報が以下に保存されます(`<home>`は既定`.orchestrator-data`、`ORCH_HOME`で変更可能)。

```text
<home>/orchestrator-output/<job_id>/attempts/<task_id-or-job>-<attempt>/
  diff.patch
  untracked.txt
  meta.json
```

Commandの実行ログ(stdout/stderr)はstreaming書込みで以下に保存されます。

```text
<home>/command-logs/<job_id>/<command_run_id>.stdout.log
<home>/command-logs/<job_id>/<command_run_id>.stderr.log
```

### 全自動デモ(Happy / Exception分離)

```bash
npm run m1:demo:happy
npm run m1:demo:exception
```

`m1:demo:happy`はJob作成→`job:validate`相当の遷移→`workspace:prepare`→fixture plan(greet→farewellの依存チェーン)適用→`job:run`による全Task成功・Checkpoint→意図的な破壊(追跡ファイル改変・未追跡ファイル作成・fake DB汚染)→最新Checkpointへのrollback→クリーン確認を1コマンドで実行し、Job/Task/Checkpoint/rollback_run/Workspace/worktree_clean/git log/イベント種別をJSONで出力します。終了状態はJob `TASK_COMMITTED`・Workspace `READY`・Working Tree Cleanです。

`m1:demo:exception`はgreet(成功)→broken(max-attempts 2、依存greet)を登録し、`job:run`の自動rollback×2→エスカレーション→HTTP API(token付き)経由のCANCEL解決までを1コマンドで実行し、Job/Task/Intervention/rollback_runs/イベント種別をJSONで出力します。終了状態はJob `CANCELLED`です。

テスト全件と合わせて確認する場合は`npm run m1:verify`(`npm test && npm run m1:demo:happy && npm run m1:demo:exception`)を使用します。ZIP + SHA-256の生成は`npm run m1:package`です。
