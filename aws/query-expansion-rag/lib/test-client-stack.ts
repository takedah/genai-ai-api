import { CfnOutput, Duration, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { NagSuppressions } from 'cdk-nag';
import { Construct } from 'constructs';

/**
 * Properties for TestClientStack
 */
export interface TestClientStackProps extends StackProps {
  /** 閉域ネットワークの VPC */
  readonly vpc: ec2.IVpc;
  /** Lambda 用セキュリティグループ（RAG Lambda と同じもの） */
  readonly securityGroup: ec2.ISecurityGroup;
}

/**
 * Private API Gateway の疎通確認用スタック（fork 専用・検証目的）。
 *
 * Private API は VPC 外から呼べないため、同じ VPC・同じサブネット・同じ
 * セキュリティグループに「VPC 内から HTTPS を投げるだけ」の Lambda を置く。
 *
 * API のエンドポイント URL と API キーは呼び出し時のペイロードで渡すため、
 * この Lambda 自身は追加の IAM 権限も環境変数の機密情報も持たない。
 *
 * 検証専用のため、`deployTestClient` が true のときだけ作成される。
 * 検証が終わったら削除すること。
 *
 * 呼び出し例:
 *   aws lambda invoke --function-name <name> \
 *     --payload '{"url":"https://...","apiKey":"...","body":{...}}' out.json
 */
export class TestClientStack extends Stack {
  public readonly functionName: string;

  constructor(scope: Construct, id: string, props: TestClientStackProps) {
    super(scope, id, props);

    const fn = new lambda.Function(this, 'PrivateApiTestClient', {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'index.handler',
      description:
        'Invokes the private RAG API from inside the VPC (verification only)',
      timeout: Duration.seconds(120),
      memorySize: 256,
      vpc: props.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [props.securityGroup],
      logRetention: logs.RetentionDays.ONE_DAY,
      code: lambda.Code.fromInline(`
import json
import socket
import urllib.error
import urllib.parse
import urllib.request


def handler(event, context):
    """VPC 内から Private API Gateway に HTTPS リクエストを投げる。

    event:
      url     : 呼び出す API の URL（必須）
      apiKey  : x-api-key に設定する値（省略可）
      body    : POST するリクエストボディ（dict。省略時は GET）
      timeout : 秒（既定 100）
    """
    url = event["url"]
    api_key = event.get("apiKey")
    body = event.get("body")
    timeout = event.get("timeout", 100)

    host = urllib.parse.urlparse(url).hostname
    result = {"url": url, "host": host}

    # プライベート DNS が効いているかを先に確認する。
    # VPC エンドポイント経由なら 10.x などのプライベート IP に解決されるはず。
    try:
        result["resolvedIps"] = sorted(
            {info[4][0] for info in socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)}
        )
    except Exception as exc:  # noqa: BLE001
        result["resolvedIps"] = None
        result["dnsError"] = f"{type(exc).__name__}: {exc}"
        return result

    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["x-api-key"] = api_key

    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data else "GET")

    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            result["statusCode"] = res.status
            result["body"] = res.read().decode("utf-8")
    except urllib.error.HTTPError as exc:
        # 403 などは「到達はしている」ことの証拠なので本文ごと返す
        result["statusCode"] = exc.code
        result["body"] = exc.read().decode("utf-8", errors="replace")
    except Exception as exc:  # noqa: BLE001
        result["error"] = f"{type(exc).__name__}: {exc}"

    return result
`),
    });

    this.functionName = fn.functionName;

    new CfnOutput(this, 'TestClientFunctionName', {
      value: fn.functionName,
      description: 'Lambda function that calls the private API from inside the VPC',
    });

    NagSuppressions.addResourceSuppressions(
      this,
      [
        {
          id: 'AwsSolutions-IAM4',
          reason:
            'Verification-only stack; the Lambda uses the AWS managed basic execution and VPC access policies',
        },
        {
          id: 'AwsSolutions-IAM5',
          reason:
            'Verification-only stack; log retention custom resource requires wildcard permissions',
        },
        {
          id: 'AwsSolutions-L1',
          reason:
            'Log retention custom resource runtime is managed by the CDK construct',
        },
      ],
      true
    );
  }
}
