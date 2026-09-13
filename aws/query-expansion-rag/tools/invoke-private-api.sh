#!/usr/bin/env bash
#
# 閉域構成の Private API Gateway を VPC 内のテスト用 Lambda 経由で呼び出す（fork 専用・検証用）。
#
# Private API は VPC 外から到達できないため、手元から直接 curl はできない。
# このスクリプトは以下を自動で行う。
#
#   1. API スタックの CloudFormation 出力から API の URL と API キー ID を取得
#   2. 手元の認証情報で API キーの値を取得
#   3. VPC 内のテスト用 Lambda に URL・API キー・リクエストボディを渡して呼び出す
#   4. 結果（DNS 解決結果・HTTP ステータス・レスポンス本文）を表示
#
# 前提: TestClientStack が deployTestClient=true でデプロイ済みであること。
#
# 使い方:
#   tools/invoke-private-api.sh "フレックスタイム制について教えてください。"
#
# 環境変数:
#   ENV_SUFFIX    環境サフィックス（既定: -dev）
#   APP_NAME      アプリ名（既定: qerag-shared-1）
#   AWS_PROFILE   使用するプロファイル
#   AWS_REGION    リージョン（既定: ap-northeast-1）

set -euo pipefail

ENV_SUFFIX="${ENV_SUFFIX:--dev}"
APP_NAME="${APP_NAME:-qerag-shared-1}"
export AWS_REGION="${AWS_REGION:-ap-northeast-1}"

QUESTION="${1:-フレックスタイム制について教えてください。}"
N_QUERIES="${N_QUERIES:-3}"

API_STACK="${APP_NAME}-qeRagApi"
TEST_STACK="TestClientStack${ENV_SUFFIX}"

stack_output() {
  aws cloudformation describe-stacks \
    --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" \
    --output text
}

echo "==> スタック出力を取得中 (${API_STACK})"
API_URL="$(stack_output "$API_STACK" ApiEndpoint)"
API_KEY_ID="$(stack_output "$API_STACK" ApiKeyId)"

if [ -z "$API_URL" ] || [ "$API_URL" = "None" ]; then
  echo "ERROR: ${API_STACK} から ApiEndpoint を取得できませんでした。" >&2
  exit 1
fi

echo "    API URL   : ${API_URL}"
echo "    ApiKeyId  : ${API_KEY_ID}"

echo "==> API キーの値を取得中"
API_KEY="$(aws apigateway get-api-key --api-key "$API_KEY_ID" --include-value --query value --output text)"

echo "==> テスト用 Lambda を取得中 (${TEST_STACK})"
FUNCTION_NAME="$(stack_output "$TEST_STACK" TestClientFunctionName)"

if [ -z "$FUNCTION_NAME" ] || [ "$FUNCTION_NAME" = "None" ]; then
  echo "ERROR: ${TEST_STACK} が見つかりません。" >&2
  echo "       'cdk deploy ${TEST_STACK} -c env=${ENV_SUFFIX} -c deployTestClient=true' でデプロイしてください。" >&2
  exit 1
fi
echo "    Function  : ${FUNCTION_NAME}"

PAYLOAD_FILE="$(mktemp)"
RESPONSE_FILE="$(mktemp)"
trap 'rm -f "$PAYLOAD_FILE" "$RESPONSE_FILE"' EXIT

python3 - "$PAYLOAD_FILE" "$API_URL" "$API_KEY" "$QUESTION" "$N_QUERIES" <<'PY'
import json, sys
path, url, api_key, question, n_queries = sys.argv[1:6]
payload = {
    "url": url,
    "apiKey": api_key,
    "body": {
        "inputs": {
            "question": question,
            "n_queries": int(n_queries),
            "output_in_detail": False,
        }
    },
}
with open(path, "w", encoding="utf-8") as f:
    json.dump(payload, f, ensure_ascii=False)
PY

echo "==> VPC 内から API を呼び出し中..."
aws lambda invoke \
  --function-name "$FUNCTION_NAME" \
  --cli-binary-format raw-in-base64-out \
  --payload "fileb://${PAYLOAD_FILE}" \
  "$RESPONSE_FILE" >/dev/null

echo "==> 結果"
python3 - "$RESPONSE_FILE" <<'PY'
import json, sys

with open(sys.argv[1], encoding="utf-8") as f:
    result = json.load(f)

if isinstance(result, dict) and "errorMessage" in result:
    print("Lambda 実行エラー:")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    raise SystemExit(1)

ips = result.get("resolvedIps")
print(f"  ホスト名     : {result.get('host')}")
print(f"  解決した IP  : {ips}")
if ips:
    private = all(ip.startswith(("10.", "172.", "192.168.")) for ip in ips)
    print(f"  → {'プライベート IP に解決（VPC エンドポイント経由）' if private else 'パブリック IP に解決（プライベート DNS が効いていない可能性）'}")
if "dnsError" in result:
    print(f"  DNS エラー   : {result['dnsError']}")
if "error" in result:
    print(f"  通信エラー   : {result['error']}")
    raise SystemExit(1)

status = result.get("statusCode")
print(f"  HTTP ステータス: {status}")
body = result.get("body", "")
try:
    print("  レスポンス   :")
    print(json.dumps(json.loads(body), ensure_ascii=False, indent=2))
except Exception:
    print(f"  レスポンス   : {body}")

raise SystemExit(0 if status == 200 else 1)
PY
