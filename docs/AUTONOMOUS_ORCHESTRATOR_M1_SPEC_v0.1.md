# 自律開発オーケストレーター M1 Workspace・Git仕様書 v0.1

- 作成日: 2026-07-18
- 上位仕様: 自律開発オーケストレーター仕様書 v0.2
- 先行実装: M0 Skeleton v0.0.1
- 対象マイルストーン: M1 Workspace・Git
- ステータス: 実装開始用
- 想定実装言語: TypeScript
- 想定ランタイム: Node.js 22.6以上(`node --test` の glob パターン `tests/*.test.js` は 22.6.0 で追加)
- M1完了条件: サンプルテンプレートからJob専用Workspaceを生成し、許可されたコマンドを実行し、Task相当のGit CommitとCheckpointを作成し、追跡済み・未追跡ファイルおよびテスト用DB状態を成功地点へ戻せること

---

# 0. 文書の目的

本書は、自律開発オーケストレーターのM1で実装する以下の機能を定義する。

1. Jobごとに隔離されたWorkspaceの生成
2. バージョン管理されたTemplateの検証・展開
3. Git Repository・Build Branchの生成
4. 許可されたコマンドだけを実行するCommand Runner
5. 成功Commitを記録するCheckpoint
6. 追跡済みファイル、未追跡ファイル、テスト用DBを含むRollback
7. Workspace・Command・Checkpoint・Rollbackの監査イベント
8. M0のJob状態とSQLite永続化への統合

M1ではAIによるPlanning、コード生成、Test Agent、自動Repairは実装しない。M2以降が安全にコードを書ける作業基盤を先に固定する。

---

# 1. M1の適用範囲

## 1.1 実装するもの

- Workspace Rootの管理
- Job専用Workspaceの作成
- Template IDからTemplate Packageを解決
- Template Manifest検証
- Templateファイル展開
- Template内の禁止ファイル検査
- Workspace Pathの正規化
- Job間のパス分離
- Git Repository初期化
- Build Branch作成
- Baseline Commit作成
- 初期Tag作成
- Command Policy読込み
- Commandの構造化実行
- Working Directory制御
- 環境変数Allowlist
- Timeout
- stdout／stderr保存
- Exit Code保存
- Command取消し
- Command Event保存
- Checkpoint作成
- Checkpoint一覧・取得
- Rollback
- 未追跡ファイル除去
- 保護パス維持
- DB Reset Adapter呼出し
- Rollback後Smoke Command
- Workspaceの再オープン
- 排他Lock
- CLI
- M1自動テスト
- M1完了レポート

## 1.2 実装しないもの

- Planning Agent
- Agent Provider Adapter
- Main Builder
- AIによるファイル変更
- Task Graph
- Task別書込みGlob判定
- 本格Test Runner
- PostgreSQL／Supabase Localの実プロビジョニング
- Docker Socket利用
- Network Proxy
- Network AllowlistのOSレベル強制
- 自動原価計測
- Security Gate全体
- Delivery ZIP生成
- 複数Job並列実行

M1の`max_concurrent_jobs`は引き続き`1`とする。

---

# 2. M0からの継承

## 2.1 維持するもの

- Build Request
- Job作成
- SQLite
- Job状態機械
- Event Log
- Pause
- Clock Stop
- Resume
- Cancel
- Config優先順位
- JSON CLI出力
- `max_concurrent_writers = 1`
- 為替レートのJob開始時固定

## 2.2 M1で追加するJob動作

M1ではWorkspace準備処理が、状態遷移を所有する。

```text
JOB_CREATED
  ↓ job:validate
INPUT_VALIDATING
  ↓ 入力検証成功
WORKSPACE_PREPARING
  ↓ workspace:prepare成功
PLANNING
```

M1にはPlanning機能がないため、`PLANNING`への遷移までをM1完了とする。M2が`PLANNING → READY`を担当する。

### Workspace準備失敗

```text
WORKSPACE_PREPARING
  ├─ 回復可能 → HUMAN_INTERVENTION_REQUIRED
  └─ 安全性違反 → FAILED_SAFE
```

### 冪等性

`workspace:prepare`を同じJobへ再実行した場合:

- 完了済みWorkspaceが有効なら既存情報を返す
- 不完全なWorkspaceなら、状態とLockを確認して安全に再作成する
- 既存Workspaceを無条件で上書きしない

---

# 3. M1受入条件

