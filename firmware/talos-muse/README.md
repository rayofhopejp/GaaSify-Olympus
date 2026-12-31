# Talos × Muse Gadget

対象はLILYGO T-Camera Plus S3 **V1.2**。Museと直接ペアリングして、音声メモを専用サブチャットに送る構成です。Olympusは発話の順序・就寝・音声合成を管理します。[設計方針](../../docs/adr/0028-muse-gadget.md) · [専用端末API](../../docs/talos.openapi.yaml)

**実機未検証。** 既存のPlatformIO版とはパーティションが異なります。初回の書き込みは工場出荷状態の新しい基板で試してください。既存機の設定を残す必要がある場合は、先にバックアップしてください。会話の読み上げには `/api/v1/talos/gadget/speak` に対応するTheiaが必要です。

## 実機到着前にシミュレーターで試す

Theiaの本人用「設定 → Muse連携」で連携と「Talos発話を許可する」をONにします。「Talosに話してもらう」で起床状態と残り枠を確認します。発話は音声ONの全端末に届き、未キャッシュの台詞はElevenLabsの月間枠を使います。

1. Theiaの「GaaSifyちゃんと話す → 個人 → Talos」を開き、音声をONにして音量を上げます。PCの単独版は既存の `config/talos-preview.local.json` で `npm run talos:live` を実行し、[本番接続版](http://127.0.0.1:4174/) で「APIに接続」を押します。画面は開いたままにします。
2. Museの専用サブチャットで「我とおぬしを使って、30文字以内で挨拶して。ツールは使わず、返答だけで」と頼みます。人格と履歴の場所を確認します。
3. 実機と同じ発話APIを試すには、AWSにログインしたWSLで以下の登録を初回だけ行います。テスト用の認証は実機用と分けます。

```bash
python3 scripts/talos-device.py register config/talos-gadget-test.local.json --gadget
python3 scripts/talos-gadget-test.py
```

4. 返答を一行だけ貼り付けます。受付が `queued` になり、通常の表情で口が動いて声が流れたら、「設定 → Talosに話してもらう → 発話履歴」で再生完了を確認します。お休み中の同じ操作では独り言が破棄され、声は鳴りません。
5. テスト終了後は `python3 scripts/talos-device.py revoke config/talos-gadget-test.local.json` で失効させます。失効後にローカルのテスト用ファイルを削除します。

この試験では返答を手動で渡します。シミュレーターのマイクはTheiaの会話へ接続します。Museへの直接ペアリング、音声メモの送信、サブチャットへの自動振り分けは実機で確認します。既存のMuseコネクタだけで音声を試す場合は、サブチャットから `talos-utterances` で短い挨拶を一度送るよう頼みます。

## 1. ビルド

2026-12-31に確認した[公式ESP32 SDK](https://github.com/meta/muse-gadget-sdk/blob/7bb729eb03855b67220326cb95ce0aaa763bf591/esp32/README.md)のコミット `7bb729eb03855b67220326cb95ce0aaa763bf591` を使用します。後続のSDKはESP-IDF v6.0.3へ移行したため、指定されたv6.0.1をサポートする版に固定しました。SDKはApache-2.0。ビルドでは公式のソースを `.build/muse/gadget` に取得し、別コピーの `.build/muse/project` に[変更点](hooks.py)を適用します。新規コードはGaaSifyのライセンスに従います。

Linuxで[ESP-IDF v6.0.1の前提ツール](https://docs.espressif.com/projects/esp-idf/en/v6.0.1/esp32s3/get-started/linux-macos-setup.html)を用意します。C++17対応のホストコンパイラも必要です。以下はリポジトリのルートで実行します。

```bash
git clone -b v6.0.1 --recursive https://github.com/espressif/esp-idf.git .build/muse/esp-idf
.build/muse/esp-idf/install.sh esp32s3
. .build/muse/esp-idf/export.sh
python firmware/talos-muse/build.py
```

既に準備済みならビルドの行だけ使います。コンポーネントの版は [dependencies.lock](dependencies.lock) を照合します。検証済みの4ファイル、書き込みアドレス、SHA-256は `.build/muse/release/` に出力します。トークンはUSB経由で後から登録します。ビルド済みの設定に秘密値を書き足さないでください。

### 基板とアセット

[公式基板仕様](https://wiki.lilygo.cc/products/t-camera-series/t-camera-plus-s3/)・[V1.2の配線と既存調査](../talos/design.md)を参照し、[board.h](../talos/include/board.h)を共有します。Waveshare S3 LCD 1.9のSDK設定を土台に、ST7789Vの240×240、CST816系タッチ、KEY1、PDM右チャンネル、MAX98357A、カメラを[専用アダプタ](board_talos.cpp)で設定します。音声入力はI2S0、出力はI2S1。共通のアンプ電源はGPIO18でLOWが有効です。

ESP32-S3R8・16 MiB Flash・8 MiB PSRAMを想定します。製品ページはQSPIと表記していますが、S3R8の内蔵PSRAMを前提としてOctalを設定しています。実機の型番と起動時のPSRAM認識を確認してください。異なる型番では該当するメモリ構成を先に確認します。8 MiBならトンネルのメモリ条件を満たす候補ですが、会話に不要なLAN探索を避けるため `HOMEHUB_TUNNEL` はOFFです。

[素材を取得](../../README.md#ローカルで試す)し、FAT32のmicroSDカード直下へ `assets/gaasify-assets/talos/rgb565/` をフォルダごとコピーします。画面の9差分をポーズごとにPSRAMに読み込み、既存の `motion.h` で瞬き・浮遊・口パクを実行します。画像は **GaaSify — rayofhopejp / [GaaSify-assets](https://github.com/rayofhopejp/GaaSify-assets) / [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)**。既存のRGB565素材を使用し、キャラクターデザインはそのままです。

## 2. 初回セットアップ

1. 基板の印字、アンテナ、無線認証、カメラの型番を確認します。USB給電で開始し、電池を外した状態でデータ対応USB-Cケーブルを接続します。起動しない場合は[復旧手順](../talos/README.md#microsdと書き込み)に従い、BOOTとRESETでダウンロードモードに入れます。
2. [MuseのSDKトークン](https://gadgets.muse.ai/settings/sdk-tokens)を発行します。Theiaでは「設定 → Muse連携 → Talos発話」を有効にします。Olympusの書き込み権限は発話には不要です。
3. 新しい専用端末を登録します。AWSの認証済み環境で実行し、発行したファイルは本人だけが扱います。

```bash
python3 scripts/talos-device.py register config/talos-gadget.local.json --gadget
```

4. IDF環境で書き込みます。例の `/dev/ttyACM0` は実際のポートに置き換えます。モニターはCtrl+]で閉じてから次に進みます。

```bash
cd .build/muse/project/esp32
idf.py -B build -p /dev/ttyACM0 flash monitor
cd ../../../..
python firmware/talos-muse/provision.py /dev/ttyACM0 config/talos-gadget.local.json --sdk-token
```

USBの入力欄は非表示です。SDKトークンと端末認証はNVSに入ります。初期試作ではNVS暗号化とeFuse操作を行いません。端末の物理管理が必要です。紛失時はMuseのSDKトークンを失効し、`python3 scripts/talos-device.py revoke config/talos-gadget.local.json` を実行します。

5. Museの **Settings → Devices → Developer mode → Allow community devices** を有効にし、**Add Device → MuseGadget-XXXXXX** を選びます。ペアリングコードや確認操作は画面に従います。2.4 GHzのWi-Fiを選択します。登録時の再起動でUSB番号が変わったら、同じポートを再確認してください。

## 3. サブチャットと人格

公式[Linux SDKの送信と購読](https://github.com/meta/muse-gadget-sdk/blob/7bb729eb03855b67220326cb95ce0aaa763bf591/linux/src/musegadget/link_client.py)は、`session_id` を指定するとサイドチャットを使います。通常のESP32版はこの項目を省略しています。Talosでは同じIDを `/chat/stream` の音声メモと `/chat/subscribe` に追加し、返答の受付で `session_id` と `is_thread: true` を照合します。ESP32側のこの拡張は未接続検証です。リアルタイム通話用の `thread_id` は使いません。

USB設定時に `config/talos-muse.local.json` の `sessionId` を読み込み、NVSに保持します。別のPCでは `--session <UUID>` で作成済みサブチャットのIDを指定できます。どちらもなければ設定を中止します。購読が成功するまで録音は始まりません。購読先が見つからない場合は、Muse側のアカウントとIDを確認してください。メインチャットへの自動切替はありません。

まず「あなたは誰？ 一言で自己紹介して」と話し、メインチャットに増えていないこと、サブチャットでGaaSifyちゃんが「我」「おぬし」を使うことを確認します。人格の継承はMuse側の設定に依存します。必要なら[PERSONA.md](../../PERSONA.md)をそのチャットへ適用し、以下を追加します。

> このチャットはTalos用。声で聞く返答は80文字かつUTF-8で255バイト以内の、家族に公開できる短い一言にして。住所・商品名・注文番号・申し開き・秘密・URL・連絡先・音声演出タグは含めない。通常の会話は返答だけでよい。別の時刻に届けたい台詞はtalos.speakを使う。同じ内容を複数の発話経路へ送らない。記録はOlympusの既存提案を使い、本人確認を待つ。

## 4. 段階テスト

| 順番 | 操作 | 確認項目 |
| --- | --- | --- |
| 1 | 起動・接続・ペアリング | 画面に女神が表示され、SD上の90差分を切り替えられる。電源投入直後はマイクとカメラがOFF |
| 2 | Museに `talos.set_pose` を依頼 | `{"pose":"happy"}` で喜びの表情が10秒続く。残り9種も確認 |
| 3 | `talos.speak` を依頼 | `{"text":"ふふん！ よくやったぞ！","pose":"happy","priority":"blessing","requestId":"<新しいUUID>"}` を送る。音量、口パク、Theiaの発話履歴を確認。同じUUIDで再生は1回。コマンドのacceptedは端末での受付 |
| 4 | 画面の長押し、`talos.set_sleep` の `{"sleeping":true}`、Theiaで切替 | Zzzと睡眠ポーズを確認。睡眠中はリマインドのみ待機、起床後は期限内のものだけ再生。通信が途絶えると発話を停止 |
| 5 | MICをON、KEY1を押して話す | 最大15秒。録音中はMIC ON、離すとMuseに送信。通信断やマイクOFFで録音を続けない。音声の再生中は新しい録音を始めない |
| 6 | CAMをONにし、SHOTを押す | CAMERA ON、約4秒のプレビュー、停止を確認。CAMを再度押すと無効化。一枚撮りのローカル表示で、写真の送信・保存は行わない |
| 7 | 連続発話 | 1件再生中に独り言・祝福・リマインドを追加する。再生中の声が終わり、リマインド→祝福→独り言の順に鳴る。同順位では新しいものを優先。Apolloの通知とTheiaの手動送信も確認する |

音量はSDKの音声設定で調節します。音声が重ならないよう単一の再生経路を使用し、録音中・撮影中・思考中は新しい再生を待たせます。ElevenLabsの月間文字数・毎分回数・キャッシュを既存のTalosと共用します。声の再生には接続と専用端末認証が必要です。

## 5. 日本語の音声認識

[音声メモの送信実装](https://github.com/meta/muse-gadget-sdk/blob/7bb729eb03855b67220326cb95ce0aaa763bf591/esp32/components/muse/muse_chat_session.cpp)はMuse側で文字起こしします。外部STTは既定で無効です。

静かな室内でマイク面から20・50・100 cm、正面・横向きの計6条件を試します。次に生活音を加え、同じ条件で繰り返します。各条件で以下を3回ずつ読み、「記録も通知もしないで、聞いた内容を復唱して」と先に伝えます。

- 明日までに歯磨きの試練を追加して。
- 昼におにぎりを二つ、四百キロカロリー食べた。
- 午後七時半に散歩を思い出させて。

Muse上の文字起こしで意図・対象・数字・時刻が合った回数を記録します。押し始めの欠け、語尾の欠け、聞き返し、解放から音声開始までの秒数も記録します。正面50 cmで9回中8回以上正しく認識することを試作の目安にします。実機での精度と遅延は未測定です。

精度が不足する場合は、まずマイクの向き、利得、右チャンネルの配線を確認します。次の候補はOlympusで短い音声を一時処理し、文字列だけをMuseの同じ `session_id` に送る方式です。外部STTを使うには別途承認が必要です。[OpenAI料金表](https://platform.openai.com/pricing/)の `gpt-4o-mini-transcribe` は概算0.003 USD/分、15秒で約0.00075 USD、60分で約0.18 USDです。会話と音声合成は別枠です。録音終了後に送る方式では、16 kHz・16 bit・モノラルの15秒で約480 KB、上り1 Mbpsなら転送だけで約3.8秒かかります。これにSTT処理とMuseへの送信時間が加わります。実測前に応答時間は保証できません。
