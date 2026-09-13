/**
 * fork ローカルのデプロイ設定のテンプレート（上流には存在しないファイル）。
 *
 * 使い方:
 *
 *   cp parameter.local.example.ts parameter.local.ts
 *
 * としてコピーし、環境に合わせて値を書き換えること。
 * `parameter.local.ts` は .gitignore 済みでコミットされない。
 *
 * 上流の `parameter.ts` はこのファイルから `deploy_envs` を import するだけになっており、
 * ローカル固有の値は全てここに閉じている。上流を merge しても衝突しない。
 *
 * `cdk.json` の context は上流のサンプル値のまま維持し、実際にデプロイで使う値は
 * ここで上書きする（context よりも deploy_envs が優先される）。
 */
import { StackInput } from './lib/stack-input';

export const deploy_envs: Record<string, Partial<StackInput>> = {
  '-dev': {
    // デプロイする RAG API の定義。ベクトルストアの構成ごとにキーが分かれている。
    //   qeRagAppNames            : OpenSearch Serverless（個別 CMEK）
    //   qeRagAppNamesWithSharedCmek : OpenSearch Serverless（共有 CMEK）
    //   qeRagAppNamesWithS3Vectors  : S3 Vectors
    qeRagAppNamesWithS3Vectors: [
      { appName: 'qerag-shared-1', appParamFile: 'qerag.toml' },
    ],

    // SSO スイッチロール名。
    // switch-role-stack.ts が信頼ポリシーの principal ARN を
    //   arn:aws:iam::<account>:role/aws-reserved/sso.amazonaws.com/<region>/<この値>
    // として組み立てるため、実在する Permission Set のロール名である必要がある。
    // 存在しない名前を指定すると IAM に拒否され、デプロイが失敗する。
    // 確認方法:
    //   aws iam list-roles --path-prefix /aws-reserved/sso.amazonaws.com/
    switchRoleName: 'AWSReservedSSO_SwitchOnlyRole_xxxxxxxxxxxx',

    // 作成されたロールを assume する Identity Center ユーザー名。
    // 信頼ポリシーの aws:userid 条件（*:<この値>）に使われる。
    idcUserNames: ['your-user@example.com'],

    // --- ネットワーク ---

    // 既定では新規 VPC を作成する。その VPC の CIDR。
    // existingVpc を指定した場合は使用されない。
    vpcCidr: '10.130.0.0/20',

    // 既存 VPC に相乗りする場合は以下のコメントを外す。
    // 指定すると VPC は作成せず、既存 VPC 内に隔離サブネットのみを新規作成する。
    // ルートテーブルもサブネットごとに新規作成するため、既存 VPC のルーティングには
    // 影響を与えない。サブネット CIDR は既存 VPC の空き空間から割り当てること。
    //
    // AZ は Transit Gateway アタッチメントのある AZ に合わせるとよい。
    // AZ 名はアカウントごとに物理 AZ への対応が異なるため、AZ ID で確認すること:
    //   aws ec2 describe-subnets --query 'Subnets[].[SubnetId,AvailabilityZone,AvailabilityZoneId]'
    //
    // existingVpc: {
    //   vpcId: 'vpc-xxxxxxxxxxxxxxxxx',
    //   vpcCidrBlock: '10.0.0.0/16',
    //   subnets: [
    //     { availabilityZone: 'ap-northeast-1a', cidrBlock: '10.0.32.0/24' },
    //     { availabilityZone: 'ap-northeast-1c', cidrBlock: '10.0.33.0/24' },
    //   ],
    // },

    // 既存 VPC に同一サービスの VPC エンドポイントが privateDnsEnabled で既に存在する
    // 場合、2 つ目は作成できない（1 VPC・1 サービスにつき 1 つまで）。
    // その場合は既存の ID をここで指定すると、新規作成せず既存のものを再利用する。
    // サービスごとに個別指定できるので、不足しているものだけを新規作成できる。
    // 確認方法:
    //   aws ec2 describe-vpc-endpoints --filters Name=vpc-id,Values=<vpc-id> \
    //     --query 'VpcEndpoints[].[ServiceName,VpcEndpointId,PrivateDnsEnabled]'
    //
    // vpcEndpointIds: {
    //   bedrockRuntime: 'vpce-xxxxxxxxxxxxxxxxx',
    //   bedrockAgentRuntime: 'vpce-xxxxxxxxxxxxxxxxx',
    //   kms: 'vpce-xxxxxxxxxxxxxxxxx',
    //   logs: 'vpce-xxxxxxxxxxxxxxxxx',
    //   executeApi: 'vpce-xxxxxxxxxxxxxxxxx',
    //   s3: 'vpce-xxxxxxxxxxxxxxxxx',
    // },

    // 追加で許可する execute-api VPC エンドポイント ID。
    // プライベート DNS はリージョン全体のワイルドカードのため、クライアントが
    // どの VPC の DNS で名前解決したかによって aws:SourceVpce が変わる。
    // 別 VPC（共有リソース VPC 等）のエンドポイント経由でも呼ばせたい場合に指定する。
    //
    // フロントアプリがサーバサイドで中継する構成であれば、クライアントは
    // API に直接アクセスしないため不要。オンプレから直接検証したい場合に使う。
    //
    // additionalExecuteApiVpcEndpointIds: ['vpce-xxxxxxxxxxxxxxxxx'],

    // --- その他 ---

    // API Gateway 統合タイムアウト（秒）。
    // AWS 既定の上限は 29 秒。それ以上を指定するには上限緩和申請が必要。
    // stack-input.ts のバリデーションは min 29 / max 300。
    apiLambdaIntegrationTimeout: 29,

    // Private API の疎通確認用 Lambda（TestClientStack）をデプロイするかどうか。
    // cdk のコンテキスト（-c deployTestClient=true）でも指定できる。
    // deployTestClient: true,

    // ログレベル
    logLevel: 'DEBUG',
  },

  // '-stg': { ... },
  // '-prd': { ... },
};
