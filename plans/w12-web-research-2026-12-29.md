# w12 最新仕様のWeb裏取り：依存・設定・既知問題の根拠チェックリスト

- 参照日: **2026-12-29 (UTC)**（最終確認 2026-12-29T00:21Z / npm 11.19.1 / Node v24.22.3）
- 調査レーン: w12（プロジェクトのソースは変更していない。本ファイルは調査成果物）
- 検証手段: npm registry（`npm view`）, `npm audit --json`, OSV API（`api.osv.dev/v1/query`）, GitHub Advisory API, Cloudflare 公式ドキュメント（HTML + `index.md` + サイト内検索 API）, Vite/Vitest/TypeScript/React/ESLint/MDN 公式ドキュメント, ローカル実物（`package.json`, `package-lock.json`, `node_modules/*/package.json`, `wrangler/config-schema.json`, `worker-configuration.d.ts`）
- 制約: Brave 検索 MCP（`my-search-server__brave_web_search`）は今回も **422 / SUBSCRIPTION_TOKEN_INVALID（APIキー無効）** で利用不可（実測）。公式Docs・レジストリ・GitHub API で代替し、結論への影響なし。OpenAI 関連の依存はないため `openaideveloperdocs` は該当なし。

---

## 0. 最初に読むべき結論：package-lock と node_modules が乖離している

実測（2026-12-29時点）:
- `package-lock.json` / `package.json` は 09:10 更新済み（lockfileVersion 3、lock は **追跡ファイル**）
- `node_modules/` と `node_modules/.package-lock.json` は **10月30日時点のまま**
- `npm ls --depth=0` は `jsdom@26.1.0 invalid: "^31.3.0"` を報告
- `npm ci --dry-run --ignore-scripts` は **added 20 / removed 19 / changed 53 packages**（exit 0）
- `npm audit --json` は **lock 基準で 0 件**（low/moderate/high/critical すべて 0）
- CI（`.github/workflows/ci.yml`, `deploy.yml`）は `.nvmrc`(22) を使い **`npm ci`** で lock から install する

| パッケージ | package.json | package-lock（実解決） | node_modules 実物（古い） | 最新（npm） |
|---|---|---|---|---|
| vite | ^6.3.5 | **6.4.6** | 6.4.3（脆弱） | 8.4.6 |
| vitest | ^4.1.5 | **4.1.12** | 4.1.5（脆弱） | 5.1.2 |
| jsdom | ^31.3.0 | **31.3.0** | 26.1.0（engines不一致） | 31.3.0 |
| wrangler | ^4.151.3 | **4.177.0** | 4.151.3 | 4.177.0 |
| @cloudflare/workers-types | ^5.20261019.1 | **5.20261217.1** | 5.20261019.1 | 5.20261223.1 |
| typescript-eslint | ^8.69.0 | **8.79.0** | 8.69.0 | 8.79.0 |
| typescript | ^5.8.3 | **5.9.3** | 5.9.3 | 7.1.2 |
| eslint | ^9.39.5 | **9.39.5** | 9.39.5 | 10.17.0 |
| react / react-dom | ^19.1.0 | **19.2.5** | 19.2.5 | 19.3.1 |

**実装・検証レーンへの申し送り（最重要）**
1. 現行の node_modules は「10月時点の依存」で、lock が直した脆弱性を含む。**最終検証の前に必ず `npm ci`**（または少なくとも lock どおりの install）を行うこと。
2. `npm ci` 後は **jsdom 26.1.0 → 31.3.0**、**vitest 4.1.5 → 4.1.12**、**vite 6.4.3 → 6.4.6**、**wrangler 4.151.3 → 4.177.0**、`@cloudflare/workers-types` 更新が入る。テスト・型検査を必ず再実行し、差分で出た失敗は修正対象にすること（抑制・skip禁止）。
   - jsdom 31.1.0 で `window.matchMedia` / `MediaQueryList` / `DOMMatrix` / `ToggleEvent` 等が追加済み（jsdom 26 には無かった）。`src/App.tsx` ほか `matchMedia` を扱うテスト（51箇所）は、mock の有無で挙動が変わり得る。
   - jsdom 31.3.0 の engines は `^22.22.2 || ^24.15.0 || >=26`。現在の engines `>=22.22.2` と `.nvmrc` 22 は整合（CI の Node 22 は最新 22.24.0）。
3. lock の Vite 6.4.6 / Vitest 4.1.12 / @vitest/mocker 4.1.12 は、下記の既知脆弱性の修正版以上。**lock を下げないこと**（`^6.3.5` の範囲内でも 6.4.6 未満は不可）。
4. `package-lock.json` は追跡されているため `npm ci` は再現可能。`npm audit` は lock 基準 0 件だが、**node_modules 実物は別物**という点に注意。

---

## 1. 依存別チェックリスト（バージョン・判断に効く事実・出典）

