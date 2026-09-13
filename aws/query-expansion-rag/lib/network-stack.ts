import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { NagSuppressions } from 'cdk-nag';
import { Construct } from 'constructs';

/**
 * 既存 VPC に相乗りする場合の設定
 */
export interface ExistingVpcConfig {
  /** 相乗り先の既存 VPC ID */
  readonly vpcId: string;
  /** 既存 VPC の CIDR */
  readonly vpcCidrBlock: string;
  /** 既存 VPC 内に新規作成するサブネット（2 AZ 以上） */
  readonly subnets: readonly {
    readonly availabilityZone: string;
    readonly cidrBlock: string;
  }[];
}

/**
 * 既存の VPC エンドポイントを再利用する場合の ID 群。
 * ID を指定したサービスは新規作成せず、既存のものを使用する。
 */
export interface VpcEndpointIds {
  readonly bedrockRuntime?: string;
  readonly bedrockAgentRuntime?: string;
  readonly kms?: string;
  readonly logs?: string;
  readonly executeApi?: string;
  readonly s3?: string;
}

/**
 * Properties for NetworkStack
 */
export interface NetworkStackProps extends StackProps {
  /** 新規 VPC を作成する場合の CIDR（existingVpc 指定時は未使用） */
  readonly vpcCidr: string;
  /** 指定すると VPC は作成せず、既存 VPC 内に新規サブネットのみを作成する */
  readonly existingVpc?: ExistingVpcConfig;
  /** サービスごとに既存 VPC エンドポイントを再利用する場合の ID */
  readonly vpcEndpointIds?: VpcEndpointIds;
}

/**
 * Stack that provisions the private network used by all RAG APIs.
 *
 * 2 つのモードがある。
 *
 * - **新規 VPC モード**（`existingVpc` 未指定）:
 *   プライベート（隔離）サブネットのみを持つ VPC を新規作成する。
 * - **既存 VPC モード**（`existingVpc` 指定）:
 *   VPC は作成せず、既存 VPC 内に隔離サブネットを新規作成してそこに収容する。
 *   ルートテーブルもサブネットごとに新規作成するため、既存 VPC のルーティングには
 *   一切影響を与えない。
 *
 * いずれのモードでも以下を作成する（エンドポイントは既存のものへ差し替え可能）。
 *
 * - Lambda 用・VPC エンドポイント用のセキュリティグループ
 * - Interface エンドポイント: Bedrock, Bedrock Agent, KMS, CloudWatch Logs, execute-api
 * - Gateway エンドポイント: S3
 *
 * NAT ゲートウェイとパブリックサブネットは持たず、全ての通信は VPC エンドポイント経由。
 */
export class NetworkStack extends Stack {
  public readonly vpc: ec2.IVpc;
  public readonly lambdaSecurityGroup: ec2.SecurityGroup;
  public readonly executeApiVpcEndpoint: ec2.IInterfaceVpcEndpoint;

