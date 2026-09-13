import { z } from 'zod';

// fork-local: CIDR 形式のバリデーションパターン
const cidrPattern = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;

// Common Validator
export const stackInputSchema = z.object({
  account: z.string().default(process.env.CDK_DEFAULT_ACCOUNT ?? ''),
  region: z.string().default(process.env.CDK_DEFAULT_REGION ?? 'ap-northeast-1'),
  env: z.string().default(''),
  anonymousUsageTracking: z.coerce.boolean().default(true),

  // RAG KB
  embeddingModelId: z.string().default('amazon.titan-embed-text-v2:0'),
  ragKnowledgeBaseStandbyReplicas: z.coerce.boolean().default(false),
  ragKnowledgeBaseAdvancedParsing: z.coerce.boolean().default(false),
  ragKnowledgeBaseAdvancedParsingModelId: z
    .string()
    .default('anthropic.claude-3-haiku-20240307-v1:0'),

  // Flows
  qeRagAppNames: z.array(
    z.object({
      appName: z.string(),
      appParamFile: z.string(),
    })
  ),
  // Flows with Shared CMEK
  qeRagAppNamesWithSharedCmek: z
    .array(
      z.object({
        appName: z.string(),
        appParamFile: z.string(),
      })
    )
    .default([]),
  // Flows with S3 Vectors backend (individual CMEK per app)
  qeRagAppNamesWithS3Vectors: z
    .array(
      z.object({
        appName: z.string(),
        appParamFile: z.string(),
      })
    )
    .default([]),

  // WAF
  allowedIpV4AddressRanges: z.array(z.string()).nullable(),
  allowedIpV6AddressRanges: z.array(z.string()).nullable(),
  allowedCountryCodes: z.array(z.string()).nullable(),

  // SwitchRole
  idcUserNames: z.array(z.string()),
  switchRoleName: z.string().default(''),

  // Bedrock regions allowed for model invocation (defaults to deploy region if not specified)
  bedrockRegions: z.array(z.string()).optional(),

  // Log level
  logLevel: z.string().default('INFO'),

  // API Lambda Integration Timeout (seconds)
  apiLambdaIntegrationTimeout: z
    .coerce.number()
    .min(29, 'API Gatewayの最小タイムアウトは29秒です')
    .max(300, 'API Gatewayの最大タイムアウトは300秒です')
    .default(29),

  // --- fork-local addition (closed network) ---
  // Lambda と VPC エンドポイントを収容するプライベートネットワークの CIDR。
  // existingVpc を指定した場合は使用されない。
  vpcCidr: z
    .string()
    .regex(cidrPattern, 'vpcCidr は CIDR 形式で指定してください')
    .default('10.130.0.0/20'),

  // 既存 VPC に相乗りする場合の設定。
  // 指定すると VPC は作成せず、既存 VPC 内に新規サブネットのみを作成する。
  // 省略時は vpcCidr で新規 VPC を作成する（従来動作）。
  existingVpc: z
    .object({
      /** 相乗り先の既存 VPC ID */
      vpcId: z.string().regex(/^vpc-[0-9a-f]+$/, 'vpcId は vpc-xxxx 形式で指定してください'),
      /** 既存 VPC の CIDR（Lambda SG の egress 先および VPC エンドポイント作成に必要） */
      vpcCidrBlock: z
        .string()
        .regex(cidrPattern, 'vpcCidrBlock は CIDR 形式で指定してください'),
      /** 新規に作成するサブネット。可用性のため 2 AZ 以上を指定する */
      subnets: z
        .array(
          z.object({
            availabilityZone: z.string(),
            /** 既存 VPC の空き空間から割り当てた CIDR */
            cidrBlock: z
              .string()
              .regex(cidrPattern, 'subnets[].cidrBlock は CIDR 形式で指定してください'),
          })
        )
        .min(2, 'サブネットは 2 AZ 以上指定してください'),
    })
    .optional(),

  // 追加で許可する execute-api VPC エンドポイント ID。
  // 別 VPC（共有リソース VPC 等）のエンドポイント経由でも API を呼ばせたい場合に指定する。
  // 未指定なら閉域 VPC 内のエンドポイント経由のみ許可される。
  additionalExecuteApiVpcEndpointIds: z.array(z.string()).default([]),

  // Private API の疎通確認用 Lambda（TestClientStack）をデプロイするかどうか。
  // 検証専用。既定では作成しない。
  deployTestClient: z.coerce.boolean().default(false),

  // VPC エンドポイントをサービスごとに既存のものへ差し替える設定。
  // ID を指定したサービスはエンドポイントを新規作成せず、既存のものを再利用する。
  // 既存 VPC に privateDnsEnabled のエンドポイントが既にある場合、
  // 同一サービスの 2 つ目は作成できないため、ここで既存 ID を指定する。
  vpcEndpointIds: z
    .object({
      bedrockRuntime: z.string().optional(),
      bedrockAgentRuntime: z.string().optional(),
      kms: z.string().optional(),
      logs: z.string().optional(),
      /** execute-api だけは API Gateway のリソースポリシーで ID を直接使用する */
      executeApi: z.string().optional(),
      /** S3 は Gateway 型。指定すると Gateway エンドポイントを作成しない */
      s3: z.string().optional(),
    })
    .default({}),
});

export type StackInput = z.infer<typeof stackInputSchema>;