| ID | 条件 |
|---|---|
| M1-AT-001 | 有効なJobからJob専用Workspaceを作成できる |
| M1-AT-002 | Workspaceが設定されたRoot配下から脱出しない |
| M1-AT-003 | 存在しないTemplate IDをコード変更前に拒否する |
| M1-AT-004 | Template Manifest不正を拒否する |
| M1-AT-005 | Templateを展開し、禁止ファイルを含めない |
| M1-AT-006 | Git Repositoryを初期化しBuild Branchを作成する |
| M1-AT-007 | Baseline Commitと初期Tagを作成する |
| M1-AT-008 | 許可されたCommandをWorkspace内で実行できる |
| M1-AT-009 | 許可外Commandを実行前に拒否する |
| M1-AT-010 | Command Timeoutで子Processを停止できる |
| M1-AT-011 | stdout、stderr、Exit Code、実行時間を保存する |
| M1-AT-012 | 成功CommitからCheckpointを作成できる |
| M1-AT-013 | Commitされていない変更がある場合、Checkpoint作成を拒否する |
| M1-AT-014 | Rollbackで追跡済みファイルをCheckpointへ戻せる |
| M1-AT-015 | Rollbackで未追跡ファイルを除去できる |
| M1-AT-016 | Rollbackで保護パスを削除しない |
| M1-AT-017 | Rollback時にDB Reset Adapterを呼び出す |
| M1-AT-018 | Rollback後Smoke Commandが失敗した場合に成功扱いしない |
| M1-AT-019 | 同一Workspaceへ二つのWriter Lockを取得できない |
| M1-AT-020 | Workspace、Command、Checkpoint、Rollbackの全操作をEvent Logへ記録する |
| M1-AT-021 | Process再起動後もWorkspaceとCheckpointを再取得できる |
| M1-AT-022 | M0の全テストがRegressionとして成功する |

---

# 4. 全体処理

```text
Job取得
  ↓
Workspace Lock取得
  ↓
Template Package検証
  ↓
一時ディレクトリへTemplate展開
  ↓
禁止ファイル・Symlink検査
  ↓
Job専用WorkspaceへAtomic Rename
  ↓
Git初期化
  ↓
Build Branch作成
  ↓
Baseline Commit
  ↓
初期Tag
  ↓
Workspace Record保存
  ↓
Checkpoint Record保存
  ↓
JobをPLANNINGへ遷移
  ↓
Lock解放
```

失敗時は、作成途中のTemporary Workspaceを削除し、完成済みWorkspaceを破壊しない。

---

# 5. ディレクトリ構造

## 5.1 Orchestrator Home

```text
<ORCH_HOME>/
  orchestrator.sqlite
  /workspaces
  /command-logs
  /artifacts
  /locks
  /tmp
```

## 5.2 Job Workspace

```text
<ORCH_HOME>/workspaces/<safe-job-id>/
  /repo
  /.orchestrator
    workspace.json
    command-policy.snapshot.json
    template-manifest.snapshot.json
    rollback-state.json
```

成果物リポジトリは`repo`配下に限定する。

## 5.3 Orchestrator出力の分離

Command Log、Event、Checkpoint Recordは成果物リポジトリの外に保存する。

```text
<ORCH_HOME>/command-logs/<job-id>/
<ORCH_HOME>/artifacts/<job-id>/
```

Agentや将来のBuilderがオーケストレーター内部ログを成果物へ混入させないためである。

---

# 6. パス安全性

## 6.1 Safe Job ID

Workspaceのディレクトリ名にはJob IDをそのまま使用せず、次の文字だけに正規化する。

```text
A-Z
a-z
0-9
-
_
```

正規化後に空になる場合は拒否する。

## 6.2 Root Escape防止

すべてのパスは`realpath`または同等の正規化後に、

```text
resolvedPath startsWith resolvedWorkspaceRoot + pathSeparator
```

を満たすことを確認する。

以下を拒否する。

- `..`
- Absolute Pathの外部参照
- Workspace Root外を指すSymlink
- Hard Linkによる外部参照
- Device File
- Named Pipe
- Socket File

## 6.3 Symlink

Phase 0A／M1ではTemplate内のSymlinkを原則禁止する。

将来許可する場合も、TargetがTemplate Root内に収まるものだけとする。

---

# 7. Template Package

## 7.1 配置

```text
/templates/<template-id>/
  template-manifest.json
  command-policy.json
  network-allowlist.json
  approved-install-scripts.json
  /repository
```

`repository`には成果物の初期ファイルだけを含める。

## 7.2 Template Manifest

```json
{
  "schema_version": "0.1",
  "template_id": "m1-smoke-template-v1",
  "template_version": "1.0.0",
  "display_name": "M1 Smoke Template",
  "repository_root": "repository",
  "default_branch": "main",
  "required_files": [
    "README.md",
    "package.json"
  ],
  "forbidden_patterns": [
    ".env",
    ".env.*",
    "node_modules/**",
    ".git/**",
    "*.pem",
    "*.key"
  ],
  "baseline_commands": [
    "npm run verify"
  ],
  "rollback_smoke_commands": [
    "npm run verify"
  ],
  "database_adapter": "filesystem-test-db",
  "content_sha256": "..."
}
```

## 7.3 Template検証

- Schema Version一致
- Template ID一致
- Version存在
- Repository Root存在
- Required File存在
- Forbidden Pattern該当なし
- `.git`なし
- 実`.env`なし
- Symlinkなし
- Manifest自身のHash対象範囲が明確
- Repository内容Hash一致
- Command Policy存在
- Network Allowlist存在
- Approved Install Scripts存在

## 7.4 Template Hash

Templateの再現性を保証するため、以下から決定論的Hashを生成する。

- 相対パス
- ファイルサイズ
- ファイル内容SHA-256
- Permissionの実行ビット
- Template Manifest Version

mtime、所有者、展開先Absolute PathはHashに含めない。

Workspace Recordへ使用したTemplate Hashを保存する。

## 7.5 Template更新

同じ`template_id + template_version`で内容を変更してはならない。

変更時はVersionを上げる。

---

# 8. Workspace Manager

## 8.1 Interface