### Node.js（ランタイム / CI）
- 指定: `engines.node >= 22.22.2`、`.nvmrc = 22`。ローカル実行は v24.22.3。
- 事実:
  - Node 22 は Maintenance LTS（開始 2025-10-21、**EOL 2027-04-30**）。Node 22 の最新は **22.24.0**（2026-12-07）で `>=22.22.2` を満たす。
  - Node 24 は既に Maintenance LTS（開始 2026-10-20、EOL 2028-04-30）。ローカル 24.22.3 は jsdom 31 の engines `^24.15.0` を満たす。
  - `node:sqlite`（テストで `DatabaseSync` を使用）は **v22.13.0 以降フラグ不要**（Stability 1.1 experimental）。engines 22.22.2+ で利用可能。
  - Vite 6.4.6 の engines: `^18.0.0 || ^20.0.0 || >=22.0.0`。wrangler 4.177.0 の engines: `>=22.19.0`。
- 出典: https://nodejs.org/dist/index.json , https://raw.githubusercontent.com/nodejs/Release/main/schedule.json , https://nodejs.org/docs/latest-v22.x/api/sqlite.html , npm view（wrangler@4.177.0 / vite@6.4.6）
- 誤検知防止: `.nvmrc` が "22" なのは engines 違反ではない（CI は最新 22.x を入れる）。Node 24 ローカルも engines を満たす。

### Vite — lock **6.4.6**（node_modules 6.4.3）/ 最新 8.4.6
- 事実:
  - **GHSA-p4f5-76q4-ffq7（Critical, CVE-2026-140097, 公開 2026-12-16）**: 影響 `>=4.0.0, <6.4.6`（ほかに 7.0.0-7.3.7 / 8.0.0-8.1.6 / 8.2.0-8.2.4 / 8.3.0-8.3.6）。修正版 **6.4.6 / 7.3.8 / 8.3.7 等**。条件は dev server を network に公開していること（`--host` または `server.host`）。本プロジェクトは `vite.config.ts` に **`server: { host: true, port: 5173 }`** があるため条件に該当し、6.4.3 のままローカル開発すると LAN から RCE 可能。
  - node_modules の 6.4.3 は上記に加え GHSA-587h-7wmj-h5pm（High, launch-editor Windows）、GHSA-698v-4r3x-3vcv（Moderate）、GHSA-9jrq-w75r-8gcw（Low）にも該当（いずれも 6.4.4 で修正）。lock の 6.4.6 はすべて解消（OSV 0件、npm audit 0件）。
  - 公式サポート期間: 2026-12-29 時点で **vite@8.4 が通常パッチ、vite@7.3 / 8.3 が重要修正、vite@6.4 / 8.2 はセキュリティパッチのみ**。「6.4 は旧版だがセキュリティ修正はバックポート対象」。6.4 系の最終版は 6.4.6（npm dist-tag `previous: 6.4.6`）。
  - Vite 8 は Rolldown + Oxc ベースへ移行（esbuild/Rollup 置換、`build.target` 既定変更等）。`@vitejs/plugin-react` 最新 6.4.0 は **vite ^8 が peer**。現行 plugin-react 4.7.0 は peer `^4.2 || ^5 || ^6 || ^7` なので、Vite 8 へ上げるなら plugin-react も 6.x へ、Vite 6.4.6 に留まるなら plugin-react 4.7.0 のままで整合。
- 判断: 今回は **Vite 6.4.6 維持**（lock どおり）。6.4.6 未満への downgrade 禁止。Vite 8 移行は別作業。
- 出典: https://github.com/advisories/GHSA-p4f5-76q4-ffq7 , https://api.osv.dev/v1/query , https://vite.dev/releases , https://vite.dev/guide/migration , https://api.github.com/repos/vitejs/vite/releases/tags/v6.4.6 , npm view

### @vitejs/plugin-react — **4.7.0**（最新 6.4.0）
- 事実: peer `vite: ^4.2.0 || ^5.0.0 || ^6.0.0 || ^7.0.0`。最新 6.4.0 は `vite: ^8.0.0`。engines 4.7.0 は `^14.18.0 || >=16.0.0`。
- 判断: Vite 6.4.6 と互換。上げる場合は Vite 8 同時移行が必要。OSV/audit 0件。
- 出典: npm view @vitejs/plugin-react@4.7.0 / 6.4.0

### Vitest — lock **4.1.12**（node_modules 4.1.5）/ 最新 5.1.2
- 事実:
  - 4.0 の前提: **Vite >= 6.0.0 かつ Node >= 20.0.0**。4.1.12 は 4.x 系最終（最新は 5.1.2）。
  - **`testTimeout` の既定値は 5_000 ms（Node環境）/ 15_000 ms（browser.enabled）**。本プロジェクトは `vite.config.ts` で `testTimeout: 10000` を明示。
  - **`environmentMatchGlobs` は Vitest 4 で削除**（`projects` 推奨）。vite.config.ts のコメント「Vitest 4 で environmentMatchGlobs が削除された」は事実。各 .tsx 先頭の `// @vitest-environment jsdom` docblock 方式は有効。
  - `pool: "vmThreads"` は Vitest 4 の有効値（`'threads' | 'forks' | 'vmThreads' | 'vmForks'`、既定は `forks`）。
  - **NODE_ENV**: Vitest の内部で `process.env.NODE_ENV ??= "test"` が実行される（4.1.5 の `dist/chunks/cli-api.*.js:14567` で実測確認）。vite.config.ts の `NODE_ENV` 先頭上書き＋`test.env.NODE_ENV` はこの挙動への対処として妥当。
  - 脆弱性: **GHSA-82fw-gwwq-j7x9（Moderate, 公開 2026-09-08）** path traversal / 任意ファイル読み取り（`@vitest/mocker`）。影響 `>=2.1.0, <4.1.11`、修正 **4.1.11**。node_modules の 4.1.5 と `@vitest/mocker@4.1.5` は該当、lock の 4.1.12 / `@vitest/mocker@4.1.12` は修正済み。
  - 最新 5.1.2 の前提: **Vite >= 6.4.0 かつ Node >= 22.12.0**。v5 の破壊的変更として **`clearMocks` 既定が true に変更**（各テスト前に mock 呼び出し履歴をクリア）、`testNamePattern` の `>` 連結、`projects` の `extends` 既定 true 等。今回上げる必要なし。