  // 新規 VPC モードで context lookup を避けるため AZ をハードコードする。
  // デプロイリージョンは bin/qe-rag-apis-closed.ts で ap-northeast-1 に固定。
  get availabilityZones(): string[] {
    return ['ap-northeast-1a', 'ap-northeast-1c'];
  }

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);

    const endpointIds = props.vpcEndpointIds ?? {};

    // --- VPC ---
    // 新規作成した VPC（既存 VPC モードでは undefined）。cdk-nag の抑制対象判定に使う。
    let ownedVpc: ec2.Vpc | undefined;
    /** Lambda SG の egress 先となるネットワークの CIDR */
    let networkCidr: string;

    if (props.existingVpc) {
      // 既存 VPC モード: サブネットのみを新規作成する。
      // ルートテーブルは PrivateSubnet が local ルートのみのものを自動生成するため、
      // 既存 VPC のルーティングには影響しない。
      const subnets = props.existingVpc.subnets.map(
        (subnet, i) =>
          new ec2.PrivateSubnet(this, `RagSubnet${i + 1}`, {
            vpcId: props.existingVpc!.vpcId,
            availabilityZone: subnet.availabilityZone,
            cidrBlock: subnet.cidrBlock,
            mapPublicIpOnLaunch: false,
          })
      );

      // 作成したサブネットを isolatedSubnet として登録する。
      // これにより上流の rag-lambda/index.ts が指定している
      // `vpcSubnets: { subnetType: PRIVATE_ISOLATED }` がこのサブネットを選択する。
      this.vpc = ec2.Vpc.fromVpcAttributes(this, 'ExistingVpc', {
        vpcId: props.existingVpc.vpcId,
        vpcCidrBlock: props.existingVpc.vpcCidrBlock,
        availabilityZones: subnets.map((s) => s.availabilityZone),
        isolatedSubnetIds: subnets.map((s) => s.subnetId),
        isolatedSubnetRouteTableIds: subnets.map((s) => s.routeTable.routeTableId),
      });
      networkCidr = props.existingVpc.vpcCidrBlock;

      // 既存 VPC の VPC フローログは相乗り先の管理下にあるため触らない。
      // 代わりに自分で作成したサブネット単位でフローログを取得する。
      subnets.forEach((subnet, i) => {
        new ec2.FlowLog(this, `RagSubnetFlowLog${i + 1}`, {
          resourceType: ec2.FlowLogResourceType.fromSubnet(subnet),
          trafficType: ec2.FlowLogTrafficType.ALL,
          destination: ec2.FlowLogDestination.toCloudWatchLogs(),
        });
      });

      subnets.forEach((subnet, i) => {
        new CfnOutput(this, `RagSubnetId${i + 1}`, {
          value: subnet.subnetId,
          description: `Subnet created for the RAG network in ${subnet.availabilityZone}`,
        });
      });
    } else {
      // 新規 VPC モード（従来動作）: 隔離サブネットのみの VPC を作成する
      ownedVpc = new ec2.Vpc(this, 'Vpc', {
        ipAddresses: ec2.IpAddresses.cidr(props.vpcCidr),
        maxAzs: 2,
        natGateways: 0,
        subnetConfiguration: [
          {
            name: 'private',
            subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
            cidrMask: 22,
          },
        ],
        // VPC flow logs to CloudWatch
        flowLogs: {
          toCloudWatch: {
            trafficType: ec2.FlowLogTrafficType.ALL,
            destination: ec2.FlowLogDestination.toCloudWatchLogs(),
          },
        },
      });
      this.vpc = ownedVpc;
      networkCidr = props.vpcCidr;
    }

    // --- セキュリティグループ ---

    // Lambda にアタッチするセキュリティグループ。
    // egress は 443 のみ — 通信先は VPC エンドポイント。
    this.lambdaSecurityGroup = new ec2.SecurityGroup(this, 'LambdaSg', {
      vpc: this.vpc,
      description: 'Security group for RAG Lambda functions',
      allowAllOutbound: false,
    });
    this.lambdaSecurityGroup.addEgressRule(
      ec2.Peer.ipv4(networkCidr),
      ec2.Port.tcp(443),
      'HTTPS to VPC endpoints'
    );
    // オンプレミス向けの egress。サブネットのルートテーブルは local ルートのみのため、
    // 実際に疎通させるには別途 Transit Gateway 等へのルート追加が必要。
    this.lambdaSecurityGroup.addEgressRule(
      ec2.Peer.ipv4('10.0.0.0/8'),
      ec2.Port.tcp(443),
      'HTTPS to on-premises networks via VPN/Direct Connect'
    );

    // VPC インターフェースエンドポイント用のセキュリティグループ。
    // ingress は Lambda 用 SG からの 443 のみ。
    const endpointSg = new ec2.SecurityGroup(this, 'EndpointSg', {
      vpc: this.vpc,
      description: 'Security group for VPC interface endpoints',
      allowAllOutbound: false,
    });
    endpointSg.addIngressRule(
      this.lambdaSecurityGroup,
      ec2.Port.tcp(443),
      'HTTPS from Lambda SG'
    );

    // --- VPC エンドポイント ---

    // Gateway endpoint for S3 (free, attached via route tables)
    if (!endpointIds.s3) {
      this.vpc.addGatewayEndpoint('S3Endpoint', {
        service: ec2.GatewayVpcEndpointAwsService.S3,
      });
    }

    const interfaceEndpointDefaults = {
      subnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [endpointSg],
      privateDnsEnabled: true,
    };

    /**
     * existingId が指定されていれば既存エンドポイントを参照し、なければ新規作成する。
     */
    const interfaceEndpoint = (
      constructId: string,
      service: ec2.InterfaceVpcEndpointAwsService,
      existingId?: string
    ): ec2.IInterfaceVpcEndpoint =>
      existingId
        ? ec2.InterfaceVpcEndpoint.fromInterfaceVpcEndpointAttributes(
            this,
            constructId,
            { vpcEndpointId: existingId, port: 443 }
          )
        : this.vpc.addInterfaceEndpoint(constructId, {
            service,
            ...interfaceEndpointDefaults,
          });

    // Bedrock runtime — Converse API
    interfaceEndpoint(
      'BedrockRuntimeEndpoint',
      ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME,
      endpointIds.bedrockRuntime
    );

    // Bedrock agent runtime — Knowledge Base Retrieve / RetrieveAndGenerate
    interfaceEndpoint(
      'BedrockAgentRuntimeEndpoint',
      ec2.InterfaceVpcEndpointAwsService.BEDROCK_AGENT_RUNTIME,
      endpointIds.bedrockAgentRuntime
    );

    // KMS — encryption operations against CMEK
    interfaceEndpoint(
      'KmsEndpoint',
      ec2.InterfaceVpcEndpointAwsService.KMS,
      endpointIds.kms
    );

    // CloudWatch Logs — Lambda log delivery
    interfaceEndpoint(
      'LogsEndpoint',
      ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
      endpointIds.logs
    );

    // execute-api — Private API Gateway invocation entry point.
    // このエンドポイント ID は API Gateway のリソースポリシー
    // （aws:SourceVpce による制限）で直接使用される。
    this.executeApiVpcEndpoint = interfaceEndpoint(
      'ExecuteApiEndpoint',
      ec2.InterfaceVpcEndpointAwsService.APIGATEWAY,
      endpointIds.executeApi
    );

    // --- 出力 ---

    new CfnOutput(this, 'VpcId', {
      value: this.vpc.vpcId,
      description: 'VPC ID hosting the private RAG network',
    });

    new CfnOutput(this, 'ExecuteApiVpcEndpointId', {
      value: this.executeApiVpcEndpoint.vpcEndpointId,
      description: 'VPC endpoint ID used to invoke the private API Gateway',
    });

    // --- cdk-nag ---

    // 新規作成した VPC にのみ適用。既存 VPC モードではフローログをサブネット単位で
    // 取得しており、VPC 自体はこのスタックの管理対象外。
    if (ownedVpc) {
      NagSuppressions.addResourceSuppressions(
        ownedVpc,
        [
          {
            id: 'AwsSolutions-VPC7',
            reason: 'VPC flow logs are enabled via the flowLogs option',
          },
        ],
        true
      );
    }

    // EndpointSg only accepts ingress from the Lambda SG, but cdk-nag cannot
    // resolve the source SG ID at synth time and emits a false-positive warning.
    NagSuppressions.addResourceSuppressions(endpointSg, [
      {
        id: 'CdkNagValidationFailure',
        reason:
          'Ingress is restricted to the Lambda security group via SG reference; cdk-nag cannot resolve the SG token at synth time',
      },
    ]);
  }
}
