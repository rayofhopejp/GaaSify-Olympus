# ADR-0017 支出の照合とTheiaの閲覧権限

2026-12-28。注文とカード利用の二重計上を防ぎ、本人が元の判断を確認して修正できるようにする。

## 支出

メール分類のv2契約に任意項目を追加する。旧データを読み込めるようにし、AIの新しい出力では通知種別と店名を必須のnullable項目にする。店名の原文一致、通知種別の根拠、明示の取引時刻と検証済み金額を確認する。店名はNFKC正規化、空白の統一、小文字化の後にハッシュ化する。ハッシュは照合用であり、匿名化を保証しない。

店名ハッシュ、取引時刻、通貨、最小通貨単位の金額からDUP#のキーを作る。最初の支出と反対種別の1件だけを重複とする。同種の再来や複数候補は曖昧として以降の自動除外を止める。支出、索引、メール処理結果、案件と通知を条件付きで一括保存する。競合した処理は再試行時に最新の索引を読む。古い記録の自動適用は行わず、Theiaで同額の候補を表示する。

## 確認と訂正

MAIL#の保留を本人だけに提示する。REVIEW#の解決記録と手動支出を同じトランザクションで作成する。元の裁定はCASE#に保持し、THEIACORR#の追記履歴をTheiaで合成する。操作IDと版を検証し、同じ操作の再送と古い版の上書きを防ぐ。これらの記録は明示削除の対象とする。

## アカウント

Cognitoの固定ユーザーtheiaとfamilyを使い、パスワード照合が1件だけ成功した場合にその権限を発行する。家族は記録と共有メモリの閲覧、同じアカウントのセッションの管理に限定する。既存のTHEIACHATを本人用とし、共有はTHEIACHAT#SHAREDに分離する。版にも範囲を含める。

ログインから30日で固定失効する。DynamoDBのTTLは後片付けに使い、期限判定は各APIで行う。旧セッションは再認証を求める。端末一覧にはセッションの秘密値を含めない。

公式資料の確認日 2026-12-28

- [Cognito AdminInitiateAuth](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_AdminInitiateAuth.html)
- [Cognito AdminCreateUser](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_AdminCreateUser.html)
- [DynamoDB TTL](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html)

初回の検証とその後の更新は[デプロイ履歴](../deployment.md)を参照。
