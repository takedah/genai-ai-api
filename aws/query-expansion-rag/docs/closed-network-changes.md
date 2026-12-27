# 閉域ネットワーク対応の変更点

本 fork は上流（digital-go-jp/genai-ai-api）の [Query Expansion RAG API on CDK](https://github.com/digital-go-jp/genai-ai-api/tree/main/aws/query-expansion-rag) をベースに、閉域ネットワーク環境で動作するようにインフラアーキテクチャを変更したものです。

このドキュメントでは上流からの変更内容とその設計意図を説明します。

上流の更新に追従しやすくするため、上流ファイルへの変更は追加のみ（additive）に抑え、閉域構成固有のコードは fork 専用ファイルに分離しています。上流ファイルに閉域用の props を渡さなければ、上流とまったく同じ挙動になります。

関連ドキュメントは次の 2 つです。

- [UPSTREAM.md](UPSTREAM.md): ファイルの所有区分と、上流の更新を取り込む手順
- [operations.md](operations.md): セットアップ、デプロイ、疎通確認、破棄の手順と注意点

## 変更の全体像

| 観点 | 上流 | 本 fork |
|---|---|---|
| API の公開形態 | インターネット公開（Regional API Gateway） | VPC 内限定（Private API Gateway） |
| アクセス制限 | AWS WAF による IP アドレス / 国コード制限 | リソースポリシーによる VPC エンドポイント限定 |
| Lambda の配置 | VPC 外 | VPC 内（隔離サブネット内） |
| VPC | なし | 新規作成、または既存 VPC への相乗り（選択可） |
| AWS サービスへの通信 | インターネット経由 | VPC エンドポイント経由 |

上流のアーキテクチャは「インターネット公開の API Gateway + WAF による IP アドレス制限」です。本 fork ではこれを「プライベートサブネットのみの VPC 内で完結する Private API Gateway」に置き換えています。

閉域化の対象は、API の呼び出し経路と、RAG Lambda から AWS サービスへの通信経路です。ベクトルストアに OpenSearch Serverless を使う場合、コレクションは上流と同じく公開ネットワークから接続できる設定のままです。詳しくは「[ベクトルストアの選択](#ベクトルストアの選択)」を参照してください。

通信の向きは次の図のとおりです。

```mermaid
flowchart LR
    subgraph callers["呼び出し側"]
        client["同一 VPC 内のクライアント（TestClientStack など）"]
        remote["別 VPC・オンプレミスのクライアント"]
    end

    subgraph isolated["隔離サブネット（新規 VPC または既存 VPC 内）"]
        execEp["execute-api Interface エンドポイント"]
        ragLambda["RAG Lambda"]
        bedrockEp["Interface エンドポイント（bedrock-runtime / bedrock-agent-runtime）"]
        otherEps["Interface エンドポイント（kms / logs）"]
        s3Ep["S3 Gateway エンドポイント（ルートテーブルに関連付け）"]
    end

    otherEp["別 VPC の execute-api エンドポイント（追加で許可した ID のみ）"]

    subgraph managed["AWS マネージドサービス"]
        apigw["Private API Gateway（aws:SourceVpce による制限 + x-api-key 必須）"]
        converse["Bedrock Converse API"]
        kb["Bedrock Knowledge Base"]
        kmsLogs["KMS / CloudWatch Logs"]
        s3["S3 データソースバケット"]
        vector["ベクトルストア（S3 Vectors または OpenSearch Serverless）"]
    end

    client -->|"HTTPS"| execEp
    remote -->|"HTTPS"| otherEp
    execEp --> apigw
    otherEp --> apigw
    apigw -->|"Lambda 統合"| ragLambda
    ragLambda -->|"443/tcp"| bedrockEp
    bedrockEp --> converse
    bedrockEp -->|"RetrieveAndGenerate"| kb
    ragLambda -.->|"現在は未使用"| otherEps
    otherEps -.-> kmsLogs
    ragLambda -.->|"現在は未使用"| s3Ep
    s3Ep -.-> s3
    kb -->|"データソースの読み取り"| s3
    kb -->|"ベクトルの登録と検索"| vector
```

点線は、エンドポイントを作成しているものの、現在の RAG Lambda のコードが使っていない経路です。RAG Lambda が直接呼び出すのは Bedrock の 2 つの API だけです。Lambda のログは Lambda サービスが CloudWatch Logs に送るため、`logs` エンドポイントを通りません。

Knowledge Base から S3 データソースバケットとベクトルストアへの通信は、Bedrock サービスが AWS 側で行います。この通信は VPC を通りません。

既存の Interface エンドポイントを再利用する場合、そのエンドポイントは図の隔離サブネットではなく、既存 VPC の別のサブネットにあります。

## 変更点 1: WAF スタックを使わない

閉域構成では WAF を使いません。上流の WAF はインターネットからのアクセスを IP アドレスと国コードで制限するためのものです。本 fork の API はインターネットに公開されないため、この制限は不要です。

代わりに、後述の API Gateway リソースポリシーで「指定した VPC エンドポイントを通らないリクエストを全て拒否」することでアクセスを制御します。

ただし、`lib/api-waf-stack.ts` と `lib/constructs/common-web-acl.ts`、その関連テスト、およびパラメータ `allowedIpV4AddressRanges` / `allowedIpV6AddressRanges` / `allowedCountryCodes` は、削除せず上流のまま残しています。上流ファイルを削除すると、上流がそのファイルを更新するたびに modify/delete 衝突が発生するためです。閉域構成のエントリポイントはこれらを呼び出しません。

## 変更点 2: NetworkStack の新設（`lib/network-stack.ts`）

`NetworkStack` は、閉域ネットワークを構成する VPC（またはサブネット）、セキュリティグループ、VPC エンドポイントを作成します。環境（`-dev` / `-stg` など）ごとに 1 つだけ作成され、全ての RAG API がこのネットワークを共有します。

### 2 つのモード

`existingVpc` パラメータの有無で、ネットワークの作り方が切り替わります。

| 項目 | 新規 VPC モード（既定） | 既存 VPC モード |
|---|---|---|
| 条件 | `existingVpc` 未指定 | `existingVpc` を指定 |
| VPC | 新規作成（`vpcCidr`） | 作成しない。既存 VPC に相乗り |
| サブネット | VPC 内に隔離サブネットを 2 AZ 分自動割当 | 既存 VPC 内に、指定した CIDR / AZ で新規作成 |
| ルートテーブル | VPC 作成時に自動生成 | サブネットごとに新規作成 |
| フローログ | VPC 単位 | サブネット単位 |

どちらのモードでも、ルートテーブルにあるのは local ルートと、S3 Gateway エンドポイントを作成した場合の S3 向けルートだけです。

また、どちらのモードでも context lookup は行いません。既存 VPC モードでは VPC ID・CIDR・AZ・サブネット CIDR を全てパラメータで明示し、`ec2.Vpc.fromVpcAttributes` で参照します。新規 VPC モードでは AZ を `ap-northeast-1a` / `ap-northeast-1c` にハードコードしています。いずれもデプロイ先は東京リージョン固定が前提です。

### 既存 VPC モードの設計意図

既存 VPC にサブネットだけを新規作成する構成にしており、相乗り先のルーティングやフローログの設定は変更しません。

- ルートテーブルはサブネットごとに新規作成します。既存 VPC のルーティングに影響を与えず、Lambda の通信先は同一 VPC 内の 443/tcp に限られます。VPC エンドポイント以外でも、相手側の SG が許可していれば、同じ VPC にある他のリソースに接続できます。
- VPC フローログは相乗り先の管理下にあるため変更せず、本 fork が作成したサブネット単位で取得します。
- 作成したサブネットは `ec2.Vpc.fromVpcAttributes` の `isolatedSubnetIds` として登録します。`rag-lambda/index.ts` が指定している `vpcSubnets: { subnetType: PRIVATE_ISOLATED }` がこのサブネットを選択するため、モードごとにコードを分ける必要がありません。

サブネット CIDR は既存 VPC の空き空間から手動で割り当てる必要があります。

Interface エンドポイントを新規作成した場合は、同じ VPC にある他のシステムの名前解決も変わります。`privateDnsEnabled: true` で作成するため、該当するサービスの DNS 名が、VPC 全体で新しいエンドポイントのプライベート IP アドレスに解決されるようになります。

特に影響が大きいのは `execute-api` です。プライベート DNS を有効にした `execute-api` エンドポイントを作成すると、同じ VPC からは公開 API（Regional またはエッジ最適化）の既定の URL に接続できなくなります。同じ VPC に公開 API を呼び出すシステムがないかを、デプロイする前に確認してください。

### セキュリティグループ

| SG | 方向 | 許可するルール |
|---|---|---|
| Lambda 用 SG | アウトバウンド | 443/tcp を VPC CIDR（`vpcCidr` または `existingVpc.vpcCidrBlock`）宛てに許可（VPC エンドポイント向け） |
| Lambda 用 SG | アウトバウンド | 443/tcp を `10.0.0.0/8` 宛てに許可（VPN / Direct Connect 経由のオンプレミス向け） |
| エンドポイント用 SG | インバウンド | 443/tcp を Lambda 用 SG から許可（SG 参照で指定） |
| エンドポイント用 SG | インバウンド | 443/tcp を VPC CIDR から許可（CDK の `addInterfaceEndpoint` が既定で追加） |

Lambda 用 SG にインバウンドのルールはありません。

オンプレミス向けのアウトバウンドルールはありますが、隔離サブネットのルートテーブルにはオンプレミスへのルートがありません。実際に通信させるには、Transit Gateway 等へのルート追加が別途必要です。

エンドポイント用 SG が VPC CIDR からの通信も許可するため、同一 VPC 内のクライアントは Lambda 用 SG を付けなくても `execute-api` エンドポイントに接続できます。VPC CIDR の外にあるクライアントがこのエンドポイントに直接接続するには、SG のルールと経路の追加が別途必要です。

### VPC エンドポイント

隔離サブネットから AWS サービスへの経路を VPC エンドポイントで用意しています。

| VPC エンドポイント | 種類 | 用途 |
|---|---|---|
| `bedrock-runtime` | Interface | Converse API（クエリ拡張・関連性評価・回答生成） |
| `bedrock-agent-runtime` | Interface | Knowledge Base の `RetrieveAndGenerate`（ベクトル検索と、検索結果に基づく生成） |
| `kms` | Interface | KMS の API への経路（現在の RAG Lambda は使用していません） |
| `logs` | Interface | CloudWatch Logs の API への経路（現在の RAG Lambda は使用していません） |
| `execute-api` | Interface | クライアントから Private API Gateway への接続 |
| S3 | Gateway | 隔離サブネットから S3 への経路（現在の RAG Lambda は使用していません） |

`execute-api` 以外のエンドポイントは Lambda から AWS サービスへ出ていく通信のためのものです。`execute-api` エンドポイントだけはクライアントから API へ入ってくる通信に使います。

Interface 型は全て `privateDnsEnabled: true` です。標準のサービス DNS 名（例: `bedrock-runtime.ap-northeast-1.amazonaws.com`）が VPC 内ではエンドポイントのプライベート IP アドレスに解決されるため、Lambda のアプリケーションコードはエンドポイント URL を差し替えずにそのまま動作します。

#### S3 Gateway エンドポイントの役割

S3 Gateway エンドポイントは無料のため、隔離サブネットのルートテーブルに標準で追加しています。ただし、現在の RAG Lambda は S3 の API を直接呼びません。Knowledge Base のデータソースの読み取りは、Bedrock サービスが `KnowledgeBaseRole` を使って VPC の外から行います。

将来 Lambda から S3 へ直接アクセスする場合は、Lambda 用 SG に、S3 のプレフィックスリスト宛ての 443/tcp を許可するアウトバウンドルールを追加する必要があります。

#### クロスリージョン推論プロファイルと VPC エンドポイント

国内のクロスリージョン推論プロファイル（`jp.*`）は、東京（`ap-northeast-1`）と大阪（`ap-northeast-3`）のモデルを使用します。`cdk.json` の `bedrockRegions` に両リージョンを指定しているのは、Lambda の IAM ポリシーで両リージョンのモデルの呼び出しを許可するためです。

この場合も、Lambda が API を呼び出す先は東京リージョンの `bedrock-runtime` エンドポイントです。東京と大阪の間の振り分けは AWS の内部で行われるため、大阪リージョンに VPC エンドポイントを作成する必要はありません。

### VPC エンドポイントの再利用

同じサービスについて、プライベート DNS を有効にした Interface エンドポイントを、同じ VPC にもう 1 つ作成することはできません。本 fork が作成する Interface エンドポイントは全てプライベート DNS を有効にするため、既存 VPC に同じ条件のエンドポイントがあると作成に失敗します。この場合は、`vpcEndpointIds` に既存のエンドポイント ID を指定すると、そのサービスのエンドポイントを新規作成せず既存のものを再利用します。サービスごとに個別に指定できるため、足りないものだけを作成できます。

`execute-api` のエンドポイント ID は API Gateway のリソースポリシー（`aws:SourceVpce` による制限）とエンドポイント設定で直接使用されます。そのため、再利用する場合は必ず ID を指定する必要があります。

再利用するときは、次の 3 点に注意してください。

- 再利用する Interface エンドポイントには、`NetworkStack` のエンドポイント用 SG は付きません。既存エンドポイント側の SG で、本 fork が作成するサブネットの CIDR（または VPC CIDR、Lambda 用 SG）からの 443/tcp のインバウンドが許可されている必要があります。`execute-api` を再利用する場合は、API を呼び出すクライアントからの 443/tcp も許可されている必要があります。
- 再利用する Interface エンドポイントのプライベート DNS とエンドポイントポリシーは、本 fork では変更しません。プライベート DNS が有効で、エンドポイントポリシーが必要な操作を許可している必要があります。
- `vpcEndpointIds.s3` を指定すると、S3 Gateway エンドポイントの新規作成を省略します。このとき、新規サブネットのルートテーブルは既存の S3 Gateway エンドポイントに自動では関連付けられません。S3 Gateway エンドポイントは無料で、1 つの VPC に複数作成できるため、既存 VPC モードでも通常は指定不要です。

## 変更点 3: Lambda の VPC 内配置（`lib/constructs/rag-lambda/index.ts`）

`RagLambdaProps` に optional な `vpc` / `securityGroup` を追加し、指定された場合のみ Lambda 関数に `vpc` / `vpcSubnets`（`PRIVATE_ISOLATED`）/ `securityGroups` を設定します。指定した場合、Lambda のコードから Bedrock への通信は VPC エンドポイント経由になります。未指定なら、上流どおり VPC 外で実行されます。

## 変更点 4: API Gateway の Private 化（`lib/rag-lambda-api-stack.ts`）

`RagLambdaApiStackProps` に optional な `vpc` / `lambdaSecurityGroup` / `executeApiVpcEndpoint` / `additionalExecuteApiVpcEndpointIds` を追加し、`webAclArn` を optional に変更しました。`executeApiVpcEndpoint` が渡された場合のみ、以下が有効になります。

- エンドポイントタイプを `PRIVATE` にし、`execute-api` VPC エンドポイントに関連付けます。
- リソースポリシーを追加します。全プリンシパルに `execute-api:Invoke` を許可したうえで、`aws:SourceVpce` が指定の VPC エンドポイント ID と一致しないリクエストを全て Deny します。
- cdk-nag の `AwsSolutions-APIG3`（WAF 未使用の警告）を抑制します。アクセスを WAF ではなくリソースポリシーで制限しているためです。

`webAclArn` が渡された場合のみ WAF を関連付けます。したがって、上流のエントリポイント（`bin/qe-rag-apis.ts`）からこのスタックを使う限り、挙動は上流と完全に同一です。

### 別 VPC のエンドポイントの追加許可

共有サービス用の VPC や、オンプレミスとの中継に使う VPC など、別 VPC から API を呼び出す場合は、`additionalExecuteApiVpcEndpointIds` にその VPC の `execute-api` エンドポイント ID を指定します。

別 VPC に `privateDnsEnabled: true` の `execute-api` エンドポイントがあると、プライベート DNS のワイルドカード（`*.execute-api.ap-northeast-1.amazonaws.com`）によって、API のホスト名はその VPC のエンドポイントに解決されます。このとき `aws:SourceVpce` は別 VPC のエンドポイント ID になるため、本 fork のエンドポイント ID だけを許可したリソースポリシーではリクエストが拒否されます。

`additionalExecuteApiVpcEndpointIds` に指定した ID は次の 2 か所に追加されます。

- API Gateway の `EndpointConfiguration.VpcEndpointIds`
- リソースポリシーの Deny 条件（`StringNotEquals` の `aws:SourceVpce`）に並べる許可リスト

## 変更点 5: 閉域構成用エントリポイントの新設（`bin/qe-rag-apis-closed.ts`）

上流の `bin/qe-rag-apis.ts` を一切変更せずに残すため、閉域構成のスタックの組み立ては別ファイルに分離しました。`cdk.json` の `app` はこちらを指しています。上流の `bin/qe-rag-apis.ts` との差分は次の 3 点です。

1. `ApiWafStack` の代わりに `NetworkStack` を作成します。
2. `RagLambdaApiStack` に、`webAclArn` ではなく閉域用の props（`vpc` / `lambdaSecurityGroup` / `executeApiVpcEndpoint` / `additionalExecuteApiVpcEndpointIds`）を渡します。
3. `deployTestClient` が `true` の場合のみ、疎通確認用の `TestClientStack` を作成します。

## 変更点 6: デプロイ設定を `parameter.local.ts` に分離

上流は `parameter.ts` の `deploy_envs` にサンプル値を直接記述し、そこを編集する設計です。ここを書き換えると、上流がサンプルを更新するたびに衝突します。そのため本 fork では `deploy_envs` を fork 専用の `parameter.local.ts` に移し、`parameter.ts` 側は import だけにしました。`cdk.json` の `context` は上流と完全に一致させており、`cdk.json` の差分は `app` の 1 行だけです。

`parameter.local.ts` は、テンプレートの `parameter.local.example.ts` をコピーして作成します。実環境のロール名や VPC ID を含むため `.gitignore` の対象にしており、コミットしません。

`-c env=-dev` のように環境を指定すると、`cdk.json` の `context` よりも `deploy_envs['-dev']` の値が優先されます。ただし、`embeddingModelId` と `ragKnowledgeBase` で始まる 3 項目は、Knowledge Base のスタックが CDK の context から直接読み取るため、`parameter.local.ts` では上書きできません。変更する場合は、`-c embeddingModelId=<モデル ID>` のように context で指定してください。

### ベクトルストアの選択

閉域構成のエントリポイントは、上流が用意している 3 方式の全てに対応しています。アプリを定義するキーによって方式が決まります。

| キー | ベクトルストア | CMEK |
|---|---|---|
| `qeRagAppNames` | OpenSearch Serverless | アプリごとに個別 |
| `qeRagAppNamesWithSharedCmek` | OpenSearch Serverless | 複数アプリで共有 |
| `qeRagAppNamesWithS3Vectors` | S3 Vectors | アプリごとに個別 |

`parameter.local.example.ts` では、サンプルとして `qeRagAppNamesWithS3Vectors` を使用しています。`lib/rag-s3vectors-kb-stack.ts` と `lib/rag-knowledge-base-stack.ts` は上流のものをそのまま使用しており、改変はありません。

OpenSearch Serverless を使う 2 方式では、次の点が閉域化されていません。

- コレクションとダッシュボードのネットワークポリシーは、公開ネットワークからの接続を許可しています（`AllowFromPublic: true`）。データを操作できるのは、データアクセスポリシーで許可された IAM ロールだけです。
- インデックスを作成する Lambda は VPC の外で動作します。

ベクトルストアへの公開ネットワークからの接続も遮断する必要がある場合は、`lib/rag-knowledge-base-stack.ts` のネットワークポリシーと、この Lambda の配置を変更する必要があります。

### 設定項目

`parameter.local.ts` で設定する主な項目は次のとおりです。

| 項目 | 内容 |
|---|---|
| `qeRagAppNames` / `qeRagAppNamesWithSharedCmek` / `qeRagAppNamesWithS3Vectors` | デプロイするアプリの定義（`appName` と `appParamFile`） |
| `switchRoleName` | SSO スイッチロール名 |
| `idcUserNames` | 作成されたロールを assume できる IAM Identity Center のユーザー名。アプリの TOML に `idcUserNames` がある場合は TOML の値が優先されます |
| `vpcCidr` | 新規 VPC モードで作成する VPC の CIDR（既定は `10.130.0.0/20`） |
| `existingVpc` | 既存 VPC に相乗りする場合の VPC ID・CIDR・サブネット定義（省略時は新規 VPC モード） |
| `vpcEndpointIds` | 既存の VPC エンドポイントを再利用する場合のサービスごとの ID |
| `additionalExecuteApiVpcEndpointIds` | API の呼び出しを追加で許可する、別 VPC の `execute-api` エンドポイント ID（既定は空） |
| `deployTestClient` | 疎通確認用の `TestClientStack` を作成するかどうか（既定は `false`） |
| `apiLambdaIntegrationTimeout` | API Gateway 統合タイムアウト（秒）。省略すると `cdk.json` の `180` が使われます |
| `logLevel` | RAG Lambda のログレベル。`DEBUG` にすると、質問や回答の内容もログに残ります（[ログに残る内容](operations.md#ログに残る内容)） |

## その他の変更

- `lib/stack-input.ts` に、閉域構成用の 5 項目（`vpcCidr`、`existingVpc`、`additionalExecuteApiVpcEndpointIds`、`deployTestClient`、`vpcEndpointIds`）を追加しました。CIDR と VPC ID には形式のバリデーションがあり、`existingVpc.subnets` には 2 つ以上のサブネットが必要です。
- WAF 関連のテストは上流のまま残し、`test/unit/network-stack.test.ts` と `test/unit/rag-lambda-api-stack.closed.test.ts` を新規追加しました。上流の `rag-lambda-api-stack.test.ts` も変更していないため、上流の挙動が変わっていないことを確かめる回帰テストとして使えます。
- `apiLambdaIntegrationTimeout` を `parameter.local.ts` で設定します。AWS 既定の上限は 29 秒で、上限緩和申請が承認されればそれ以上を指定できます（`lib/stack-input.ts` のバリデーションは最小 29、最大 300）。
- 疎通確認用に、VPC 内から API を呼び出す Lambda（`lib/test-client-stack.ts`）と、それを手元から実行するスクリプト（`tools/invoke-private-api.sh`）を追加しました。使い方は [operations.md](operations.md) を参照してください。
- `lib/test-client-stack.ts` では、上流の `rag-lambda/index.ts` と同じく `logs.LogGroup` を明示的に作成し、`removalPolicy: DESTROY` を指定しています。`logRetention` を使うとロググループが CloudFormation の管理外になり、destroy 後に残るためです。
- `jest.config.ts` で `test/integration/` を除外しました。`test/integration/cfn-equivalence.test.ts` は `test/snapshots/baseline/` に置かれた事前生成テンプレートを読みますが、この成果物は上流にコミットされておらず、上流でも失敗します。ファイル自体は衝突を避けるため、削除せず残しています。
