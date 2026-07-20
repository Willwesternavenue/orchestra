# M0 / M1 Operations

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

## M1 Operations

### Workspace → Task → 自律実行の流れ

1. **Workspace作成** — Jobのbuildブランチ用にgit worktreeを作成し、SEED Checkpoint(CP-0001)をコミットします。

   ```bash
   npm run cli -- workspace:create JOB-...
   ```

2. **Task登録** — Fixture(適用するファイル・allowed/forbidden globs・completion commands)からTaskを作成します。依存Taskや`--max-attempts`を指定できます。

   ```bash
   npm run cli -- task:create JOB-... --fixture examples/m1-fixtures/fixture-1-greet.json
   npm run cli -- task:create JOB-... --fixture examples/m1-fixtures/fixture-2-farewell.json --depends TASK-001
   npm run cli -- task:list JOB-...
   ```

3. **`job:run`による無人実行** — 依存が解決済みのTaskを順にFixture適用→completion commands実行→成功ならCheckpointコミット、失敗なら直前Checkpointへロールバックして再試行します。`max_attempts`に達したTaskはHuman Interventionへエスカレーションし、Jobは`HUMAN_INTERVENTION_REQUIRED`へ遷移して停止します。

   ```bash
   npm run cli -- job:run JOB-...
   npm run cli -- checkpoint:list JOB-...
   ```

### エスカレーション時の解決(`job:resolve`)

`HUMAN_INTERVENTION_REQUIRED`になったJobは、以下3種の解決方法のいずれかで再開・終了させます。

```bash
# 現在の状態のまま再試行を再開する
npm run cli -- job:resolve JOB-... --resolution RESUME

# 指定Checkpointまで巻き戻してから再開する
npm run cli -- job:resolve JOB-... --resolution ROLLBACK_AND_RESUME --checkpoint CP-0002

# Taskを断念してJobをCANCELLEDにする
npm run cli -- job:resolve JOB-... --resolution CANCEL --note "abandon broken task"
```

### `serve`と管理画面

```bash
npm run cli -- serve --port 4600
```

起動後、ブラウザで`http://127.0.0.1:4600/admin`を開くとJob一覧・詳細・イベント・Checkpoint・Interventionの確認、およびPause/Resume/Cancel/Resolutionの操作ができます。内部APIは`/internal/orchestrator/jobs/...`配下(JSON)で、管理画面もこのAPIを呼び出します。`m1:demo`もCANCEL解決を`serve`と同じHTTP API経由で投入します。

### 証拠(evidence)の場所

Rollback発生時、差分・未追跡ファイル一覧・メタ情報が以下に保存されます(`<home>`は既定`.orchestrator-data`、`ORCH_HOME`で変更可能)。

```text
<home>/orchestrator-output/<job_id>/attempts/<task_id-or-job>-<attempt>/
  diff.patch
  untracked.txt
  meta.json
```

### 全自動デモ

```bash
npm run m1:demo
```

Job作成→Workspace作成→Task 3件(2件は成功、1件は意図的に失敗しmax-attempts=2)登録→`job:run`→HTTP API経由のCANCEL解決までを1コマンドで実行し、Job/Task/Checkpoint/Intervention/イベント種別/git logをJSONで出力します。テスト全件と合わせて確認する場合は`npm run m1:verify`を使用します。
