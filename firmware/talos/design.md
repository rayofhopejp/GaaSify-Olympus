# Talos V1.2の機能対応と構成

2026-12-29確認。ApolloはDiscord・Slackの通知と裁定、Theiaは本人・家族の記録画面と会話を担当します。TalosはTheiaのHTTPS入口を共有し、端末専用Bearer認証で状態を取得します。音声認識、会話、音声合成の鍵はAWS側だけに置きます。ブラウザは同じ処理を専用端末トークンまたは本人のTheiaセッションで呼びます。[アーキテクチャ](../../docs/architecture.md) · [API](../../docs/talos.openapi.yaml)

## 機能対応表

| ブラウザ | V1.2の実装 | 差異・確認事項 |
| --- | --- | --- |
| 10ポーズ、瞬き、半眼、睡眠、浮遊、口パク | [motion.h](include/motion.h) と [generate.py](generate.py) が共通の差分とタイミングを使用 | SDがないときはFlashの基本ポーズを使用。発話時の口パクにはSDが必要 |
| タッチと一時表情 | CST816のイベント、GPIO47、要確認ポーズ、イベントIDによる重複防止 | 物理KEY1も使用。タップはオフラインでも反応 |
| Discordの女神の台詞、音量、ミュート、停止 | 識別子と期限で発話を選び、PCMをI2Sに流す。RMSで口を動かす | 通常は初期ミュート。音声OFFでは合成を要求しない |
| 音声会話 | KEY1で開始・終了。録音中は傾聴、認識中は思考、返答は感情ポーズ | 半二重、1回15秒まで。会話の文脈はサーバーに直近3往復・15分 |
| 神の眼 | 二度押しでJPEGを撮り、女神と同じ画面に表示。録音と一緒に送信 | 320×240のJPEGを240×180に縮小して余白付き表示。自動焦点やIR切替は未実装 |
| 返答と認識文 | 返答を表示し、左右スワイプで最後の認識文と返答を確認 | 小画面では冒頭を表示。全体の読み上げを優先。未収録文字は四角 |
| 記録訂正、クエスト編集と完了 | 変更案をページ表示し、タッチ確定または次の音声で確定 | 端末単位の許可が必要。写真付き発話による確定は禁止 |
| 得点・クエスト | 通常の状態APIから表情、質問で残りのクエストを取得。概要はRAMに保持 | 概要の追加フィールドは今回のローカル変更。既存本番APIでは概要を空欄表示 |
| ポーズ手動選択、デモ | 診断の数字キー、メニューのPose demo | サーバーのアニメーション設定を適用。速度・頻度の個別スライダーはブラウザのみ |
| 表示拡大、PNG/RGB565切替 | 240×240でRGB565のみ。Flash内の基本画像も同じ形式 | 実機に拡大表示やPNGデコードは不要 |
| 模擬通知、JSON入力、任意の音声ファイル | 診断のポーズ切替・テスト音、ホストテスト、ローカルAPIモック | 任意JSONや任意音源の読み込みはブラウザ限定 |
| スマホの常時点灯、タブ非表示での停止 | 2分で消灯、KEY1で復帰、休息・オフライン・スリープ | ブラウザのタブ操作は実機に存在しない |

## 公式資料とハードウェア

