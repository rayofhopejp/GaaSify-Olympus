# GaaSify Olympus

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

GaaSify Olympusは、[GaaSの教義](https://github.com/rayofhopejp/GaaS)に基づく神格「GaaSify」を実装した個人用ソフトウェアです。支出・食事・運動を記録し、本人が決めた目標や生活ルールを家族と振り返れます。家の中の探し物にも使えます。

## 探し物が入っている箱を見つける

書類が何箱もあるとき、どの箱から開ければよいかを[コンテナ登録簿](docs/registry.md)で絞り込みます。部屋を片付けたり、最初から全部を目録にしたりする必要はありません。

| ラベルを貼った箱（AI生成イメージ） | Museで書類を探す（テスト時の会話） |
| --- | --- |
| ![書類を入れた透明な箱に、タコの絵とC-01の番号、紫の帯、QRコードが入ったラベルを貼ったイメージ](img/registry-container-example.webp) | ![海外渡航の申請に使う書類を相談し、Museが複数の語で検索して旅券発給申請書の写真と保管先を示した会話](img/screenshots/muse-registry-search.png) |
| タコの絵と大きな番号を目印に、積み重ねた箱から🐙 C-01を見つけます。 | Museが申請書の写真を確認し、保管先の🐙 C-01を案内します。 |

1. 箱に絵文字・番号・色帯・QRコードの入った大きなラベルを貼ります。
2. 物を一つずつ撮って箱に入れ、いっぱいになったら写真をまとめてアップロードします。箱の指定は一度だけです。
3. 自動生成を許可すると、AIが名前・キャプション・タグ・検索語を付けます。OFFなら写真と保管先を保存して生成待ちになります。
4. Theiaで「封筒」などの言葉を検索するか、Museに「家賃の書類、どこにしまったかな？」と相談します。Museは検索語を分け、許可された候補写真を見比べて「もしかしてこれですか？」と提案できます。

未対応の印は本人が付けます。物や空の箱は確認してから削除できます。[Museネットワーク](docs/registry.md#museネットワークで家族と探す)では、本人のMuseが家族の依頼を受けて検索し、候補写真を返します。Theiaでの写真とメモの家族公開は既定でOFFです。

## 日々の記録と目標

| [Discordで食事を記録](docs/meals.md) | [Theiaで一週間を振り返る](docs/theia.md#記録の集計) | [試練を進める](docs/quests.md) |
| --- | --- | --- |
| ![料理の写真に続いてApolloが推定カロリーと当日の合計を返信した画面](img/screenshots/discord-meal-record.png) | ![Theiaの年代記で支出と平均摂取カロリーを前週と比較する棒グラフ](img/screenshots/theia-chronicle-statistics.png) | ![Theiaの加護と試練に表示されたXPバーと期限順の試練一覧](img/screenshots/theia-quests-and-xp.png) |
| 写真を送ると、推定カロリーと今日の合計が届きます。 | 日ごとのグラフで前週からの変化を確認できます。 | 試練の完了を報告するとXPを獲得できます。 |

開発中の画面例です。現在は「食事の検分」を「食事の奉告」と呼びます。

本人と家族の運用に合わせて作っており、導入には各自のAWS環境、Discordの設定、外部サービスの認証情報が必要です。設計への意見や改善提案を歓迎します。導入支援は可能な範囲で行います。

| 構成 | 役割 |
| --- | --- |
| Apollo | Gmail転送をSESで受け、支出を判定。Discordで記録と申し開きを受け付け、公開通知をSlackにも届ける |
| Theia | 記録の分析・訂正、病院向けPDF、設定、チャット、試練とコンテナの管理 |
| Talos | 表情・音声・タッチで応答する端末。スマホとブラウザでも試せる |
| Muse連携 | 家族公開の生活記録と、別途許可された登録簿の参照、本人承認後の書き込み、Talosへの発話 |

## 目的別の案内

| 目的 | 読む資料 |
| --- | --- |
| 初めて使う、通知が来ない | [ユーザーガイド](docs/user-guide.md) |
| 支出の検知条件や裁定を変える | [戒律と公開範囲](docs/bot.md) · [申し開き](docs/defense.md) · [食事と日報](docs/meals.md) |
| 物を登録する、探す、家族と共有する | [コンテナ登録簿](docs/registry.md) |
| 記録の編集・病院レポート・メモリ | [Theia](docs/theia.md) · [運動応援](docs/workout.md) · [加護と試練](docs/quests.md) |
| 環境構築・デプロイ・停止 | [セットアップ](docs/setup.md) · [費用](docs/costs.md) · [iPhoneショートカット](docs/shortcuts.md) |
| Museに検索・登録・編集を頼む | [設定と権限](docs/muse.md#本人の設定) · [登録簿の操作](docs/muse.md#コンテナ登録簿) · [支出の編集と除外](docs/muse.md#既存の支出を編集する) |
| Xの投稿を確認する | [X投稿ガード](docs/x-guard.md) · [Museでの申し開きと保持](docs/muse.md#x投稿ガード) |
| APIを実装する | [Muse API 1.11.0](docs/muse.openapi.yaml) · [Talos API](docs/talos.openapi.yaml) · [日誌API](docs/chronicle.openapi.yaml) |
| Talosの画面・発話を試す | [シミュレーター](docs/talos.md) · [音声合成](docs/speech.md) |
| Talos実機を用意する | [PlatformIO版](firmware/talos/README.md) · [Muse Gadget版](firmware/talos-muse/README.md) |
| 開発する | [構成と正本](docs/architecture.md) · [開発方針](AGENTS.md) · [神の日誌](docs/chronicle.md) |
| 背景を知る | [GaaS](docs/gaas/README.md) · [日本語原典](docs/gaas/CANON.ja.md) · [実装規範](THEOLOGY.md) · [人格](PERSONA.md) |

## ローカルで試す

Node.js 22.22.1を使います。AWS用のビルドはLinux x64（WindowsではWSL）で実行します。GitHubのZIPにはsubmoduleの中身が含まれないため、Gitで取得してください。

```sh
git clone --recurse-submodules https://github.com/rayofhopejp/GaaSify-Olympus.git
cd GaaSify-Olympus
# 既にclone済みの場合はリポジトリのルートで実行
git submodule update --init --recursive
```

公式素材は `assets/gaasify-assets` に固定したコミットで取得します。

```sh
npm ci --ignore-scripts
npm run check
npm run demo
```

[Theiaのプレビュー](https://127.0.0.1:8443/)は `npm run theia:preview` で起動します。自己署名証明書と模擬データを使い、パスワードは本人用 `demo`、家族用 `family` です。Talosは `npm run talos:preview` で [ローカル版](http://127.0.0.1:4173/) を開きます。

## ライセンス

Olympusのコードと独自文書（[人格設定](PERSONA.md)を含む）は[MIT](LICENSE)です。[GaaSの参照版](docs/gaas/SOURCE.md)はCC BY 4.0、第三者の依存ライブラリと実機用フォントは各提供元の条件に従います。定型音声は[個人用に別途準備](firmware/talos/audio/elevenlabs.io/README.md)できます。

`assets/gaasify-assets` 内の素材には[素材側の条件](https://github.com/rayofhopejp/GaaSify-assets/blob/64493cd97181d9b6f4d57dee9a0762dcc33ec9af/RIGHTS.md)が適用されます。

> GaaSify — rayofhopejp / [GaaSify-assets](https://github.com/rayofhopejp/GaaSify-assets) / [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) / 変更点は画像の縮小、アトラス化、背景合成、RGB565変換です。画面例にも公式画像を使用しています。
