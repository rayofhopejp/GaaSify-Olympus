> 過去の設計記録です。現行の[メール受信](0005-ses.md)と[公開範囲](../bot.md#公開範囲)を参照してください。

# ADR-0004: 設定変更の公開と2つのGmailアカウント

2026-12-27。利用者の家族への共有要望を採用。

設定を変更するDiscord Interactionは初回deferから公開し、help/settings/statusだけephemeralにする。
公開設定変更完了には操作種別・安全な値・設定versionのみを含め、条件全文やアドレスは含めない。
違反通知は通常のチャンネル投稿を維持。変更の監査outboxはtransactionで保存し、公開応答成功後に削除する。
応答失敗時はoutboxで配送する。外部送信とDB削除の間の障害では重複し得る。
違反・Warning通知停止中でも設定変更完了は公開する（利用者の新しい指示を優先）。

Gmailはprimary/secondaryの固定2枠。旧v2設定の読み込み時にprimary ON/secondary OFFを補完し、次の設定更新時に永続化する。
旧primaryのSYNC/receiptキーとaccountIdなしのjobを維持する。secondaryは別キー・別開始時刻を使う。
有効化時からのメールのみ対象、アカウント間の注文の意味的重複判定はしない。
既存Gmail Secretへsecondary接頭辞の3フィールドを追加し、追加の固定Secret費用と既存認証情報の置換を避ける。
AI月予算・ルール・通知先は共通。片方の同期失敗でも他方の同期を試みる。

Discordのdefer時のephemeral指定は後から変更できないため、HTTP入口で分類する。
[Discord公式](https://docs.discord.com/developers/interactions/receiving-and-responding)
