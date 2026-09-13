#!/usr/bin/env node
/**
 * 閉域ネットワーク構成用の CDK エントリポイント（fork 専用・上流には存在しないファイル）。
 *
 * 上流の `bin/qe-rag-apis.ts` を一切変更せずに残すため、閉域構成の配線だけを
 * このファイルに分離している。上流の bin との差分は以下の 2 点のみ:
 *
 *   1. ApiWafStack の代わりに NetworkStack（VPC + VPC エンドポイント）を 1 つ作成する
 *   2. RagLambdaApiStack に webAclArn を渡さず、vpc / lambdaSecurityGroup /
 *      executeApiVpcEndpoint を渡す
 *
 * それ以外のスタック構成は上流と同一。上流の bin/qe-rag-apis.ts が更新された場合は
 * その差分をこのファイルへ移植すること（docs/UPSTREAM.md の手順を参照）。
 */
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag'
import { getParams, validateAppNames } from '../parameter';
import { RagLambdaApiStack } from '../lib/rag-lambda-api-stack';
import { NetworkStack } from '../lib/network-stack';
import { TestClientStack } from '../lib/test-client-stack';
import { RagKnowledgeBaseStack } from '../lib/rag-knowledge-base-stack';
import { RagS3VectorsKbStack } from '../lib/rag-s3vectors-kb-stack';
import { SwitchRoleForBedrockFlowsDeveloperStack } from '../lib/switch-role-stack';
import { SharedCmekStack } from '../lib/shared-cmek-stack';
import { mergeAppParams } from '../parameter'

const app = new cdk.App();

// パラメータの取得
const params = getParams(app);

// アプリ名の重複チェック
validateAppNames(params);

if(!params.idcUserNames || params.idcUserNames.length === 0 || !params.switchRoleName || params.switchRoleName === ""){
  throw new Error("idcUserNames and switchRoleName must be set in cdk.json");
}

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: "ap-northeast-1",
};

// CDK-NAGの有効化
cdk.Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

// 全 RAG API が共有する閉域ネットワーク（VPC + VPC エンドポイント）
const network = new NetworkStack(app, `NetworkStack${params.env}`, {
  env: env,
  vpcCidr: params.vpcCidr,
  // existingVpc を指定すると VPC は作成せず、既存 VPC 内にサブネットのみを作る
  existingVpc: params.existingVpc,
  // ID を指定したサービスは VPC エンドポイントを新規作成せず既存のものを使う
  vpcEndpointIds: params.vpcEndpointIds,
});

// 疎通確認用クライアント（検証専用。deployTestClient=true のときのみ作成）
if (params.deployTestClient) {
  new TestClientStack(app, `TestClientStack${params.env}`, {
    env: env,
    vpc: network.vpc,
    securityGroup: network.lambdaSecurityGroup,
  });
}

// 閉域構成では全 RagLambdaApiStack に同じネットワーク関連 props を渡す
const closedNetworkProps = {
  vpc: network.vpc,
  lambdaSecurityGroup: network.lambdaSecurityGroup,
  executeApiVpcEndpoint: network.executeApiVpcEndpoint,
  additionalExecuteApiVpcEndpointIds: params.additionalExecuteApiVpcEndpointIds,
};

// ragAppNamesに定義されたAppName（プレフィックス）ごとにRole、KnowledgeBase、RAG APIを作成（個別CMEK）
for (const appCfg of params.qeRagAppNames) {
  const mergedParams = mergeAppParams(params, appCfg);
  const swtichRoleStack = new SwitchRoleForBedrockFlowsDeveloperStack(app, `${mergedParams.appName}-SwitchRoleStack`, {
    env: env,
    idcUserNames: mergedParams.idcUserNames,
    switchRoleName: params.switchRoleName,
    appName: mergedParams.appName
  });
  const kb = new RagKnowledgeBaseStack(app, `${mergedParams.appName}-qeRagKB`, {
    env: env,
    switchRole: swtichRoleStack.switchRole,
    appName: mergedParams.appName,
    collectionName: `${mergedParams.appName}-qerag-collection`,
    vectorIndexName: `${mergedParams.appName}-qerag-index`
  })
  new RagLambdaApiStack(app, `${mergedParams.appName}-qeRagApi`, {
    env: env,
    appName: mergedParams.appName,
    knowledgeBaseId: kb.knowledgeBaseId,
    switchRole: swtichRoleStack.switchRole,
    logLevel: params.logLevel,
    appParamFile: mergedParams.appParamFile,
    encryptionKey: kb.encryptionKey,
    apiLambdaIntegrationTimeout: params.apiLambdaIntegrationTimeout,
    bedrockRegions: params.bedrockRegions,
    ...closedNetworkProps,
  });
}