- 判断: lock 4.1.12 維持（4.1.5 は脆弱）。Vitest 5 / `clearMocks` 既定変更は別作業。
- 出典: https://v4.vitest.dev/guide/migration.html , https://v4.vitest.dev/config/testtimeout.html , https://v4.vitest.dev/config/pool.html , https://vitest.dev/guide/migration.html （v5）, https://github.com/advisories/GHSA-82fw-gwwq-j7x9 , npm view vitest@4.1.12

### jsdom — lock **31.3.0**（node_modules 26.1.0）/ 最新 31.3.0
- 事実:
  - engines `^22.22.2 || ^24.15.0 || >=26.0.0`（実行環境と整合）。
  - v31.0.0（2026-11-05）: optional canvas backend を `canvas` から `@napi-rs/canvas` へ変更 等。
  - v31.1.0（2026-12-10）: `window.matchMedia` / `MediaQueryList` / `DOMMatrix` / `DOMRect` / `ToggleEvent` / `setPointerCapture` 等を追加。
  - v31.3.0（2026-12-13）: `window.XPathException` 削除、XPath namespace resolver 追加 等。
  - OSV 脆弱性なし。
- 判断: lock 31.3.0 維持。node_modules は 26.1.0 で engines 不一致のため `npm ci` 必須。`npm ci` 後に matchMedia 系テストの再確認を。
- 出典: https://api.github.com/repos/jsdom/jsdom/releases , npm view jsdom@31.3.0

### TypeScript — **5.9.3**（最新 7.1.2、6.0.3 も存在）
- 事実:
  - **typescript-eslint 8.69.0 / 8.79.0 の peer は `typescript: >=4.8.4 <6.1.0`**。TS 6.0 / 7.x へ上げると typescript-eslint と不整合（ESLint 型情報ルールやパーサが未対応）。5.9.3 は 5.x 系最終。
  - TypeScript 6.0（2026-03-23 発表）は JS ベース最後のリリースで、既定変更（`strict` 既定 true、`module` 既定 esnext、`rootDir` 既定 "."、`esModuleInterop`/`allowSyntheticDefaultImports` false 不可、`target: es5`・`moduleResolution: classic/node10`・`outFile` 等の非推奨化）を伴う。本プロジェクトの tsconfig は `strict: true` / `esModuleInterop: true` / `module: ESNext` / `moduleResolution: Bundler` / `target: ES2022` を明示済みで前方互換だが、TS 6/7 へは上げない。
  - TypeScript 7.1（2026-12-17 発表）は Go 実装（ネイティブ）系。
  - TS 5.9 時点で `noUncheckedIndexedAccess`・`exactOptionalPropertyTypes` は既定 false。**「型が通る＝実行時に undefined/欠落が無い」ではない**点に注意（型定義と実行時データ乖離のレビュー判断に効く）。
- 判断: 5.9.3 維持。TS 6/7 化は typescript-eslint 側の対応待ち（今回スコープ外）。
- 出典: https://devblogs.microsoft.com/typescript/announcing-typescript-6-0/ , https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/ , npm view typescript-eslint@8.79.0 , https://www.typescriptlang.org/tsconfig

### ESLint — **9.39.5**（最新 10.17.0）/ 要注意：EOL
- 事実:
  - ESLint 公式サポート表: **v10.x が Current（初回 2026-02-06）**、**v9.0.0–v9.39.5 は EOL（最終 2026-07-10、EOL 開始 2026-08-06）**。npm でも eslint@9.39.5 は `deprecated: "This version is no longer supported..."`。
  - ただし **eslint-plugin-react の最新 7.37.5（最終公開 2025-04-03）の peer は `eslint: ^3 || ... || ^9.7` で ESLint 10 非対応**。eslint-plugin-react-hooks 7.1.1 と typescript-eslint 8.79.0 は ESLint 10 に対応済み。`@eslint/js` 最新は 10.0.1（peer eslint ^10）。
  - ESLint 10 の engines: `^20.19.0 || ^22.13.0 || >=24`。
  - 平坦設定（flat config）は v9 以降の標準。本プロジェクトの `eslint.config.js` は `tseslint.config()` + flat config で妥当。
