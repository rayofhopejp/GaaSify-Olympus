# Talos 1.2.0 · persona-v2 のビルド・確認結果

2026-12-30 03:05 JSTのV1.2ビルド。Linux x86_64。共通発話キューに対応した実機用パッケージを生成し、初回書き込みのドライランを実施しました。実機への書き込みは未実施です。

| 項目 | V1.2 |
| --- | --- |
| PlatformIO / platform | 6.1.19 / espressif32 6.5.0 |
| Arduino / Xtensa / esptool | 2.0.14 / 8.4.0+2021r2-patch5 / 4.5.1 |
| Arduino_GFX / ArduinoJson | 1.3.7（コミット597ad3e） / 6.21.5 |
| Flash | 3,127,597 / 6,553,600バイト（47.7%）。16MiBのうちアプリ1スロットに対する比率 |
| 静的RAM | 76,612 / 327,680バイト（23.4%）。PSRAM・実行時のヒープ・DMA・タスクスタックは別途計測 |
| 単体アプリ | 3,128,016バイト |
| 結合済みイメージ | 3,193,552バイト |
| 書き込み設定 | QIO、80MHz、16MiB、ESP32-S3、USB CDC、QSPI PSRAM |

成果物はリポジトリの `.build/talos-release/` にあります。`SHA256SUMS` が全ファイルの検証用一覧です。`v12-flash-map.json` はPlatformIOが使用する書き込み位置から生成します。結合イメージはesptoolで作成し、各部分を元のバイナリと比較しました。bootloaderとアプリのチェックサムとイメージハッシュを確認しています。

| ファイル | アドレス | SHA-256 |
| --- | --- | --- |
| talos-v12.bin | 0x0 | `d8227fdadff0225fce08a0dd7813a74baf41904d1e6b2278135ab67255a148df` |
| v12-bootloader.bin | 0x0 | `1051ac3e564bb9368a635af94a219d01c6263dc7a89a5e132bd01fef925026a2` |
| v12-partitions.bin | 0x8000 | `bd0f7954aca2ef7d925ee21aaa1f3dc8822d1d6ce5cbbd26a135e5886bfff6ce` |
| v12-boot_app0.bin | 0xe000 | `f94c5d786a7a8fab06ac5d10e33bf37711a6697636dc037559ea19cc410a17f0` |
| v12-firmware.bin | 0x10000 | `aef091eb47a02a97eb64c57b5d9bb5686786e12e4c245edd0869c3a2ec83b89b` |
| talos-sd.zip | microSD | `1f6d36bb8823c35ecb449ef84f8d628ad3df4ad7143d5773c900e5e1b874093a` |

## 2026-12-30の検証

PlatformIOで両基板向けビルド、ホストテスト、模擬USB、`npm run check` の全276件、`npm run demo`、`npm run talos:mock`、シミュレーターのビルドを確認しました。Chromiumで模擬通知・Museの祝福・タッチの再生完了とお休みを確認しました。本番Theiaの更新後、実機用トークンで音声を要求せず状態取得がHTTP 200になることを確認しました。

## 2026-12-29の検証記録

- `python firmware/talos/build.py` でV1.2・V1.0/V1.1をビルド。付属Arduino_GFXのマクロ再定義とArduinoコアのUARTに警告がありました。旧版は既存機能維持用です。
- `python firmware/talos/test/host.py` で10ポーズ、半眼、瞬き、音量処理、重複・失効、ポーリング、Wi-Fi順序とバックオフ、電圧計算、長押し・二度押し・チャタリング、メモリ境界を検証。
- `python firmware/talos/test/provision.py` で模擬USBの複数SSID、ペアリングだけの更新、初期化コマンドを確認。
- `npm run check` は型検査と251件のテストが成功。認証拒否、設定権限、通知、再送、期限切れ、会話、画像形式・画素数・容量、音声失敗、公開クエスト概要を検証。`npm run talos:mock` も成功。
- `npm run build:talos` の成果物をChromiumの幅390pxで起動。10ポーズと台詞の一致、タッチ時の要確認、模擬マイクでの会話、模擬通知の祝福、口パク、待機への復帰を確認。3件ともOpen JTalkで生成した日本語PCMがWeb Audioで再生された。音声認識と返答はローカルの模擬APIを使用。ElevenLabsの声質は未評価。
- Chromiumで模擬Museの祝福を再生し、喜びの表情、口パク、自然終了時の `talos_spoke` 1件を確認。停止ボタンで中断した場合は完了イベントなし。V1.2の実機は未検証。
- 以前の検証で本番APIから[定型音声 · elevenlabs.io](audio/elevenlabs.io/README.md)を取得し、PCMの長さ、振幅、SD向けのパスを確認。起動6.32秒、通信断4.48秒、復帰4.88秒。
- `npm run demo` と `sha256sum --check SHA256SUMS` が成功。実機のバイナリ内の人格版と時刻を `v12-build-info.json` と照合。シミュレーターの版と時刻は `.build/talos-simulator/build-info.json` に記録。
- `flash.py` の初回・更新用ドライランで書き込み先とSHA-256を検証。SDの100枚は元データとのバイト一致を確認。

実際のNVS書き込みと読み戻し、Wi-Fi切断・再接続、SoftAPのスマホ接続、TLS通信、マイクのチャンネルと音量、カメラPID・向き、LCD・SDのSPI同時利用、タッチ座標、PMU、バッテリー、BLE、スリープ復帰、電流・温度、長時間稼働時のメモリは実機で確認してください。ブラウザでの動作はESP32の実測値に含めていません。
