# ADR-002: Task 状態 COMMITTED の正式追加

- 日付: 2026-07-20
- ステータス: 承認済み
- 関連: `docs/AUTONOMOUS_ORCHESTRATOR_SPEC_v0.2.md` §8、`src/domain/task.ts`

## 背景

上位仕様 v0.2 §8 の Task 状態機械は
`PENDING / BLOCKED / READY / RUNNING / VERIFYING / PASSED / FAILED / FLAKY / REPAIRING / SKIPPED / ESCALATED`
を定義しており、`COMMITTED` を含まない。M1 実装は ADR なしで `COMMITTED` を追加していた
(手続き上の誤り)。レビューでは「`PASSED` を終端とし `checkpoint_id` の有無で commit 済みを表す」
統一案も提示された。

## 決定

**`COMMITTED` を Task 状態として正式に追加する**(`PASSED → COMMITTED`)。

## 理由

1. **PASSED と COMMITTED の間には実在の失敗モードがある**: completion command が成功(PASSED)しても、
   commit は書込み範囲違反・diff 不在・rename 検査で拒否されうる(`CheckpointService.commitTask` の検査)。
   この2状態を区別しないと「テストは通ったが commit されていない」タスクを表現できない
2. **依存ゲートが COMMITTED を根拠とする**: `nextRunnable` は依存タスクが COMMITTED
   (= コードがリポジトリ履歴に存在する)であることを実行可能条件とする。
   PASSED ではワークスペースに変更が commit されている保証がない
3. **ROLLBACK_AND_RESUME の reopen が COMMITTED を対象とする**: rollback 対象 checkpoint より
   新しい checkpoint を持つタスクの再開判定は「commit 済みか」で行う
4. `PASSED + checkpoint_id ≠ null` の合成判定は同じ情報をより壊れやすい形で持つだけで、
   状態機械としての可読性・遷移検証の単純さを損なう

## 遷移(確定)

```
PENDING → BLOCKED | READY
BLOCKED → READY
READY → RUNNING
RUNNING → VERIFYING | FAILED
VERIFYING → PASSED | FAILED
PASSED → COMMITTED
FAILED → READY | ESCALATED
COMMITTED → (終端。ただし operator 特権の reopen で PENDING へ戻せる — 状態機械外の管理操作)
ESCALATED → READY(resolution 経由)
```

`FLAKY / REPAIRING / SKIPPED` は M4 で導入する(v0.2 §8 のとおり)。

## 影響

- 上位仕様 v0.2 §8 への差分としてこの ADR が正本
- 実装変更なし(現状維持の文書化)
