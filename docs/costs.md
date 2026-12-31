# 費用と利用上限

導入や設定変更の前に確認してください。請求額は利用量と契約に依存します。課金や有料サービスへの接続は本人の事前承認が必要です。

- AWSはLambda、SQS、S3、DynamoDB、Secrets Managerなどの利用分を請求します。通知や観測の停止後も、保持した資源の費用は残ります。[停止と削除](setup.md#停止と削除) · [AWS料金](https://aws.amazon.com/pricing/)
- OpenAIの予約額はUTC月ごとに1〜100 USD、既定80 USD、上限10,000回です。メール・活動記録・裁定・会話などで共用します。再試行や失敗も予約を消費するため、実請求が上限未満でも処理が止まることがあります。
- `/gaasify status` で予約額と回数を確認します。ChatGPTの契約や他アプリの課金とは別枠です。[OpenAI料金](https://openai.com/api/pricing/)
- ElevenLabsの合成とキャッシュの枠は[音声合成](speech.md)に記載しています。音声認識は[Talos](talos.md#マイクでgaasifyちゃんと話す)を参照してください。

過去の試算（2026-12-27）は東京・個人1人・1日100通を仮定したApolloのAWS費用が月約3〜6 USDでした。Theia、音声、AI、税は別です。最新の見積もりは各事業者の料金表で確認してください。
