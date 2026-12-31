# Talosと周辺APIの上限調査（過去の記録）

現行の上限は[音声](speech.md)、[発話](talos.md#発話の順序と再生)と[API契約](muse.openapi.yaml)を参照してください。

2026-12-30。発話経路の統合前の値。理由はコードと運用からの分類で、実測値ではない。パスはリポジトリルート基準。Sは `services/speech/src`、Tは `services/talos/src`、Wは `services/theia/src`、Bは `services/bot/src`、Cは `packages/contracts/schemas/v2`、Fは `firmware/talos`。設定・集約・維持は提案であり、数値の変更には別途承認が必要。

## 調査後の変更

- 合成はElevenLabsへのリクエストだけをUTCの暦分ごとに12回まで数える。月間70,000文字は維持する。キャッシュ配信は毎分120回までとし、直近60分の送信枠60件を2台で同じ分に受け取れる余裕を持たせる。
- Apolloの公開通知は祝福として共通キューに入り、送信成功から600秒間有効。字幕は最大80文字かつUTF-8で255バイト、合成は全文300文字まで。20秒は端末向け指示と再取得の上限として維持する。

## 調査時点の値

| 対象 | 調査時の値 | 場所 | 根拠 | 提案 |
|---|---|---|---|---|
| TTS入力 | 300文字/回 | S/tts.ts、W/api.ts | 費用・実機制約 | 集約。音声の最大時間を維持 |
| 月間合成 | 本番70,000文字、許容1〜1,000,000、UTC月。表示用上限のキャッシュ60秒 | S/tts.ts、W/lambda.ts、Secrets ManagerのmonthlyChars | 費用 | 設定済み。実際の契約枠と照合 |
| 合成回数 | 12回/暦分、キャッシュ命中も含む | S/tts.ts | 費用・安全 | 設定候補。合成と配信を分けて観測 |
| 合成・取得 | 生成8秒、ブラウザ取得15秒、実機HTTP読取5秒、接続5秒、TLS8秒 | S/tts.ts、packages/animation/src/voice.ts、F/src/network.cpp | 安全 | 集約。端末別のタイムアウトを明示 |
| 音声 | PCM16/16kHz/モノラル、60秒・1,920,000バイト、分割256KiB | S/tts.ts、packages/animation/src/voice.ts、F/src/speaker.cpp | 実機制約 | 維持。分割はDBの制約 |
| 音声保存 | PCM24時間、生成中の予約30秒、月間カウンタ62日、会話チケット10分・最大4096文字 | S/tts.ts | 費用・安全 | 維持 |
| 手動・Muse自由文と定型祝福 | 80文字、自由文255 UTF-8バイト、JSON 2,048バイト（Muse） | T/utterance.ts、T/muse-lines.ts、T/muse-speech.ts、W/talos-utterances.tsx | 実機制約・安全 | 集約。端末の終端NULを確保 |
| 発話期限 | 既定600秒、60〜3,600秒。手動選択1/5/10/30/60分 | T/utterance.ts、T/muse-lines.ts、W/talos-utterances.tsx | 慣習 | 設定候補。優先度別の既定値 |
| 送信枠 | 手動・自由文・定型合計60件/直近60分。定型は2件/5分 | T/muse-speech.ts | 費用・安全 | 設定候補。TTS枠と独立 |
| 待機 | 手動・Muse全体5件、Apolloは端末ごとに5件。音声接続中の全端末へ各1回 | T/muse-speech.ts、S/announcements.ts | 安全・慣習 | 既存の枠を維持して順序判定を共通化 |
| Apollo・タッチ | Apolloは300文字、発行後20秒。タッチは8秒 | S/announcements.ts、T/api.ts | 安全・慣習 | 集約。長文は音声だけ送れるようにする |
| 配信と結果 | 指示・再取得20秒以内、再取得1回、確認待ち90秒、結果30日、一覧10件 | T/muse-speech.ts、T/polling.json | 安全・慣習 | 集約。期限切れは再生禁止 |
| ポーリング | 通常10秒、操作後10秒間は2秒、音声OFF60秒、再試行1〜60秒、音声リース25秒、無音の在線判定75秒 | T/polling.json、T/muse-speech.ts、F/generate.py | 費用・安全 | 共通JSONを維持。音声リースと鮮度を分離 |
| 実機表示 | 台詞・字幕256バイト、会話の認識1,501・応答2,401・変更案3,601バイト、表情6秒・発話時90秒、字幕8秒、タッチ1.8秒 | F/include/{motion,runtime}.h、F/src/{network,main}.cpp | 実機制約 | バッファ維持。再生完了で表情を戻す |
| 音声会話 | 15秒/回、16kHz、WAV最大480,044バイト、最低0.25秒、無音RMS 0.002未満 | T/media.json、T/wav.ts | 実機制約・費用 | 維持 |
| 音声認識 | 3回/端末・暦分、月3,600秒、認識8秒。会話セッション15分、処理中35秒、ブラウザ会話34秒 | T/conversation.ts、S/transcription.ts、T/push-to-talk.ts | 費用・安全 | 月間枠は設定候補 |
| 会話画像 | Talos1枚、Theia3枚、1枚393,216バイト・400万画素、Theia長辺512px | T/media.json、T/photo.ts、W/chat-images.ts | 実機制約・費用 | 維持 |
| 会話文 | 質問500・応答800、直近3往復、試練候補5件、編集候補30件 | W/history.ts、W/chat-edits.ts、C/theia-chat.schema.json | 費用・慣習 | 集約。質問はJSのUTF-16長 |
| メモリ | 1件160文字、文脈12件・900文字、追加12件/回、旧プロフィール・要約各2,400文字 | W/memory.ts、C/theia-chat.schema.json | 費用・安全 | 文脈量は設定候補。保存総数とは独立 |
| 食事 | 目標1〜100,000 kcal、推定0〜100,000、Muse推定0〜5,000・説明200文字 | C/bot-config.schema.json、C/meal-estimate.schema.json、W/muse-plan.ts | 安全・慣習 | 経路差を明示し、統一は別途検討 |
| 運動 | 推定0.1〜1,440分、METs 1〜30、Muse 1〜1,440分・1〜25 METs・種目100文字 | C/exercise-estimate.schema.json、W/muse-plan.ts | 安全 | 経路差を明示 |
| 体重 | 1〜500kg、小数2桁 | B/weight.ts、W/muse-plan.ts | 安全 | 維持 |
| 申し開き | 1,000文字、支出1〜168時間（既定1、起床まで延長）、食事の超過1時間 | C/defense.schema.json、C/bot-job.schema.json、B/defense.ts、B/meals.ts、W/history.ts | 慣習・安全 | 支出は設定済み。食事は設定候補 |
| 奉告と裁定 | Discord本文4,000文字・画像10枚、裁定0〜100点・理由180文字、報告文600文字 | C/bot-job.schema.json、C/judgment.schema.json、C/meal-report.schema.json | 安全・慣習 | 維持。読み上げはTTS上限に従う |
| Muse | 読取60/分、提案10/分、提案120秒・8,192バイト、期間既定7日/最大92日 | W/muse.ts、W/muse-data.ts、W/muse-proposals.ts | 安全・費用 | 維持 |
| Muse一覧 | 記録50/最大100、試練50、イベント100、日誌5/最大20、イベント保持14日 | W/muse-data.ts、B/muse-events.ts | 安全・慣習 | 維持 |
| Theia・Talos | ログイン5回/15分、セッション30日、通常POST 16,000バイト・会話1,600,000、端末60回/分・イベント512バイト | W/api.ts、T/api.ts | 安全 | 維持 |
| 日誌・AI | 日誌10回/時、16,000バイト。AI月1〜100 USD（既定80）・月10,000回 | W/chronicle.ts、C/bot-config.schema.json、packages/contracts/src/bot.ts、B/core.ts | 費用・安全 | 維持 |

## 音声の見直し案

20文字の新しい台詞を毎時60件送ると1時間で1,200文字、月間上限の約1.7%。同じ台詞・声・設定のキャッシュは再合成しない。月間枠を維持し、毎分の枠は合成とキャッシュ配信を分けて計測する。増額より先に、再生待ち時間と429の発生頻度を見て判断する。複数端末で同じ台詞を聞く場合は、追加の合成を避ける。
