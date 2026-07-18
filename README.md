# Autonomous Development Orchestrator — M0 Skeleton

`自律開発オーケストレーター仕様書 v0.2` の Phase 0A / M0 実装です。

M0の完了条件は、空のBuild Jobを作成し、SQLiteへ永続化された状態遷移とイベントログをCLIから確認できることです。

## 実装済み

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

## 必要環境

- Node.js 22.5以上
- TypeScript 5.8以上 (`tsc`)

外部npm依存はありません。M0ではNode.js組込みの`node:sqlite`を利用しています。

## 確認

```bash
npm test
npm run m0:demo
```

まとめて実行:

```bash
npm run m0:verify
```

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
```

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

## M0の範囲外

Workspace、Git checkpoint、Provider Adapter、Planning、Builder、Test Runner、Repair、Gate、PackagingはM1以降で実装します。