- 判断: **ESLint 10 への更新は eslint-plugin-react の対応待ちのため今回不可**。9.39.5 維持を「既知の制約（EOL）」として記録。`@eslint/js` だけ 10 に上げるのも peer 不整合になるため不可。eslint-disable 追加等の抑制で通さない。
- 出典: https://eslint.org/version-support , npm view eslint@9.39.5 / eslint@10.17.0 / eslint-plugin-react@7.37.5 / eslint-plugin-react-hooks@7.1.1 / typescript-eslint@8.79.0

### typescript-eslint — lock **8.79.0**（node_modules 8.69.0）/ 最新 8.79.0
- 事実: peer `eslint: ^8.57.0 || ^9.0.0 || ^10.0.0`、`typescript: >=4.8.4 <6.1.0`。8.69.0 / 8.79.0 とも同じ peer 範囲。
- 出典: npm view typescript-eslint

### React / React-DOM — **19.2.5**（最新 19.3.1）
- 事実:
  - **useEffect**: 依存配列は `Object.is` 比較。コミットごとに「前回の cleanup → 新しい setup」、アンマウント時に cleanup。**StrictMode では開発時のみ setup+cleanup を1回余分に実行**（本番では二重実行しない）。本プロジェクトは `src/main.tsx` で `<React.StrictMode>` を使用しているため、開発時は二重実行を前提に cleanup が対称である必要がある。
  - React 19.2（2025-10-01）: `<Activity />`、`useEffectEvent`、`cacheSignal` 等を追加。`useEffectEvent` は Effect 内の非リアクティブ処理を切り出す用途。eslint-plugin-react-hooks 7.1.1（プロジェクト採用）は React 19 / 新フック対応。
  - React 19 系の peer: react-dom 19.2.5 は react ^19.2.5。OSV 脆弱性なし。
  - 最新 19.3.1 は 2026-10-14 公開。19.2.5 は 2026-04-08。
- 出典: https://react.dev/reference/react/useEffect , https://react.dev/reference/react/StrictMode , https://react.dev/blog/2025/10/01/react-19-2 , npm view react@19.2.5 / react-dom@19.2.5

### @testing-library/react **16.3.3** / @testing-library/dom **10.4.2**
- 事実: RTL 16.3.3 の peer は `react ^18 || ^19`、`@testing-library/dom ^10.0.0`、`@types/react* ^18 || ^19`。両方とも lock と最新が一致。RTL の自動 cleanup は global `afterEach` が必要で、`globals: false` の本プロジェクトは `src/test-helpers/setup.ts` で明示的に `afterEach(cleanup)` を登録しており妥当。
- 出典: npm view @testing-library/react@16.3.3 / @testing-library/dom@10.4.2

### recharts — **2.15.4**（最新 3.11.3）/ 非推奨
- 事実: npm で recharts@2.15.4 は **deprecated**: 「1.x and 2.x branches are no longer active. Bump to Recharts v3...」。v3 はメジャー破壊変更（min React 16.8 / TS 5.x / Node 18、内部 props 削除、`alwaysShow` 等削除）。OSV/audit 脆弱性なし。
- 判断: 2.x は非推奨だが脆弱性なし・今回のレビューでは v3 移行はスコープ外（大規模破壊変更）。既知の技術的負債として記録。
- 出典: https://github.com/recharts/recharts/wiki/3.0-migration-guide , npm view recharts@2.15.4

### three / @types/three — **0.186.0 / 0.186.0**（最新 0.188.0）
- 事実: three と @types/three は 0.186.0 で一致（lockstep 維持が正しい）。OSV 脆弱性なし。
- 出典: npm view three / @types/three

### framer-motion **12.38.0**（最新 15.0.3）/ lucide-react **0.511.0**（最新 1.96.0）
- 事実: 両者とも npm で deprecated 指定なし・OSV 脆弱性なし。メジャー差は大きい（framer-motion 12→15、lucide-react 0.x→1.x）が、今回のレビューでは更新しない。
- 出典: npm view

### globals 17.12.0（最新 17.15.1）/ @types/node 26.3.0（最新 26.6.12）/ @types/react 19.2.14（最新 19.3.4）/ @types/react-dom 19.2.3（最新 19.3.0）
- 事実: いずれも lock 固定で整合。@types/react-dom 19.3.0 は peer `@types/react ^19.3.0`。OSV なし。
- 出典: npm view

---

## 2. Cloudflare Workers / D1 / Turnstile / Web Crypto（compat date 2024-04-03 の意味）