```ts
interface WorkspaceManager {
  prepare(jobId: string): Promise<WorkspaceRecord>;
  get(jobId: string): Promise<WorkspaceRecord>;
  validate(jobId: string): Promise<WorkspaceValidationResult>;
  removeIncomplete(jobId: string): Promise<void>;
}
```

## 8.2 Workspace Record

```json
{
  "id": "WS-...",
  "job_id": "JOB-...",
  "status": "READY",
  "workspace_root": "<ORCH_HOME>/workspaces/JOB-...",
  "repository_path": "<workspace>/repo",
  "template_id": "m1-smoke-template-v1",
  "template_version": "1.0.0",
  "template_sha256": "...",
  "branch_name": "build/JOB-...",
  "baseline_commit_sha": "...",
  "current_commit_sha": "...",
  "created_at": "...",
  "updated_at": "..."
}
```

## 8.3 Workspace状態

- `PREPARING`
- `READY`
- `ROLLING_BACK`
- `PAUSED`
- `BROKEN`
- `REMOVED`

Job状態とは別に保持する。

## 8.4 Atomic作成

直接最終Workspaceへ展開しない。

```text
<ORCH_HOME>/tmp/workspace-<uuid>
```

へ作成し、全検査成功後にAtomic Renameする。

同一File System上でRenameできない構成は禁止する。

## 8.5 Workspace再検証

再開時に以下を確認する。

- Directory存在
- `.git`存在
- Branch一致
- HEAD取得可能
- Baseline CommitがHistoryに存在
- Workspace RecordとJob Recordが一致
- Template Snapshot存在
- Command Policy Snapshot存在
- Lockが孤児化していない

不一致は`BROKEN`とし、自動で作業を継続しない。

---

# 9. Git Repository Manager

## 9.1 Interface

```ts
interface RepositoryManager {
  initialize(workspace: WorkspaceRecord): Promise<RepositoryState>;
  status(workspace: WorkspaceRecord): Promise<GitStatus>;
  commit(input: CommitInput): Promise<CommitRecord>;
  createTag(input: TagInput): Promise<void>;
  resetHard(workspace: WorkspaceRecord, commitSha: string): Promise<void>;
  cleanUntracked(workspace: WorkspaceRecord, protectedPaths: string[]): Promise<string[]>;
  currentCommit(workspace: WorkspaceRecord): Promise<string>;
  assertCommitExists(workspace: WorkspaceRecord, commitSha: string): Promise<void>;
}
```

## 9.2 Git初期化

Templateに`.git`は含めない。

Workspace展開後に以下を実行する。

1. `git init`
2. `git config user.name "Orchestrator Bot"`
3. `git config user.email "orchestrator@local.invalid"`
4. `git checkout -b build/<safe-job-id>`
5. 全TemplateファイルをStage
6. Baseline Commit
7. 初期Tag

## 9.3 Branch Name

```text
build/<safe-job-id>
```

Branch NameはJob RecordとWorkspace Recordへ保存する。

## 9.4 Baseline Commit

Commit Message:

```text
chore(seed): initialize workspace from <template-id>@<version>

Job: <job-id>
Template-SHA256: <hash>
```

## 9.5 初期Tag

```text
seed/template-created/<safe-job-id>
```

M1ではLocal Tagのみ。Remote Pushしない。

## 9.6 Commit入力

```json
{
  "job_id": "JOB-...",
  "task_id": "M1-SMOKE-TASK",
  "message": "feat(M1-SMOKE-TASK): update smoke file",
  "expected_branch": "build/JOB-...",
  "allowed_paths": [
    "src/**",
    "README.md"
  ],
  "require_clean_after_commit": true
}
```

M1のSmoke Taskでは固定の`allowed_paths`を使用する。Task Graph連携はM2以降。

## 9.7 Commit前検査

- Writer Lock保持
- Branch一致
- Merge／Rebase中でない
- Detached HEADでない
- `.git`破損なし
- Allowed Path外の変更なし
- Forbidden Fileなし
- 実Secretらしき固定Fixtureなし
- Commit対象差分あり

## 9.8 空Commit

原則拒否する。

Baseline以外の空Commitは作成しない。

---

# 10. Workspace Lock

## 10.1 目的

単一Writer原則をProcess境界で保証する。

## 10.2 Lock Record

```json
{
  "lock_id": "LOCK-...",
  "job_id": "JOB-...",
  "workspace_id": "WS-...",
  "owner_process_id": 12345,
  "owner_instance_id": "INSTANCE-...",
  "operation": "WORKSPACE_PREPARE",
  "acquired_at": "...",
  "heartbeat_at": "...",
  "expires_at": "..."
}
```

## 10.3 Lock方式

SQLiteのLock Tableを正本とする。

Lock Fileだけを正本にしない。

取得処理はTransaction内で:

- 有効Lock不存在
- 期限切れLockの処理
- 新Lock作成

を行う。

## 10.4 Heartbeat

長時間Command中は一定間隔でHeartbeatを更新する。

## 10.5 Orphan Lock

以下をすべて満たす場合のみ回収可能。

- `expires_at`超過
- Heartbeat停止
- Owner Process不存在、またはInstance ID不一致
- 対象Commandが実行中でない
- Human Interventionによる承認、または安全な自動回収条件成立

---

# 11. Command Policy

## 11.1 目的

