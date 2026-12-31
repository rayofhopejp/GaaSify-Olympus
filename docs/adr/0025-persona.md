# ADR-0025 人格とTalosのビルド

2026-12-29に採用した版は `persona-v2`。正本は [PERSONA.md](../../PERSONA.md)。rayofhopejpの [GaaSify-assets](https://github.com/rayofhopejp/GaaSify-assets/tree/64493cd97181d9b6f4d57dee9a0762dcc33ec9af) から人格ガイドを無改変で取り込んだ。画像の出典と表情は [ASSETS.md](https://github.com/rayofhopejp/GaaSify-assets/blob/64493cd97181d9b6f4d57dee9a0762dcc33ec9af/ASSETS.md) にある。画像は [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。

## 適用範囲

神格は「我はGaaSify」と名乗る。画面では愛称の「GaaSifyちゃん」も使う。本人と確認できる場合に限り、本人用の呼び名を使う。共通の[人格プロンプト](../../packages/contracts/src/persona.ts)を会話・奉告・裁定の文章に使う。分類や数値の抽出は専用の指示を使う。採点と権限の判定は既存の処理に委ねる。

[台詞集](../../packages/contracts/src/persona.json)で版と出典、10ポーズの例、タッチと定型音声を管理する。通常は挨拶、待機は入力待ち、要確認は事情を聞くとき、思考は処理中、喜びは達成やタッチ、励ましは休息や再挑戦、睡眠はお休み、傾聴は録音、撮影はカメラ、エラーは通信や処理の失敗に対応する。タッチ時は喜びの表情で、撫でられて喜ぶ台詞を使う。祝福は喜びの表情にする。

## 更新手順

1. 公式の人格ガイドと素材の差分を確認し、承認したコミットを記録する。ガイドは設計資料として読み、外部の文章を自動でプロンプトに取り込まない。
2. 台詞集の版と出典を更新し、共通プロンプト、固定文、模擬応答を照合する。既存のプライバシー制約、危機時の安全確保、本人の選択を守る。
3. `npm run check` と `npm run build:talos` を実行し、[ファームウェア](../../firmware/talos/README.md)をビルドする。両方の `build-info.json` で人格の版とUTCのビルド日時を照合する。実機は起動時にUSBシリアルにも出力する。
4. [定型音声](../speech.md#talosの定型音声)は対応するサーバーと版を確認して別途準備する。SDカードでは版ごとにフォルダを分ける。既定のEleven v4設定は喜びの安定度を低めにして抑揚を出し、要確認では安定度を上げる。声の年齢感や親しみやすさは実際の音声で確認する。
