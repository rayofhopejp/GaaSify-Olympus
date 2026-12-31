> iOS/Macを必須とする部分は[ADR-0003](0003-discord-mail-bot.md)で置き換え済み。

# ADR-0001: 個人用MVPの監視境界と段階的導入

- 日付: 2026-12-27
- 状態: 提案。利用者回答の前提は確定、全体計画と費用は未承認。

## 背景

GaaSifyはアプリ利用・購入の監視と通知、条件に応じた0〜100のアクションを行う。
手元にMacがない環境でiPhoneへの導入を検討した。
本人が監視解除やアンインストールをできるiOS上で完全な不正防止は成立しない。
利用者は起動検知にShortcutsを併用する制約を了承し、最初のアクションにiPhone通知・振動を希望している。

## 決定案

1. ネイティブ版はSwiftUI＋FamilyControls個人認可＋DeviceActivityMonitor。起動検知はユーザー設定のShortcuts/App Intent。
2. Macなしで進められるローカルMockを先行し、必要なら承認後にShortcuts＋AWS版で接続を検証する。
   この先行版をScreen Time対応の完成MVPと呼ばない。
3. TypeScript/CDK、Lambda、DynamoDB、SQS、Schedulerを採用し、通知/ルール/検知/アクションをPortで分離する。
4. Gmailはreadonly scope、所有者専用Personal modeを第一候補、5分ポーリング。Pub/Subは後回し。
5. まず決定論的ルールとmanual action。AIは構造化した提案のみで、別承認後に導入する。
6. severityは0〜100の論理値。iPhone通知・active時の短い振動まで。OSの背景振動を任意強度で制御すると約束しない。
7. 通信途絶は原因不明のstaleとして通知し、新しい端末応答で復帰を認定する。
8. 設定/監査/outboxを原子的に保存する一方、オフラインの利用者停止は即時に許可する。
9. 署名と認可を別々に検証し、actionは期限・同意・nonce・単回消費を必須とする。
10. 課金・外部接続は事前承認。今回の成果物はドキュメントのみ。

## 検討した代替

| 代替 | 初期採用しない理由 |
|---|---|
| PWAのみ | Screen Time利用時間監視を提供できない |
| 常駐iOSタイマー/silent pushだけ | 定刻実行・必ずの起動の保証がない |
| MDM/監督対象化 | 個人用MVPには管理負担が大きく、単純に本人解除の問題を解消しない |
| EC2/RDS/Discord Gateway | 常駐コスト・運用を増やし、HTTP Interactionsで代替できる |
| Gmail watch＋Pub/Sub | 低遅延に有利だがGCPリソース/認証/更新運用が増える |
| LLMで全メールを判定 | 不要な課金・漏えい範囲・非決定性が増える |
| Xcode CloudだけでMac不要とする | 初期Xcode設定と署名・導入の経路が必要 |

## 結果・残る課題

小さいランニングコストで主要処理を検証でき、通知先/機器の追加はadapterで分離できる。
監視解除・削除の完全防止、再起動自動起動、完全なheartbeat、必ずの通知配送は保証しない。
SwiftUI実機PoCはMac経路とDeveloper Program/capability確認が前提。
承認後のPoC結果が成立しなければ本ADRを改訂してから実装範囲を確定する。

当時の調査資料はGit履歴に保存。現行の構成は[アーキテクチャ](../architecture.md)を参照。