Agentや利用者から任意Shell文字列を受け取らず、構造化されたCommand Definitionだけを実行する。

## 11.2 Command Policy例

```json
{
  "schema_version": "0.1",
  "commands": {
    "git_status": {
      "executable": "git",
      "fixed_args": ["status", "--porcelain=v1"],
      "allow_extra_args": false,
      "timeout_seconds": 30,
      "network": false,
      "mutates_files": false
    },
    "npm_verify": {
      "executable": "npm",
      "fixed_args": ["run", "verify"],
      "allow_extra_args": false,
      "timeout_seconds": 120,
      "network": false,
      "mutates_files": false
    }
  }
}
```

## 11.3 Shell禁止

Phase 0A／M1では:

- `shell: false`
- ExecutableとArgsを別配列で渡す
- Pipe
- Redirect
- Command Substitution
- `&&`
- `;`
- Backtick
- `$()`

を使用しない。

複数Commandはオーケストレーターが順番に実行する。

## 11.4 実行ファイル解決

PATH任せの不定なBinaryを実行しない。

- 許可Executable名
- 解決されたAbsolute Path
- Binary Version

を記録する。

少なくとも`git`、`node`、`npm`について、実行前にVersionを保存する。

## 11.5 Working Directory

すべての成果物CommandはWorkspaceの`repo`をCWDとする。

Policyで許可されたSubdirectory以外へ変更しない。

## 11.6 環境変数

Commandへ渡す環境変数はAllowlist方式。

初期許可例:

- `PATH`
- `HOME`の隔離値
- `CI=true`
- `NODE_ENV=test`
- `NO_COLOR=1`
- Test Runnerが生成する短期変数

ホストProcessの全環境変数を継承しない。

以下は明示的に除外する。

- API Key
- Access Token
- Cloud Credential
- SSH Agent
- npm Auth Token
- Git Credential

---

# 12. Command Runner

## 12.1 Interface

```ts
interface CommandRunner {
  run(request: CommandRunRequest): Promise<CommandRunResult>;
  cancel(commandRunId: string): Promise<void>;
  get(commandRunId: string): Promise<CommandRunRecord>;
}
```

## 12.2 Request

```json
{
  "job_id": "JOB-...",
  "workspace_id": "WS-...",
  "command_id": "npm_verify",
  "actor": "M1_TEST",
  "reason": "Verify template baseline"
}
```

生のCommand Line文字列はAPI入力にしない。

## 12.3 Result

```json
{
  "id": "CMD-...",
  "job_id": "JOB-...",
  "workspace_id": "WS-...",
  "command_id": "npm_verify",
  "executable_path": "/usr/local/bin/npm",
  "args": ["run", "verify"],
  "cwd": "<workspace>/repo",
  "status": "SUCCEEDED",
  "exit_code": 0,
  "signal": null,
  "timed_out": false,
  "cancelled": false,
  "stdout_path": "<ORCH_HOME>/command-logs/<job>/CMD-....stdout.log",
  "stderr_path": "<ORCH_HOME>/command-logs/<job>/CMD-....stderr.log",
  "stdout_bytes": 120,
  "stderr_bytes": 0,
  "started_at": "...",
  "ended_at": "...",
  "duration_ms": 421
}
```

## 12.4 状態

- `QUEUED`
- `RUNNING`
- `SUCCEEDED`
- `FAILED`
- `TIMED_OUT`
- `CANCELLED`
- `DENIED`

## 12.5 stdout／stderr

- DBへ全文を保存しない
- FileへStreaming保存
- EventにはPath、Byte数、Hash、先頭・末尾の安全な短い抜粋だけ保存
- 1 Commandあたりの最大Log SizeをConfig化
- 超過時は切り捨てず、回転または上限到達としてCommandを停止
- ANSI Codeを必要に応じ除去した表示用版を生成可能

## 12.6 Timeout

Timeout時:

1. Child Processへ終了Signal
2. Grace Period
3. Process Groupを強制終了
4. Resultを`TIMED_OUT`
5. Eventを記録
6. Workspace Lockを解放
7. Workspaceが変更された可能性を`dirty_after_failure`として記録

## 12.7 Cancel

PauseまたはCancel要求時に実行中Commandを停止できる。

Command停止完了前にJobをResume可能にしない。

## 12.8 Network

M1ではOSレベルNetwork Allowlist強制は実装しない。ただしCommand Policyに`network`属性を保持し、Network不要Commandだけを実行対象とする。

Networkを必要とするInstall処理はM3で実装する。M1 Smoke Templateは外部依存を持たない。

---

# 13. Checkpoint

## 13.1 目的

「このCommitまでは成功している」という復元可能な地点をJobに紐付ける。

## 13.2 Interface

```ts
interface CheckpointService {
  create(input: CreateCheckpointInput): Promise<CheckpointRecord>;
  get(checkpointId: string): Promise<CheckpointRecord>;
  list(jobId: string): Promise<CheckpointRecord[]>;
  markRollbackTarget(checkpointId: string): Promise<void>;
}
```

## 13.3 Record

```json
{
  "id": "CP-...",
  "job_id": "JOB-...",
  "workspace_id": "WS-...",
  "task_id": "M1-SMOKE-TASK",
  "commit_sha": "...",
  "branch_name": "build/JOB-...",
  "type": "TASK_GREEN",
  "status": "VALID",
  "git_tree_sha": "...",
  "database_schema_version": "m1-fake-db-v1",
  "smoke_command_ids": ["npm_verify"],
  "created_at": "..."
}
```