### Workers 基本（wrangler 4.177.0 / workerd 1.20261217.1 / @cloudflare/workers-types 5.20261217.1）
- 事実:
  - wrangler 4.177.0 = 最新。engines `>=22.19.0`（プロジェクト engines と整合）。同梱 workerd は **1.20261217.1**。lock の `@cloudflare/workers-types` は 5.20261217.1（workerd と同版）。
  - `worker-configuration.d.ts` の生成ヘッダは **workerd@1.20260831.1 / compatibility_date 2024-04-03**（2026-08-31 時点の型）。実行 runtime 1.20261217.1 より古い。`npm run typegen`（`wrangler types`）で再生成可能だが、生成物を手編集しない。**lock 更新後の `@cloudflare/workers-types`（5.20261019.1→5.20261217.1）と worker-configuration.d.ts の runtime 型の世代差**で型エラーが出る可能性があるため、`npm ci` 後に tsc を再実行すること。
  - `compatibility_date: "2024-04-03"` は古いが「Workers runtime は古い compat date を永久サポートする」。ただし**新しい機能・既定変更は自動では入らない**（ドキュメントは現行 compat date 前提で書かれる）。更新時は compat flags の差分確認と再テストが必須。
  - `compatibility_flags` 未指定、`nodejs_compat` 無効。**2024-04-03 では `node:*` は使えない**（実コードは worker で `node:*` を import していない事を確認済み。テストのみ `node:sqlite`/`node:fs` を使用）。なお **2026-08-04 以降の compat date では nodejs_compat が既定有効**になるため、compat date を上げると Worker に Node ポリフィルが自動追加される（バンドルサイズ増）。
  - 設定キーの有効性: wrangler の `config-schema.json` に `observability.redact_query_string`（boolean, 既定 false）, `observability.logs.invocation_logs`, `head_sampling_rate`, `persist`, `assets.run_worker_first`（boolean 可）, `assets.not_found_handling` が存在することを確認。`wrangler.jsonc` の記述はスキーマ上有効。
  - `wrangler.jsonc` の `observability.enabled: true` が必須（false だと logs/traces 設定が無効）。`redact_query_string: true` は「ログとトレースの URL からクエリ文字列を除去（既定 false）」。
  - static assets: `not_found_handling: "single-page-application"` は SPA 用に 200 + index.html を返す。`run_worker_first: true` は全リクエストを Worker に通す（セキュリティヘッダ付与のため必須、コメントの通り）。
- 出典: https://developers.cloudflare.com/workers/configuration/compatibility-dates/ , https://developers.cloudflare.com/workers/configuration/compatibility-flags/ , https://developers.cloudflare.com/workers/static-assets/ , https://developers.cloudflare.com/workers/observability/logs/workers-logs/ , node_modules/wrangler/config-schema.json , npm view wrangler@4.177.0

### 制限値・タイムアウト（レビュー判断に直結）
- 事実（2026-12-29 時点の公式 Limits）:
  - **CPU time**: Workers Free 10 ms / Paid 5 min（既定 30 秒）per HTTP request。
  - **Subrequests**: Free 50 / request、Paid 10,000 / request（redirect chain の各ホップも 1 subrequest としてカウント）。Worker サイズ 64 MiB、起動 1 秒。
  - **同時接続**: 「response headers 待ち」の接続は 1 リクエスト最大 **6**。7 本目以降は失敗せず**キュー待ち**（応答ヘッダ到着後は枠が空く）。`Promise.all` で大量の Yahoo fetch を並列発行しても 6 本ずつに直列化されるだけで失敗理由にはならない。
  - **Duration**: HTTP トリガーの wall time にハード上限なし。クライアント切断や応答完了でキャンセルされ得る。`ctx.waitUntil()` は応答後最大 30 秒延長。
  - **個別 subrequest に既定タイムアウトは無い**（「There is no set time limit on individual subrequests」）。したがって `fetch` の各呼び出しに `AbortSignal.timeout()` を付ける設計は正しい（コードは 4000〜8000 ms 等、siteverify 5000 ms を設定）。`AbortSignal.timeout` は Workers の型定義（worker-configuration.d.ts:852）にも存在。
  - D1: 1クエリ最大 **bound params 100**、SQL 文 100 KB、1行/BLOB 2 MB、LIKE/GLOB パターン 50 bytes、1クエリ結果 100 列 / 50 MB、SQL 実行時間 30 秒、Worker invocation あたりクエリ数 Free 1,000 / Paid 10,000。
  - 重要: **D1 は名前付きパラメータ未対応**（現状 Ordered `?NNNN` と Anonymous `?` のみ）。コードの `bind()` は `?` のみで問題なし。`IN (?,?,...)` を大量生成すると 100 パラメータ上限に当たる。
- 出典: https://developers.cloudflare.com/workers/platform/limits/ , https://developers.cloudflare.com/d1/platform/limits/ , https://developers.cloudflare.com/d1/worker-api/prepared-statements/

### D1 の挙動
- 事実:
  - `env.DB.batch([...])` は **1 つの SQLite トランザクションで順に実行し、全部コミット or 全部ロールバック**（途中失敗で部分適用なし）。**BEGIN/COMMIT/END/ROLLBACK/SAVEPOINT 等のトランザクション制御文は D1 が拒否**する（`prepare()` は拒否しないが実行時に拒否）。
  - **外部キー制約は D1 が常に有効**（SQLite の `PRAGMA foreign_keys = on` 相当）。クエリ/トランザクション内で変更するには `PRAGMA defer_foreign_keys = on`（トランザクション終了まで遅延。`ON DELETE CASCADE` は無効化されない）。`PRAGMA foreign_keys=off` は効かない。
  - `PRAGMA table_info(...)` は D1 の対応 PRAGMA。コードの `PRAGMA table_info(${table})` の `table` は定数配列 `PROBED_COLUMN_TABLES` 由来で外部入力ではない → **SQLi は誤検知**（ただし将来外部入力を渡さないこと）。
  - 条件付き原子的更新には `UPDATE ... WHERE ... RETURNING ...` 単文や `batch()` を使うのが D1 推奨。
  - スキーマ変更（ALTER）はベストエフォート。既にコードは probe + 冪等 DDL + 失敗分類で対応。
