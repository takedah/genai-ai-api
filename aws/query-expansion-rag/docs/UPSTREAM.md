# 上流（digital-go-jp/genai-ai-api）への追従手順

このリポジトリは上流の fork です。上流の更新を低コストで取り込み続けられるよう、上流ファイルへの変更は「追加のみ（additive）」に抑え、閉域構成固有のコードは fork 専用ファイルに分離する方針をとっています。

## 1. 前提: リモート設定

```bash
git remote add upstream https://github.com/digital-go-jp/genai-ai-api.git   # 初回のみ
git fetch upstream main
```

## 1.1. 作業ツリーを絞る（sparse-checkout）

本 fork が維持しているのは、`aws/query-expansion-rag` と `.github`、リポジトリルート直下のファイルだけです。`azure/` と `google-cloud/` は上流の更新をそのまま取り込むだけで改変しません。作業ツリーからこれらを隠すには、クローンごとに一度だけ以下を実行します。

```bash
git sparse-checkout set --cone aws/query-expansion-rag .github
```

ルート直下のファイルは指定しなくても展開されます。

sparse-checkout はローカル設定で、コミットされません。そのため、クローンするたびに実行が必要です。有効にしたままでも `git merge upstream/main` は正常に動作し、`azure/` や `google-cloud/` への上流の変更はディスクに展開されないままコミットに取り込まれます（検証済み）。解除するには `git sparse-checkout disable` を実行します。

## 1.2. fork 向けに調整した GitHub 設定とルートの文書

| ファイル | 調整内容 |
|---|---|
| `.github/dependabot.yml` | 対象を `/aws/**` のみに限定（上流は `/azure/**` `/google-cloud/**` も対象） |
| `.github/CODEOWNERS` | `@digital-go-jp/genai-oss` → `@takedah` |
| `.github/SECURITY.md` | 脆弱性の報告先を「fork 固有のコードは本リポジトリ、上流由来はデジタル庁」に分離 |
| `README.md` / `README.en.md`（リポジトリルート） | 冒頭に fork であること、維持対象が `aws/query-expansion-rag` のみであること、ライセンスとブランド要素の注記を追加 |
| `LICENSE`（リポジトリルート） | 末尾にブランド要素に関する注記を追記 |

## 2. ファイルの所有区分

パスの基準は表ごとに異なります。各表の直前に、リポジトリルートと `aws/query-expansion-rag/` のどちらを基準にしているかを示します。

### fork 専用ファイル（上流に存在しないもの）

リポジトリルート基準のファイルは次のとおりです。

| ファイル | 役割 |
|---|---|
| `.gitignore` | `.DS_Store` を除外 |

`aws/query-expansion-rag/` 基準のファイルは次のとおりです。

| ファイル | 役割 |
|---|---|
| `bin/qe-rag-apis-closed.ts` | 閉域構成の CDK エントリポイント |
| `lib/network-stack.ts` | VPC（新規作成 / 既存 VPC への相乗り）・サブネット・セキュリティグループ・VPC エンドポイント |
| `lib/test-client-stack.ts` | 疎通確認用 Lambda（検証用、既定では作成しない） |
| `parameter.local.example.ts` | ローカルのデプロイ設定のテンプレート |
| `parameter.local.ts` | ローカルのデプロイ設定（`deploy_envs`）。`.gitignore` 済みで、コミットしない |
| `tools/invoke-private-api.sh` | VPC 内経由で Private API を呼ぶ検証スクリプト |
| `test/unit/network-stack.test.ts` | `NetworkStack` のテスト |
| `test/unit/rag-lambda-api-stack.closed.test.ts` | 閉域構成時の `RagLambdaApiStack` のテスト |
| `docs/closed-network-changes.md` | 閉域化の変更点と設計意図 |
| `docs/operations.md` | デプロイから破棄までの運用メモ |
| `docs/UPSTREAM.md` | 上流への追従手順（このドキュメント） |

### 上流ファイルへの変更

