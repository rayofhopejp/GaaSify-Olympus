# 構成と仕様の確認先

変更の影響範囲を調べるときは、入口から保存処理まで追います。実装と契約が仕様の正本です。設計判断は [ADR](adr/) に、過去の検証は[デプロイ記録](deployment.md)に残しています。

| 対象 | 確認先 |
| --- | --- |
| AWSの入口・権限・保持 | [Apollo](../infra/bot-stack.ts) · [Theia](../infra/theia-stack.ts) |
| Discord・SES・定期処理 | [ハンドラー](../services/bot/src/handlers.ts) · [Bot](../services/bot/src/core.ts) · [v2契約](../packages/contracts/schemas/v2/) |
| 申し開き・食事・試練 | [締切と裁定](../services/bot/src/defense.ts) · [日別集計](../services/bot/src/meals.ts) · [XPと公開範囲](../services/bot/src/quests.ts) |
| Theiaの権限・記録 | [認証とAPI](../services/theia/src/api.ts) · [履歴と訂正](../services/theia/src/history.ts) · [集計](../services/theia/src/model.ts) |
| [コンテナ登録簿](registry.md) | [記録と検索](../services/theia/src/registry.ts) · [画像と入力検証](../services/theia/src/registry-data.ts) · [生成](../services/theia/src/registry-captions.ts) · [Muse](../services/theia/src/registry-muse.ts) · [設計判断](adr/0029-registry.md) |
| 外部連携 | [Muse](../services/theia/src/muse.ts) · [公開項目](../services/theia/src/muse-records.ts) · [提案](../services/theia/src/muse-proposals.ts) · [日誌](../services/theia/src/chronicle.ts) |
| [X投稿ガード](x-guard.md) | [取得とOAuth](../services/bot/src/x-client.ts) · [判定](../services/bot/src/x-risk.ts) · [案件と承認](../services/bot/src/x-guard.ts) · [定期処理](../services/bot/src/x-worker.ts) · [設定](../services/theia/src/x-settings.ts) · [Muse](../services/theia/src/x-muse.ts) · [設計判断](adr/0030-x-guard.md) |
| Talos | [端末認証](../services/talos/src/api.ts) · [発話キュー](../services/talos/src/muse-speech.ts) · [音声合成](../services/speech/src/tts.ts) |

SESから暗号化S3に原文を保存し、SQSには受信IDと時刻を送ります。Discordの操作は別キューで処理します。DynamoDBの条件付き更新で記録と通知待ちを同時に確定し、外部への配信は後から行います。停止前の通知は世代番号で無効にします。

TheiaはCognitoの本人・家族アカウントを使い、セッションを端末ごとに管理します。Muse、日誌、Talosは別々の認証を使います。[外部AIとOlympusの役割分担](adr/0028-muse-gadget.md)を参照してください。

[OpenAPI](muse.openapi.yaml)は手書きの契約です。Muse・Talos・日誌の各定義は、対応するハンドラーと[結合テスト](../tests/integration/)を照合して更新します。CDKの生成物は `npm run synth` で再生成します。旧v1のMockは回帰用に残しています。

## 構成図

![GmailからAWSへのメール転送、Discord・Theia・Talos・Museの接続と外部AIの利用を示す概略図](../img/gaasify-olympus-architecture.png)

開発中の概略図です。現行の[受信処理](../infra/bot-stack.ts)では、SESが原文をS3に保存してから受信Lambdaを呼びます。LambdaがSQSに受信IDと時刻を送り、ワーカーがS3から原文を読みます。
