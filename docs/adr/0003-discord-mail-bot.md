> 過去の設計記録です。メール受信の現行方式は[ADR-0005](0005-ses.md)を参照してください。

> 追記: 同日、利用者からAWSデプロイを明示承認され実施済み。[デプロイ記録](../deployment.md)。その後、Secret登録とAIの有効化も完了した。

# ADR-0003: Discordで操作するGmail AI監視Botへ切り替える

- 日付: 2026-12-27
- 決定当時の状態: 採用・コード実装。実サービス接続とデプロイは承認待ちだった。
- ADR-0001/0002のiOS・Macを必須とする部分を置き換える。

## 背景

利用者はiPhoneアプリの開発/導入負担を避け、Discordのメンションまたはコマンドで設定変更/確認を行いたい。
Gmailの全新着をAIで確認し、出前・商品購入・課金など本人が設定した条件に一致したとき通知する。
iPhoneは必要に応じShortcutsで連携する。AI予算は月$15程度まで許容する方針を確認した。

## 決定

1. ネイティブiPhoneをMVPから外す。Apple会費/Mac/Screen Timeの監視も現在の前提から外す。
2. HTTP Interactionsのスラッシュコマンドを採用。自由文メンションのためのGateway常駐を避ける。
3. 特定送信元のテンプレートだけを読む方式をやめ、全新着をメールごとに一度AIへ送って全有効条件を照合する。
4. 送信済み/下書き/迷惑メール/ゴミ箱と監視開始前を除く。既読やアーカイブで除外しない。
5. AIへFrom/件名/本文を渡すことを方針に含め、添付は取得せず、原文/引用を保存・Discord転載しない。
6. structured outputを検証し、引用の実在・明示JPY額・設定rule IDを照合して許可factsだけ通知する。
7. モデルのtool権限なし。設定変更・認可・監査・予算・通知組立ては決定論的処理。
8. 月$15の保守的な予約上限と回数上限。unknownな失敗/retryも予約を消費する。
9. DynamoDBの個別record/CAS transaction、Gmail cursor、mail claim、通知outboxで疎結合・再試行を扱う。
10. Discordの操作キュー/Control Lambdaをメール処理キュー/Workerから分け、停止操作の遅延を抑える。
11. v1契約/Mockは回帰テストで維持し、新しいconfig/AI/shortcut/jobはv2として区別する。
12. ショートカットは送信専用tokenと狭いschemaで任意連携。削除検出/Screen Time/自動振動を保証しない。

## 結果

Windowsだけで開発・セットアップでき、AWS上は常駐server不要。メールが増えるほどAI費用と処理待ちが増える。
AI判定の誤りと意味的prompt injectionは残るため、現在は通知に限定し物理的な罰/決済へ接続しない。
保守的な予約により実請求より早く上限に達することがある。保留件数を表示し、完全な全件処理を過大に約束しない。
当時の検証状況は[デプロイ履歴](../deployment.md)を参照。

根拠: [Discord Interactions](https://docs.discord.com/developers/interactions/overview)、
[Gmail sync](https://developers.google.com/workspace/gmail/api/guides/sync)、
[OpenAI structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs)、
[OpenAI data controls](https://developers.openai.com/api/docs/guides/your-data)。
