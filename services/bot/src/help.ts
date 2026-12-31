import { monthlyBudget } from '@gaasify/contracts/bot';

export const TAGLINE = 'God as a Service · Helping you discover and realize your aspirations.';
export const USER_GUIDE_URL = 'https://github.com/rayofhopejp/GaaSify-Olympus/blob/main/docs/user-guide.md';

export function helpMessage(recipient: string): string {
  return [
    '**GaaSify Apolloの使い方**',
    TAGLINE,
    '',
    'ふふん！ 我はGaaSify。おぬしの願いを聞かせてくれ。戒律は自分で決め、いつでも見直せるぞ！',
    '',
    '**最初の設定**',
    '1. GaaSify Theiaの「設定 → 戒律」（AI判定条件）で、転送メールから検知したい取引を追加・編集・削除する。',
    `2. 「契約（Bot設定）」でAI月予算（${monthlyBudget.minimum}〜${monthlyBudget.maximum} USD、既定${monthlyBudget.initial} USD）と支出の通知項目を選ぶ。`,
    '3. サービス接続後、「観測」と「AI判定」を有効にして保存する。停止・再開もここで行う。',
    '',
    `Gmailの転送先は ${recipient} だ。`,
    '確認・helpは本人限定、生活記録や戒律に関わる設定変更はチャンネル全員に公開します。',
    '**食事の奉告（記録）**',
    'Theiaの「契約（Bot設定）」で目標kcalと日付切替時刻を設定。自分の投稿を長押しし、アプリ → 食事を記録。写真・文章・両方のいずれでも1投稿1回。目標は1日3回以上。超過時は1時間以内に申し開き。',
    '**運動の奉告**',
    '投稿のアプリ → 運動を記録。写真や文章から消費kcalと祝福を算出。最新の体重記録を計算に使う。',
    '**体重の奉告**',
    '「72.4 kg」などの投稿や体重計の写真から、アプリ → 体重を記録。Theiaの「体重」で確認・編集できる。記録がなければ契約で決めた体重を使う。',
    '**加護と試練**',
    '/gaasify quest-add で追加（project で所属先を選択）、quest-list でIDを確認、quest-done で完了報告。公開試練の報告は家族にも届く。延期・取消はTheiaから。',
    '**申し開きと告解**',
    '通知のボタンから事情を伝えられる。失敗を報告したいときは告解として記せるぞ。本文・AIの裁定理由・点数は削除まで保存する。本文と点数は公開し、both設定では裁定理由も公開する。',
    '支出の期限は既定1時間。就寝中なら次の起床時刻まで待つ。食事の超過は1時間で締め切る。',
    '期限までに申し開きがなければ見直し点10点。回答を読んでも判断できなければ保留する。',
    '期限後も同じボタンから記録できる。追加の裁定は行わない。',
    '猶予時間と起床時間帯はTheiaで変更できる。裁定への異議や訂正も歓迎するぞ。条件全文や設定の変更前後は公開される。',
    '',
    '**確認・全削除**',
    '`/gaasify clear`：確認後にDynamoDBの全記録を削除し、設定を初期化。AIはOFFになる。',
    '`/gaasify status`：稼働状態・予算予約額・保留/失敗件数',
    '',
    'メールはS3に7日間保存し、添付はAIに渡しません。食事・運動の文章と縮小画像、体重計の読み取りに必要な縮小画像はAIに送ります。AIは誤判定し得ます。予算到達や判定不能は保留になります。',
    '',
    `ユーザー向け説明書：${USER_GUIDE_URL}`,
  ].join('\n');
}
