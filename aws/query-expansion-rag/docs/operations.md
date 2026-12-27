# 運用メモ（閉域構成）

本 fork を実環境にデプロイしてから破棄するまでの手順と、その際に遭遇した事象への対処をまとめています。アーキテクチャの説明は [closed-network-changes.md](closed-network-changes.md)、上流（digital-go-jp/genai-ai-api）への追従手順は [UPSTREAM.md](UPSTREAM.md) を参照してください。

## 前提条件と初回セットアップ

デプロイ先は東京リージョン（`ap-northeast-1`）固定です。以降の AWS CLI の例はリージョンに `ap-northeast-1` を設定している前提で書いています。

必要なツールは次のとおりです。

| ツール | 用途 |
|---|---|
| AWS CLI | デプロイ前の確認、データ投入、疎通確認、後片付け |
| Node.js（v22.x） | CDK の実行 |
| Python 3 と `pip` | RAG Lambda の依存パッケージの取得と、`tools/invoke-private-api.sh` の実行 |

RAG Lambda のビルドでは Docker を使わず、ローカルの `pip install` で依存パッケージを取得します。`pip` という名前のコマンドを実行できる状態にしておいてください。

作業ディレクトリはリポジトリルートではなく `aws/query-expansion-rag` です。

```bash
cd aws/query-expansion-rag
npm ci

# 既存の設定を上書きしないよう、ファイルがない場合だけコピーする
if [ ! -e parameter.local.ts ]; then
  cp parameter.local.example.ts parameter.local.ts
fi
```