- 出典: https://developers.cloudflare.com/d1/worker-api/d1-database/ , https://developers.cloudflare.com/d1/sql-api/sql-statements/ , https://developers.cloudflare.com/d1/sql-api/foreign-keys/

### 古い compatibility_date（2024-04-03）で「既定が違う」フラグ（コード該当箇所つき）
- **fetch redirect**: 2026-12-22 以降の compat date では既定 `error`。**本プロジェクト（2024-04-03）は URL 指定 fetch の既定が `follow`**。`fetch_redirect_error` 未設定のため **`redirect: "error"` を指定すると送信前に TypeError**（コードは `redirect: "manual"` のみ使用 → 影響なし）。外部 URL を fetch する際、リダイレクト先が許可外ホストでも追従する点は SSRF/情報漏洩レビューの観点。
- **Authorization ヘッダのクロスオリジン除去**（`strip_authorization_on_cross_origin_redirect`, 既定 2025-09-01 有効化）: 本プロジェクトでは**未適用**。ただし Worker はクライアントの `Authorization` を読み取るだけで、外部 fetch に Authorization を付与していない（grep 確認）→ 現状影響なし。
- **cross-request promise resolution**（`handle_cross_request_promise_resolution`, 既定 2024-10-14）: 本プロジェクトでは**未適用**。歴史的に別リクエスト文脈の Promise 解決で継続処理が誤ったコンテキストにスケジュールされ得る。**モジュールスコープで Promise を共有する `passwordTableEnsuring`（worker/internal-impl.ts:1011, 1140, 1194）は、この古い compat date では注意点**（同一起動並行リクエストで D1 I/O を含む Promise を共有）。バグと断定はせず、レビュー時の見逃し防止ポイントとして記録。
- **fetch の cache オプション**: `cache: "no-store"` は 2024-11-11、`cache: "no-cache"` は 2025-08-07 が既定化。本プロジェクトでは未設定 → 影響なし。もし追加するなら `cache_option_enabled` 等の flag が必要。
- **fetch の標準 URL パース**（`fetch_standard_url`, 既定 2024-06-03）: 未適用（レガシー URL パース）。先頭空白等で `Fetch API cannot load` になり得る。コードの URL は `encodeURIComponent` 済みで問題になりにくい。一方、`new URL()` 自体の `url_standard` は 2022-10-31 既定化済みなので「URL パースが非標準」という指摘は誤検知。
- **Brotli Content-Encoding**（2024-04-29 既定化）: 未適用。Yahoo 等の br 応答圧縮は古い date では未対応の可能性（Cloudflare の fetch が Accept-Encoding を処理）。必要なら compat date 更新検討。
- 出典: https://developers.cloudflare.com/workers/configuration/compatibility-flags/ , https://developers.cloudflare.com/workers/runtime-apis/fetch/

### Turnstile（siteverify）
- 事実:
  - エンドポイント: `POST https://challenges.cloudflare.com/turnstile/v0/siteverify`（中国ドメインのウィジェットは `challenges.cloudflare-cn.com`）。
  - **トークン有効期限 300 秒**、**単回使用が意図**だが**再利用検知は結果整合**（初回成功から 5 秒以上後の再検証の 99% 以上を拒否する SLO。同時〜近接の複数検証は通ることがある）。`timeout-or-duplicate` は期限切れ/再使用。
  - 再試行を安全にするため任意の **`idempotency_key`（UUID）** パラメータあり。Worker の `verifyTurnstileToken` は 1 回のみ送信・リトライなし・`AbortSignal.timeout(5000)`・5xx は `unavailable` として 503 系、という実装。`idempotency_key` 未送信は「リトライしない」現状では問題になりにくいが、将来リトライを足す場合は必須。
  - 5xx/通信エラーを「トークン不正」と同一視しない実装（`unavailable` 分岐）は公式の error-codes 区分（`internal-error` は retry）と整合。
- 出典: https://developers.cloudflare.com/turnstile/get-started/server-side-validation/

### Workers Web Crypto
- 事実: `crypto.subtle.deriveBits` は PBKDF2 対応（対応アルゴリズム表に PBKDF2 ✓）。公式ページに **PBKDF2 の反復回数上限の記載はなし**（検索でも該当なし）。PBKDF2 は CPU 時間を消費し、Workers Free の CPU 10ms/リクエストでは 100k 回反復の検証が上限を超える可能性が高い（有料プラン既定 30 秒なら余裕）。
- 出典: https://developers.cloudflare.com/workers/runtime-apis/web-crypto/ , https://developers.cloudflare.com/workers/platform/limits/

---

## 3. 言語・数値・TZ・エラー応答の既定挙動（レビュー判断用）

