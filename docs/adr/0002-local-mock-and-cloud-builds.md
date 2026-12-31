> iOS/Macを必須とする部分は[ADR-0003](0003-discord-mail-bot.md)で置き換え済み。

# ADR-0002: 揮発性Mockによる検証とEC2 Macのビルド枠

- 日付: 2026-12-27
- 状態: ローカルMock実装は承認済み・実装。EC2 Macと配布経路は調査提案のみ。

## 背景

利用者からローカルMock実装と、ビルド時だけEC2 Macを利用する費用調査の承認を受けた。
手元PCはWindows。実メール、Discord、AWSへの接続はまだ承認されていない。

## 決定

- TypeScriptのnpm workspaces、AJV Draft 2020-12、Nodeのtest runner、tsxを使用。
- JSON Schemaをv1契約の正本とし、TypeScript型と共有fixtureを検証する。
- Node/OpenSSLの標準署名検証機能を使い、署名方式を独自実装しない。
- domainは通知先を知らず、Port経由のMockから縦断する。AIは実行機能を持たないshadow評価だけ。
- 設定・イベント・監査・outboxの原子性をコピーしたstateの一括commitで検証。
- in-memoryはdurable storageの代替とはせず、本番adapterと障害テストは次のゲート。
- テスト/デモは`node --import tsx`で実行し、tsx CLIのIPC/socketに依存しない。
- EC2 Macは最低24時間のホスト枠ごとに予算化する。
- 公式公開JSONの単価スナップショットと、外部通信しないcalculatorを保存。
- Windowsからの導入は内部TestFlightを第一候補にし、配布entitlement承認と90日期限を明記。
- 有料ホスト割当とAWS/Apple接続は別承認。今回は自動化・リソース作成なし。

## 結果

クラウド環境なしで、重複/停止/再送/署名/通知情報の制限を再現できる。
実Amazonテンプレート、Gmail権限、CDK/IAM、実iOS通知・振動、Screen Timeは未検証。
当時の試算とMock仕様はGit履歴に保存。現行の検証手順は[README](../../README.md)を参照。