コピーした `parameter.local.ts` を開き、対象環境（例: `-dev`）のパラメータを実環境に合わせて編集します。各項目の意味はファイル内のコメントと [closed-network-changes.md の設定項目](closed-network-changes.md#設定項目)を参照してください。

`parameter.local.ts` がないと、`parameter.ts` が import に失敗し、`npx tsc` と `npx cdk` の各コマンドがエラーになります。

## デプロイ前のチェックリスト

### デプロイ先とアプリ名

デプロイ先のアカウントと、作成・更新されるスタックの一覧を確認します。

```bash
aws sts get-caller-identity --query Account --output text
npx cdk list -c env=-dev
```

`NetworkStack-dev` のように環境名が付くのは、`NetworkStack`、`TestClientStack`、`SharedCmekStack` の 3 つだけです。アプリごとのスタック（`<appName>-SwitchRoleStack`、`<appName>-qeRagKB`、`<appName>-qeRagApi`）の名前には環境名が付きません。一覧に混ざって表示される `Inference profile detected:` などの行は、CDK アプリのログです。

`<appName>` には、通常は `parameter.local.ts` の `appName` が入ります。アプリの TOML のトップレベルに `appName` があると TOML の値が優先されるため、実際の名前は `cdk list` の表示で確認してください。

同じアカウントに複数の環境をデプロイする場合は、環境ごとに異なる `appName` を指定してください。同じ `appName` を使うと、先にデプロイした環境のスタックが、後からデプロイした環境の設定で上書きされます。片方の環境を破棄したときには、もう片方の環境が使っているスタックも削除されます。

### アカウントと権限

| 項目 | 確認方法 |
|---|---|
| `switchRoleName` のロールが実在するか | `aws iam list-roles --path-prefix /aws-reserved/sso.amazonaws.com/ap-northeast-1/ --query 'Roles[].RoleName'` |
| `idcUserNames` のユーザーが実在するか | `aws sts get-caller-identity` の Arn 末尾（`<role>/<ユーザー名>`） |
| 東京リージョンで CDK bootstrap 済みか | `aws cloudformation describe-stacks --stack-name CDKToolkit --region ap-northeast-1`（未実施なら `npx cdk bootstrap`） |

`switchRoleName` には `AWSReservedSSO_` で始まるロール名だけを指定します。ARN やパスは含めません。`lib/switch-role-stack.ts` が、`/aws-reserved/sso.amazonaws.com/ap-northeast-1/<switchRoleName>` というパスで信頼ポリシーの ARN を組み立てるためです。このパスに存在しないロール名を指定すると、IAM が信頼ポリシーの principal を検証して拒否するため、`SwitchRoleStack` のデプロイが必ず失敗します。

`idcUserNames` は、アプリの TOML に同じ項目があると TOML の値が優先されます。サンプルの `config/apps/qerag.toml` には `idcUserNames = []` があるため、そのまま使うと `parameter.local.ts` の値は反映されません。反映するには、`qerag.toml` をコピーしてアプリ用の TOML を作成し、`idcUserNames` の行を削除して、`parameter.local.ts` の `appParamFile` に指定します。

デプロイに使う IAM プリンシパルは、IAM の権限を直接持っている必要はありません。CDK bootstrap で作成された `deploy-role` と `file-publishing-role` を assume できれば、IAM リソースの作成は CloudFormation が `cfn-exec-role` で行います。`cfn-exec-role` を直接 assume できないのは正常です（CloudFormation 専用の信頼ポリシーのため）。

### API Gateway のログ出力用ロール

API Gateway が CloudWatch Logs への書き込みに使う IAM ロールは、アカウントとリージョンの組み合わせごとに 1 つしか設定できません。`<appName>-qeRagApi` スタックは専用のロールを作成し、この設定を上書きします。スタックを破棄するとロールも削除されるため、同じアカウントとリージョンにある他の API のログが出力されなくなる可能性があります。本 fork のアプリを複数デプロイして、一部だけを破棄する場合も同じです。

デプロイする前に、現在の設定を確認します。

```bash
aws apigateway get-account --query cloudwatchRoleArn --output text
```

ロールの ARN が表示された場合は、控えておき、そのロールを管理しているシステムへの影響を確認してください。

### ログに残る内容

質問や文書に機密情報が含まれる場合は、デプロイする前にログの扱いを決めてください。質問や回答の内容は、次の 2 種類のログに残ることがあります。

| ログ | 残る内容 | 保持期間 |
|---|---|---|
| RAG Lambda のログ（`/aws/lambda/<appName>-RagFunction`） | `logLevel` が `DEBUG` の場合に、質問、検索結果、生成した回答 | 1 週間 |
| API Gateway の実行ログ（`API-Gateway-Execution-Logs_<api-id>/prod`） | `logLevel` の値に関係なく、リクエストとレスポンスの本文 | 既定では無期限 |

`parameter.local.example.ts` の `logLevel` は `DEBUG` です。実データを扱う環境では `parameter.local.ts` で `INFO` に変更することを検討してください。`INFO` でも、関連性評価の応答を解釈できなかった場合などに、モデルの出力の一部が残ることがあります。

API Gateway の実行ログに本文が残るのは、`lib/rag-lambda-api-stack.ts` が上流と同じく `dataTraceEnabled: true` を指定しているためです。1 件のログは 1 KB で切り捨てられますが、短い本文や、長い本文の先頭部分は残ります。AWS は本番環境の API ではデータトレースを有効にしないことを推奨しています。

この設定は `parameter.local.ts` では変更できないため、ロググループの閲覧権限と保持期間を確認し、必要に応じて設定してください。

### Bedrock モデル

既定の構成とサンプルの `config/apps/qerag.toml` では、次のモデルを使用します。

| モデル | 用途 |
|---|---|
| `amazon.titan-embed-text-v2:0` | 埋め込み（`cdk.json` の既定値） |
| `jp.anthropic.claude-haiku-4-5-20251001-v1:0` | 回答生成 |
| `jp.amazon.nova-2-lite-v1:0` | クエリ拡張、検索と生成、関連性評価、詳細回答生成 |
| `jp.anthropic.claude-sonnet-4-5-20250929-v1:0` | 関連性評価と詳細回答生成の `config/defaults/` での既定値。アプリの TOML でモデルを上書きしない場合に使用 |

使用するモデルについて、次のコマンドで利用できる状態かを確認します。

```bash
# 推論プロファイル（使用するモデルごとに実行）
aws bedrock get-inference-profile \
  --inference-profile-identifier jp.anthropic.claude-haiku-4-5-20251001-v1:0

# 基盤モデルの利用可否（推論プロファイルのモデルは、先頭の jp. を外した ID を指定）
aws bedrock get-foundation-model-availability --model-id amazon.titan-embed-text-v2:0
aws bedrock get-foundation-model-availability --model-id anthropic.claude-haiku-4-5-20251001-v1:0
```

あわせて、次の点を確認してください。

- `jp.*` の推論プロファイルは東京（`ap-northeast-1`）と大阪（`ap-northeast-3`）のモデルを使用します。`bedrockRegions` に両リージョンが含まれている必要があります（`cdk.json` の既定値には含まれています）。
- SCP 等で、`ap-northeast-3` の利用や、Anthropic モデルの利用に必要な `aws-marketplace:*` の操作が制限されていないかを確認します。

### ネットワーク

| 対象 | 項目 | 確認方法 |
|---|---|---|
| 新規 VPC モード | `vpcCidr` が既存の VPC と重複しないか | `aws ec2 describe-vpcs --query 'Vpcs[].CidrBlock'` |
| 既存 VPC モード | `existingVpc.subnets`（2 AZ 以上）の CIDR が既存サブネットと重複しないか、AZ が意図どおりか | 下記の 1 つ目のコマンド |
| 既存 VPC モード | 同じサービスの VPC エンドポイントが既にないか | 下記の 2 つ目のコマンド |
| 既存 VPC モード | `execute-api` エンドポイントを新規作成する場合、同じ VPC から公開 API（Regional またはエッジ最適化）の既定の URL を呼び出しているシステムがないか | 同じ VPC を使うシステムの管理者に確認 |
| 既存 VPC モード | 再利用する Interface エンドポイントのプライベート DNS が有効で、エンドポイントポリシーが必要な操作を許可しているか | 下記の 2 つ目と 3 つ目のコマンド |
| 既存 VPC モード | 再利用するエンドポイントのセキュリティグループ（SG）が、新規サブネットの CIDR（または VPC CIDR）からの 443/tcp を許可しているか | 下記の 3 つ目と 4 つ目のコマンド |
| 別 VPC からの呼び出し | 呼び出し元の VPC にある `execute-api` エンドポイントの ID を、`additionalExecuteApiVpcEndpointIds` に追加したか | `parameter.local.ts` |

`VPC_ID`、`VPCE_ID`、`SG_ID` には、確認する対象の ID を設定してください。

```bash
VPC_ID=vpc-xxxxxxxx
VPCE_ID=vpce-xxxxxxxx
SG_ID=sg-xxxxxxxx

# 1. 既存サブネットの CIDR と AZ ID
aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC_ID" \
  --query 'Subnets[].[SubnetId,CidrBlock,AvailabilityZone,AvailabilityZoneId]' --output text

# 2. 既存の VPC エンドポイントと、プライベート DNS の有効・無効
aws ec2 describe-vpc-endpoints --filters "Name=vpc-id,Values=$VPC_ID" \
  --query 'VpcEndpoints[].[ServiceName,VpcEndpointId,PrivateDnsEnabled]' --output text

# 3. 再利用するエンドポイントに付いている SG とエンドポイントポリシー
aws ec2 describe-vpc-endpoints --vpc-endpoint-ids "$VPCE_ID" \
  --query 'VpcEndpoints[].[Groups[].GroupId,PolicyDocument]' --output json

# 4. その SG のインバウンドルール
aws ec2 describe-security-groups --group-ids "$SG_ID" \
  --query 'SecurityGroups[].IpPermissions'
```

プライベート DNS が有効な `execute-api` エンドポイントを作成すると、同じ VPC からは公開 API の既定の URL に接続できなくなります。影響を受けるシステムがある場合は、デプロイする前に対応を決めてください。

Transit Gateway などと接続する場合は、AZ 名ではなく AZ ID（`apne1-az*`）で AZ を合わせてください。AZ 名と物理 AZ の対応は、アカウントごとに異なるためです。

同じサービスについて、プライベート DNS を有効にした Interface エンドポイントを、同じ VPC にもう 1 つ作成することはできません。既にある場合は、`vpcEndpointIds` に既存の ID を指定して再利用してください。

## デプロイの実行

`parameter.local.ts` に定義した環境名を `env` に指定します。

```bash
npx cdk deploy --all -c env=-dev
```

疎通確認用の `TestClientStack` も作成する場合は、`deployTestClient` を有効にします。

```bash
npx cdk deploy --all -c env=-dev -c deployTestClient=true
```

`parameter.local.ts` に `deployTestClient: true` と書いておくこともできます。その場合、`-c` の指定は不要です。

`TestClientStack` を作成しない場合は、`-c deployTestClient` の指定自体を省いてください。`-c deployTestClient=false` と指定すると、空でない文字列として `true` に変換され、`TestClientStack` が作成されます。

`-c deployTestClient=true` を付けてデプロイした環境では、破棄するときにも同じ指定が必要です。理由は「[破棄（`cdk destroy`）の注意点と後片付け](#破棄cdk-destroyの注意点と後片付け)」で説明しています。

## Knowledge Base へのデータ投入

データソースの `inclusionPrefixes` は `docs/` に固定されています（`lib/rag-s3vectors-kb-stack.ts` と `lib/rag-knowledge-base-stack.ts`）。バケット直下に置いたファイルはスキャンされず、ingestion job は成功扱いで `numberOfDocumentsScanned: 0` になります。

### 対象の Knowledge Base の特定

同じアカウントに他の Knowledge Base があっても誤って操作しないよう、CloudFormation スタックのリソースから ID を取得します。`APP_NAME` には、`cdk list` に表示される `<appName>-qeRagKB` の `<appName>` の部分を指定してください。アプリの TOML に `appName` がある場合は、`parameter.local.ts` の値と異なることがあります。この方法は 3 方式のどのベクトルストアでも使えます。

```bash
APP_NAME=qerag-shared-1
KB_STACK="${APP_NAME}-qeRagKB"

KB=$(aws cloudformation describe-stack-resource --stack-name "$KB_STACK" \
  --logical-resource-id KnowledgeBase \
  --query 'StackResourceDetail.PhysicalResourceId' --output text)

# DataSource の物理 ID は「<Knowledge Base ID>|<データソース ID>」の形式
DS=$(aws cloudformation describe-stack-resource --stack-name "$KB_STACK" \
  --logical-resource-id DataSource \
  --query 'StackResourceDetail.PhysicalResourceId' --output text)
DS="${DS##*|}"

BUCKET_ARN=$(aws bedrock-agent get-data-source \
  --knowledge-base-id "$KB" --data-source-id "$DS" \
  --query 'dataSource.dataSourceConfiguration.s3Configuration.bucketArn' --output text)

echo "KB=$KB DS=$DS BUCKET_ARN=$BUCKET_ARN"
```

### 文書のアップロードと取り込み

上で取得した変数を使い、文書を `docs/` の下にアップロードしてから、取り込みを開始します。

```bash
aws s3 cp ./your-document.txt "s3://${BUCKET_ARN#arn:aws:s3:::}/docs/your-document.txt"

aws bedrock-agent start-ingestion-job --knowledge-base-id "$KB" --data-source-id "$DS"
```

### 引用表示用の metadata

回答中の「引用ファイル」を表示するには、文書に対応する metadata JSON が必要です。metadata がない場合、引用ファイル名は空欄になります。metadata JSON は `tools/add_metadata_json/` のスクリプトで作成し、対応する文書と同じ場所にアップロードします。使い方は [add_metadata_json の README](../tools/add_metadata_json/README.md) を参照してください。

S3 Vectors を使う場合は、metadata の合計サイズに 1KB の上限があります。`02_add_metadata_json.py` に `--s3vectors` を付けて実行すると、上限を超えるファイルについて警告が表示され、取り込む前に確認できます。

## 疎通確認

許可された VPC エンドポイントへの経路がない端末からは、Private API を直接呼び出せません。手元の端末に経路がない場合は、`tools/invoke-private-api.sh` を使います。このスクリプトは VPC 内に置いたテスト用 Lambda（`TestClientStack`）経由で API を呼び出し、DNS 解決結果・HTTP ステータス・レスポンス本文を表示します。`TestClientStack` を作成していない場合は、先に `deployTestClient` を有効にしてデプロイしてください。

```bash
tools/invoke-private-api.sh "質問文"
```

対象のアプリや環境は、環境変数で変更できます。

| 環境変数 | 既定値 | 内容 |
|---|---|---|
| `APP_NAME` | `qerag-shared-1` | アプリ名（`cdk list` に表示される `<appName>-qeRagApi` の `<appName>`） |
| `ENV_SUFFIX` | `-dev` | 環境名 |
| `N_QUERIES` | `3` | クエリ拡張で生成する検索クエリ数 |
| `AWS_PROFILE` | なし | 使用する AWS CLI のプロファイル |
| `AWS_REGION` | `ap-northeast-1` | リージョン |

```bash
APP_NAME=my-app ENV_SUFFIX=-stg N_QUERIES=1 tools/invoke-private-api.sh "質問文"
```

閉域構成が正しく動作していれば、以下のようになります。

| 確認項目 | 期待値 |
|---|---|
| VPC 内からの DNS 解決 | VPC CIDR 内のプライベート IP |
| 閉域網に接続していない端末からの、API の既定のホスト名の DNS 解決 | NXDOMAIN（公開 DNS に存在しない） |
| API キーなしの呼び出し | 403 `{"message":"Forbidden"}` |
| 新規 VPC モードでのインターネット経路 | Internet Gateway 0 / NAT Gateway 0 |

## リクエスト・レスポンス仕様とタイムアウト

### リクエスト

`inputs` はオブジェクトで、`question` キーが必須です。`question` がない場合は 400 になります。`{"inputs": "質問文"}` のように文字列を直接渡した場合は、入力の誤りとして判定されずに 500 になります。

```json
{
  "inputs": {
    "question": "質問文",
    "n_queries": 3,
    "output_in_detail": false,
    "tags": "人事,総務",
    "files": [
      {
        "key": "group_id",
        "files": [
          { "filename": "doc.pdf", "content": "<Base64 エンコードした内容>" }
        ]
      }
    ]
  }
}
```

| キー | 型 | 既定値 | 内容 |
|---|---|---|---|
| `question` | string | 必須 | 質問文 |
| `n_queries` | int | `3` | クエリ拡張で生成する検索クエリ数 |
| `output_in_detail` | bool | `false` | `true` で詳細回答生成用の設定（`answer_generation_detail`）を使用 |
| `tags` | string | `""` | metadata の `tags` の値で検索対象を絞り込む。カンマ区切りで複数指定でき、いずれかに一致する文書が対象になる（OR 条件） |
| `systemPromptForAnswerGeneration` | string | なし | 回答生成のシステムプロンプトを上書き |
| `files` | array | `[]` | 添付ファイル。上の例のとおり、グループの配列の中にファイルの配列を入れる |

添付ファイルの対応形式と上限は次のとおりです。RAG Lambda がファイルを検証し、上限を超えていれば 400 を返します。対応していない形式のファイルは、エラーにならずに無視されます。

| 種類 | 対応形式 | 上限 |
|---|---|---|
| ドキュメント | `pdf`、`csv`、`doc`、`docx`、`xls`、`xlsx`、`html`、`txt`、`md` | 5 件、1 件あたり 4.5MB |
| 画像 | `png`、`jpeg`、`webp`、`gif` | 20 件、1 件あたり 3.75MB |

拡張子が `.jpg` のファイルは、`.jpeg` に変更してから送信してください。RAG Lambda の検証は通りますが、Bedrock の Converse API が受け付ける形式名は `jpeg` だけのため、モデルの呼び出しでエラーになる可能性があります。

リクエスト全体のサイズにも上限があります。API Gateway の上限は 10MB ですが、Lambda の同期呼び出しのペイロードは 6MB までのため、実際に送信できるのは Base64 エンコード後の合計で 6MB 未満です。4.5MB のドキュメントは Base64 エンコードだけで 6MB に達するため、1 件でも送信できません。6MB を超えるリクエストは RAG Lambda に届かないため、上の 400 にはなりません。

添付ファイルはクエリ拡張と回答生成のモデルに渡されます。Knowledge Base の検索には使われません。

### レスポンス

成功すると、ステータス 200 で次の形式の JSON を返します。

```json
{
  "outputs": "<回答本文>\n\n<定型フッター>\n\n<参考情報>",
  "usageMetadata": [
    {
      "modelVersion": "jp.anthropic.claude-haiku-4-5-20251001-v1:0",
      "requestCount": 1,
      "tokens": { "inputTokens": 1000, "outputTokens": 200, "totalTokens": 1200 }
    }
  ]
}
```

| キー | 内容 |
|---|---|
| `outputs` | 回答本文、アプリの TOML の `responseFooter`、参考情報（引用文と引用ファイル）を順につないだ文字列 |
| `usageMetadata` | モデルごとのリクエスト数とトークン数の配列。料金を計算できるモデルでは `estimatedCostInfo` も含む。`RetrieveAndGenerate` の使用量は含まない |

RAG Lambda の処理でエラーになった場合は、ステータス 400（リクエストの誤り）または 500（内部エラー）で `{"error": "<メッセージ>"}` を返します。

### タイムアウト

API Gateway の統合タイムアウトは、AWS 既定の上限が 29 秒です。`parameter.local.example.ts` でも `apiLambdaIntegrationTimeout` に `29` を指定しています。

クエリ拡張、並列検索、関連性評価、回答生成の合計が 29 秒を超えると、API Gateway は `504` を返します。Lambda のタイムアウトは 900 秒のため、このとき Lambda はまだ実行中のことがあります。

29 秒を超える値を使うには、先に Service Quotas で統合タイムアウトの上限緩和を申請します。承認後は `apiLambdaIntegrationTimeout` に最大 300 秒まで指定できます。この項目を `parameter.local.ts` から削除すると `cdk.json` の `180` が使われるため、上限を緩和していないアカウントでは `29` の指定を残してください。

統合タイムアウトを延ばした場合も、`tools/invoke-private-api.sh` では応答を受け取れないことがあります。スクリプトが使う `aws lambda invoke` の読み取りタイムアウトは既定の 60 秒のため、応答に 60 秒以上かかると、テスト用 Lambda の処理が続いていても AWS CLI 側でタイムアウトすることがあります。テスト用 Lambda にも、HTTP 通信に 100 秒、関数全体に 120 秒のタイムアウトがあります。

## 設定変更時の制約とコスト

### in-place で反映できない変更

`NetworkStack` はサブネット ID・セキュリティグループ ID・VPC エンドポイント ID を CloudFormation Export として公開し、`qeRagApi` と `TestClientStack` がそれを Import しています。使用中の Export は変更できません。そのため、新規 VPC モードと既存 VPC モードの切り替えなど、Export の値が変わる変更では、`cdk deploy` が次のエラーで失敗します。

```text
Export cannot be updated as it is in use by ...
```

この場合は、一度全スタックを destroy してから再デプロイします。投入済みの文書も削除されるため、先に「[1. 破棄前の準備](#1-破棄前の準備)」の手順を行ってください。

### コスト

| リソース | 料金の目安 |
|---|---|
| Interface エンドポイント | 1 つあたり、1 AZ・1 時間で約 $0.014。新規 VPC モードでは 5 つ × 2 AZ で約 $3.4/日 |
| S3 Gateway エンドポイント | 無料 |
| KMS CMEK | 1 キーあたり約 $1/月。スタックの破棄後も残る |

既存 VPC のエンドポイントを再利用すると、その分だけ Interface エンドポイントの課金が減ります。

検証用途では使い終わったら destroy してください。

## 破棄（`cdk destroy`）の注意点と後片付け

所要時間は 1 時間程度を見込んでください。DataSource の削除エラーと、Lambda の ENI が残ることによる削除エラーは、高い確率で発生します。

この章の構成は次のとおりです。番号は節の番号に対応しています。

1. 破棄前の準備（更新の停止、対象の確認、文書の退避、DataSource の変更、スタック ID の記録）
2. 破棄の実行
3. 残った ENI の削除と、破棄の再実行（破棄に失敗した場合）
4. 残ったロググループの削除
5. 残った KMS キーの削除予約（完全に撤去する場合）
6. API Gateway のログ出力用ロールの確認

### 1. 破棄前の準備

この手順は `cdk destroy` を実行する前に行います。複数のアプリをデプロイしている場合は、Knowledge Base の特定、文書の退避、DataSource の変更をアプリごとに行ってください。

#### 更新の停止

文書の退避を始める前に、対象の環境へのデプロイと、文書・metadata JSON の追加、更新、削除を止めてください。自動でアップロードする処理がある場合は、その処理も止めます。退避した後に加えた変更は、破棄したときにバケットと一緒に失われます。

破棄が途中で失敗した場合も、後片付けが終わるまで止めたままにします。止めている間に変更があった場合は、対象を確認し、必要な文書を改めて退避してください。

#### 対象の確認

操作しているアカウントと、破棄されるスタックの一覧を確認します。`-c deployTestClient=true` を付けてデプロイした場合は、`cdk list` にも同じ指定を付けます。

```bash
aws sts get-caller-identity --query Account --output text
npx cdk list -c env=-dev
```

アプリごとのスタック名には環境名が付きません。一覧にあるアプリのスタックを、別の環境で使っていないことも確認してください。

続けて、「[対象の Knowledge Base の特定](#対象の-knowledge-base-の特定)」のコマンドで `APP_NAME`、`KB`、`DS`、`BUCKET_ARN` を設定します。文書の退避と DataSource の変更では、これらの変数を使います。

#### 文書の退避

スタックを破棄すると、データソースバケットは中の文書ごと削除されます（`autoDeleteObjects: true`）。次に説明する DataSource の `RETAIN` を指定しても、文書は残りません。再デプロイした環境でも使う場合は、`docs/` の下にある文書と metadata JSON を手元に退避します。

```bash
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
SRC="s3://${BUCKET_ARN#arn:aws:s3:::}/docs/"
BACKUP_DIR="$HOME/docs-backup-${ACCOUNT_ID}-${APP_NAME}-$(date +%Y%m%d-%H%M%S)"

if [ -n "$ACCOUNT_ID" ] && [ -n "$APP_NAME" ] && [ -n "$BUCKET_ARN" ] \
  && mkdir "$BACKUP_DIR" && aws s3 sync "$SRC" "$BACKUP_DIR/"; then
  echo "退避先: $BACKUP_DIR"
  echo "S3 のオブジェクト数と、手元のファイル数:"
  aws s3 ls "$SRC" --recursive | grep -vc '/$'
  find "$BACKUP_DIR" -type f | wc -l
else
  echo "退避に失敗しました。cdk destroy を実行しないでください。" >&2
fi
```

2 つの数が一致し、退避したファイルを開けることを確認してください。S3 側の数には S3 コンソールなどで作成したフォルダー（名前が `/` で終わるオブジェクト）を含めていません。文書を退避する必要がある場合は、この確認が終わるまで `cdk destroy` を実行しないでください。

#### DataSource の `dataDeletionPolicy` の変更

上流の `lib/rag-s3vectors-kb-stack.ts` は `AWS::Bedrock::DataSource` に `dataDeletionPolicy` を指定していないため、既定の `DELETE` になります。このとき、DataSource の削除時にベクトルストアからのデータ削除を試みて、次のエラーで失敗することがあります。

```text
Unable to delete data from vector store for data source with ID xxxx.
... consider updating the dataDeletionPolicy of the data source to RETAIN
```

destroy の前に `RETAIN` へ変更しておくと回避できます。ベクトルストアはスタックごと削除されるため、`RETAIN` にしてもベクトルデータは残りません。

更新の API には変更しない設定も渡す必要があります。現在の設定を取得し、`dataDeletionPolicy` だけを書き換えて更新します。

```bash
DS_JSON=$(mktemp)

aws bedrock-agent get-data-source \
  --knowledge-base-id "$KB" --data-source-id "$DS" --output json \
  | python3 -c '
import json, sys
ds = json.load(sys.stdin)["dataSource"]
keys = ["knowledgeBaseId", "dataSourceId", "name", "description", "dataSourceConfiguration",
        "serverSideEncryptionConfiguration", "vectorIngestionConfiguration"]
body = {k: ds[k] for k in keys if k in ds}
body["dataDeletionPolicy"] = "RETAIN"
json.dump(body, sys.stdout)
' > "$DS_JSON" \
  && aws bedrock-agent update-data-source --cli-input-json "file://$DS_JSON" \
    --query 'dataSource.dataDeletionPolicy' --output text

rm -f "$DS_JSON"
```

最後に `RETAIN` と表示されれば、変更は完了です。

#### スタック ID の記録

破棄を再実行するときの対象の確認と、破棄した後に残るロググループや KMS キーの特定に使うため、スタック ID をファイルに記録します。スタック ID はスタックを作成するたびに変わる一意の値で、スタックを削除した後も 90 日間は、この ID からリソースの一覧を取得できます。

次のコマンドは全てのスタックの名前を `names.txt` に、スタック ID を `ids.txt` に記録します。アプリが複数あっても 1 回だけ実行します。`-c deployTestClient=true` を付けてデプロイした場合は、`cdk list` にも同じ指定を付けてください。`--app` は、CDK アプリのログがスタック名に混ざらないよう、標準エラー出力に送るための指定です。

```bash
ENV_SUFFIX=-dev
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
RECORD_DIR="$HOME/stack-record-${ACCOUNT_ID}${ENV_SUFFIX}-$(date +%Y%m%d-%H%M%S)"

if [ -n "$ACCOUNT_ID" ] && mkdir "$RECORD_DIR" \
  && npx cdk list -c "env=${ENV_SUFFIX}" \
    --app 'npx ts-node --prefer-ts-exts bin/qe-rag-apis-closed.ts 1>&2' \
    > "$RECORD_DIR/names.txt"; then
  while read -r s; do
    aws cloudformation describe-stacks --stack-name "$s" \
      --query 'Stacks[0].StackId' --output text < /dev/null \
      || echo "取得に失敗しました: $s" >&2
  done < "$RECORD_DIR/names.txt" > "$RECORD_DIR/ids.txt"
  echo "記録先: $RECORD_DIR"
  cat "$RECORD_DIR/names.txt" "$RECORD_DIR/ids.txt"
else
  echo "アカウント ID かスタックの一覧を取得できないため、記録を中止しました。" >&2
fi
```

表示された内容について次の点を確認し、記録先のパスを控えます。

- `names.txt` の内容がスタック名だけで、「対象の確認」で確認したスタックが全て含まれている。
- 全てのスタックの ID が表示されている。まだデプロイしていないスタックの ID は、なくても問題ありません。

足りないスタックがある場合や、記録を中止した場合は、原因を解消して記録し直すまで破棄に進まないでください。

### 2. 破棄の実行

1 の準備を全て済ませてから、次のコマンドで破棄します。

```bash
npx cdk destroy --all -c env=-dev
```

`-c deployTestClient=true` を付けてデプロイした場合は、破棄するときにも必ず同じ指定を付けてください。

```bash
npx cdk destroy --all -c env=-dev -c deployTestClient=true
```

付け忘れると、`TestClientStack` が削除の対象から外れます。`TestClientStack` は `NetworkStack` の Export を参照したまま残るため、`NetworkStack` の削除が失敗します。`parameter.local.ts` で `deployTestClient: true` を指定している場合は、`-c` の指定は不要です。

### 3. VPC 接続 Lambda の ENI の解放遅延

Lambda 関数を削除した後も、Lambda が作成した ENI（Hyperplane ENI）は 20〜40 分残り、サブネットと SG の削除を妨げます。Lambda が ENI を削除する前に関数の実行ロールが削除されると、ENI は Lambda の管理から外れ、自動では削除されません。ENI が残っていると、CloudFormation が次のエラーでスタックを `DELETE_FAILED` にすることがあります。

```text
The subnet 'subnet-xxxx' has dependencies and cannot be deleted.
resource sg-xxxx has a dependent object
```

#### 残った ENI の削除

`NetworkStack` が作成した Lambda 用 SG を使っている ENI を一覧します。`NETWORK_STACK_ID` には、破棄前に記録した `NetworkStack` のスタック ID を設定してください。SG で絞り込むため、同じ VPC にある他のシステムの ENI は、この SG を使っていない限り表示されません。

```bash
NETWORK_STACK_ID=
LAMBDA_SG=$(aws cloudformation list-stack-resources \
  --stack-name "${NETWORK_STACK_ID:?NetworkStack のスタック ID を設定してください}" \
  --query "StackResourceSummaries[?ResourceType=='AWS::EC2::SecurityGroup' && starts_with(LogicalResourceId, 'LambdaSg')].PhysicalResourceId" \
  --output text)

aws ec2 describe-network-interfaces \
  --filters "Name=group-id,Values=${LAMBDA_SG:?Lambda 用 SG の ID を取得できませんでした}" \
  --query 'NetworkInterfaces[].[NetworkInterfaceId,InterfaceType,Status,RequesterManaged,SubnetId,Description]' \
  --output text
```

手動で削除できるのは、次の 3 つを全て満たす ENI だけです。

- `InterfaceType` が `interface` になっている。`lambda` の間は Lambda が管理しているため、変わるまで待ちます。
- `Status` が `available` になっている。
- `Description` が `AWS Lambda VPC ENI-` で始まる。

1 つの ENI を複数の Lambda 関数が共有することがあるため、`Description` に含まれる関数名だけで判断しないでください。

対象の ENI を 1 つずつ削除します。

```bash
ENI_ID=
aws ec2 delete-network-interface \
  --network-interface-id "${ENI_ID:?削除する ENI の ID を設定してください}"
```

#### 破棄を再実行する前の照合

全ての ENI を削除できたら、破棄を再実行します。`cdk destroy` は途中のスタックで失敗するとそこで中断するため、`NetworkStack` 以外のスタックも残っていることがあります。再実行すると、削除済みのスタックは飛ばされ、残っているスタックが依存関係の順に削除されます。

ただし、`cdk destroy` はスタックの名前で対象を特定します。最初の破棄の後に同じ名前で再デプロイされたスタックがあると、そのスタックも削除されます。アカウント、リージョン、`parameter.local.ts`、`-c` の指定が最初の破棄と同じであることを確認したうえで、残っているスタックを破棄前の記録と照合してください。

`RECORD_DIR` には「[スタック ID の記録](#スタック-id-の記録)」で控えた記録先のパスを設定します。`-c deployTestClient=true` を付けて破棄した場合は、次の `cdk list` と `cdk destroy` にも同じ指定を付けてください。

```bash
RECORD_DIR=
STACK_NAMES=$(mktemp)

if aws sts get-caller-identity --query Account --output text \
  && npx cdk list -c env=-dev \
    --app 'npx ts-node --prefer-ts-exts bin/qe-rag-apis-closed.ts 1>&2' \
    > "$STACK_NAMES" \
  && diff "${RECORD_DIR:?記録先のパスを設定してください}/names.txt" "$STACK_NAMES"; then
  while read -r s; do
    id=$(aws cloudformation describe-stacks --stack-name "$s" \
      --query 'Stacks[0].StackId' --output text < /dev/null) \
      || { echo "取得できません: $s"; continue; }
    if grep -qxF "$id" "$RECORD_DIR/ids.txt"; then
      echo "記録と一致: $s"
    else
      echo "記録と不一致: $s"
    fi
  done < "$STACK_NAMES"
  echo "確認が終わりました。再実行してよいかは、手順書の条件で判断してください。"
else
  echo "照合できませんでした。cdk destroy を再実行しないでください。" >&2
fi
```

アカウントやスタックの一覧を取得できない場合と、一覧が破棄前の記録と異なる場合は、「照合できませんでした」と表示されます。

#### 破棄の再実行

次の条件を全て満たす場合だけ、照合に続けて `cdk destroy` を再実行します。

- 最後に「確認が終わりました」と表示されている。この表示は、照合の結果に問題がないという意味ではありません。
- 削除に失敗した `NetworkStack` が「記録と一致」と表示されている。
- 「記録と不一致」と表示されたスタックがない。
- 「取得できません」と表示されたスタックは、エラーの内容が全て `does not exist`（削除済み、または未デプロイ）になっている。
- 最初に文書を退避した後に、文書・metadata JSON の変更と、残っているスタックの更新が行われていない。どちらも照合では分からないため、他の担当者にも確認してください。

```bash
npx cdk destroy --all -c env=-dev
```

#### スタックを個別に削除する場合

条件を満たさない場合や、設定を変更したなどの理由で再実行できない場合は、`cdk destroy --all` を使わず、記録したスタック ID を指定して 1 つずつ削除します。

最初に退避した後に文書や metadata JSON が変更されていた場合は、`<appName>-qeRagKB` を削除する前に、改めて退避してください。複数のアプリを扱ったシェルには、最後に作業したアプリの変数が残っています。「[対象の Knowledge Base の特定](#対象の-knowledge-base-の特定)」のコマンドで、対象のアプリの `APP_NAME` と `BUCKET_ARN` を設定し直してから退避します。

スタックは次の順に削除します。複数のアプリがある場合は、同じ段階のスタックを全て削除してから次の段階に進んでください。

1. `<appName>-qeRagApi` と `TestClientStack`
2. `NetworkStack` と `<appName>-qeRagKB`
3. `<appName>-SwitchRoleStack`
4. `SharedCmekStack`（共有 CMEK 方式の場合）

`STACK_ID` に対象のスタック ID を設定し、名前と状態を確認します。状態が `DELETE_COMPLETE` であれば削除済みなので、次のスタックに進みます。

```bash
STACK_ID=
aws cloudformation describe-stacks \
  --stack-name "${STACK_ID:?削除するスタックの ID を設定してください}" \
  --query 'Stacks[0].[StackName,StackStatus]' --output text
```

対象に間違いがなければ、削除を開始し、完了するまで待ちます。エラーになった場合は、原因を解消するまで次のスタックに進まないでください。

```bash
aws cloudformation delete-stack \
  --stack-name "${STACK_ID:?削除するスタックの ID を設定してください}" \
  && aws cloudformation wait stack-delete-complete --stack-name "$STACK_ID"
```

### 4. CloudWatch Logs の残存と削除手順

`cdk destroy` の後も、CloudFormation の管理下にないロググループと、`RemovalPolicy.RETAIN` が指定されたロググループが残ります。課金は微小ですが、放置すると、次回のデプロイ時に古いロググループと新しいものを見分けにくくなります。

次のロググループは残るため、手動での削除が必要です。

| ロググループ | 残る理由 |
|---|---|
| `NetworkStack` の VPC フローログ用ロググループ | CDK が既定で `RemovalPolicy.RETAIN` を指定する |
| `API-Gateway-Execution-Logs_<api-id>/prod` | API Gateway サービスが自動で作成する（`loggingLevel` を設定しているため） |
| `/aws/lambda/<stack>-CustomS3AutoDeleteObjectsCu-*` | CDK 内部のカスタムリソース用 Lambda のログ。Lambda サービスが自動で作成する |
| `/aws/lambda/<stack>-CustomVpcRestrictDefaultSGCustomR-*` | 同上（新規 VPC モードのみ） |
| `/aws/lambda/<stack>-OpenSearchServerlessIndex*` | インデックスを作成する Lambda のログ（OpenSearch Serverless を使う方式のみ）。Lambda サービスが自動で作成する |

一方、`logs.LogGroup` を明示的に作成して `removalPolicy: RemovalPolicy.DESTROY` を指定し、Lambda の `logGroup` プロパティに渡したロググループは、スタックと一緒に削除されます。上流の `rag-lambda/index.ts` と本 fork の `test-client-stack.ts` はこの方式です。

コードを変更する場合も、Lambda の `logRetention` プロパティは使わないでください。ロググループは Lambda サービスが自動作成する扱いになり、CloudFormation の管理外となるため destroy 後に残ります。カスタムリソース用のロググループも余分に増えます。このプロパティ自体が非推奨で、`logGroup` への移行が推奨されています。

#### 削除手順

名前の一部が一致するだけでは、別の環境や他のプロジェクトのロググループも対象に入ってしまいます。「[スタック ID の記録](#スタック-id-の記録)」で作成した `ids.txt` を使い、破棄したスタックのリソース ID からロググループ名を組み立てて、現在も残っているものだけを抽出します。`STACK_IDS` には `ids.txt` のパスを設定してください。

RAG Lambda のロググループ（`/aws/lambda/<appName>-RagFunction`）は、抽出の対象に含めていません。スタックと一緒に削除されるうえ、同じ `appName` で再デプロイすると、稼働中のロググループと同じ名前になるためです。

```bash
STACK_IDS=
CANDIDATES=$(mktemp)

# 破棄したスタックのリソースから、残っている可能性があるロググループの名前を作る
while read -r id; do
  st=$(aws cloudformation describe-stacks --stack-name "$id" \
    --query 'Stacks[0].StackStatus' --output text < /dev/null)
  if [ "$st" != "DELETE_COMPLETE" ]; then
    echo "削除が完了していないため対象外: $id ($st)" >&2
    continue
  fi
  aws cloudformation list-stack-resources --stack-name "$id" --output text \
    --query 'StackResourceSummaries[].[ResourceType,PhysicalResourceId]' < /dev/null \
    | while read -r rtype rid; do
      case "$id $rtype" in
        *:stack/NetworkStack*" AWS::Logs::LogGroup") echo "$rid" ;;
        *:stack/NetworkStack*" AWS::Lambda::Function") echo "/aws/lambda/$rid" ;;
        *-qeRagKB/*" AWS::Lambda::Function") echo "/aws/lambda/$rid" ;;
        *-qeRagApi/*" AWS::ApiGateway::RestApi") echo "API-Gateway-Execution-Logs_$rid/prod" ;;
      esac
    done
done < "${STACK_IDS:?スタック ID を記録したファイルのパスを設定してください}" > "$CANDIDATES"

# 候補のうち、現在も残っているもの
aws logs describe-log-groups --query 'logGroups[].[logGroupName]' --output text \
  | grep -Fxf "$CANDIDATES"
```

表示されたロググループに必要なログが残っていないことを確認し、1 つずつ削除します。稼働中のスタックが使っているロググループは削除しないでください。

```bash
LOG_GROUP_NAME=
aws logs delete-log-group \
  --log-group-name "${LOG_GROUP_NAME:?削除するロググループ名を設定してください}"
```

スタック ID を記録せずに破棄した場合は、削除済みのスタックの一覧から調べます。

```bash
APP_NAME=qerag-shared-1
ENV_SUFFIX=-dev

aws cloudformation list-stacks --stack-status-filter DELETE_COMPLETE \
  --query "StackSummaries[?StackName=='NetworkStack${ENV_SUFFIX}' || StackName=='SharedCmekStack${ENV_SUFFIX}' || StackName=='${APP_NAME}-qeRagKB' || StackName=='${APP_NAME}-qeRagApi'].[StackName,CreationTime,DeletionTime,StackId]" \
  --output text
```

同じ名前のスタックが複数あるときは、作成日時と削除日時で見分けます。特定したスタック ID を 1 行に 1 つずつ書いたファイルを作り、そのパスを `STACK_IDS` に設定してください。複数のアプリを破棄した場合は、`APP_NAME` を変えて繰り返し、同じファイルにまとめます。

### 5. KMS カスタマーマネージドキー（CMEK）の残存

データの暗号化に使う KMS キーは `RemovalPolicy.RETAIN` を指定しているため、`cdk destroy` の後も削除されずに残ります。残っている間は、1 キーあたり月額約 $1 の課金が続きます。

検証用途などで完全に撤去する場合は、キーの削除を予約します。予約した時点でキーは暗号化にも復号にも使えなくなり、待機期間が過ぎて削除されると、そのキーで暗号化したデータは二度と復号できません。

対象のキーは記録しておいたスタック ID から特定します。`KB_STACK_ID` に設定するスタック ID と実施する回数は、方式によって異なります。

- アプリごとにキーを作成する方式では `<appName>-qeRagKB` のスタック ID を設定し、破棄したアプリごとに行います。
- 共有 CMEK 方式では `SharedCmekStack` のスタック ID を設定し、1 回だけ行います。複数のアプリが同じキーを使っているため、アプリごとに繰り返す必要はありません。

次のコマンドは、スタックの削除が完了している場合だけキーを表示します。

```bash
KB_STACK_ID=
KEY_ID=
STACK_STATUS=$(aws cloudformation describe-stacks \
  --stack-name "${KB_STACK_ID:?スタック ID を設定してください}" \
  --query 'Stacks[0].StackStatus' --output text)

if [ "$STACK_STATUS" = "DELETE_COMPLETE" ]; then
  KEY_ID=$(aws cloudformation list-stack-resources --stack-name "$KB_STACK_ID" \
    --query "StackResourceSummaries[?ResourceType=='AWS::KMS::Key'].PhysicalResourceId" --output text)
  aws kms describe-key --key-id "${KEY_ID:?このスタックに KMS キーはありません}" \
    --query 'KeyMetadata.[KeyId,KeyState,CreationDate,Description]' --output text \
    || KEY_ID=
else
  echo "スタックの削除完了を確認できないため、中止しました（状態: ${STACK_STATUS:-不明}）。" >&2
fi
```

中止した場合は、キーの削除を予約せず、先にスタックの破棄を完了させてください。キーの情報が表示されない場合も、原因を解消するまで予約に進まないでください。

`Description` だけで対象を決めないでください。同じ `appName` で再デプロイすると同じ `Description` のキーが増え、共有 CMEK の `Description` はどの環境でも同じです。次のいずれかに当てはまる場合は、削除の予約を見送ってください。

- 現在稼働しているスタックや、他のアプリがそのキーを使っている。
- そのキーで暗号化したデータが残っていて、今後も必要になる。
- スタックの削除から 90 日が過ぎたなどの理由で、どのスタックのキーかを確認できない。

問題がなければ、7 日後の削除を予約します。

```bash
aws kms schedule-key-deletion \
  --key-id "${KEY_ID:?キー ID を設定してください}" --pending-window-in-days 7
```

待機期間中であれば予約を取り消せます。先に、対象のキーに間違いがなく、状態が `PendingDeletion` であることを確認します。

```bash
KEY_ID=
aws kms describe-key --key-id "${KEY_ID:?キー ID を設定してください}" \
  --query 'KeyMetadata.[Arn,KeyState,Description]' --output text
```

取り消した直後のキーは無効になっているため、取り消しに成功した場合だけ、続けて有効に戻します。

```bash
aws kms cancel-key-deletion --key-id "${KEY_ID:?キー ID を設定してください}" \
  && aws kms enable-key --key-id "$KEY_ID"
```

### 6. API Gateway のログ出力用ロールの確認

同じアカウントとリージョンに他の API がある場合は、破棄した後もその API のログが CloudWatch Logs に出力されていることを確認してください。

ログが出力されていなくても、原因がこの設定とは限りません。設定を変更する前に、現在の設定と、設定されているロールが存在するかを確認します。

```bash
if CURRENT_ROLE_ARN=$(aws apigateway get-account --query cloudwatchRoleArn --output text); then
  case "$CURRENT_ROLE_ARN" in
    arn:*)
      echo "設定中のロール: $CURRENT_ROLE_ARN"
      aws iam get-role --role-name "${CURRENT_ROLE_ARN##*/}" \
        --query 'Role.[Arn,AssumeRolePolicyDocument]' --output json
      ;;
    *)
      echo "ログ出力用ロールは設定されていません。"
      ;;
  esac
else
  echo "設定を取得できませんでした。" >&2
fi
```

結果に応じて、次のように対応します。

| 結果 | 対応 |
|---|---|
| 設定を取得できない | 設定を変更せず、権限とリージョンを確認してからやり直す |
| ロールが設定されていない | API Gateway は CloudWatch Logs に書き込めないため、ロールの設定を検討する |
| ロールが存在し、ARN が設定中のロールと一致する | 設定を変更せず、他の原因を調べる |
| `NoSuchEntity` のエラーになる、または ARN が一致しない | 削除済みのロールが設定に残っている可能性があるため、ロールの再設定を検討する |
| その他のエラーになる | 設定を変更せず、エラーの原因を解消してからやり直す |

設定し直すときは、デプロイ前に控えたロールなど、復旧先のロールを決めます。そのロールについても `aws iam get-role` を実行し、ロールが存在することと、信頼ポリシーが `apigateway.amazonaws.com` を許可していることを確認してください。CloudWatch Logs への書き込み権限（AWS 管理ポリシーの `AmazonAPIGatewayPushToCloudWatchLogs` か、同等の権限）も必要です。この設定はアカウントとリージョンの全ての API に影響するため、管理者と調整してから次のコマンドを実行します。

```bash
ROLE_ARN=
aws apigateway update-account --patch-operations \
  "op=replace,path=/cloudwatchRoleArn,value=${ROLE_ARN:?ロールの ARN を設定してください}"
```
