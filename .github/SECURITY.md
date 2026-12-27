# Security Policy

## Reporting a Vulnerability

本リポジトリは上流であるデジタル庁 [genai-ai-api](https://github.com/digital-go-jp/genai-ai-api) の fork です。脆弱性がどちらのコードに起因するかによって、報告先が異なります。

### 本 fork 固有のコードに関する脆弱性

閉域ネットワーク対応のために本 fork で追加・変更したコードの脆弱性は、本リポジトリの [private vulnerability report](https://github.com/takedah/genai-ai-api/security) から報告してください。該当するのは、`aws/query-expansion-rag/` 配下の次のファイルなどです。

- `bin/qe-rag-apis-closed.ts`
- `lib/network-stack.ts`
- `lib/test-client-stack.ts`
- `lib/rag-lambda-api-stack.ts` の Private API 関連部分

変更内容の詳細は [closed-network-changes.md](../aws/query-expansion-rag/docs/closed-network-changes.md)、全ファイルの所有区分は [UPSTREAM.md](../aws/query-expansion-rag/docs/UPSTREAM.md) を参照してください。

### 上流に由来する脆弱性

上流から引き継いだコードに起因する脆弱性は、上流へ報告してください。

- https://github.com/digital-go-jp/genai-ai-api/security
- govai_security@digital.go.jp

**デジタル庁へ本 fork 固有の問題を報告しないでください。** 本 fork は、デジタル庁による推奨、認証又は保証を受けたものではありません。

### どちらのコードに起因するか判断に迷う場合

まず [UPSTREAM.md](../aws/query-expansion-rag/docs/UPSTREAM.md) の「ファイルの所有区分」で、該当するファイルが上流のものか本 fork のものかを確認してください。確認しても判断がつかない場合や、閉域構成固有の設定が関わる可能性がある場合は、デジタル庁ではなく本リポジトリの [private vulnerability report](https://github.com/takedah/genai-ai-api/security) から報告してください。

---

This repository is a fork of [genai-ai-api](https://github.com/digital-go-jp/genai-ai-api) by the Digital Agency of Japan. Where to report a vulnerability depends on which code it comes from.

- **Vulnerabilities in code specific to this fork** (the closed-network support, such as `bin/qe-rag-apis-closed.ts`, `lib/network-stack.ts`, `lib/test-client-stack.ts`, and the Private API parts of `lib/rag-lambda-api-stack.ts` under `aws/query-expansion-rag/`): open a [private vulnerability report](https://github.com/takedah/genai-ai-api/security) in this repository.
- **Vulnerabilities in code carried over from upstream**: report them to the Digital Agency at https://github.com/digital-go-jp/genai-ai-api/security or govai_security@digital.go.jp.
- **If you are unsure**: check the file ownership tables in [UPSTREAM.md](../aws/query-expansion-rag/docs/UPSTREAM.md) (Japanese). If it is still unclear, or if the closed-network configuration may be involved, report it to this repository first.

**Please do not send issues specific to this fork to the Digital Agency.** This fork is not endorsed, certified, or guaranteed by the Digital Agency.
