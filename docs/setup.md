# セットアップ・デプロイ・停止

初回導入と更新の手順です。ローカル検証は[README](../README.md)を参照。外部接続・課金・本番更新は事前承認を得て、対象アカウント・リージョン・差分を確認します。WindowsではLinux x64のWSLで依存を入れ、同じ環境で `aws login` を実行します。

## デプロイ

1. Discord Developer PortalでBotを作り、`bot` と `applications.commands` で非公開サーバーに招待します。閲覧・投稿・添付・埋め込みを許可し、本人・サーバー・チャンネル・アプリのIDとPublic Keyを控えます。
2. `npm run synth` で両スタックを生成します。初回のみ、CDKToolkitがなければ承認後に `npx cdk bootstrap aws://ACCOUNT_ID/ap-northeast-1` を実行します。以下は東京の例です。受信用の専用サブドメインとRoute 53の公開ゾーンを指定します。既存環境では引き続き同じパラメータを使用します。

```sh
aws configure set region ap-northeast-1 --profile default
npx cdk diff --app cdk.out GaaSifyBot
npx cdk deploy --app cdk.out GaaSifyBot --profile default --parameters DiscordOwnerId=USER_ID --parameters DiscordGuildId=GUILD_ID --parameters DiscordChannelId=CHANNEL_ID --parameters DiscordApplicationId=APPLICATION_ID --parameters DiscordPublicKey=PUBLIC_KEY --parameters InboundDomain=INBOUND_DOMAIN --parameters HostedZoneId=HOSTED_ZONE_ID --outputs-file config/deployment-outputs.local.json
```

3. 出力の `DiscordSecretArn` と `OpenAISecretArn` が指すSecrets Managerに `token` と `apiKey` をそれぞれ登録します。CLIを使う場合は `config/*.example.json` を本人限定の `*.local.json` にコピーし、値を引数に書かずに渡します。既存のSecretを更新するときは任意の項目も含めたJSONを使います。

```sh
aws secretsmanager put-secret-value --profile default --secret-id OPENAI_SECRET_ARN --secret-string file://config/openai.local.json
aws secretsmanager put-secret-value --profile default --secret-id DISCORD_SECRET_ARN --secret-string file://config/discord.local.json
```

4. Apolloの出力 `TableName`、`OpenAISecretArn` と本人IDを指定します。音声を使う場合は[音声設定](speech.md)の `ElevenLabsSecretArn` も指定します。

```sh
npx cdk deploy --app cdk.out Theia --profile default --parameters TableName=BOT_TABLE --parameters DiscordOwnerId=OWNER_ID --parameters OpenAISecretArn=BOT_OPENAI_SECRET_ARN
python3 scripts/theia-owner.py
python3 scripts/theia-owner.py --family
```

5. 本人・家族用のパスワードを別々に設定します。各16〜256文字で英大文字・小文字・数字・記号を含め、空白を避けます。再実行で変更できます。Theiaの出力 `TheiaUrl` を開き、権限とログアウトを確認します。
6. Slack画像にはTheiaの出力 `TheiaUrl`、Apolloの読み上げには `SpeechTableName` を使います。必要な項目をApolloの既存パラメータに追加して更新します。コマンドの変更時は再登録します。

## DiscordとSlack

DiscordのGeneral InformationでInteractions Endpoint URLを `Endpoint` の末尾に `/discord/interactions` を一度だけ付けたURLに設定します。署名検証の成功を確認し、登録プレビューを確認してから反映します。

```sh
npm run register:discord
npm run register:discord -- --connect --from-aws
```

403ならBotの参加先、サーバーID、管理権限を確認します。指定チャンネルで `/help` と `/gaasify status` を実行します。

Slackは任意です。Incoming Webhookの投稿先と閲覧者を確認し、Discord用Secretの `token` を保ったまま `slackWebhookUrl` を追加します。URLも秘密情報です。[公開範囲](bot.md#公開範囲)を確認してください。

## Gmailの転送

SESのドメイン検証、専用MXと受信ルールセットの有効状態を確認します。各Gmailで同じ `Recipient` を使い、順に設定します。

1. Gmailの「設定 → すべての設定を表示 → メール転送とPOP/IMAP」から転送先を追加します。Workspaceでは管理者の許可が必要です。
2. `python3 scripts/forwarding-code.py` を実行します。ローカルの `config/forwarding-confirmation.local.txt` からコードを入力するか、転送先を確認して承認リンクを開きます。完了したらファイルを削除します。
3. 注文などの検索条件で転送フィルタを作ります。全転送を選ぶと私信や認証メールも届きます。Gmailにコピーを残します。
4. [戒律と公開範囲](user-guide.md)を確認して観測・AI判定を有効化します。架空の注文メールで通知項目を確認します。[Gmail公式手順](https://support.google.com/mail/answer/10957?hl=ja)

## 停止と削除

通常の停止は[設定](theia.md#設定)から行います。受信も止めるには各Gmailで転送を解除します。記録だけ消す場合は[全削除](defense.md#記録の全削除)を使います。

完全終了時は、定期処理とキューを停止し、処理中の書き込みが終わったことを確認します。専用の受信ルールとMXを外し、各サービスの鍵を失効させます。必要な記録を退避してからTheia、GaaSifyBotの順で `npx cdk destroy --app cdk.out STACK_NAME` を実行します。

保持されるCognitoプール、受信S3、Apolloのテーブル、Secretは別途削除します。外部の投稿、端末設定、ローカルの鍵、CDK資産、削除待ちの費用も確認してください。
