# 閉域ネットワーク対応の変更点

本プロジェクトは、デジタル庁 [Query Expansion RAG API on CDK](https://github.com/digital-go-jp/genai-ai-api/tree/main/aws/query-expansion-rag) をベースに、閉域ネットワーク環境で動作するようにインフラアーキテクチャを変更したものです。

このドキュメントでは、元リポジトリからの変更内容とその設計意図を解説します。

## 変更の全体像

| 観点 | 元リポジトリ | 本プロジェクト |
|---|---|---|
| API の公開形態 | インターネット公開（Regional API Gateway） | VPC 内限定（Private API Gateway） |
| アクセス制限 | AWS WAF による IP アドレス / 国コード制限 | リソースポリシーによる VPC エンドポイント限定 |
| Lambda の配置 | VPC 外 | VPC 内（プライベートサブネット内） |
| AWS サービスへの通信 | インターネット経由 | VPC エンドポイント経由 |

元のアーキテクチャは「インターネット公開の API Gateway + WAF による IP アドレス制限」でしたが、これを「プライベートサブネットのみの VPC 内で完結する Private API Gateway」に置き換えています。

## 変更点 1: WAF スタックの削除

以下のファイルとパラメーターを削除しました。

- `lib/api-waf-stack.ts` / `lib/constructs/common-web-acl.ts`（および関連テスト）
- パラメーター `allowedIpV4AddressRanges` / `allowedIpV6AddressRanges` / `allowedCountryCodes`

削除した理由

1. Private REST API には WAFv2 を関連付けられない
2. そもそも閉域構成ではインターネット境界での IP アドレス制限が不要になる

IP アドレス制限の代わりに、後述の API Gateway リソースポリシーで「指定した VPC エンドポイントを通らないリクエストを全て拒否」することでアクセスを制御します。

## 変更点 2: NetworkStack の新設（`lib/network-stack.ts`）

閉域ネットワークの心臓部です。環境（`-dev` / `-stg` など）ごとに 1 つだけ作成され、全ての RAG API がこのネットワークを共有します。

### VPC の設計

- **プライベートサブネットを 2 AZ に作成。

synth 時の AWS アカウントへの問合わせ（context lookup）を避けるため、AZ は `ap-northeast-1a` / `ap-northeast-1c` にハードコードされています。デプロイ先は東京リージョン固定が前提です。

### セキュリティグループ

| SG | ルール |
|---|---|
| Lambda 用 SG | アウトバウンドのみ: 443/tcp を VPC CIDR（VPC エンドポイント向け）と VPN / Direct Connect 経由のオンプレミス向けに限定。インバウンドなし |
| エンドポイント用 SG | インバウンドのみ: Lambda 用 SG からの 443/tcp に限定（CIDR ではなく SG 参照で指定） |

### VPC エンドポイント

Lambda が必要とする AWS サービスへの経路を全て VPC エンドポイントで確保しています。

| VPC エンドポイント | 種類 | 用途 |
|---|---|---|
| S3 | Gateway | Knowledge Base データソース等へのアクセス |
| `bedrock-runtime` | Interface | Converse API（クエリ拡張・関連性評価・回答生成） |
| `bedrock-agent-runtime` | Interface | Knowledge Base の Retrieve（ベクトル検索） |
| `kms` | Interface | CMEK での暗号化・復号 |
| `logs` | Interface | Lambda のログ出力 |
| `execute-api` | Interface | Private API Gateway の呼び出し口 |

Interface 型は全て `privateDnsEnabled: true` です。標準のサービス DNS 名（例: `bedrock-runtime.ap-northeast-1.amazonaws.com`）が VPC 内ではエンドポイントのプライベート IP アドレスに解決されるため、Lambda のアプリケーションコードはエンドポイント URL の差替えなしにそのまま動作します。

`execute-api` エンドポイントは、他のエンドポイントが Lambda から AWS サービスへ出ていく経路なのに対し、「クライアントから API へ入ってくる」経路です。

## 変更点 3: Lambda の VPC 内配置（`lib/constructs/rag-lambda/index.ts`）

RAG 処理を行う Lambda 関数に `vpc` / `vpcSubnets` / `securityGroups` を追加し、プライベートサブネット内で実行されるようにしました。Bedrock・KMS・CloudWatch Logs・S3 への通信は全て VPC エンドポイント経由になります。

## 変更点 4: API Gateway の Private 化（`lib/rag-lambda-api-stack.ts`）

- エンドポイントタイプを `REGIONAL` から `PRIVATE` に変更し、`execute-api` VPC エンドポイントに関連付け。
- リソースポリシーを追加。全プリンシパルに `execute-api:Invoke` を許可した上で、`aws:SourceVpce` が指定の VPC エンドポイント ID と一致しないリクエストを全て Deny します。
- WAF 関連付け処理を削除し、cdk-nag の `AwsSolutions-APIG3`（WAF 未使用の警告）を「Private API には WAFv2 が使えず、リソースポリシーで代替している」という理由で抑制。

## 変更点 5: ベクトルストアを S3 Vectors 構成に切り替え（`parameter.ts`）

元リポジトリは Knowledge Base のベクトルストアとして複数の構成（OpenSearch Serverless の個別 CMEK 版 / 共有 CMEK 版、S3 Vectors 版）をあらかじめ用意しており、`parameter.ts` でどれをデプロイするか選択する設計です。本プロジェクトでは有効な設定を以下のように切り替えました。

```typescript
// 変更前（元リポジトリ）: OpenSearch Serverless + 共有 CMEK
"qeRagAppNamesWithSharedCmek": [ ... ]

// 変更後（本プロジェクト）: S3 Vectors
"qeRagAppNamesWithS3Vectors": [ ... ]
```

`lib/rag-s3vectors-kb-stack.ts` 自体は元リポジトリに含まれていたものをそのまま使用しており、コードの改変はありません。

## その他の変更

- `stack-input.ts` に `vpcCidr` パラメーターを追加（CIDR 形式のバリデーション付き、デフォルト `10.130.0.0/20`）
- WAF 関連テストを削除し、`network-stack.test.ts` を新規追加。`rag-lambda-api-stack.test.ts` は Private API 構成の検証に書換え
- `cdk.json` の `apiLambdaIntegrationTimeout` を 180 秒から 29 秒（API Gateway のデフォルト最小値）に変更（AWS 側に上限緩和申請を出せば 180 秒に設定することは可能です）