## 13.4 Checkpoint種類

- `TEMPLATE_BASELINE`
- `TASK_GREEN`
- `INTEGRATION_GREEN`
- `DELIVERY_GREEN`

M1では最初の二つを実装する。

## 13.5 作成条件

- Workspace Lock保持
- HEAD Commit存在
- Working Tree Clean
- Untracked Fileなし
- Branch一致
- Smoke Command成功
- DB AdapterがCheckpoint可能
- 同一Commitの有効Checkpoint重複なし

## 13.6 Baseline Checkpoint

Workspace生成直後に自動作成する。

```text
type = TEMPLATE_BASELINE
task_id = null
```

---

# 14. Test Database Adapter

## 14.1 目的

Git RollbackだけではDB Migration状態を戻せないため、Rollback処理からDB再構築を呼び出す統一契約をM1で固定する。

## 14.2 Interface

```ts
interface TestDatabaseAdapter {
  provision(context: DatabaseContext): Promise<DatabaseState>;
  resetFromMigrations(context: DatabaseContext, commitSha: string): Promise<DatabaseState>;
  destroy(context: DatabaseContext): Promise<void>;
  currentSchemaVersion(context: DatabaseContext): Promise<string | null>;
}
```

## 14.3 M1実装

M1では`filesystem-test-db` Adapterを実装する。

これは実DBではなく、以下を模擬する。

```text
<workspace>/.orchestrator-test-db/
  schema-version.txt
  applied-migrations.json
  data.json
```

Rollback時に:

- 現在状態を削除
- Target Commitの`migrations/`を読み取る
- 決定論的にSchema Versionを再生成
- Seed Dataを再生成
- Adapter Eventを保存

する。

## 14.4 M3への移行

M3でPostgreSQL／Supabase Local Adapterを追加するが、Rollback ServiceのInterfaceは変更しない。

## 14.5 成果物からの除外

`.orchestrator-test-db`は成果物Commitへ含めず、Git Ignoreへ追加する。

---

# 15. Rollback

## 15.1 Interface

```ts
interface RollbackService {
  rollback(input: RollbackRequest): Promise<RollbackResult>;
}
```

## 15.2 Request

```json
{
  "job_id": "JOB-...",
  "workspace_id": "WS-...",
  "checkpoint_id": "CP-...",
  "actor": "CLI",
  "reason": "M1 rollback acceptance test"
}
```

## 15.3 前提条件

- 有効Checkpoint
- Checkpointが同一Job・Workspaceに属する
- CommitがRepositoryに存在
- Workspace Lock取得
- 実行中Commandなし
- Merge／Rebase／Cherry-pick中でない
- JobがTerminalでない
- Target Branchが一致

## 15.4 Rollback手順

```text
Rollback Event開始
→ 現在のGit Status保存
→ Diff Patch保存
→ 未追跡ファイル一覧保存
→ 現在Commit保存
→ git reset --hard <target>
→ 保護パスを除外して未追跡ファイル除去
→ Test DB破棄
→ Target CommitのMigrationからDB再構築
→ Rollback Smoke Command
→ Git Working Tree Clean確認
→ HEAD = Target Commit確認
→ Workspace Record更新
→ Job.current_commit更新
→ Rollback成功Event
```

## 15.5 保護パス

M1の成果物Repository内に保護パスを置かないのが原則である。

ただし以下は除去対象外とする。

- `.git/**`
- `.orchestrator-test-db/**`
- Configで明示したRuntime Path

`orchestrator-output`、Command Log、ArtifactはRepository外に置く。

## 15.6 未追跡ファイル除去

`git clean -fd`を無条件実行しない。

事前にDry Run相当の一覧を取得し、各Pathが:

- Repository Root内
- 保護パス外
- Device／Symlinkでない

ことを検証してから削除する。

## 15.7 Rollback失敗

### Git Reset前に失敗

Workspaceを変更せず終了。

### Git Reset後、DB Reset前後で失敗

- Workspaceを`BROKEN`
- Jobを`HUMAN_INTERVENTION_REQUIRED`
- 成功扱いしない
- 失敗証拠を保存
- 自動で別Checkpointへ再Rollbackしない

### Smoke失敗

コードとDBがTargetへ戻っていてもRollback完了とはしない。

`ROLLBACK_VALIDATION_FAILED`として停止する。

---

# 16. Atomicityと整合性

Filesystem、Git、SQLite、Test DBを単一ACID Transactionにできないため、Saga方式で整合性を管理する。

## 16.1 Operation Record

長い操作の開始時にOperation Recordを保存する。

- `WORKSPACE_PREPARE`
- `COMMAND_RUN`
- `CHECKPOINT_CREATE`
- `ROLLBACK`

## 16.2 Operation状態

- `STARTED`
- `APPLYING`
- `VERIFYING`
- `COMPLETED`
- `FAILED`
- `COMPENSATION_REQUIRED`

## 16.3 Crash Recovery

Process再起動時に未完了Operationを検索する。

### Workspace Prepare

Temporary Directoryだけ存在する場合は削除可能。

