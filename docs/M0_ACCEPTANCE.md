# M0 Acceptance

## 完了条件

> 空Jobを作成し状態遷移できる

## 検証内容

- Valid Build RequestからJob IDを発行
- Invalid Build Requestを永続化前に拒否
- JobとEventをSQLiteへ保存
- 正常な状態遷移を許可
- 不正遷移を拒否
- Pause / Clock Stopから元状態へResume
- Cancel後の変更を拒否
- DB再オープン後もJobとEventを取得

## 実行

```bash
npm run m0:verify
```
