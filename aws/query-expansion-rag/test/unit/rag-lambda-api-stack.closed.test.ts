/**
 * 閉域ネットワーク構成での RagLambdaApiStack のテスト（fork 専用・上流には存在しないファイル）。
 *
 * 上流の挙動（REGIONAL エンドポイント + WAF 関連付け）は
 * test/unit/rag-lambda-api-stack.test.ts が上流のまま検証している。
 * このファイルは vpc / lambdaSecurityGroup / executeApiVpcEndpoint を渡したときに
 * 閉域構成へ切り替わることだけを検証する。
 */
import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import { RagLambdaApiStack } from '../../lib/rag-lambda-api-stack';

describe('RagLambdaApiStack (closed network)', () => {
  let app: cdk.App;
  let supportStack: cdk.Stack;
  let switchRole: iam.Role;
  let encryptionKey: kms.Key;
  let vpc: ec2.IVpc;
  let lambdaSg: ec2.ISecurityGroup;
  let executeApiVpce: ec2.IInterfaceVpcEndpoint;

  beforeEach(() => {
    app = new cdk.App();
    supportStack = new cdk.Stack(app, 'SupportStack', {
      env: { account: '123456789012', region: 'ap-northeast-1' },
    });
    switchRole = new iam.Role(supportStack, 'TestSwitchRole', {
      assumedBy: new iam.AccountPrincipal('123456789012'),
    });
    encryptionKey = new kms.Key(supportStack, 'TestKey');
    vpc = new ec2.Vpc(supportStack, 'TestVpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.130.0.0/20'),
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'private',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          cidrMask: 22,
        },
      ],
    });
    lambdaSg = new ec2.SecurityGroup(supportStack, 'TestLambdaSg', {
      vpc,
      allowAllOutbound: false,
    });
    executeApiVpce = vpc.addInterfaceEndpoint('TestExecuteApiVpce', {
      service: ec2.InterfaceVpcEndpointAwsService.APIGATEWAY,
    });
  });

  function createStack(): cdk.Stack {
    return new RagLambdaApiStack(app, 'TestRagLambdaApiStack', {
      appName: 'test-app',
      knowledgeBaseId: 'kb-test-123',
      switchRole: switchRole,
      logLevel: 'INFO',
      appParamFile: 'test.toml',
      encryptionKey: encryptionKey,
      apiLambdaIntegrationTimeout: 29,
      vpc,
      lambdaSecurityGroup: lambdaSg,
      executeApiVpcEndpoint: executeApiVpce,
      env: { account: '123456789012', region: 'ap-northeast-1' },
    });
  }

  test('creates REST API with PRIVATE endpoint bound to the execute-api VPCE', () => {
    const template = Template.fromStack(createStack());

    template.hasResourceProperties('AWS::ApiGateway::RestApi', {
      EndpointConfiguration: Match.objectLike({
        Types: ['PRIVATE'],
      }),
    });

    const restApi = Object.values(template.findResources('AWS::ApiGateway::RestApi'))[0];
    expect(restApi.Properties.EndpointConfiguration.VpcEndpointIds).toHaveLength(1);
  });

  test('attaches a resource policy that denies traffic from any other VPCE', () => {
    const template = Template.fromStack(createStack());

    template.hasResourceProperties('AWS::ApiGateway::RestApi', {
      Policy: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Allow',
            Action: 'execute-api:Invoke',
          }),
          Match.objectLike({
            Effect: 'Deny',
            Action: 'execute-api:Invoke',
            Condition: {
              StringNotEquals: {
                'aws:SourceVpce': Match.anyValue(),
              },
            },
          }),
        ]),
      }),
    });
  });

  test('does not associate any WAF WebACL', () => {
    const template = Template.fromStack(createStack());

    template.resourceCountIs('AWS::WAFv2::WebACLAssociation', 0);
  });

  test('creates Lambda function attached to the supplied VPC and security group', () => {
    const template = Template.fromStack(createStack());

    template.resourceCountIs('AWS::Lambda::Function', 1);

    const fn = Object.values(template.findResources('AWS::Lambda::Function'))[0];
    expect(fn.Properties.VpcConfig).toBeDefined();
    expect(fn.Properties.VpcConfig.SubnetIds.length).toBeGreaterThan(0);
    expect(fn.Properties.VpcConfig.SecurityGroupIds.length).toBeGreaterThan(0);
  });

  test('追加の execute-api エンドポイントを許可リストとエンドポイント設定の両方に含める', () => {
    const localApp = new cdk.App();
    const support = new cdk.Stack(localApp, 'Support2', {
      env: { account: '123456789012', region: 'ap-northeast-1' },
    });
    const role = new iam.Role(support, 'R', {
      assumedBy: new iam.AccountPrincipal('123456789012'),
    });
    const key = new kms.Key(support, 'K');
    const v = new ec2.Vpc(support, 'V', {
      ipAddresses: ec2.IpAddresses.cidr('10.130.0.0/20'),
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'p', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 22 },
      ],
    });
    const sg = new ec2.SecurityGroup(support, 'SG', { vpc: v, allowAllOutbound: false });
    const vpce = v.addInterfaceEndpoint('E', {
      service: ec2.InterfaceVpcEndpointAwsService.APIGATEWAY,
    });

    const template = Template.fromStack(
      new RagLambdaApiStack(localApp, 'MultiVpceStack', {
        appName: 'test-app',
        knowledgeBaseId: 'kb-1',
        switchRole: role,
        logLevel: 'INFO',
        appParamFile: 'test.toml',
        encryptionKey: key,
        apiLambdaIntegrationTimeout: 29,
        vpc: v,
        lambdaSecurityGroup: sg,
        executeApiVpcEndpoint: vpce,
        additionalExecuteApiVpcEndpointIds: ['vpce-shared1', 'vpce-shared2'],
        env: { account: '123456789012', region: 'ap-northeast-1' },
      })
    );

    const api = Object.values(template.findResources('AWS::ApiGateway::RestApi'))[0];

    // エンドポイント設定に 3 つ（プライマリ + 追加 2）含まれる
    expect(api.Properties.EndpointConfiguration.VpcEndpointIds).toHaveLength(3);
    expect(api.Properties.EndpointConfiguration.VpcEndpointIds).toEqual(
      expect.arrayContaining(['vpce-shared1', 'vpce-shared2'])
    );

    // Deny 条件の aws:SourceVpce が配列になり、追加分を含む
    const deny = api.Properties.Policy.Statement.find(
      (st: { Effect: string }) => st.Effect === 'Deny'
    );
    const allowed = deny.Condition.StringNotEquals['aws:SourceVpce'];
    expect(Array.isArray(allowed)).toBe(true);
    expect(allowed).toHaveLength(3);
    expect(allowed).toEqual(expect.arrayContaining(['vpce-shared1', 'vpce-shared2']));
  });
});