- **toFixed**: `Number.prototype.toFixed` は RangeError を digits 0–100 外で投げる。2進浮動小数のため境界値は直感に反する（MDN 例: `(2.55).toFixed(1) === "2.5"`、`(2.35).toFixed(1) === "2.4"`）。「四捨五入」を期待した `toFixed` は誤差を生む。`Number.isFinite` チェックも必要（`Infinity.toFixed` → `"Infinity"`）。
- **Intl.NumberFormat / toLocaleString**: `roundingMode` 既定は **"halfExpand"**（ties away from zero）。`maximumFractionDigits` の既定は素の数値で `max(minimumFractionDigits, 3)`、通貨は ISO 4217 の小数桁（多くは 2）。`minimumFractionDigits` の既定は素の数値 0。`{ maximumFractionDigits: 2 }` だけ指定すると整数は小数0桁で表示される点に注意。
- **TZ**: Cloudflare 本番 runtime と `wrangler dev` のローカル workerd は **`TZ=UTC`** で動き、`Date`/`Intl` は UTC を観測する（マシン TZ に依存しない）。本プロジェクトの JST 計算は定数 `JST_OFFSET_MS` 加算＋`getUTC*` 系（`jstCalendarParts` 等）で TZ 非依存に実装済み。`toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })` は明示 TZ を指定しており安全。**「JST 計算が実行環境 TZ に依存する」は誤検知**。
- **Math.round**: 負値は `Math.round(-0.5) === -0`（0 方向ではなく +∞ 方向）。`Math.round(x*100)/100` は二進誤差と組み合わさる。
- **エラー応答の既定形式**: フレームワーク既定ではなくプロジェクト規約。Worker の `json()` ヘルパー（worker/internal-impl.ts:6007）は `content-type: application/json; charset=utf-8`、`x-content-type-options: nosniff`、HSTS を付与し、CORS は許可 Origin のみ＋`Vary: Origin`。失敗は概ね `{ error: string, ... }`。フロントは `isApiErrorBody()`（src/lib/apiContract.ts:382）で検証。プロキシの HTML 応答等は `readJsonBody` → null 扱い。**429/503 に `{ error }` を返す実装は規約どおりで誤検知しない**。
- **フロントの fetch タイムアウト**: 既定値 `DEFAULT_REQUEST_TIMEOUT_MS = 8000`、`ADMIN_REQUEST_TIMEOUT_MS = 20000`、`CALCULATION_REQUEST_TIMEOUT_MS = 30000`（src/lib/apiContract.ts:642-663）。ブラウザ `fetch` 自体に既定タイムアウトは無いため、このガードが必須。
- **React Effect**: 上記の通り、StrictMode 開発時のみ setup+cleanup 二重実行。依存は `Object.is` 比較で、オブジェクト/関数を依存に入れると毎コミット再実行。
- 出典: https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Number/toFixed , https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/NumberFormat/NumberFormat , https://developers.cloudflare.com/workers/local-development/ , https://react.dev/reference/react/useEffect

---

## 4. 誤検知防止 / 見逃し防止クイックチェック

**誤検知になりやすい（指摘しない候補）**
- `PRAGMA table_info(${table})` の文字列補間 → `table` は定数 `PROBED_COLUMN_TABLES` 由来で安全。
- `environmentMatchGlobs` を使わず docblock で jsdom 指定 → Vitest 4 の仕様どおり。
- `pool: "vmThreads"` → Vitest 4 の正規オプション。
- `vite.config.ts` 冒頭の `process.env.NODE_ENV` 操作 → Vitest が `??= "test"` しか設定しないことへの正当な対処。`command === "build"` の `NODE_ENV=production` 固定も妥当。
- `AbortSignal.timeout` 使用 → Workers 型定義に存在し、各 fetch に期限を付けるのは公式の「個別 subrequest に既定タイムアウトなし」に対する正しい防御。
- JST 計算が `Date` のローカル TZ に依存 → していない（固定オフセット実装）。Worker の `toLocaleString('ja-JP', {timeZone:'Asia/Tokyo'})` も明示 TZ。
- 6 並列超の fetch → Workers は 7本目以降をキュー待ちにし失敗させない（応答ヘッダ待ちのみ 6）。
- `{ error }` 形式の 429/503 応答 → プロジェクト規約とクライアント契約に一致。

**見逃しやすい（必ず確認する候補）**
- **`npm ci` 未実施のまま最終検証** → 実際は vite 6.4.3 / vitest 4.1.5 / jsdom 26.1.0 でテストしてしまう（lock と別物、脆弱性も残る）。必ず sync してから全チェック。
- **`npm ci` 後の jsdom 31 / workers-types 5.20261217.1 によるテスト・型の挙動変化**。
- **Vite 6.4.6 未満の混入**（`server.host: true` と組み合わさると Critical RCE）。
- **compat date 2024-04-03 で有効になっていない既定挙動**: cross-request promise（`passwordTableEnsuring`）、fetch redirect follow、fetch cache オプション未実装、Authorization 非除去、fetch の URL パース。
- **PBKDF2 の CPU コスト** vs Workers Free CPU 10ms/request（有料は既定 30s）。
- **D1 の bound params 100 上限**（`IN` 展開や巨大 batch でないか）、トランザクション制御文の混入、FK 常時有効。
- **Turnstile の結果整合な単回使用**（5秒以内の同時再送は成功し得る）。`idempotency_key` を使わないリトライ実装を足すと再検証が失敗し得る。
- **`worker-configuration.d.ts` が workerd 1.20260831.1 時点**（実行 1.20261217.1）。再生成の要否。
- **非推奨/EOL**: ESLint 9.39.5（EOL 2026-08-06、ただし plugin-react が ESLint 10 非対応のため今回は維持）、Recharts 2.15.4（2.x 非アクティブ）。
- **TS 6/7 へ上げると typescript-eslint の peer（<6.1.0）違反**。ESLint 10 へ上げると eslint-plugin-react（^9.7 まで）違反。