リポジトリルート基準のファイルは「1.2. fork 向けに調整した GitHub 設定とルートの文書」の表のとおりです。

`aws/query-expansion-rag/` 基準のファイルは次のとおりです。

| ファイル | 変更内容 | 上流の挙動との関係 |
|---|---|---|
| `cdk.json` | `app` を `bin/qe-rag-apis-closed.ts` に変更 | `context` は上流と完全一致 |
| `parameter.ts` | `deploy_envs` の定義を `parameter.local.ts` からの import に置換 | ロジックは無変更 |
| `lib/stack-input.ts` | 閉域構成用の 5 フィールド（`vpcCidr`、`existingVpc`、`additionalExecuteApiVpcEndpointIds`、`deployTestClient`、`vpcEndpointIds`）を追加 | 既存フィールドは全て維持 |
| `lib/constructs/rag-lambda/index.ts` | optional な `vpc` / `securityGroup` を追加 | 未指定なら上流と同一 |
| `lib/rag-lambda-api-stack.ts` | `webAclArn` を optional 化し、optional な `vpc` / `lambdaSecurityGroup` / `executeApiVpcEndpoint` / `additionalExecuteApiVpcEndpointIds` を追加 | 閉域用の props を渡さず `webAclArn` を渡せば、REGIONAL + WAF 関連付けで上流と同一 |
| `jest.config.ts` | `testPathIgnorePatterns` で `test/integration/` を除外（事前生成テンプレートが上流にコミットされておらず、上流でも失敗するため） | テストの実行対象のみ |
| `package.json` | 上流との差分を確認する npm scripts（`upstream:fetch`、`upstream:diff`、`upstream:check-bin`）を追加 | 既存の scripts と依存関係は無変更 |
| `.gitignore` | 末尾に `node_modules/`、`cdk.out/`、`.DS_Store`、`parameter.local.ts` を追記 | 既存の行は無変更 |
| `README.md` / `README.en.md` | 冒頭に fork 用ヘッダを追加 | 区切り線より下の本文は上流のまま |

## 3. 取り込み手順

上流の変更の確認は `git merge upstream/main` を実行する前に行います。

```bash
git fetch upstream main

# マージ前に、前回の同期点から上流で何が変わったかを確認する
git diff $(git merge-base HEAD upstream/main) upstream/main -- aws/query-expansion-rag
```

`aws/query-expansion-rag` ディレクトリの中では、次の npm scripts でも同じ確認ができます。

| コマンド | 内容 |
|---|---|
| `npm run upstream:fetch` | `git fetch upstream main` を実行 |
| `npm run upstream:diff` | 前回の同期点からの `aws/query-expansion-rag` 全体の変更を表示 |
| `npm run upstream:check-bin` | 前回の同期点からの `bin/qe-rag-apis.ts` の変更だけを表示 |

確認が済んだら、作業ブランチを作成してマージします。同じ名前のブランチが既にあるなどの理由で作成に失敗した場合、マージは実行されません。

```bash
git switch -c "sync-upstream-$(date +%Y%m%d)" \
  && git merge upstream/main
```

マージした後は `git merge-base HEAD upstream/main` が `upstream/main` 自身を返すため、同じコマンドを実行しても差分は空になります。マージ直後に確認する場合は、`HEAD` の代わりに、マージ前のコミットを指す `HEAD^1` を指定します。

```bash
git diff $(git merge-base HEAD^1 upstream/main) upstream/main -- aws/query-expansion-rag
```

衝突が出た場合は、「上流側を採用したうえで、2 章の表にある fork の変更を戻す」のが基本方針です。

## 4. マージ後チェックリスト

3 章で確認した上流の変更に以下のファイルが含まれていた場合は、対応が必要です。パスは `aws/query-expansion-rag/` 基準です。

