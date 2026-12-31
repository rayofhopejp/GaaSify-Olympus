# GaaSify Talos — Display Assets v2

素材の参照先は `assets/gaasify-assets/talos/` です。取得後に `img/preview.html` を開けます。

GaaSifyちゃんの[原画](https://github.com/rayofhopejp/GaaSify-assets/blob/64493cd97181d9b6f4d57dee9a0762dcc33ec9af/art/original.png)と[表情の参照シート](https://github.com/rayofhopejp/GaaSify-assets/blob/64493cd97181d9b6f4d57dee9a0762dcc33ec9af/reference/gaasify-chan.png)は、Olympusが固定した版のGaaSify-assetsで確認できます。

> GaaSify — rayofhopejp / [GaaSify-assets](https://github.com/rayofhopejp/GaaSify-assets) / [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

10種類の基本ポーズと、各ポーズの目3段階 × 口3段階の全9通り（90フレーム）を収録。

## フォルダ構成

- `png/{state}.png`: 基本ポーズ10枚。従来6枚はv1と同一のPNG。
- `png/{state}/eyes_{eyes}__mouth_{mouth}.png`: 90差分、240×240のRGBA PNG（背景透過）。
- `rgb565/`: PNGと同名・同階層のRGB565生データ100枚。
- `atlas/{state}.png`: 720×720の3×3アトラス。上からopen/half/closed、左からclosed/small/wide。
- `manifest.json`: ポーズ、差分、デフォルトの目と口、座標など。
- `preview.html`: 展開してブラウザーで開くとアニメーションのプレビューが可能。ネット接続不要。

## ポーズ

| ID | 意味 | ID | 意味 |
|---|---|---|---|
| normal | 通常 | idle | 待機 |
| review | 要確認・ぷくっと怒る | thinking | 考え中 |
| happy | 喜び | encourage | 励まし |
| sleep | 睡眠 | listen | 傾聴 |
| capture | 撮影 | error | エラー |

## 状態

eyes: open / half / closed
mouth: closed / small / wide

例: `rgb565/listen/eyes_half__mouth_small.rgb565`

基本ポーズの絵は維持し、差分は同じ姿勢の生成シートから切り出し、透明領域に基づいて中央に位置合わせしています。極小の輪郭差はあります。滑らかな動きのため、連続アニメーション時には同一ポーズの9差分を使い、基本ポーズと混ぜないことを推奨します。

## RGB565仕様

- 240×240、ヘッダーなし、1ピクセル16bit、行優先
- 左上始点、左→右、上→下
- little-endian
- 1枚 115200 bytes (112.5 KiB)
- #09071D にアルファ合成済み（RGB565には透過チャネルなし）
- 全100枚の未圧縮合計11,520,000 bytes。microSDに保存するか、PNGをフラッシュに保存して必要時にデコードする構成を推奨。
- 1ポーズ9枚なら1,036,800 bytes。PSRAMにキャッシュする設計が可能ですが、カメラ等とのメモリ競合を考慮してください。
- ディスプレイドライバによってはバイトスワップ、RGB/BGR切替が必要です。実機で確認してください。

## アニメーション例

瞬き: open → half → closed → half → open
口パク: closed → small → wide → small → closed

目と口を独立した状態として管理し、その組合せのファイルを表示するだけで同時に瞬きと口パクを実現できます。実機での表示速度、音声同期、バイト順は未検証です。