---

## 5. 出典一覧（参照日 2026-12-29）

**パッケージ/レジストリ**
- npm registry（`npm view [pkg] version deprecated engines peerDependencies`, `dist-tags`, `time`）
- `npm audit --json`（lock 基準 0 件）
- OSV API: https://api.osv.dev/v1/query（vite 6.4.6 / vitest 4.1.12 / react 19.2.5 / wrangler 4.177.0 / three 0.186.0 / recharts 2.15.4 / jsdom 31.3.0 等 → 0件。インストール済み旧版 vite 6.4.3 / vitest 4.1.5 は該当あり）
- GitHub Advisory API: https://api.github.com/advisories/GHSA-p4f5-76q4-ffq7 , GHSA-82fw-gwwq-j7x9 , GHSA-587h-7wmj-h5pm , GHSA-698v-4r3x-3vcv , GHSA-9jrq-w75r-8gcw
- Vite Releases/Support: https://vite.dev/releases , https://vite.dev/guide/migration , https://api.github.com/repos/vitejs/vite/releases/tags/v6.4.6
- Vitest v4: https://v4.vitest.dev/guide/migration.html , https://v4.vitest.dev/config/testtimeout.html , https://v4.vitest.dev/config/pool.html ; v5: https://vitest.dev/guide/migration.html
- jsdom releases: https://api.github.com/repos/jsdom/jsdom/releases
- TypeScript: https://devblogs.microsoft.com/typescript/announcing-typescript-6-0/ , https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/
- ESLint support: https://eslint.org/version-support
- React: https://react.dev/reference/react/useEffect , https://react.dev/reference/react/StrictMode , https://react.dev/blog/2025/10/01/react-19-2
- Recharts v3 migration: https://github.com/recharts/recharts/wiki/3.0-migration-guide
- Node.js: https://nodejs.org/dist/index.json , https://raw.githubusercontent.com/nodejs/Release/main/schedule.json , https://nodejs.org/docs/latest-v22.x/api/sqlite.html
- MDN: https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Number/toFixed , https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/NumberFormat/NumberFormat

**Cloudflare**
- Compatibility dates: https://developers.cloudflare.com/workers/configuration/compatibility-dates/
- Compatibility flags: https://developers.cloudflare.com/workers/configuration/compatibility-flags/
- Limits: https://developers.cloudflare.com/workers/platform/limits/
- Local development defaults: https://developers.cloudflare.com/workers/local-development/
- Fetch: https://developers.cloudflare.com/workers/runtime-apis/fetch/
- Web standards / Web Crypto: https://developers.cloudflare.com/workers/runtime-apis/web-standards/ , https://developers.cloudflare.com/workers/runtime-apis/web-crypto/
- Static Assets: https://developers.cloudflare.com/workers/static-assets/
- Observability logs: https://developers.cloudflare.com/workers/observability/logs/workers-logs/
- D1 Database API: https://developers.cloudflare.com/d1/worker-api/d1-database/
- D1 Prepared statements: https://developers.cloudflare.com/d1/worker-api/prepared-statements/
- D1 SQL statements/PRAGMA: https://developers.cloudflare.com/d1/sql-api/sql-statements/
- D1 Limits: https://developers.cloudflare.com/d1/platform/limits/
- D1 Foreign keys: https://developers.cloudflare.com/d1/sql-api/foreign-keys/
- Turnstile validation: https://developers.cloudflare.com/turnstile/get-started/server-side-validation/

**ローカル実物**
- `package.json`, `package-lock.json`, `node_modules/.package-lock.json`, `node_modules/*/package.json`, `node_modules/wrangler/config-schema.json`, `node_modules/vitest/dist/chunks/cli-api.Cjt90eJu.js`（NODE_ENV）, `vite.config.ts`, `eslint.config.js`, `tsconfig*.json`, `wrangler.jsonc`, `wrangler.local.jsonc`, `worker-configuration.d.ts`, `.nvmrc`, `.github/workflows/ci.yml`, `src/lib/apiContract.ts`, `worker/internal-impl.ts`, `src/test-helpers/setup.ts`

---

## 6. 未実施・制約
- Brave 検索 MCP は API キー無効（422 / SUBSCRIPTION_TOKEN_INVALID）で利用不可（今回実測）。代替検証で結論に影響なし。
- プロジェクトのソース・設定・lockfile・node_modules は本レーンでは変更していない（`npm ci` は dry-run のみ、実行は実装/統合レーンで）。
- Vite 6.4.6 等への更新は lock に反映済みだが node_modules 未反映。lock の変更自体は実装レーン/マネージャ側の変更であり本レーンの成果物ではない。