Final Workspaceが存在しDB Recordがない場合は、自動採用せず`HUMAN_INTERVENTION_REQUIRED`。

### Command Run

Process不存在を確認し、`FAILED`または`CANCELLED`へ確定。

### Rollback

HEAD、DB Adapter State、Operation Stepを照合し、自動継続できない場合は`BROKEN`。

---

# 17. SQLiteデータモデル追加

## 17.1 workspaces

- id
- job_id UNIQUE
- status
- workspace_root
- repository_path
- template_id
- template_version
- template_sha256
- branch_name
- baseline_commit_sha
- current_commit_sha
- created_at
- updated_at

## 17.2 workspace_locks

- id
- job_id UNIQUE
- workspace_id
- owner_process_id
- owner_instance_id
- operation
- acquired_at
- heartbeat_at
- expires_at

## 17.3 command_runs

- id
- job_id
- workspace_id
- command_id
- executable_path
- args_json
- cwd
- status
- exit_code
- signal
- timed_out
- cancelled
- stdout_path
- stderr_path
- stdout_bytes
- stderr_bytes
- started_at
- ended_at
- duration_ms
- error_code

## 17.4 checkpoints

- id
- job_id
- workspace_id
- task_id
- commit_sha
- git_tree_sha
- branch_name
- type
- status
- database_schema_version
- smoke_command_ids_json
- created_at

## 17.5 operations

- id
- job_id
- workspace_id
- type
- status
- current_step
- request_json
- result_json
- started_at
- updated_at
- completed_at
- error_code

## 17.6 rollback_runs

- id
- job_id
- workspace_id
- checkpoint_id
- source_commit_sha
- target_commit_sha
- status
- removed_untracked_json
- evidence_path
- started_at
- completed_at
- error_code

## 17.7 Job追加更新

M0の`jobs`に存在する以下をM1処理から更新する。

- branch_name
- current_commit
- updated_at

---

# 18. Event Types

M1で追加する。

## Workspace

- `WORKSPACE_PREPARATION_STARTED`
- `TEMPLATE_VALIDATED`
- `TEMPLATE_EXPANDED`
- `WORKSPACE_CREATED`
- `WORKSPACE_VALIDATION_FAILED`
- `WORKSPACE_BROKEN`

## Lock

- `WORKSPACE_LOCK_ACQUIRED`
- `WORKSPACE_LOCK_HEARTBEAT`
- `WORKSPACE_LOCK_RELEASED`
- `WORKSPACE_LOCK_DENIED`
- `ORPHAN_LOCK_DETECTED`

## Git

- `GIT_REPOSITORY_INITIALIZED`
- `GIT_BRANCH_CREATED`
- `GIT_COMMIT_CREATED`
- `GIT_TAG_CREATED`
- `GIT_RESET_STARTED`
- `GIT_RESET_COMPLETED`

## Command

- `COMMAND_REQUESTED`
- `TOOL_CALL_ALLOWED`
- `TOOL_CALL_DENIED`
- `COMMAND_STARTED`
- `COMMAND_COMPLETED`
- `COMMAND_FAILED`
- `COMMAND_TIMED_OUT`
- `COMMAND_CANCELLED`

## Checkpoint

- `CHECKPOINT_CREATED`
- `CHECKPOINT_REJECTED`

## Rollback

- `ROLLBACK_STARTED`
- `ROLLBACK_EVIDENCE_SAVED`
- `UNTRACKED_FILES_REMOVED`
- `TEST_DATABASE_RESET`
- `ROLLBACK_SMOKE_STARTED`
- `ROLLBACK_COMPLETED`
- `ROLLBACK_VALIDATION_FAILED`

Event Metadataへ生のSecretや全stdoutを入れない。

---

# 19. CLI

## 19.1 Workspace

```bash
orchestrator workspace:prepare <job-id>
orchestrator workspace:get <job-id>
orchestrator workspace:validate <job-id>
```

## 19.2 Command

```bash
orchestrator command:run <job-id> <command-id>
orchestrator command:get <command-run-id>
```

生のShell Commandは受け付けない。

## 19.3 Checkpoint

```bash
orchestrator checkpoint:create <job-id> \
  --task-id M1-SMOKE-TASK \
  --type TASK_GREEN

orchestrator checkpoint:list <job-id>
orchestrator checkpoint:get <checkpoint-id>
```

## 19.4 Rollback

```bash
orchestrator rollback <job-id> <checkpoint-id> \
  --reason "M1 acceptance test"
```

## 19.5 M1 Demo

```bash
npm run m1:demo
```

実行内容:

1. Demo Job作成
2. Input Validation
3. Workspace Prepare
4. Baseline Verify
5. ファイル変更
6. Commit
7. Checkpoint
8. 追跡済みファイル破壊
9. 未追跡ファイル作成
10. Fake DB状態変更
11. Rollback
12. Verify
13. JSON Report出力

---

# 20. M1 Smoke Template

## 20.1 Template ID

```text
m1-smoke-template-v1
```

## 20.2 目的

Network、外部npm依存、DB製品に依存せず、Workspace・Git・Command・Checkpoint・Rollbackだけを検証する。

## 20.3 Repository

```text
/repository
  README.md
  package.json
  /src
    message.js
  /scripts
    verify.mjs
  /migrations
    001_initial.json
  .gitignore
```

## 20.4 package.json

