# Known Limitations — M0

1. Node.js組込み`node:sqlite`を使用しているため、Node 22ではExperimental Warningが表示されます。
2. M0は単一プロセス・単一DBです。複数Workerの競合制御は未実装です。
3. CLIは内部利用前提です。認証・HTTP API・顧客向けUIはありません。
4. Build Requestの完全なJSON Schema validationはM1以降の候補です。M0は必須条件を手続き型で検証します。
5. Job状態機械は実装済みですが、Workspace・Task・Agent・Gateの実処理はまだ接続されていません。
