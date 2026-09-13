# 運用メモ（閉域構成）

本 fork を実環境にデプロイ・破棄する際に遭遇した事象と対処をまとめる。
アーキテクチャの説明は [closed-network-changes.md](closed-network-changes.md)、
上流への追従手順は [UPSTREAM.md](UPSTREAM.md) を参照。

## デプロイ前のチェックリスト

| 項目 | 確認方法 |
|---|---|
| `switchRoleName` が実在するか | `aws iam list-roles --path-prefix /aws-reserved/sso.amazonaws.com/` |
| `idcUserNames` が実在するか | `aws sts get-caller-identity` の Arn 末尾（`<role>/<ユーザー名>`） |
| CDK bootstrap 済みか | `aws cloudformation describe-stacks --stack-name CDKToolkit` |
| Bedrock モデルが有効か | `aws bedrock get-inference-profile --inference-profile-identifier jp.anthropic.claude-haiku-4-5-20251001-v1:0` |
| VPC CIDR が既存と重複しないか | `aws ec2 describe-vpcs --query 'Vpcs[].CidrBlock'` |
| （既存 VPC モード）エンドポイントの重複 | `aws ec2 describe-vpc-endpoints --filters Name=vpc-id,Values=<vpc-id> --query 'VpcEndpoints[].[ServiceName,VpcEndpointId,PrivateDnsEnabled]'` |

`switchRoleName` に存在しないロール名を指定すると、IAM が信頼ポリシーの principal を
検証して拒否するため **SwitchRoleStack のデプロイが必ず失敗する**。

デプロイに使う IAM プリンシパルは、IAM の権限を直接持っている必要はない。
CDK bootstrap の `deploy-role` / `file-publishing-role` を assume でき、
IAM リソースの作成は CloudFormation が `cfn-exec-role` で行うため。
`cfn-exec-role` を直接 assume できないのは正常（CloudFormation 専用の信頼ポリシー）。

## 破棄（cdk destroy）の注意点

**所要時間は 1 時間程度を見込むこと。** 1 と 2 は高確率で発生する。

### 1. VPC 接続 Lambda の ENI 解放が遅い

Lambda 関数の削除後も Hyperplane ENI が `in-use` のまま **20〜40 分**残り、
サブネットとセキュリティグループの削除をブロックする。
さらに `available` になった後も自動削除されず残留することがあり、
その場合 CloudFormation は次のエラーでスタックを `DELETE_FAILED` にする。

```
The subnet 'subnet-xxxx' has dependencies and cannot be deleted.
resource sg-xxxx has a dependent object
```

対処は、ENI が `available` になってから手動削除して再試行する。

```bash
# 残っている Lambda ENI を確認
aws ec2 describe-network-interfaces \
  --filters Name=vpc-id,Values=<vpc-id> Name=interface-type,Values=lambda \
  --query 'NetworkInterfaces[].[NetworkInterfaceId,Status,Description]' --output text

# Status が available のものを削除
aws ec2 delete-network-interface --network-interface-id eni-xxxx

# スタック削除を再試行
aws cloudformation delete-stack --stack-name NetworkStack-<env>
```

なお `cdk destroy` は最初のスタックで失敗すると中断するため、
残りのスタック（`qeRagKB` / `SwitchRoleStack`）が未削除のまま残る。
`aws cloudformation delete-stack` で個別に削除すること。

### 2. Bedrock DataSource の削除が失敗する

上流の `rag-s3vectors-kb-stack.ts` は `AWS::Bedrock::DataSource` に
`dataDeletionPolicy` を指定しておらず、既定の `DELETE` になる。
このためベクトルストアからのデータ削除を試みて失敗することがある。

```
Unable to delete data from vector store for data source with ID xxxx.
... consider updating the dataDeletionPolicy of the data source to RETAIN
```

**destroy の前に `RETAIN` へ変更しておくと回避できる。**
ベクトルストア（S3 Vectors バケットとインデックス）はスタックごと削除されるため、
`RETAIN` にしてもデータが残ることはない。

```bash
KB=$(aws bedrock-agent list-knowledge-bases --query 'knowledgeBaseSummaries[0].knowledgeBaseId' --output text)
DS=$(aws bedrock-agent list-data-sources --knowledge-base-id "$KB" --query 'dataSourceSummaries[0].dataSourceId' --output text)
BUCKET=$(aws bedrock-agent get-data-source --knowledge-base-id "$KB" --data-source-id "$DS" \
  --query 'dataSource.dataSourceConfiguration.s3Configuration.bucketArn' --output text)
NAME=$(aws bedrock-agent get-data-source --knowledge-base-id "$KB" --data-source-id "$DS" \
  --query 'dataSource.name' --output text)

aws bedrock-agent update-data-source \
  --knowledge-base-id "$KB" --data-source-id "$DS" --name "$NAME" \
  --data-deletion-policy RETAIN \
  --data-source-configuration "{\"type\":\"S3\",\"s3Configuration\":{\"bucketArn\":\"$BUCKET\",\"inclusionPrefixes\":[\"docs/\"]}}"
```

### 3. 設定変更は in-place では反映できない場合がある

`NetworkStack` はサブネット ID・セキュリティグループ ID・VPC エンドポイント ID を
CloudFormation Export として公開し、`qeRagApi` と `TestClientStack` が Import している。
使用中の Export は変更できないため、新規 VPC モードと既存 VPC モードの切り替えなど
Export の値が変わる変更は `cdk deploy` が次のエラーで失敗する。

```
Export cannot be updated as it is in use by ...
```

この場合は一度全スタックを destroy してから再デプロイする。

