# Security Policy

## Reporting a Vulnerability

本リポジトリは、デジタル庁 [genai-ai-api](https://github.com/digital-go-jp/genai-ai-api) の
fork です。報告先は、脆弱性が **どちらのコードに起因するか** で分かれます。

### 本 fork 固有のコードに関する脆弱性

閉域ネットワーク対応のために本 fork で追加・変更したコード
（`aws/query-expansion-rag/lib/network-stack.ts`、`bin/qe-rag-apis-closed.ts`、
`lib/rag-lambda-api-stack.ts` の Private API 関連部分など。
詳細は [docs/closed-network-changes.md](../aws/query-expansion-rag/docs/closed-network-changes.md) を参照）
については、本リポジトリの
[private vulnerability report](https://github.com/takedah/genai-ai-api/security)
から報告してください。

### 上流に由来する脆弱性

上流から引き継いだコードに起因する脆弱性は、上流へ報告してください。

- https://github.com/digital-go-jp/genai-ai-api/security
- govai_security@digital.go.jp

**デジタル庁へ本 fork 固有の問題を報告しないでください。** 本 fork はデジタル庁による
推奨・認証・保証を受けたものではありません。
