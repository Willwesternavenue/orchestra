# Changelog

## 0.2.0 — M1.5 Hardening

M1 詳細仕様 v0.1(`docs/AUTONOMOUS_ORCHESTRATOR_M1_SPEC_v0.1.md`)が正本と定める挙動へ実装を収束させた。migration v3(`workspaces` / `workspace_locks` / `command_runs` / `operations` / `rollback_runs`)を追加。

- Workspace: `path-safety.ts`(root脱出・symlink/device拒否の集約)、`template-registry.ts` / `template-validator.ts`(manifest検証・決定論hash)、`workspace-lock.ts`(SQLite transaction内Lock取得・Heartbeat・Orphan回収)、`workspace-manager.ts`をLock付きAtomic展開(tmp展開→検証→rename、失敗時は未完成Workspaceに触れない)へ書き換え
- Command: `command-policy.ts`(`command_id`のみ受理・snapshot保存)、`command-runner.ts`を非同期`spawn`(`shell:false`・detached process group・env allowlist・timeoutはSIGTERM→grace→SIGKILL)へ書き換え、`log-writer.ts`でstdout/stderrをstreaming書込み。`network: false`のcommandのみ実行対象
- Checkpoint: 作成条件を拡張(Lock保持・clean tree・untracked無し・branch一致・smoke成功・DB adapter対応・重複無し)。`TEMPLATE_BASELINE` checkpointをprepare直後に自動作成
- Test Database: `test-database-adapter.ts`インターフェース + `filesystem-test-db.ts`実装(`.orchestrator-test-db/`をmigrationsから決定論的に再構築)
- Rollback: `rollback-service.ts`を証拠保存→reset→検証済み安全clean→DB adapter destroy→migrations再構築→Smoke Command→clean/HEAD検証の一連操作へ書き換え。全実行を`rollback_runs`へ記録
- Operations / Crash Recovery: `operation-service.ts`(Operation Record開始〜完了追跡)、`crash-recovery.ts`(起動時 + `recover`コマンドでの未完了Operation判定・復旧)
- Runner・HITL規則: RESUME理由ゲート(`PROCESS_RESTART` / `TRANSIENT_ENV_FAILURE` / `OPERATOR_FIXED_EXTERNAL`。`REPEATED_FAILURE`由来は理由なしRESUME拒否)、ROLLBACK_AND_RESUMEの`additional_attempts`予算(attempt上限を「現attempt_count + additional_attempts」で再計算)、Task Graphデッドロック検出と`TASK_GRAPH_BLOCKED`昇格
- Job フロー: `workspace:create`を廃止し`job:validate → workspace:prepare → fixture-plan:apply → job:run`へ統一
- 管理画面・内部API: Token(`X-Orch-Token`)・許可Host・Content-Type検査を追加
- デモ分離: `m1:demo`を廃止し`m1:demo:happy`(全Task成功→意図的破壊→rollback→クリーン確認、§19.5 13手順)と`m1:demo:exception`(自動rollback×2→エスカレーション→CANCEL解決)へ分離。`m1:verify`はテスト全件 + 両デモ
- パッケージング: `scripts/package-m1.sh`でZIP + SHA-256を生成(`npm run m1:package`)
- ドキュメント: `docs/M1_5_ACCEPTANCE.md`(M1-AT-001〜022 + H1〜H6対応表)、`docs/M1_5_COMPLETION_REPORT.md`を新規作成。README/OPERATIONS/ARCHITECTUREをM1.5構成へ更新。README外部npm依存の記述を「runtime依存なし、ビルドにはdev依存の`@types/node`が必要」へ訂正
- M1.5受入テスト(`tests/m1_5.test.ts`)を追加。M0/M1既存テストは全件継続green

## 0.1.0 — M1 Workspace・Git(PR #1)

- 隔離 Workspace・Template 展開・build branch・SEED checkpoint
- Command Runner(allowlist・timeout)・範囲検証付き commit・証拠保存付き rollback
- 自律 Runner(自動復旧・エスカレーション・resolution)・Task/Checkpoint/Intervention 永続化
- 内部 HTTP API・管理画面・全自動デモ(m1:demo)

## 0.0.1 — M0 Skeleton

- TypeScript skeleton
- Config loader
- SQLite migration and repositories
- Build Request validation
- Job state machine
- Event log
- CLI
- M0 tests and demo
