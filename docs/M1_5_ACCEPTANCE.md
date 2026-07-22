# M1.5 Acceptance

M1詳細仕様 v0.1(`docs/AUTONOMOUS_ORCHESTRATOR_M1_SPEC_v0.1.md`)§3 の受入テスト M1-AT-001〜022、および M1.5設計書(`docs/superpowers/specs/2026-07-20-m1.5-hardening-design.md`)§10 の追加要件 H1〜H6 の対応表です。テスト名は`npm test`(`tests/m0.test.ts` / `tests/m1.test.ts` / `tests/m1_5.test.ts`)に含まれ、`m1:verify`実行時に常に走ります。

| AT | 内容 | 担当タスク | テスト |
|---|---|---|---|
| M1-AT-001 | Job専用Workspace作成 | T5 | `tests/m1_5.test.ts`: `M1-AT-001/006/007: prepare creates atomic workspace, baseline commit/tag/checkpoint, ends at PLANNING` |
| M1-AT-002 | Root脱出しない | T2 | `tests/m1_5.test.ts`: `M1.5 path safety: safe job id, relative paths, root escape, entry types (M1-AT-002)` |
| M1-AT-003 | 不在Template拒否 | T3 | `tests/m1_5.test.ts`: `M1.5 template: load + validate accepts valid package, rejects missing/invalid (M1-AT-003/004/005)` |
| M1-AT-004 | Manifest不正拒否(hash mismatch→atomic abort) | T3, T5 | `tests/m1_5.test.ts`: 上記template testに加え `M1-AT-004: invalid template hash aborts atomically (no final workspace, job HIR)` |
| M1-AT-005 | 禁止ファイル拒否 | T3 | `tests/m1_5.test.ts`: `M1.5 template: load + validate accepts valid package, rejects missing/invalid (M1-AT-003/004/005)` |
| M1-AT-006 | Git init + Build Branch | T5 | `tests/m1_5.test.ts`: `M1-AT-001/006/007: prepare creates atomic workspace, baseline commit/tag/checkpoint, ends at PLANNING` |
| M1-AT-007 | Baseline Commit + Tag | T5 | `tests/m1_5.test.ts`: 同上 |
| M1-AT-008 | 許可Command実行 | T7 | `tests/m1_5.test.ts`: `M1-AT-008/009/011: command runner runs allowed id, denies unknown/network, persists runs+logs` |
| M1-AT-009 | 許可外Commandを実行前拒否(プロセス生成なし) | T7 | `tests/m1_5.test.ts`: 上記 + `M1.5 command runner never throws: non-allowlisted executable returns DENIED` |
| M1-AT-010 | Timeoutで子プロセス停止 | T6, T7 | `tests/m1_5.test.ts`: `M1.5 process controller: success, timeout kill, cancel (M1-AT-010 相当)` + `M1-AT-010: command timeout terminates the process group` |
| M1-AT-011 | stdout/stderr/exit/時間保存 | T7 | `tests/m1_5.test.ts`: `M1-AT-008/009/011: command runner runs allowed id, denies unknown/network, persists runs+logs` |
| M1-AT-012 | 成功Commitから Checkpoint作成 | T9 | `tests/m1.test.ts`: `M1-AT-002/003/007: task commit creates checkpoint; empty diff rejected; rollback restores state`(既存M1テスト、commitTask→create経路) |
| M1-AT-013 | 未コミット変更でCheckpoint拒否 | T9 | `tests/m1_5.test.ts`: `M1-AT-013(詳細仕様): dirty worktree / duplicate commit / smoke failure reject checkpoint creation`(`CHECKPOINT_DIRTY_WORKTREE`) |
| M1-AT-014 | Rollbackで追跡ファイル復元 | T10 | `tests/m1_5.test.ts`: `M1-AT-014〜017: full rollback restores tracked files, removes untracked, rebuilds fake DB, keeps protected paths` |
| M1-AT-015 | Rollbackで未追跡除去 | T10 | `tests/m1_5.test.ts`: 同上 |
| M1-AT-016 | 保護パス非削除(`.git` / `.orchestrator-test-db`) | T10 | `tests/m1_5.test.ts`: 同上 |
| M1-AT-017 | DB Reset Adapter呼出し(`TEST_DATABASE_RESET`) | T8, T10 | `tests/m1_5.test.ts`: `M1.5 filesystem-test-db: provision, mutate, reset restores deterministic state (M1-AT-017 前段)` + `M1-AT-014〜017: full rollback restores tracked files, removes untracked, rebuilds fake DB, keeps protected paths` |
| M1-AT-018 | Rollback Smoke失敗を成功扱いしない | T10 | `tests/m1_5.test.ts`: `M1-AT-018: rollback smoke failure is not treated as success (workspace BROKEN, job HIR)`(`ROLLBACK_VALIDATION_FAILED` + `BROKEN`) |
| M1-AT-019 | Writer Lock二重取得不可 | T4 | `tests/m1_5.test.ts`: `M1.5 lock: acquire/deny/release, orphan recovery (M1-AT-019 in-process part)` + `M1-AT-019: two real processes cannot hold the same workspace lock`(実2プロセス) |
| M1-AT-020 | 全操作のEvent記録 | T5, T7, T9, T10 | `tests/m1_5.test.ts`の各Event assertion群(prepare/command/checkpoint/rollbackの各testでイベント種別を確認)+ `m1:demo:happy`/`m1:demo:exception`の`event_types`出力 |
| M1-AT-021 | 再起動後の再取得 | T11 | `tests/m1_5.test.ts`: `M1-AT-021/§16.3: crash recovery settles open operations safely` + `tests/m1.test.ts`: `M1-AT-013: tasks, checkpoints, and interventions survive database reopen`(persistence) |
| M1-AT-022 | M0全テスト回帰 | 全タスク | `tests/m0.test.ts`(9件)が`npm test`に常時包含される |
| H1 | RESUME理由ゲート | T12 | `tests/m1_5.test.ts`: `H1/H2: RESUME is reason-gated and REPEATED_FAILURE requires ROLLBACK_AND_RESUME with additional attempts` |
| H2 | additionalAttempts予算 | T12 | `tests/m1_5.test.ts`: 同上 + `M1.5 API: ROLLBACK_AND_RESUME via HTTP forwards reason+additionalAttempts; RESUME without reason is 4xx` |
| H3 | TASK_GRAPH_BLOCKED昇格 | T12 | `tests/m1_5.test.ts`: `M1.5 task graph: self/unknown/cycle detection` + `H3: runner escalates TASK_GRAPH_BLOCKED instead of silent exit` |
| H4 | API Token / Host / Content-Type | T13 | `tests/m1_5.test.ts`: `H4: API requires token for reads and mutations and validates Host/Origin/Content-Type` |
| H5 | Happy / Exceptionデモ分離 | T14 | E2E: `npm run m1:demo:happy`(Job `TASK_COMMITTED`・Workspace `READY`・`worktree_clean: true`・`rollback_run.status: COMPLETED`)、`npm run m1:demo:exception`(Job `CANCELLED`・`rollback_runs: [COMPLETED, COMPLETED]`・intervention `REPEATED_FAILURE`→`CANCEL`)。両方とも自動テストではなく`m1:verify`が実行するE2Eデモ |
| H6 | env Allowlist | T7 | `tests/m1_5.test.ts`: `H6: child commands receive allowlist env only (host env not inherited)` |

## 実行

```bash
npm run m1:verify
```

`npm test`(M0 9件 + M1/M1.5全件)に続けて`m1:demo:happy`と`m1:demo:exception`を実行し、全AT・H1〜H6を一括で確認します。個別のテスト数・PASS/FAIL件数は`docs/M1_5_COMPLETION_REPORT.md`を参照してください。