外部Dependencyなし。

```json
{
  "name": "m1-smoke-project",
  "private": true,
  "type": "module",
  "scripts": {
    "verify": "node scripts/verify.mjs"
  }
}
```

## 20.5 Verify

以下を確認する。

- `src/message.js`のExportが期待値
- Migration File存在
- 禁止ファイルなし
- `.orchestrator-test-db`がGit追跡されない

---

# 21. M1受入シナリオ

## 21.1 Workspace Prepare

1. Build RequestからJob作成
2. `INPUT_VALIDATING`
3. Template存在確認
4. `WORKSPACE_PREPARING`
5. Template展開
6. Git初期化
7. Build Branch
8. Baseline Commit
9. Baseline Tag
10. Baseline Checkpoint
11. `PLANNING`

期待:

- Workspace Record
- Clean Working Tree
- Job.branch_name
- Job.current_commit
- Event一式

## 21.2 Command Allow

`npm_verify`を実行し成功。

期待:

- `SUCCEEDED`
- stdout／stderr File
- Exit Code 0
- Command Events

## 21.3 Command Deny

Policyにない`rm`や任意文字列を要求。

期待:

- Process生成なし
- `DENIED`
- `TOOL_CALL_DENIED`

## 21.4 Commit・Checkpoint

1. `src/message.js`を許可範囲内で変更
2. Verify
3. Commit
4. Checkpoint

期待:

- Commit SHA保存
- Clean Tree
- Checkpoint有効

M1では変更処理自体を固定Fixture Scriptで行い、AIは使用しない。

## 21.5 完全Rollback

Checkpoint後に:

- 追跡済みファイルを破壊
- 未追跡ファイルを複数作成
- Nested Directory作成
- Fake DB Schema／Dataを変更

Rollback後:

- HEAD = Checkpoint Commit
- 追跡済みファイル復元
- 未追跡ファイル除去
- 保護パス維持
- Fake DB再構築
- Verify成功
- Working Tree Clean

## 21.6 Rollback Smoke失敗

Target CommitのVerify Commandが意図的に失敗するFixtureを使用。

期待:

- `ROLLBACK_VALIDATION_FAILED`
- Workspace `BROKEN`
- Job `HUMAN_INTERVENTION_REQUIRED`
- 成功Checkpointとして更新しない

## 21.7 Lock競合

二つのProcessから同じWorkspace Lock取得。

期待:

- 片方のみ成功
- もう片方は`WORKSPACE_LOCK_DENIED`
- 同時Writer処理なし

## 21.8 Crash Recovery

Operation途中状態をFixtureで作成し再起動。

期待:

- 危険な自動続行をしない
- 一時Workspaceだけなら安全に掃除
- 矛盾があればHuman Intervention

---

# 22. テスト構成

## 22.1 Unit

- Path Normalization
- Safe Job ID
- Template Manifest Validation
- Template Hash
- Command Policy Validation
- Command Argument Construction
- Protected Path判定
- Lock期限判定
- Git Status Parser

## 22.2 Integration

- SQLite Migration
- Workspace Atomic作成
- Git Init
- Branch
- Commit
- Tag
- Command Run
- Timeout
- Checkpoint
- Rollback
- Fake DB Reset
- Process再起動後の再取得

## 22.3 E2E

CLIでM1 Demoを実行し、最終JSON Reportを検証する。

## 22.4 Regression

M0の9テストを維持する。

M1追加後にM0 CLI互換性を壊さない。

---

# 23. エラーコード

## Workspace

- `WORKSPACE_NOT_FOUND`
- `WORKSPACE_ALREADY_EXISTS`
- `WORKSPACE_BROKEN`
- `WORKSPACE_PATH_ESCAPE`
- `WORKSPACE_LOCKED`
- `WORKSPACE_PREPARATION_FAILED`

## Template

- `TEMPLATE_NOT_FOUND`
- `TEMPLATE_MANIFEST_INVALID`
- `TEMPLATE_HASH_MISMATCH`
- `TEMPLATE_FORBIDDEN_FILE`
- `TEMPLATE_SYMLINK_FORBIDDEN`

## Git

- `GIT_NOT_AVAILABLE`
- `GIT_INIT_FAILED`
- `GIT_WRONG_BRANCH`
- `GIT_DIRTY`
- `GIT_COMMIT_FAILED`
- `GIT_COMMIT_NOT_FOUND`
- `GIT_CLEAN_FAILED`

## Command

- `COMMAND_NOT_ALLOWED`
- `COMMAND_EXECUTABLE_NOT_FOUND`
- `COMMAND_FAILED`
- `COMMAND_TIMEOUT`
- `COMMAND_CANCELLED`
- `COMMAND_LOG_LIMIT`

## Checkpoint

- `CHECKPOINT_NOT_FOUND`
- `CHECKPOINT_INVALID`
- `CHECKPOINT_DIRTY_WORKTREE`
- `CHECKPOINT_SMOKE_FAILED`

## Rollback

- `ROLLBACK_PRECONDITION_FAILED`
- `ROLLBACK_GIT_FAILED`
- `ROLLBACK_DB_RESET_FAILED`
- `ROLLBACK_VALIDATION_FAILED`
- `ROLLBACK_COMPENSATION_REQUIRED`

---

# 24. Config追加

