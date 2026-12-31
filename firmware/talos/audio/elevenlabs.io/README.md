# Talosの個人用定型音声 · elevenlabs.io

旧版で使う起動・通信断・通信復帰の台詞は[人格設定の台詞集](../../../../packages/contracts/src/persona.json)の `startup`、`error`、`reconnect` にあります。現行版はサーバーから音声を受け取り、通信断を画面で表示します。音声ファイルがないときの定型音声は無音です。

## 個人用の準備

手元の音声を使う場合、16kHz、モノラル、符号付き16bit、リトルエンディアンのPCMを `.build/talos-private/voice/persona-v2/` に `startup.pcm`、`error.pcm`、`reconnect.pcm` として置きます。旧版の個人用microSDに限り、この `voice/` をカード直下へコピーしてください。標準のSD配布ZIPには入りません。

生成する場合は[音声の準備手順](../../../../docs/speech.md#talosの定型音声)を参照してください。機器の確認用には `python firmware/talos/voices.py .build/talos-test --mock` で無課金のテスト音を作れます。

## 権利

2026年12月29日のEleven v4生成分は、当時の契約と再配布許諾の確認が取れるまで個人用に限定します。音声にMITや画像のCC BY 4.0は適用されません。再配布する場合は、生成時の契約、音声の権利と第三者への配布条件について[ElevenLabsの公開条件](https://elevenlabs.io/docs/help-center/legal/can-i-publish-the-content-i-generate-on-the-platform)と[利用規約](https://elevenlabs.io/terms-of-use)を確認してください。
