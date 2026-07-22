# ADR-001: M1 詳細仕様 v0.1 の正式採用と実装収束(M1.5)

- 日付: 2026-07-20
- ステータス: 承認済み
- 関連: `docs/AUTONOMOUS_ORCHESTRATOR_M1_SPEC_v0.1.md`(本 ADR で収載)、`docs/AUTONOMOUS_ORCHESTRATOR_SPEC_v0.2.md` §28・§32

## 背景

M1 実装(PR #1、main へマージ済み)は、リポジトリ内の上位仕様 v0.2 §28 の要約(Template展開・Branch作成・Command Runner・Checkpoint・Rollback)と、リポジトリ内で作成した軽量設計書
`docs/superpowers/specs/2026-07-18-m1-workspace-git-design.md` を正本として構築された。

一方、チャット上で別途作成されていた詳細仕様
`autonomous_development_orchestrator_m1_spec_v0.1.md` には、Workspace Lock・Heartbeat・
構造化 Command Policy(command_id)・filesystem-test-db・Atomic Workspace 生成・
Operation Record / Crash Recovery・DB を含む完全 Rollback が定義されていたが、
リポジトリに未収載であり、実装時に参照されなかった。結果として二つの M1 仕様が並立した。

## 決定

1. 詳細仕様を `docs/AUTONOMOUS_ORCHESTRATOR_M1_SPEC_v0.1.md` としてリポジトリへ正式収載し、
   **Workspace・Git・Command・Checkpoint・Rollback サブシステムの到達目標仕様(正本)とする**
2. 既存 M1 実装は破棄せず、**マイルストーン M1.5(Hardening)で詳細仕様へ収束させる**。
   収束設計は `docs/superpowers/specs/2026-07-20-m1.5-hardening-design.md`
3. 軽量設計書(2026-07-18)は歴史的文書として保持する。以後の実装判断で詳細仕様と矛盾する場合、
   詳細仕様が優先する

## 詳細仕様からの意図的逸脱(収束後も残るもの)

| # | 逸脱 | 理由 |
|---|---|---|
| D1 | checkpoints は複合主キー `(job_id, checkpoint_id)` + Job 内連番 `CP-NNNN`(詳細仕様 §13.3/§17.4 は単独 `id`) | Job 内で読みやすい連番を維持しつつ衝突を防ぐ。実装・テスト済みで、単独 ID 化に利得がない |
| D2 | M1 スモークテンプレートは `m1-fixture-sample` を詳細仕様 §7.1 のパッケージ形式(manifest + command-policy + repository/)へ再構成して用いる(§20 の `m1-smoke-template-v1` という名前は使わない) | 同一目的のテンプレート二重管理を避ける。§20 が要求する検証内容は再構成後のテンプレートで満たす |
| D3 | イベント名は M1 実装で確立した `TOOL_CALL_ALLOWED/DENIED`・`WORKSPACE_CREATED` 等を維持し、詳細仕様 §18 の新規イベントを追加する(完全な改名はしない) | 監査ログの連続性。詳細仕様 §18 も TOOL_CALL_* を含んでおり実質競合しない |
| D4 | Task 状態 `COMMITTED` を維持(ADR-002) | 詳細仕様は Task 状態を定義していない(Task Graph は M2 スコープ)ため競合しない |

## 詳細仕様のスコープ外だが実装済み・維持するもの(先行実装)

- Task CRUD・fixture 適用・依存順の自律 Runner・Attempt 管理・エスカレーション・resolution
  (詳細仕様 §1.2 は Task Graph / Task 別 glob 判定を M2 スコープとするが、禁止はしていない)
- HTTP API と管理画面(M1.5 でセキュリティハード化の上で維持)

これらは reviewer 区分でいう M1B / M1C に相当し、M1.5 の収束対象と独立に動作する。

## 影響

- 上位仕様 v0.2 §25 のデータモデルに `workspaces` / `workspace_locks` / `command_runs` /
  `operations` / `rollback_runs` が追加される(詳細仕様 §17)
- M2 設計書(2026-07-20)は改訂が必要: plan スキーマの `completion_commands` を `command_ids` へ、
  Validator V7 を「command_id がテンプレート Command Policy に存在し `network: false` であること」へ変更
  (詳細仕様 §29 と整合)
- migration 番号: M1.5 が v3 を使用し、M2 の `agent_runs` は v4 へ繰り下げ

## 再評価

M3 設計時(実 DB Adapter・Network 制御の導入判断と同時)。
