# 音声合成

TheiaとTalosの声を設定するときの手順です。本人用チャットで音声をONにしてから送った質問の返答を再生できます。初期状態はOFFです。音量0はミュートです。ローカルは[プレビュー](../README.md#ローカルで試す)でテスト音を使います。

## 設定

ElevenLabsのText to Speech専用キーとMy VoicesのVoice IDを取得します。Theia用のSecrets Managerに次の形式で登録します。既存のSecretは必要な項目だけ更新し、`ticketKey` を維持します。新規なら独立した32バイトの乱数を16進数にします。

```json
{
  "apiKey": "<ElevenLabs API key>",
  "ticketKey": "<64 lowercase hexadecimal characters>",
  "voiceId": "<Voice Design ID>",
  "model": "eleven_v4",
  "monthlyChars": 70000,
  "similarityBoost": 0.75,
  "speed": 1,
  "speakerBoost": true
}
```

Theiaの `ElevenLabsSecretArn` にARNを指定します。空欄なら音声機能はOFFです。Apolloの通知を読むには[デプロイ手順](setup.md#デプロイ)で `SpeechTableName` も指定します。モデルと任意の音声設定は[検証処理](../services/speech/src/tts.ts)を参照してください。

## 再生と利用枠

- ElevenLabsに渡すのは読み上げ文と音声設定です。合成時に `GaaSify` を「ガーシファイ」に置き換えます。画面の表記は維持します。音声サービスの保管条件は契約に従います。
- Theiaの返答はセッション専用のチケットで取得します。Talosは[発話キュー](talos.md#発話の順序と再生)を使います。ApolloからはDiscordに公開済みの台詞だけを渡し、申し開き本文や金額欄、店名、本人限定の応答を読み上げません。自由文に個人情報を含めないでください。
- 1回300文字、合成はUTCの暦分ごとに12回、月間枠は `monthlyChars` で指定します。運用例は70,000文字です。失敗時も予約を消費します。通常のPCMキャッシュは24時間で失効し、配信は毎分120回の別枠です。[運動応援](workout.md)の定型音声は別の保持期間です。

## Talosの定型音声

現行端末の挨拶はサーバーが選びます。[旧版のオフライン音声](../firmware/talos/audio/elevenlabs.io/README.md)は個人用に別途用意します。再生成には本人の承認とサーバーの人格版の照合が必要です。空の出力先を使います。合成枠を消費する場合があります。

```text
python firmware/talos/voices.py .build/talos-private --generate --device <device.json> --ca <ca.pem>
```

[ElevenLabsの料金](https://elevenlabs.io/pricing/api) · [人格の同期](adr/0025-persona.md)
