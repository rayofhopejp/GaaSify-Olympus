# iPhoneのショートカット

任意のアプリ起動通知を使う場合の手順です。iPhone実機では未確認です。利用時間の計測、設定の解除検知、電池切れの判定はできません。

1. Theiaの「契約（Bot設定）」で「ショートカット」をオンにして保存する。設定変更は監査通知される。
2. CDK出力`Endpoint`の末尾`/`を除き、`/shortcuts/events`を足す。
3. Secrets Managerの`ShortcutSecretArn`に保存されたJSONの`token`を本人だけが確認する。
   チャット/Discordに貼らない。メール/OpenAI/Bot tokenやAWS鍵をショートカットへ入れない。
4. iPhoneで新しいショートカット「GaaSifyへ送信」を作る。

「UUIDを生成」と「現在の日付 → 日付を書式設定」で、イベントごとに新しいIDと時差付きISO 8601時刻を用意します。「辞書」に以下を設定します。

| キー | 型 | 値 |
|---|---|---|
| `schemaVersion` | テキスト | `2.0` |
| `eventId` | テキスト | 生成した一意ID（16〜80文字、英数字/`_`/`-`） |
| `type` | テキスト | `app.opened` |
| `occurredAt` | テキスト | 書式設定した日時 |
| `app` | テキスト | `delivery`（他は`game`、`shopping`、`other`） |

「URL」に手順2のURLを入れます。

「URLの内容を取得」でPOSTし、本文をJSONにします。ヘッダーは `Content-Type: application/json` と `Authorization: Bearer <送信専用token>` です。トークン入りのショートカットは共有しないでください。

手動実行で202の受付とDiscordの通知を確認し、オートメーションの「アプリ → 開いているとき」に割り当てます。再送時は同じIDと時刻を使います。受付はサーバー時刻との差が5分以内です。チェックインは `type: device.checkin`、`app: null` を使います。

停止はTheiaで「ショートカット」をOFFにし、端末のオートメーションを削除します。漏えい時は専用トークンを更新してください。[Appleの手順](https://support.apple.com/en-il/guide/shortcuts/apd58d46713f/ios)