// qeRagAppNamesWithSharedCmekに定義されたAppName（プレフィックス）ごとにRole、KnowledgeBase、RAG APIを作成（共通CMEK）
if (params.qeRagAppNamesWithSharedCmek.length > 0) {
  // まずすべてのSwitchRoleを作成してから、SharedCmekStackに渡す
  const sharedCmekSwitchRoles = params.qeRagAppNamesWithSharedCmek.map((appCfg) => {
    const mergedParams = mergeAppParams(params, appCfg);
    const swtichRoleStack = new SwitchRoleForBedrockFlowsDeveloperStack(
      app,
      `${mergedParams.appName}-SwitchRoleStack`,
      {
        env: env,
        idcUserNames: mergedParams.idcUserNames,
        switchRoleName: params.switchRoleName,
        appName: mergedParams.appName,
      }
    );
    return { switchRole: swtichRoleStack.switchRole, appCfg, mergedParams };
  });

  // 共通CMEK Stackを作成
  const sharedCmekStack = new SharedCmekStack(app, `SharedCmekStack${params.env}`, {
    env: env,
    switchRoles: sharedCmekSwitchRoles.map((item) => item.switchRole),
    envName: params.env,
  });

  // 各APIのKnowledgeBaseとRAG APIを作成（共通CMEKを使用）
  for (const { switchRole, mergedParams } of sharedCmekSwitchRoles) {
    const kb = new RagKnowledgeBaseStack(app, `${mergedParams.appName}-qeRagKB`, {
      env: env,
      switchRole: switchRole,
      appName: mergedParams.appName,
      collectionName: `${mergedParams.appName}-qerag-collection`,
      vectorIndexName: `${mergedParams.appName}-qerag-index`,
      encryptionKey: sharedCmekStack.encryptionKey,
    });
    new RagLambdaApiStack(app, `${mergedParams.appName}-qeRagApi`, {
      env: env,
      appName: mergedParams.appName,
      knowledgeBaseId: kb.knowledgeBaseId,
      switchRole: switchRole,
      logLevel: params.logLevel,
      appParamFile: mergedParams.appParamFile,
      encryptionKey: kb.encryptionKey,
      apiLambdaIntegrationTimeout: params.apiLambdaIntegrationTimeout,
      bedrockRegions: params.bedrockRegions,
      ...closedNetworkProps,
    });
  }
}

// qeRagAppNamesWithS3Vectorsに定義されたAppName（プレフィックス）ごとにRole、KnowledgeBase、RAG APIを作成（S3 Vectorsバックエンド、個別CMEK）
for (const appCfg of params.qeRagAppNamesWithS3Vectors) {
  const mergedParams = mergeAppParams(params, appCfg);
  const swtichRoleStack = new SwitchRoleForBedrockFlowsDeveloperStack(app, `${mergedParams.appName}-SwitchRoleStack`, {
    env: env,
    idcUserNames: mergedParams.idcUserNames,
    switchRoleName: params.switchRoleName,
    appName: mergedParams.appName
  });
  const kb = new RagS3VectorsKbStack(app, `${mergedParams.appName}-qeRagKB`, {
    env: env,
    switchRole: swtichRoleStack.switchRole,
    appName: mergedParams.appName,
  });
  new RagLambdaApiStack(app, `${mergedParams.appName}-qeRagApi`, {
    env: env,
    appName: mergedParams.appName,
    knowledgeBaseId: kb.knowledgeBaseId,
    switchRole: swtichRoleStack.switchRole,
    logLevel: params.logLevel,
    appParamFile: mergedParams.appParamFile,
    encryptionKey: kb.encryptionKey,
    apiLambdaIntegrationTimeout: params.apiLambdaIntegrationTimeout,
    bedrockRegions: params.bedrockRegions,
    ...closedNetworkProps,
  });
}
