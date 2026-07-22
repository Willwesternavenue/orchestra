# M0 / M1 / M1.5 Architecture

## モジュール構成(M1.5)

```text
CLI (src/cli.ts)
 ↓
Application (src/app.ts) — 各Serviceを組み立てて配線する合成ルート
 │
 ├─ Control Plane
 │   ├─ JobService(src/control-plane/job-service.ts) — 状態遷移・Pause/Resume/Cancel
 │   └─ BuildRequest Validator(src/control-plane/build-request.ts)
 │
 ├─ Workspace(src/workspace/)
 │   ├─ path-safety.ts — safeJobId / assertInsideRoot(root脱出・symlink・device拒否を集約)
 │   ├─ template-registry.ts / template-validator.ts — manifest検証・決定論hash
 │   ├─ workspace-lock.ts — SQLite transaction内でのLock取得・Heartbeat・Orphan回収
 │   └─ workspace-manager.ts — Lock取得→template検証→tmp展開→検証→Atomic rename→
 │       git初期化→baseline commit/tag→TEMPLATE_BASELINE checkpoint→Lock解放(冪等)
 │
 ├─ Git(src/git/)
 │   ├─ git-runner.ts — gitバイナリ解決・statusEntries・logOneline
 │   ├─ git-status-parser.ts
 │   └─ checkpoint-service.ts — 条件付きCheckpoint作成(clean tree・smoke成功・重複無し)
 │
 ├─ Commands(src/commands/)
 │   ├─ command-policy.ts — command-policy.json検証・snapshot。command_idのみ受理
 │   ├─ command-runner.ts — 非同期spawn(shell:false・detached process group)・
 │   │   env allowlist・timeout(SIGTERM→grace→SIGKILL)・DENIEDはプロセス生成前
 │   └─ log-writer.ts — stdout/stderrのstreaming書込み(command-logs/)
 │
 ├─ Execution Plane
 │   └─ build-runner.ts(src/execution-plane/) — async runJob。Task依存解決→
 │       Fixture適用→command_id実行→Checkpoint→失敗時rollback→エスカレーション
 │
 ├─ Tasks(src/tasks/task-service.ts) — Fixtureからの Task作成・依存グラフ検証
 │
 ├─ Rollback(src/rollback/rollback-service.ts) — 証拠保存→reset→安全clean
 │   (root内・保護パス外・symlink/device非該当を確認してから削除)→
 │   DB adapter destroy→migrations再構築→Smoke Command→clean/HEAD検証
 │
 ├─ Database Adapters(src/database-adapters/)
 │   ├─ test-database-adapter.ts — インターフェース
 │   └─ filesystem-test-db.ts — .orchestrator-test-db/ の決定論的再構築実装
 │
 ├─ Operations(src/operations/)
 │   ├─ operation-service.ts — WORKSPACE_PREPARE/COMMAND_RUN/CHECKPOINT_CREATE/
 │   │   ROLLBACKをOperation Recordで開始〜完了まで追跡
 │   └─ crash-recovery.ts — 起動時・`recover`コマンドで未完了Operationを判定・復旧
 │
 ├─ API(src/api/server.ts) — 内部HTTP API(Token/Host/Content-Type検査)+ 管理画面
 │
 └─ Storage(src/storage/orchestrator-store.ts) + Domain(src/domain/)
       ↓
   SQLite Database(src/db/database.ts, migration v3)
   ├─ jobs / events
   ├─ workspaces / workspace_locks
   ├─ tasks / checkpoints
   ├─ command_runs / operations
   ├─ rollback_runs / human_interventions
   └─ schema_migrations
```

## Job フロー(M1.5)

```text
job:validate <JOB_ID>        JOB_CREATED → INPUT_VALIDATING → WORKSPACE_PREPARING
workspace:prepare <JOB_ID>   Lock・Atomic展開・baseline → PLANNING
fixture-plan:apply <JOB_ID> --fixture ... (×N)   固定Task登録 → READY
job:run <JOB_ID>             従来どおり(async化)
```

`workspace:create`(旧M1)は廃止し`workspace:prepare`に統合しました(旧名のエイリアスはありません)。`fixture-plan:apply`はM2 Planning Agentの位置(PLANNING → READY)をM1で代替するものです。

## Transaction boundary

Jobの状態更新とEvent追加は、同じSQLite `BEGIN IMMEDIATE` transactionで処理します。

- Jobだけ更新されEventがない
- Eventだけ追加されJobが更新されない

という不整合を防ぎます。Checkpoint作成・Rollback実行など複数書込みを伴う操作はOperation Record(`operations`テーブル)で開始〜完了を追跡し、途中crashを検出可能にします。

## Writer rule

Build RequestとConfigの両方で`max_concurrent_writers = 1`を強制します。M1.5ではWorkspace Lock(`workspace_locks`テーブル、SQLite transaction内で取得)により同一Workspaceへの同時書込みプロセスを1つに制限します(`owner_instance_id`はプロセスごとのUUID)。

## State restoration

`PAUSED`および`CLOCK_STOPPED`へ遷移するとき、元の状態を`previous_status`へ保存します。`resume`はその状態へ復帰します。

## Command実行モデル

Commandは`command-policy.json`に登録された`command_id`のみを受理し、`executable + fixed_args`を構造化実行します(`shell: false`、extra args不可)。envはallowlist(`PATH`・隔離`HOME`・`CI=true`・`NODE_ENV=test`・`NO_COLOR=1`+config追加分)のみを渡し、ホストenvは継承しません。`network: false`のcommandのみ実行対象とし、それ以外のnetwork設定は監査情報(snapshot)として記録されるのみです。

## Crash Recovery

未完了Operationは起動時(主要CLIコマンドの前段)と`recover`コマンドで走査されます。tmpのみの中断は掃除可能、Final Workspace + Record不在はHuman Intervention、Commandはプロセス不存在確認後にFAILED/CANCELLED確定、Rollbackは照合の上で自動継続不能ならWorkspaceを`BROKEN`にします。