[LILYGO製品ページ](https://wiki.lilygo.cc/products/t-camera-series/t-camera-plus-s3/) と公式リポジトリの [d2d6d36](https://github.com/Xinyuan-LilyGO/T-CameraPlus-S3/tree/d2d6d36194569706c4a48b54d5af7b7d81f6592c) を参照しました。[回路図のV1.2版](https://github.com/Xinyuan-LilyGO/T-CameraPlus-S3/blob/d2d6d36194569706c4a48b54d5af7b7d81f6592c/project/T-CameraPlus-S3_V1.2_20240417.pdf) は全3ページを確認しました。ファイル名の日付とREADMEの版履歴の日付は異なるため、V1.2の表記と配線を基準にしました。

公式の [pin_config.h](https://github.com/Xinyuan-LilyGO/T-CameraPlus-S3/blob/d2d6d36194569706c4a48b54d5af7b7d81f6592c/libraries/private_library/pin_config.h) と [サンプル群](https://github.com/Xinyuan-LilyGO/T-CameraPlus-S3/tree/d2d6d36194569706c4a48b54d5af7b7d81f6592c/examples) のGFX_Test、CST816D、SD_MJPEG、Camera_Screen、Camera_Screen_OV5640_Auto_Focus、DMIC_ReadData、Voice_Speaker、SY6970、Key1_Deep_Sleep_Wake_Upを参照。公式プロジェクトはGPL-3.0です。配線・仕様を照合し、GaaSifyのMITコードに公式のサンプルソースを取り込まず、Arduino APIを直接使用しました。依存ライブラリは各ライセンスに従います。

| V1.2 | GPIO・仕様 |
| --- | --- |
| ESP32-S3R8 | 240MHz、16MiB Flash、8MiB QSPI PSRAM。USB D−/D+は19/20。GPIO0はBOOT。内部メモリやストラップのピンは再割当しない |
| ST7789V、microSD | SPIのSCK35、MOSI34、MISO48を共有。LCD CS36、DC45、BL46、RESETなし。SD CS21 |
| CST816系、SY6970 | I²C SDA33、SCL37、タッチIRQ47。アドレス0x15と0x6a。拡張Qwiicは同じバス。旧版のPMU割り込みは使わない |
| OV2640 / OV5640 | SCCB 1/2、XCLK7、PCLK10、VSYNC3、HREF5、PWDN4、D0〜D7は12/14/15/13/11/9/8/6。AP1511BのIR制御16は未使用 |
| MP34DT05-A / MAX98357A | PDM CLK40、DATA38、I2S0。I2S1 BCLK41、LRCLK42、DATA39。共通のMIC_SPKR_ENはGPIO18でLOWが有効。終了時HIGH |
| KEY1 | GPIO17、プルアップ、LOWで押下。RTCのEXT0で復帰。BOOTとRESETは書き込み・復旧用 |
| Wi-Fi / BLE | 2.4GHz、BLEは明示的な診断時だけ。アンテナの接続・認証は現物確認 |

公式WikiはCST816S、サンプルはCST816D表記です。共通レジスタで座標とジェスチャーを読みます。マイクのチャンネルは実機で確認し、両チャンネルのエネルギーを見て有効な側を使います。レンズの回転・ミラー、IRフィルターの状態、充電条件、基板の組み合わせは未検証です。

## 実装と境界

- [main.cpp](src/main.cpp) は入力、設定、表示状態を管理します。[device.h](include/device.h) にボタンのデバウンス、Wi-Fi選択、電池の目安、WAVとJPEGの組み立てを分離し、ホストでも検証します。待機、撮影、プレビュー、録音、思考、回答、エラーの各状態を持ちます。
- [display.cpp](src/display.cpp) は描画を担当し、バックグラウンドタスクがSDから4KiBずつ読みます。SPIは排他制御します。アニメーションのキャッシュは1ポーズ約1MiBです。Flashの基本ポーズと日本語字形を [assets.py](assets.py) で生成します。[BIZ UDゴシック](https://github.com/google/fonts/tree/01ac47e0b1cddbc298334c69a5dfafb0205ffa28/ofl/bizudgothic) のOFLを成果物に同梱します。
- [capture.cpp](src/capture.cpp) はPDMとカメラの専用タスクです。録音と再生で共通の電源制御を排他します。最大873,264バイトの送信バッファ、プレビュー86,400バイト、一時RGBバッファ230,400バイトをPSRAMで確保します。I2S DMAはドライバに任せます。余裕がないときは撮影・録音を中止します。
- [network.cpp](src/network.cpp) はTLS、NTP、ポーリング、タッチ、会話の送信。カメラと録音中は通知の受信を保留します。タッチは同一IDで最長10秒再試行します。写真・音声・確定は自動再送しません。認証エラーとレート制限には60秒の待機を適用します。端末トークンは明示失効まで有効です。
- [speaker.cpp](src/speaker.cpp) はPCMを小分けに取得して再生します。音声OFF時は再生要求を停止します。会話のチケットはセッションとターンに紐付きます。
- [connect.cpp](src/connect.cpp) は優先順Wi-Fi、設定用AP、USB、BLE診断。既存の単一SSIDを新しいリストに移し、設定には版を保存します。既存のAPIキーやAWS管理資格情報は使用しません。
- [power.cpp](src/power.cpp) はSY6970から状態を読み、USB給電とバッテリーを区別します。無操作で消灯し、低電圧時にはDeep Sleepを要求します。

[media.json](../../services/talos/src/media.json)、[polling.json](../../services/talos/src/polling.json)、[timing.json](../../packages/animation/src/timing.json) と画像マニフェストから実機定数を生成します。音声と写真は共通のバイナリ形式です。画面、入力、認証の実装は環境ごとに分けています。生の画像や録音は永続保存しません。会話の概要と使用量は既存のバックエンドに従います。

## 制約

初期ファームウェアは端末の物理操作を信頼します。端末紛失時には認証の失効が必要です。NVSは暗号化されていません。設定画面でのみ起動する一時的なWPA2ネットワークを使い、アカウント紐付けはUSBに限定します。画面による確定には端末別にTheiaから許可した利用者の確認が必要です。

追加の状態概要は `X-Talos-Dashboard: 1` を付けた状態取得のキャッシュ更新時に返す仕様です。公開済みのクエストだけを使用します。既存APIはこのヘッダーを無視できます。今回のバックエンド変更は本番未反映です。通常の状態・通知・会話・写真は既存のエンドポイントを使います。
