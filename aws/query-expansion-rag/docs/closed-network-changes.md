# 閉域ネットワーク対応の変更点

本プロジェクトは、デジタル庁 [Query Expansion RAG API on CDK](https://github.com/digital-go-jp/genai-ai-api/tree/main/aws/query-expansion-rag) をベースに、閉域ネットワーク環境で動作するようにインフラアーキテクチャを変更したものです。

このドキュメントでは、元リポジトリからの変更内容とその設計意図を解説します。

なお、上流の更新に追従しやすくするため、**上流ファイルへの変更は追加のみ（additive）に抑え、
閉域構成固有のコードは fork 専用ファイルに分離**しています。上流ファイルに閉域用の
props を渡さなければ上流とまったく同じ挙動になります。ファイルの所有区分とマージ手順は
[UPSTREAM.md](UPSTREAM.md) を参照してください。
デプロイ・破棄の際の注意点は [operations.md](operations.md) にまとめています。

## 変更の全体像

| 観点 | 元リポジトリ | 本プロジェクト |
|---|---|---|
| API の公開形態 | インターネット公開（Regional API Gateway） | VPC 内限定（Private API Gateway） |
| アクセス制限 | AWS WAF による IP アドレス / 国コード制限 | リソースポリシーによる VPC エンドポイント限定 |
| Lambda の配置 | VPC 外 | VPC 内（プライベートサブネット内） |
| VPC | — | 新規作成、または既存 VPC への相乗り（選択可） |
| AWS サービスへの通信 | インターネット経由 | VPC エンドポイント経由 |

元のアーキテクチャは「インターネット公開の API Gateway + WAF による IP アドレス制限」でしたが、これを「プライベートサブネットのみの VPC 内で完結する Private API Gateway」に置き換えています。

## 変更点 1: WAF スタックを使わない

閉域構成では WAF を使いません。理由は以下の 2 点です。

1. Private REST API には WAFv2 を関連付けられない
2. そもそも閉域構成ではインターネット境界での IP アドレス制限が不要になる

IP アドレス制限の代わりに、後述の API Gateway リソースポリシーで「指定した VPC エンドポイントを通らないリクエストを全て拒否」することでアクセスを制御します。

ただし `lib/api-waf-stack.ts` / `lib/constructs/common-web-acl.ts` とその関連テスト、および
パラメーター `allowedIpV4AddressRanges` / `allowedIpV6AddressRanges` / `allowedCountryCodes` は
**削除せず上流のまま残しています**。上流ファイルを削除すると、上流がそのファイルを更新するたびに
modify/delete 衝突が発生するためです。閉域構成のエントリポイントがこれらを呼ばないだけです。

## 変更点 2: NetworkStack の新設（`lib/network-stack.ts`）

閉域ネットワークの心臓部です。環境（`-dev` / `-stg` など）ごとに 1 つだけ作成され、全ての RAG API がこのネットワークを共有します。

### 2 つのモード

`existingVpc` パラメータの有無で、ネットワークの作り方が切り替わります。

| | 新規 VPC モード（既定） | 既存 VPC モード |
|---|---|---|
| 条件 | `existingVpc` 未指定 | `existingVpc` を指定 |
| VPC | 新規作成（`vpcCidr`） | 作成しない。既存 VPC に相乗り |
| サブネット | VPC 内に隔離サブネットを 2 AZ 分自動割当 | 既存 VPC 内に、指定した CIDR / AZ で新規作成 |
| ルートテーブル | VPC 作成時に自動生成 | サブネットごとに新規作成（local ルートのみ） |
| フローログ | VPC 単位 | サブネット単位 |

どちらのモードでも context lookup は行いません。既存 VPC モードでは VPC ID・CIDR・AZ・サブネット CIDR を全てパラメータで明示し、`ec2.Vpc.fromVpcAttributes` で参照します。新規 VPC モードでは AZ を `ap-northeast-1a` / `ap-northeast-1c` にハードコードしています。いずれもデプロイ先は東京リージョン固定が前提です。

### 既存 VPC モードの設計意図

既存 VPC に**サブネットだけを新規作成する**構成にしており、相乗り先の設定は一切変更しません。

- ルートテーブルはサブネットごとに新規作成し、local ルート以外を持ちません。既存 VPC のルーティングに影響を与えず、Lambda の通信先も同一 VPC 内の VPC エンドポイントに限定されます。
- VPC フローログは相乗り先の管理下にあるため触らず、自分で作成したサブネット単位で取得します。
- 作成したサブネットは `ec2.Vpc.fromVpcAttributes` の `isolatedSubnetIds` として登録します。これにより、上流の `rag-lambda/index.ts` が指定している `vpcSubnets: { subnetType: PRIVATE_ISOLATED }` がこのサブネットを選択するため、**上流ファイルを変更せずに済みます**。

サブネット CIDR は既存 VPC の空き空間から手動で割り当てる必要があります。

なお、Lambda 用 SG にはオンプレミス向け（`10.0.0.0/8`）の egress ルールがありますが、ルートテーブルが local ルートのみのため、実際に疎通させるには Transit Gateway 等へのルート追加が別途必要です。

### VPC エンドポイントの再利用

既存 VPC に同一サービスの VPC エンドポイントが `privateDnsEnabled` で既に存在する場合、2 つ目は作成できません（1 VPC・1 サービスにつき 1 つまで）。この場合は `vpcEndpointIds` で既存のエンドポイント ID を指定すると、そのサービスのエンドポイントを新規作成せず既存のものを再利用します。サービスごとに個別に指定できるため、足りないものだけを作成できます。

`execute-api` のエンドポイント ID は API Gateway のリソースポリシー（`aws:SourceVpce` による制限）とエンドポイント設定で直接使用されるため、再利用する場合は必ず ID の指定が必要です。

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

`RagLambdaProps` に **optional** な `vpc` / `securityGroup` を追加し、指定された場合のみ
Lambda 関数に `vpc` / `vpcSubnets`（`PRIVATE_ISOLATED`）/ `securityGroups` を設定します。
未指定なら上流どおり VPC 外で実行されます。Bedrock・KMS・CloudWatch Logs・S3 への通信は
全て VPC エンドポイント経由になります。

## 変更点 4: API Gateway の Private 化（`lib/rag-lambda-api-stack.ts`）

`RagLambdaApiStackProps` に **optional** な `vpc` / `lambdaSecurityGroup` / `executeApiVpcEndpoint`
を追加し、`webAclArn` を optional に変更しました。`executeApiVpcEndpoint` が渡された場合のみ
以下が有効になります。

- エンドポイントタイプを `PRIVATE` にし、`execute-api` VPC エンドポイントに関連付け。
- リソースポリシーを追加。全プリンシパルに `execute-api:Invoke` を許可した上で、`aws:SourceVpce` が指定の VPC エンドポイント ID と一致しないリクエストを全て Deny します。
- cdk-nag の `AwsSolutions-APIG3`（WAF 未使用の警告）を「Private API には WAFv2 が使えず、リソースポリシーで代替している」という理由で抑制。

`webAclArn` が渡された場合のみ WAF を関連付けます。したがって上流のエントリポイント
（`bin/qe-rag-apis.ts`）からこのスタックを使う限り、挙動は上流と完全に同一です。

## 変更点 5: 閉域構成用エントリポイントの新設（`bin/qe-rag-apis-closed.ts`）

上流の `bin/qe-rag-apis.ts` を一切変更せずに残すため、閉域構成の配線だけを別ファイルに
分離しました。`cdk.json` の `app` はこちらを指しています。上流の bin との差分は
「`ApiWafStack` の代わりに `NetworkStack` を作る」「`RagLambdaApiStack` に `webAclArn` ではなく
閉域用 props を渡す」の 2 点のみです。

## 変更点 6: デプロイ設定を `parameter.local.ts` に分離

元リポジトリは `parameter.ts` の `deploy_envs` にサンプル値をインラインで持ち、そこを直接
編集する設計です。ここを直接書き換えると上流がサンプルを更新するたびに衝突するため、
本プロジェクトでは `deploy_envs` を fork 専用の `parameter.local.ts` に移し、`parameter.ts`
側は import 1 行のみにしました。`cdk.json` の `context` は上流と完全一致のまま維持しています
（`app` の 1 行だけが差分）。

ベクトルストアの構成もここで選択しています。元リポジトリは複数の構成（OpenSearch Serverless
の個別 CMEK 版 / 共有 CMEK 版、S3 Vectors 版）を用意しており、本プロジェクトでは
`qeRagAppNamesWithS3Vectors` を使用します。`lib/rag-s3vectors-kb-stack.ts` 自体は
元リポジトリのものをそのまま使用しており、コードの改変はありません。

`parameter.local.ts` で設定している主な値:

| 項目 | 値 |
|---|---|
| `qeRagAppNamesWithS3Vectors` | S3 Vectors バックエンドのアプリ定義 |
| `switchRoleName` | SSO スイッチロール名 |
| `vpcCidr` | 新規 VPC モードで作成する VPC の CIDR |
| `existingVpc` | 既存 VPC に相乗りする場合の VPC ID・CIDR・サブネット定義（省略時は新規 VPC モード） |
| `vpcEndpointIds` | 既存の VPC エンドポイントを再利用する場合のサービスごとの ID |
| `apiLambdaIntegrationTimeout` | API Gateway 統合タイムアウト（秒） |
| `logLevel` | ログレベル |

## その他の変更

- `stack-input.ts` に `vpcCidr` パラメーターを追加（CIDR 形式のバリデーション付き、デフォルト `10.130.0.0/20`）
- WAF 関連テストは上流のまま残し、`network-stack.test.ts` と `rag-lambda-api-stack.closed.test.ts` を新規追加。上流の `rag-lambda-api-stack.test.ts` は上流のまま（＝上流の挙動が壊れていないことの回帰テストとして機能する）
- `apiLambdaIntegrationTimeout` を `parameter.local.ts` で設定。AWS 既定の上限は 29 秒で、上限緩和申請が承認されればそれ以上を指定できる（`stack-input.ts` のバリデーションは min 29 / max 300）
- 検証用の `lib/test-client-stack.ts` は、上流の `rag-lambda/index.ts` と同じく `logs.LogGroup` を明示的に作成して `removalPolicy: DESTROY` を指定している（`logRetention` を使うとロググループが CloudFormation 管理外になり、destroy 後に残ってしまうため）
- `jest.config.ts` で `test/integration/` を除外。`test/integration/cfn-equivalence.test.ts` は
  `test/snapshots/baseline/` に置かれた事前生成テンプレートを読みますが、この成果物は上流に
  コミットされておらず上流でも失敗します。ファイル自体は衝突回避のため削除せず残しています