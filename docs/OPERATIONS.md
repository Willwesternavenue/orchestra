# M0 Operations

## 初期化

`init`実行時、保存ディレクトリを作成し、未適用のDB migrationを適用します。

```bash
npm run cli -- init
```

## Job作成

```bash
npm run cli -- job:create --request examples/empty-build-request.json
```

入力不備はDBへJobを作成する前に拒否します。

## 状態遷移

```bash
npm run cli -- job:transition JOB-... INPUT_VALIDATING
```

許可されていない遷移は拒否され、JobとEventは変更されません。

## 停止と再開

```bash
npm run cli -- job:pause JOB-...
npm run cli -- job:resume JOB-...
```

外部障害など納期時計を止める場合:

```bash
npm run cli -- job:clock-stop JOB-... --reason "provider outage"
```

## 監査

```bash
npm run cli -- job:events JOB-...
```

イベントにはActor、時刻、遷移前後、理由が保存されます。
