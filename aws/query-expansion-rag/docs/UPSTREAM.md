# 上流（digital-go-jp/genai-ai-api）への追従手順

このリポジトリは上流の fork です。上流の更新を低コストで取り込み続けられるよう、
**上流ファイルへの変更は「追加のみ（additive）」に抑え、閉域構成固有のコードは fork 専用ファイルに分離する**
という方針をとっています。

## 1. 前提: リモート設定

```bash
git remote add upstream https://github.com/digital-go-jp/genai-ai-api.git   # 初回のみ
git fetch upstream main
```

## 1.1. 作業ツリーを絞る（sparse-checkout）

本 fork が維持しているのは `aws/query-expansion-rag` と `.github` だけです。
`azure/` と `google-cloud/` は上流の更新をそのまま取り込むだけで改変しません。
作業ツリーからこれらを隠すには、クローンごとに一度だけ以下を実行します。

```bash
git sparse-checkout set --cone aws/query-expansion-rag .github
```

sparse-checkout は**ローカル設定でありコミットされない**ため、クローンするたびに必要です。
これを有効にしたままでも `git merge upstream/main` は正常に動作し、`azure/` や `google-cloud/`
への上流の変更はディスクに展開されないままコミットに取り込まれます（検証済み）。
解除は `git sparse-checkout disable` です。

## 1.2. fork 向けに調整した GitHub 設定

| ファイル | 調整内容 |
|---|---|
| `.github/dependabot.yml` | 対象を `/aws/**` のみに限定（上流は `/azure/**` `/google-cloud/**` も対象） |
| `.github/CODEOWNERS` | `@digital-go-jp/genai-oss` → `@takedah` |
| `.github/SECURITY.md` | 脆弱性の報告先を「fork 固有のコード → 本リポジトリ / 上流由来 → デジタル庁」に分離 |
| ルート `README.md` / `README.en.md` | 冒頭に fork であること・維持対象が `aws/query-expansion-rag` のみであることを明記 |

## 2. ファイルの所有区分

### fork 専用ファイル（上流に存在しないもの）

| ファイル | 役割 |
|---|---|
| `bin/qe-rag-apis-closed.ts` | 閉域構成の CDK エントリポイント |
| `lib/network-stack.ts` | VPC（新規作成 / 既存 VPC への相乗り）・サブネット・セキュリティグループ・VPC エンドポイント |
| `parameter.local.example.ts` | ローカルのデプロイ設定のテンプレート |
| `parameter.local.ts` | ローカルのデプロイ設定（`deploy_envs`）。**.gitignore 済み・コミットしない** |
| `lib/test-client-stack.ts` | 疎通確認用 Lambda（検証用、既定では作成しない） |
| `tools/invoke-private-api.sh` | VPC 内経由で Private API を呼ぶ検証スクリプト |
| `docs/operations.md` | デプロイ・破棄の運用メモ |
| `test/unit/network-stack.test.ts` | NetworkStack のテスト |
| `test/unit/rag-lambda-api-stack.closed.test.ts` | 閉域構成時の RagLambdaApiStack のテスト |
| `docs/closed-network-changes.md` / `docs/UPSTREAM.md` | 本 fork のドキュメント |

### 上流ファイルへの変更

| ファイル | 変更内容 | 上流の挙動 |
|---|---|---|
| `cdk.json` | `app` を `bin/qe-rag-apis-closed.ts` に変更（1 行のみ） | `context` は上流と完全一致 |
| `parameter.ts` | `deploy_envs` の定義を `parameter.local.ts` からの import に置換 | ロジックは無変更 |
| `lib/stack-input.ts` | `vpcCidr` を追加（+7 行） | 既存フィールドは全て維持 |
| `lib/constructs/rag-lambda/index.ts` | optional な `vpc` / `securityGroup` を追加（+14 行） | 未指定なら上流と同一 |
| `lib/rag-lambda-api-stack.ts` | `webAclArn` を optional 化、optional な `vpc` / `lambdaSecurityGroup` / `executeApiVpcEndpoint` を追加 | 未指定なら REGIONAL + WAF 関連付け（＝上流と同一） |
| `jest.config.ts` | `test/integration/` を除外（上流でも失敗するテストのため） | — |
| `README.md` / `README.en.md` | 冒頭に fork 用ヘッダを追加 | 本文は上流のまま |
| `.gitignore` / `LICENSE` | 末尾に追記 | — |

## 3. 取り込み手順

```bash
git fetch upstream main
git switch -c sync-upstream-$(date +%Y%m%d)
git merge upstream/main
```

衝突が出た場合は「上流側を採用したうえで、上のテーブルにある fork の追加分を戻す」のが基本方針です。

## 4. マージ後チェックリスト

上流が以下のファイルを変更していた場合は、追加の対応が必要です。

```bash
# 前回の同期点から上流で何が変わったかを見る
git diff $(git merge-base HEAD upstream/main) upstream/main -- aws/query-expansion-rag
```

- [ ] **`bin/qe-rag-apis.ts`** — 上流のエントリポイントに変更があれば、その差分を
      `bin/qe-rag-apis-closed.ts` へ手動で移植する。この 2 ファイルの差分は
      「WAF スタックの代わりに NetworkStack を作る」「RagLambdaApiStack に閉域用 props を渡す」
      の 2 点のみに保つこと。
- [ ] **`lib/rag-lambda-api-stack.ts` / `lib/constructs/rag-lambda/index.ts`** —
      閉域用の optional props と分岐が残っているか確認する。
- [ ] **`lib/stack-input.ts`** — `vpcCidr` が残っているか確認する。
- [ ] **`parameter.ts`** — `parameter.local.ts` からの import が残っているか確認する。
      上流が `deploy_envs` のサンプルを更新していた場合は、必要に応じて
      `parameter.local.ts` 側へ反映する。
- [ ] **`cdk.json`** — `app` が `bin/qe-rag-apis-closed.ts` を指しているか確認する。
      `context` に上流が新しいキーを追加していた場合はそのまま受け入れる。

## 5. 検証

```bash
cd aws/query-expansion-rag
npm ci
npx tsc --noEmit
npx jest

# 閉域構成（既定のエントリポイント）
npx cdk synth -c env=-dev --quiet

# 上流のエントリポイントが上流どおりの挙動のままであることの確認
npx cdk synth -c env=-dev --quiet \
  --app "npx ts-node --prefer-ts-exts bin/qe-rag-apis.ts" -o cdk.out.upstream
```

閉域構成の synth 結果では以下が満たされること。

- `AWS::ApiGateway::RestApi` の `EndpointConfiguration.Types` が `["PRIVATE"]`
- 同リソースに `Policy`（Allow + `aws:SourceVpce` に対する Deny）が存在
- `AWS::Lambda::Function` に `VpcConfig` が存在
- `AWS::WAFv2::WebACLAssociation` が 0 件

上流エントリポイントの synth 結果では、逆に `REGIONAL` / `Policy` なし / `VpcConfig` なし /
`WebACLAssociation` 1 件になること（＝上流の挙動を壊していないことの確認）。