```json
{
  "workspace": {
    "root_dir": "workspaces",
    "temporary_dir": "tmp",
    "retention_days": 14
  },
  "commands": {
    "log_dir": "command-logs",
    "default_timeout_seconds": 120,
    "termination_grace_seconds": 5,
    "max_log_bytes": 10485760
  },
  "locks": {
    "ttl_seconds": 60,
    "heartbeat_seconds": 10
  },
  "git": {
    "user_name": "Orchestrator Bot",
    "user_email": "orchestrator@local.invalid"
  }
}
```

Config値はコードへ直書きしない。

---

# 25. 推奨実装構造

```text
/src
  /workspace
    workspace-manager.ts
    template-registry.ts
    template-validator.ts
    path-safety.ts
    workspace-lock.ts
  /git
    repository-manager.ts
    git-command-adapter.ts
    git-status-parser.ts
  /commands
    command-policy.ts
    command-runner.ts
    process-controller.ts
    log-writer.ts
  /checkpoints
    checkpoint-service.ts
  /rollback
    rollback-service.ts
    rollback-evidence.ts
  /database-adapters
    test-database-adapter.ts
    filesystem-test-db.ts
  /operations
    operation-service.ts
    crash-recovery.ts
  /storage
    orchestrator-store.ts
```

`child_process`呼出しを複数モジュールへ分散させず、Command RunnerまたはGit Command Adapterへ集約する。

---

# 26. M1実装順

## M1-1 Database Migration

- Tables追加
- Store Methods
- Regression

完了条件:

- M0 DBからMigration可能

## M1-2 Template Registry

- Manifest
- Hash
- Forbidden File
- Path安全性

完了条件:

- Valid／Invalid Template Test成功

## M1-3 Workspace Manager

- Atomic展開
- Record
- Lock
- 再検証

完了条件:

- M1-AT-001〜005、019、021

## M1-4 Git Manager

- Init
- Branch
- Baseline Commit
- Tag
- Status

完了条件:

- M1-AT-006、007

## M1-5 Command Runner

- Policy
- Spawn
- Timeout
- Logs
- Deny

完了条件:

- M1-AT-008〜011

## M1-6 Checkpoint

- Commit検証
- Checkpoint Record
- Baseline／Task Green

完了条件:

- M1-AT-012、013

## M1-7 Rollback

- Evidence
- Reset
- Safe Clean
- Fake DB
- Smoke
- Broken Handling

完了条件:

- M1-AT-014〜018

## M1-8 CLI・Demo・Report

- CLI追加
- E2E
- Completion Report
- Manifest

完了条件:

- M1-AT-020〜022
- `npm run m1:verify`成功

---

# 27. 完了成果物

```text
autonomous-development-orchestrator-m1-v0.1.0.zip
autonomous-development-orchestrator-m1-v0.1.0.zip.sha256
```

ZIPへ含める。

- Source
- Compiled CLI
- Tests
- M0／M1 Docs
- Template
- Schema
- Config
- M1 Acceptance Results
- M1 Verification Log
- M1 Completion Report
- File Manifest
- Checksums

含めない。

- Runtime SQLite
- Job Workspace実体
- Command Log実体
- `.git`
- Temporary File

---

# 28. M1完了判定

M1は以下をすべて満たした時点で完了する。

1. M1-AT-001〜022が成功
2. M0の全テストが成功
3. M1 Smoke TemplateからWorkspaceを生成
4. Build Branch、Baseline Commit、Tagを生成
5. 許可Commandを実行
6. 許可外CommandをProcess生成前に拒否
7. Task相当CommitとCheckpointを作成
8. 追跡済みファイルをCheckpointへ復元
9. 未追跡ファイルとDirectoryを安全に除去
10. 保護パスを維持
11. Test Database Adapterを再構築
12. Rollback後Verify成功
13. Rollback Smoke失敗を成功扱いしない
14. 同一WorkspaceへのWriter Lock競合を防止
15. Process再起動後にWorkspaceとCheckpointを再取得
16. 全操作がSQLite Event Logへ保存
17. 人間による成果物コードの直接修正なし
18. M1 ZIPとSHA-256を生成

---

# 29. M2への引継ぎ

M2はM1の以下を利用する。

- `WorkspaceManager`
- `WorkspaceLock`
- `RepositoryManager`
- `CommandRunner`
- `CheckpointService`
- `RollbackService`
- `OperationService`
- Workspace／Command／Checkpoint Event
- Build Branch
- Baseline Checkpoint

M2のPlanning AgentはWorkspaceを直接作成せず、M1 APIを利用する。

M2以降のAgentは生Shellを実行せず、Command Policyで定義されたCommand IDを要求する。

---

# 30. 最終定義

M1は、Jobごとに隔離された再現可能なWorkspaceをTemplateから作成し、単一Writer Lockの下でGit Repository、Build Branch、Baseline Commit、Checkpointを管理する。

Commandは構造化Policyに登録されたものだけを、Shellを介さず実行し、結果と証拠を永続化する。

Rollbackは`git reset`だけで終わらず、未追跡ファイルの安全な除去、テスト用DBのゼロ再構築、Smoke Command、Working Tree検証までを一つの操作として扱う。

M1の完成により、M2以降のAIエージェントが失敗しても、成功地点へ安全に戻せる開発基盤が成立する。