### 4. CloudWatch Logs はスタック削除後も一部残る

`cdk destroy` 後もロググループが残る。CloudFormation の管理下にないものがあるためで、
課金は微小だが、放置すると次回デプロイ時に古いものが紛れて切り分けづらくなる。

**残るもの（手動削除が必要）**

| ロググループ | 作成主体 |
|---|---|
| `API-Gateway-Execution-Logs_<api-id>/<stage>` | API Gateway サービス（`loggingLevel` 設定時に自動作成） |
| `/aws/lambda/<stack>-CustomS3AutoDeleteObjectsCu-*` | CDK 内部のカスタムリソース |
| `/aws/lambda/<stack>-CustomVpcRestrictDefaultSGCustomR-*` | 同上 |

**消えるもの**

`logs.LogGroup` を明示的に作って `removalPolicy: RemovalPolicy.DESTROY` を指定し、
Lambda の `logGroup` プロパティに渡したもの。上流の `rag-lambda/index.ts` と
fork の `test-client-stack.ts` はこの方式をとっている。

Lambda の `logRetention` プロパティは使わないこと。ロググループは Lambda サービスが
自動作成する扱いになり CFN 管理外となるため destroy 後に残る。カスタムリソース用の
ロググループも余分に増える。このプロパティ自体が非推奨で、`logGroup` への移行が
推奨されている。

**削除手順**

他プロジェクトのロググループを巻き込まないよう、命名と作成日時の両方で絞り込む。
このプロジェクトが作るものは以下の接頭辞を持つ。

```bash
# 候補の確認（サイズと作成日時も見る）
aws logs describe-log-groups \
  --query 'sort_by(logGroups,&creationTime)[].[logGroupName,creationTime,storedBytes]' \
  --output text

# 当プロジェクト分の抽出
aws logs describe-log-groups --query "logGroups[?
    contains(logGroupName,'qerag')
 || contains(logGroupName,'NetworkStack-')
 || contains(logGroupName,'TestClientStack-')
].logGroupName" --output text
```

`API-Gateway-Execution-Logs_*` は API ID でしか判別できない。デプロイ中に
`aws apigateway get-rest-apis` で自分の API ID を控えておくか、スタック出力の
`ApiEndpoint` の URL から取得する。**同じアカウントで他に API Gateway を
使っているプロジェクトがある場合は特に注意すること。**

```bash
aws logs delete-log-group --log-group-name <ロググループ名>
```

## Knowledge Base へのデータ投入

データソースの `inclusionPrefixes` は **`docs/`** に固定されている
（`rag-s3vectors-kb-stack.ts`）。バケット直下に置いたファイルはスキャンされず、
ingestion job は成功扱いで `numberOfDocumentsScanned: 0` になる。

```bash
BUCKET=$(aws s3 ls | grep qeragkb-qeragshared1datasourcebucke | awk '{print $3}')
aws s3 cp ./your-document.txt "s3://$BUCKET/docs/your-document.txt"

KB=$(aws bedrock-agent list-knowledge-bases --query 'knowledgeBaseSummaries[0].knowledgeBaseId' --output text)
DS=$(aws bedrock-agent list-data-sources --knowledge-base-id "$KB" --query 'dataSourceSummaries[0].dataSourceId' --output text)
aws bedrock-agent start-ingestion-job --knowledge-base-id "$KB" --data-source-id "$DS"
```

回答中の「引用ファイル」を表示するには、文書に対応する metadata JSON が必要
（`tools/add_metadata_json/` を参照）。metadata がない場合は引用ファイル名が空欄になる。

## 疎通確認

Private API は VPC 外から呼べないため、`tools/invoke-private-api.sh` を使う。
VPC 内に置いたテスト用 Lambda（`TestClientStack`）経由で API を呼び、
DNS 解決結果・HTTP ステータス・レスポンス本文を表示する。

```bash
npx cdk deploy --all -c env=-dev -c deployTestClient=true
tools/invoke-private-api.sh "質問文"
```

閉域構成が正しく効いていれば以下のようになる。

| 確認項目 | 期待値 |
|---|---|
| VPC 内からの DNS 解決 | VPC CIDR 内のプライベート IP |
| VPC 外からの DNS 解決 | NXDOMAIN（公開 DNS に存在しない） |
| API キーなしの呼び出し | 403 `{"message":"Forbidden"}` |
| VPC のインターネット経路 | Internet Gateway 0 / NAT Gateway 0 |

## リクエスト形式

`inputs` はオブジェクトで、`question` キーが必須。
`{"inputs": "質問文"}` のように文字列を直接渡すと 400 になる。

```json
{
  "inputs": {
    "question": "質問文",
    "n_queries": 3,
    "output_in_detail": false
  }
}
```

| キー | 型 | 既定値 | 内容 |
|---|---|---|---|
| `question` | string | 必須 | 質問文 |
| `n_queries` | int | `3` | クエリ拡張で生成する検索クエリ数 |
| `output_in_detail` | bool | `false` | true で詳細版モデルを使用 |
| `tags` | string | `""` | メタデータフィルタ用タグ |
| `systemPromptForAnswerGeneration` | string | なし | 回答生成のシステムプロンプトを上書き |
| `files` | array | `[]` | 添付ファイル |

## コスト

Interface エンドポイントは 1 つあたり 1 AZ・1 時間で約 $0.014。
新規 VPC モードでは 5 つ × 2 AZ で **約 $3.4/日**。
既存 VPC のエンドポイントを再利用すると、その分だけ課金が減る。
S3 の Gateway エンドポイントは無料。

検証用途では、使い終わったら destroy すること。