- [ ] `bin/qe-rag-apis.ts`: 変更があれば、その差分を `bin/qe-rag-apis-closed.ts` へ手動で移植します。この 2 ファイルの差分は次の 3 点のみに保ちます。
  - `ApiWafStack` の代わりに `NetworkStack` を作成する
  - `RagLambdaApiStack` に閉域用の props を渡す
  - `deployTestClient` を指定した場合のみ `TestClientStack` を作成する
- [ ] `lib/rag-lambda-api-stack.ts` / `lib/constructs/rag-lambda/index.ts`: 閉域用の optional props（`additionalExecuteApiVpcEndpointIds` を含む）と分岐が残っているかを確認します。
- [ ] `lib/stack-input.ts`: 閉域構成用の 5 フィールド（`vpcCidr`、`existingVpc`、`additionalExecuteApiVpcEndpointIds`、`deployTestClient`、`vpcEndpointIds`）が残っているかを確認します。
- [ ] `parameter.ts`: `parameter.local.ts` からの import が残っているかを確認します。上流が設定項目や `deploy_envs` のサンプル値を更新していた場合は、コミット対象のテンプレートである `parameter.local.example.ts` へ反映し、必要に応じてローカルの `parameter.local.ts` にも反映します。
- [ ] `cdk.json`: `app` が `bin/qe-rag-apis-closed.ts` を指しているかを確認します。`context` に上流が新しいキーを追加していた場合は、そのまま受け入れます。
- [ ] `package.json`: `upstream:fetch`、`upstream:diff`、`upstream:check-bin` の 3 つの scripts が残っているかを確認します。
- [ ] `jest.config.ts` / `.gitignore`: `test/integration/` の除外と、`.gitignore` の追記が残っているかを確認します。
- [ ] `README.md` / `README.en.md`: 冒頭の fork 用ヘッダが残っており、区切り線より下の本文が上流と一致しているかを確認します。リポジトリルートの `README.md` / `README.en.md` も同様に確認します。

## 5. 検証

クローン直後などで `parameter.local.ts` がない場合は、先にテンプレートから作成します。`parameter.local.ts` がないと、`npx tsc` と `npx cdk synth` は失敗します。

```bash
cd aws/query-expansion-rag

# 既存の設定を上書きしないよう、ファイルがない場合だけコピーする
if [ ! -e parameter.local.ts ]; then
  cp parameter.local.example.ts parameter.local.ts
fi
```

続けて、次のコマンドで検証します。

```bash
npm ci
npx tsc --noEmit
npx jest

# 閉域構成（既定のエントリポイント）
npx cdk synth -c env=-dev --quiet

# 上流のエントリポイントが上流どおりの挙動のままであることの確認
npx cdk synth -c env=-dev --quiet \
  --app "npx ts-node --prefer-ts-exts bin/qe-rag-apis.ts" -o cdk.out.upstream
```

`npm run lint` は現時点では失敗します。ESLint の設定ファイルが上流にも本 fork にもなく、`ESLint couldn't find a configuration file.` というエラーになるためです。上流が設定ファイルを追加した場合は、`npm run lint` も検証に加えてください。

閉域構成の synth 結果（`cdk.out/`）では、以下が満たされていることを確認します。

- `AWS::ApiGateway::RestApi` の `EndpointConfiguration.Types` が `["PRIVATE"]`
- 同リソースに `Policy`（Allow + `aws:SourceVpce` に対する Deny）が存在
- `AWS::Lambda::Function` に `VpcConfig` が存在
- `AWS::WAFv2::WebACLAssociation` が 0 件

上流エントリポイントの synth 結果（`cdk.out.upstream/`）では、上流の挙動が変わっていないことを確認するため、逆に以下が満たされていることを確認します。

- `EndpointConfiguration.Types` が `["REGIONAL"]`
- `Policy` と `VpcConfig` が存在しない
- `AWS::WAFv2::WebACLAssociation` が RAG API ごとに 1 件

`cdk.out.upstream/` は `.gitignore` の対象外です（対象は `cdk.out/` のみ）。確認が終わったら削除してください。

```bash
rm -rf cdk.out.upstream
```
