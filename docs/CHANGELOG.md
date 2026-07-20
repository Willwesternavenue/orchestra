# Changelog

## Unreleased — M1.5 Hardening(設計)

- M1 詳細仕様 v0.1 を `docs/AUTONOMOUS_ORCHESTRATOR_M1_SPEC_v0.1.md` として正式収載(ADR-001)
- Task 状態 `COMMITTED` を正式追加(ADR-002)
- M1.5 収束設計書を追加(Workspace Lock / Atomic 展開 / command_id Policy / 非同期 Command Runner / filesystem-test-db / 完全 Rollback / Operations・Crash Recovery / RESUME 規則 / demo 分離 / 管理画面ハード化)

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
