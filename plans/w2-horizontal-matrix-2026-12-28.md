# w2 — 横断マトリクス：アンチパターン・脆弱性の全件洗い出し（水平展開チェックリスト）

作成日: 2026-12-28 / 対象: custom-stock-index-workers-main（作業ツリーは未編集、本ファイルは新規の成果物のみ）
精査対象（本番コード）: 106 ファイル / 61,036 行（src/lib, src/components, src/hooks, src/contexts, src/data, worker, src/App.tsx, src/main.tsx, src/vite-env.d.ts）。
併せて scripts/*.mjs, public/*.js, vite.config.ts, wrangler*.jsonc, schema*.sql を確認。
テスト（*.test.ts(x)）は本番スイープから除外し、抑制コメントのみ別途全件検索した。

分類凡例: **REAL** = 本物の課題 / **SPEC** = 意図された仕様（根拠コメント・テストあり） / **FP** = 誤検知。
担当: 設定=w3 / データ=w4 / API=w5 / セキュリティ=w6 / 業務ロジック=w7 / UI=w8 / テスト=w9。

---

## 1. 再現可能スイープ手順（そのままコピペ可）

```sh
# 0) 本番ソース一覧（テスト除外）を作る
FILES=$(ls src/lib/*.ts src/lib/*.tsx src/components/*.tsx src/components/*.ts \
  src/hooks/*.ts src/contexts/*.tsx src/data/*.ts worker/*.ts src/*.tsx src/*.ts 2>/dev/null \
  | grep -v '\.test\.' | tr '\n' ' ')
echo "$FILES" | wc -w    # => 106
wc -l $FILES | tail -1   # => 61036

# 1) 抑制コメント（全ソース＋テスト＋scripts＋public）
rg -n -e '@ts-ignore' -e '@ts-expect-error' -e '@ts-nocheck' -e 'eslint-disable' -e 'prettier-ignore' \
  src worker scripts public vite.config.ts eslint.config.js
# 2) 型の弱体化
rg -n '\bany\b' $FILES
rg -n '[A-Za-z0-9_)\]]!(?=\.|\[|;|,|\))' --pcre2 $FILES   # 非nullアサーション
rg -n '\bas\s+[A-Za-z{<(\[]' $FILES | grep -v '//'        # 型アサーション（as const 除く）
# 3) TODO/FIXME/HACK
rg -n -e 'TODO' -e 'FIXME' -e 'HACK' -e 'XXX' $FILES
# 4) 空 catch / 握りつぶし（中身がコメントのみの catch を含む）
python3 - <<'PY'
import glob,re
files=[f for f in glob.glob("src/**/*.ts*",recursive=True)+glob.glob("worker/*.ts")+glob.glob("public/*.js")+glob.glob("scripts/*.mjs") if ".test." not in f]
for f in files:
    s=open(f,encoding="utf-8").read()
    for m in re.finditer(r'catch\s*(?:\([^)]*\))?\s*\{', s):
        i=m.end()-1; d=0
        while i<len(s):
            if s[i]=='{': d+=1
            elif s[i]=='}':
                d-=1
                if d==0: break
            i+=1
        body=re.sub(r'//[^\n]*|/\*.*?\*/','',s[m.start():i],flags=re.S).strip()
        if not body: print(f, s[:m.start()].count("\n")+1, "EMPTY")
PY
# 5) タイマー・リスナー・購読・ストリーム
rg -n -e 'setInterval\(' -e 'setTimeout\(' -e 'requestAnimationFrame\(' $FILES
rg -n -e 'addEventListener\(' $FILES
rg -n -e 'removeEventListener\(' $FILES
rg -n -e 'clearInterval\(' -e 'clearTimeout\(' -e 'cancelAnimationFrame\(' $FILES
rg -n -e 'AbortController' -e 'AbortSignal' $FILES
rg -n 'addEventListener' $FILES | cut -d: -f1 | sort -u | while read f; do echo "$(grep -c addEventListener $f) $(grep -c removeEventListener $f) $f"; done
# 6) useEffect
rg -n -e 'useEffect\(' $FILES
rg -n -e '\.then\(' -e 'void [A-Za-z_]' $FILES
# 7) ループ内クエリ / N+1（for/while 直後 45 行に await DB/fetch があるもの）
rg -n 'await (env\.DB\.prepare|fetch\()' $FILES
# 8) 文字列連結 SQL
rg -n -e 'prepare\(\s*[\x60"\x27][^\x60"\x27]*[\x60"\x27]\s*\+' -e 'prepare\(\s*[A-Za-z_]\w*\s*\)' -e 'DB\.exec\(\s*[A-Za-z_]' -e '\$\{.*\} (AND|OR)' worker/internal-impl.ts
# 9) eval / innerHTML / dangerouslySetInnerHTML
rg -n -e 'eval\(' -e 'new Function' -e 'innerHTML' -e 'dangerouslySetInnerHTML' -e 'insertAdjacentHTML' -e 'document\.write' $FILES
# 10) ハードコード秘密情報
rg -n -iE '(api[_-]?key|secret|password|token)\s*[:=]\s*["'"'"'][^"'"'"']{6,}' $FILES wrangler.jsonc wrangler.local.jsonc vite.config.ts scripts public src/data
# 11) 機密の console
rg -n 'console\.(log|debug|info|warn|error|trace)' $FILES
# 12) 無制限入力サイズ
rg -n -e 'MAX_.*(BYTES|LENGTH|ITEMS|SIZE)' -e 'Content-Length' -e 'file\.size' -e 'readAsText' $FILES
# 13) 外部通信のタイムアウト/リトライ
rg -n 'fetch\(' worker/internal-impl.ts
for ln in $(rg -n 'fetch\(' worker/internal-impl.ts | grep -v 'async fetch' | cut -d: -f1); do
  echo "$ln $(sed -n "$((ln-3)),$((ln+12))p" worker/internal-impl.ts | grep -cE 'signal|Timeout|timeout')"; done
# 14) await 漏れ
rg -n 'readJsonBody\(' $FILES | grep -v await
rg -n 'release(Response|WorkerResponse)\(' $FILES
# 15) 小数の金額計算
rg -n -e '\*\.toFixed' -e 'toFixed\(' -e 'Math\.round\(' $FILES
# 16) TZ 非明示の日時
rg -n -e 'toLocale(Date|Time)?String' -e 'getFullYear\(' -e 'getMonth\(' -e 'getDate\(' $FILES | grep -vE 'timeZone|Asia/Tokyo|jst'
# 17) ルート（認可）
rg -n 'url\.pathname ===|pathname\.startsWith' worker/internal-impl.ts
rg -n 'authenticate(Admin|Password)|ownerToken|isOwnerTokenExpired' worker/internal-impl.ts
# 18) エラーバウンダリ
rg -n -e 'ErrorBoundary' -e 'componentDidCatch' -e 'getDerivedStateFromError' $FILES src/main.tsx
# 19) 危険なリンク/メッセージ
rg -n -e 'target="_blank"' -e 'window\.open\(' -e 'postMessage' -e 'addEventListener\("message"' $FILES
# 20) lint
npx eslint . --max-warnings=0
```

---

## 2. サマリマトリクス

| # | 観点 | ヒット | 判定の内訳 | 本物の課題 | 主担当 |
|---|------|------:|------------|-----------|--------|
| 1 | 抑制コメント | 本番 0 / テスト 1（@ts-expect-error）+ テスト内の文字列リテラル2件 | 本番 0、テスト 1 REAL | W2-06 | テスト(w9) |
| 2 | `any` | タイプ 0（コメント/HTML step="any" のみ） | 全て FP | — | — |
| 3 | 型アサーション `as` | 539（as const 54 / as unknown as 16 / コメント除外後 約420） | 境界アダプタ・検証後ナローイング・as const が大半 | W2-08（軽微） | API/UI |
| 4 | 非null `!` | 0 | — | — | — |
| 5 | 空 catch・握りつぶし | 約141（コメント付き空 catch 含む） | 全て意図的（根拠コメントあり）。.catch(() => {}) 2件は best-effort | — (SPEC) | — |
| 6 | TODO/FIXME/HACK | 0（XXX は ticker 正規表現と URL コメントのみ） | FP | — | — |
| 7 | タイマー/リスナー/購読 | addEL 37 / remEL 36、setInterval 1、setTimeout 22 / clearTimeout 37、rAF 7、AbortController/AbortSignal 全 fetch で使用 | 唯一の差 addEL は `{once:true}` 自己解除 | — | — |
| 8 | AbortController のない useEffect | client fetch は apiContract 1 箇所に集約（controller.signal）、各 loader は requestId/mountedRef/cancelled で guard | 問題なし | — | — |
| 9 | ループ内クエリ / N+1 | 15 ループ | チャンク分割・並列バッチ・上限付きフォールバック。逐次 run は DB.batch 不可時のフォールバックのみ | — | — |
| 10 | 文字列連結 SQL | 6 箇所（397/1015/1780/7124/7147 + 9888 のプレースホルダ生成） | 固定ホワイトリスト or プレースホルダ数のみ | — | — |
| 11 | eval / innerHTML / dangerouslySetInnerHTML | 5（すべて `innerHTML = ""` のクリア） | FP | — | — |
| 12 | ハードコード秘密情報 | 0（wrangler.local.jsonc は未追跡、wrangler.jsonc は __D1_DATABASE_ID__ プレースホルダ） | FP | — | — |
| 13 | 機密の console.log | console.* 85 行 | エラーオブジェクト/ID/IP のみ。トークン・パスワード・レスポンス本文の出力なし | — (SPEC) | — |
| 14 | 無制限の入力サイズ | サーバー: 1MB 上限/件数上限あり。クライアント: ファイル import に size 上限なし | 2 ファイル REAL | W2-01 | UI(w8) |
| 15 | タイムアウト/リトライなしの外部通信 | worker 21 fetch すべて外部は AbortSignal.timeout / budgetedTimeoutMs（残りは bind された ASSETS.fetch / 型宣言） | 問題なし | — | — |
| 16 | await 漏れ | readJsonBody 未 await 0、void は意図的 fire-and-forget で catch 付き | FP | — | — |
| 17 | 小数での金額計算 | 270（toFixed/Math.round系） | 行単位で rounding、サマリは整数円/JPY、fx 乗算後も Math.round | — (SPEC) | — |
| 18 | TZ 非明示の日時 | 174（うち JST 明示以外の候補 3） | 1 REAL + 1 軽微候補 | W2-02, W2-03 | UI/データ |
| 19 | 認可チェックのないルート | 26 ルート | 公開 GET/POST は設計上公開＋レート制限/件数上限。変更系は全て authenticate* or owner token | — (SPEC) | — |
| 20 | エラーバウンダリ | ルート境界 1（main.tsx:59）のみ、page/region 境界なし | REAL（低〜中） | W2-04, W2-05 | UI(w8) |
| 21 | 危険なリンク/メッセージ | target=_blank 17 箇所すべて rel="noopener noreferrer"、message リスナーは origin 検証あり | FP | — | — |

---

## 3. REAL（本物の課題）一覧 — 担当・重大度付き

### W2-01 【UI / 低】クライアント取り込み（CSV/JSON）にファイルサイズ上限がない
- src/components/IndexBuilderContent.tsx:437-513（`const file = e.target.files?.[0]` → `reader.readAsText(file, "UTF-8")`、`file.size` 参照なし）
- src/components/PortfolioManagerPage.tsx:736-792（`handleImportCsv`: `file.size` 参照なし）
- 影響: 数百 MB のファイル選択で全文を文字列化し同期パース（CSV 分割・JSON.parse）するため main thread が長時間ブロック。サーバ側には MAX_REQUEST_BODY_SIZE=1MB / MAX_BASKET_ITEMS があるが入口が無制限。
- 推奨: 読み込み前に `file.size > MAX_IMPORT_BYTES` を検査しトーストで拒否（既存のエラー文言様式に合わせる）。テストは 42 / 22 系の既存 import テストに追加。

### W2-02 【UI / 低】アカウント作成日の表示がブラウザ TZ 依存
- src/components/AdminDashboard.tsx:2073 `new Date(item.created_at * 1000).toLocaleDateString("ja-JP")` に `timeZone` 指定なし。
- 影響: サーバは UNIX 秒。JST 以外の TZ のブラウザでは日付が 1 日ずれる（他の日時表示は Asia/Tokyo 明示が主流: MarketOverviewPage.tsx:377）。
- 推奨: `{ timeZone: "Asia/Tokyo" }` を明示。既存 Admin 表示テストに 1 件追加。

### W2-03 【データ / 低】Worker 内の年フォールバックが UTC 年
- worker/internal-impl.ts:3880 `const currentYear = new Date().getFullYear()` は Workers ランタイム（UTC）基準。同ファイルの他カレンダー計算は `jstCalendarParts(refDate)`（:5254）で JST 基準。:4228 / :4284 の決算年フォールバックだけ UTC 年になり、年跨ぎ（UTC 12/31 15:00〜24:00 = JST 元日）で 1 年ずれ得る。
- 影響: Yahoo 決算データに年が無い場合の表示年のみ。低。
- 推奨: 既存の JST ヘルパ（`jstCalendarParts`）を使う。既存 calendar テストに UTC/JST 年跨ぎケース追加。

### W2-04 【UI / 中】ページ/リージョン単位のエラーバウンダリがなく、1 画面の例外でアプリ全体が落ちる
- src/main.tsx:59-61 の root ErrorBoundary 1 つのみ（`rg 'ErrorBoundary' ` の結果）。lazy ページ 15 個は Suspense のみで ErrorBoundary なし。
- 影響: StockTechnicalChart / PortfolioManagerPage 等の描画例外で Header/Sidebar 含む全 UI が ErrorFallback に置き換わり、ユーザーは他画面へ移動できない。Suspense の fallback は読込中のみで失敗は捕捉しない。
- 推奨: lazy ページ境界（App.tsx の各 Suspense 内側）かルート配送境界に共通 ErrorBoundary を追加し、既存 ErrorFallback を再利用。既存の ErrorFallback 系テストへ 1 件追加。

### W2-05 【UI・セキュリティ / 低】ErrorFallback が `error.message` をそのまま利用者に表示
- src/components/ErrorFallback.tsx:102 `error={this.state.error?.message || "予期しないエラーが発生しました"}`、:52 で描画。
- 影響: スタックトレースは出ないが、内部関数名・予期しないメッセージが露出し得る。本番では汎用文言＋詳細は console のみが安全。
- 推奨: `import.meta.env.PROD` で汎用文言に切替（既存テストの開発時表示は維持）。

### W2-06 【テスト / 低】テスト内に `@ts-expect-error` が 1 件残存
- src/lib/comprehensiveGoalAuditFixes.test.ts:42 `// @ts-expect-error Mock env`（`ensurePasswordTable(mockEnv)`）
- 本番コード・他テストには抑制コメント 0。禁止方針（抑制コメント追加禁止）に照らすと既存 1 件はモック env の部分型化で除去可能。
- 推奨: テスト用 Env モックを最小 interface に型付けして抑制を削除（`as unknown as Env` も避け、必要フィールドのみのファクトリ）。※ 新規追加はしないこと。

### W2-07 【UI / 低】大量リスト再レンダリング最適化の余地（計測ベースの改善候補）
- 例: src/components/PortfolioManagerPage.tsx（2,300+ 行）、src/components/AdminDashboard.tsx、src/components/ScreenerPage.tsx はフィルタ/ソートを毎レンダー計算し、重い子（表・チャート）に useMemo/React.memo が限定的。
- 既存の `useMemo` 使用箇所はあるため「不要な再レンダリング」は断定不可（計測未実施）。w8 の計測がある場合のみ着手の **候補**。

### W2-08 【API / 低】外部 JSON の `as` キャスト直後の配列前提（防御は try/catch 依存）
- worker/internal-impl.ts:5630-5651 `const qData = (await qRes.json()) as { quoteResponse?: { result?: Array<...> } }` → `const results = qData.quoteResponse?.result || []; for (const q of results)`
- 同種: :3351, :3395, :3563, :3918, :3947, :3963, :4346, :4603 の `as` は optional chaining で防御しているが、`result` が非配列の壊れた応答では `for..of` が例外。try/catch 内なので応答は 500/フォールバックに落ちる（実害小）。
- 推奨: `Array.isArray(qData?.quoteResponse?.result) ? qData.quoteResponse.result : []` の様に配列検査を明示（既存 `isRecord` ヘルパを利用）。テストは worker の既存 quoteSummary フォールバック系テストへ追加。

---

## 4. SPEC（意図された仕様）— 根拠付き

| 項目 | 代表箇所 | 根拠（コメント/実装） |
|---|---|---|
| 空 catch 群（ストレージ/ベストエフォート） | src/lib/auth.ts:71,210,216,230,267,287,292,319 / src/lib/portfolioStorage.ts:361,424,438,502 / src/lib/syncCache.ts:147,196 / src/lib/theme.ts:80,91,110,172,192 / src/lib/tutorialStorage.ts:67 / src/lib/mediaQuery.ts:74,84,94,99 / src/lib/ownership.ts:204 / src/App.tsx:182,427 / src/components/GlobalSearchModal.tsx:155,166,521 / src/components/StockAnalysisPage.tsx:204,451 / src/components/TradingViewChartModal.tsx:93,221,371,424 / src/components/StockTechnicalChart.tsx:495 / src/components/TurnstileWidget.tsx:162,211 / src/components/Tutorial3DCanvas.tsx:227 | 全て直前に理由コメント（"storage unavailable", "best-effort", "Ignore non-JSON postMessage" 等）。localStorage 例外で UI を落とさない設計。 |
| `.catch(() => {})` | src/hooks/useAuth.ts:188（ログアウト送信の失敗はローカルセッション消去を優先） / src/components/IndexBuilderPage.tsx:61（`document.exitFullscreen()` 失敗は無視） | ベストエフォート。握りつぶしの代替としての意図。 |
| worker の空 catch（フォールバック） | worker/internal-impl.ts:1607,1742,2711,2945,3065,3086,3099,3377,3432,3450,3621,3955,4322,4464,4468,4515,4617,5806,8152,9732,10075 | 旧スキーマ/モック互換のフォールバックやベストエフォートのキャッシュ/シリーズ書込。各所に理由コメント。 |
| 公開 API ルート（認可なし） | /api/health:6403, /api/auth/turnstile-config:6411, /api/auth/admin-login:6455(レート制限+ロックアウト), /api/auth/verify:6681, /api/auth/logout:6741, /api/snapshot:8046, /api/ticker-prices:8310, /api/market/overview:8399, /api/stock/fundamentals+quote:8468, /api/stocks/screener:8545, /api/market/calendar:8614, /api/sync-prices:9515(公開POST: rate limit + MAX_SYNC_TICKERS_PER_REQUEST=12), /api/calculate:9985(rate limit+MAX_BASKET_ITEMS) | 全てレート制限付き。変更系は authenticatePassword / authenticateAdmin / owner token 検証（7870-8000, 8851-9420, 9422-9510, 7598-7700）を通過。`?ownerToken=` は 7917, 9437 のコメント通りヘッダのみに限定。 |
| 動的 SQL の連結 | worker/internal-impl.ts:397 `columns.join(", ")`（INDEX_OWNERSHIP_COLUMN_SETS 定数）, :1015 `runStatement`, :1780 固定2種, :7124/:7147 `allClauses.map(c => c.sql).join(", ")`（clauses は 6981-7107 の固定リテラル "name = ?" 等） | 値は全て `.bind(...)`。注入ベクタなし。 |
| SQLite チャンク（プレースホルダ生成） | worker/internal-impl.ts:9897-9911 `slice.map(() => "(?, ?, ?)").join(", ")` | プレースホルダのみ動的、値は bind。 |
| ループ内 await（N+1 様） | :397(カラムセット段階フォールバック), :794(D1_MAX_BOUND_PARAMETERS 分割), :1074(テーブル一覧プローブ), :3932(host 2社フォールバック), :5745(missingCorporate: deadline 予算付き逐次、上限は固定プリセット), :7206/:9285(列追加リトライの有限ループ), :9704(CONCURRENCY バッチ+chunk), :9826-9946(DB.batch 不可時のみの逐次フォールバック), :10059/:10089(SQL_CHUNK_SIZE 分割) | いずれも上限/予算/バッチ内で有界。N+1 の典型（ユーザ入力を件数分クエリ）は無し。 |
| タイムアウト付き外部 fetch | worker: 2728 (8000ms), 2839 (6000ms), 3024/3052/3073 (budgetedTimeoutMs), 3140, 3343, 3386, 3555, 3888/3901/3936 (summaryTimeout/chartTimeout, AbortSignal.timeout), 4338, 4594, 5333 (macroTimeoutMs), 5621, 5754 | 全て `AbortSignal.timeout` か `budgetedTimeoutMs`。1274 (Turnstile siteverify) も timeout あり。:10175 ASSETS.fetch はローカルバインディング。 |
| クライアント fetch | src/lib/apiContract.ts:766,833（単一の `fetch` 呼び出し。AbortController + timeout + caller signal 転送 :827） | 全 API 呼び出しは fetchWithNetworkMark/readJsonBody/releaseResponse 経由。直 fetch はゼロ。 |
| 金額計算の丸め | src/lib/portfolioStorage.ts:683-718（行ごとに `toFixed(2)` / JPY は `Math.round`、eval は fx 乗算後 `Math.round` :718）、:762-765（サマリ合算と騰落率 `toFixed(2)`） | 浮動小数の累積誤差を表示前に丸め、JPY 集計は整数。重大な誤差はなし。 |
| innerHTML = "" | TurnstileWidget.tsx:168 / TradingViewChartModal.tsx:523,600 / StockTechnicalChart.tsx:747,834 | サードパーティ widget のコンテナクリアのみ。文字列を代入しないため XSS なし。 |
| message リスナー | StockTechnicalChart.tsx:483-501 | `isTradingViewMessageOrigin(event.origin)` で origin 検証後 JSON.parse を try で包む。 |
| localStorage の JSON.parse | auth.ts:88, ownership.ts:128, syncCache.ts:62, portfolioStorage.ts:351/420/434/492, GlobalSearchModal.tsx:121, useIndices.ts:144, TradingViewChartModal.tsx:70, StockTechnicalChart.tsx:490 | 全て try/catch + 形状検証（typeof/isRecord/配列チェック）。 |
| ターンタイマー/購読の解除 | setTimeout 全 22 箇所のうち解除必須のものは cleanup あり（StockTechnicalChart 3/3, TradingViewChartModal 5/5, TradingViewTickerTape 3/3, Toast 2/2, AdminDashboard 1, IndexBuilderContent 1, PortfolioManagerPage 1, StockDetailPage 1, useSimulation 1, TurnstileWidget 1, apiContract 1, main.tsx 1）。useLockoutCountdown.ts:58 setInterval + clearInterval(:65) + visibilitychange removeEventListener。downloadFile.ts:16 は 1 秒後に ObjectURL を revoke する fire-and-forget（解除不要）。 | リークなし。 |
| addEventListener | 37 add / 36 remove。差分 1 は TurnstileWidget.tsx:83 の `{ once: true }`。mediaQuery.ts:80（動的 add は remove 側が 4 箇所で対応）。Tutorial3DCanvas は分岐先で対で解除。 | リークなし。 |
| 非null・any | 0 / 0 | ESLint `@typescript-eslint/no-explicit-any` は本番 error（eslint.config.js の test override で off）。 |

---

## 5. FP（誤検知）— 理由付き

| 検索ヒット | 箇所 | 誤検知の理由 |
|---|---|---|
| `any` | `step="any"`（AdminDashboard.tsx:2282, PortfolioManagerPage.tsx:2335/2377）、コメント内の英単語 | TS の any 型ではない |
| `XXX` | src/lib/tradingView.ts:117（コメントの TSE-XXXX）、worker/internal-impl.ts:1266 `trimmedToken.startsWith("XXXX.")`（TradingView のフォールバック記号判定） | マーカーではない |
| `as unknown as` | pageReload.ts:30/37, auth.ts:225-226, mediaQuery.ts:66, tutorialStorage.ts:25, theme.ts:60/69/151, portfolioStorage.ts:138, marketDataService.ts:2721, worker 6347 | グローバル（window/document）の最小インターフェース取得の DOM 境界アダプタ。取得後に capability 検査（typeof）を実施。 |
| `as Record<string, unknown>` 等 | auth.ts:145/521/744, ownership.ts:183, indexSerialization.ts:137/186, apiContract.ts:198/264/438/482/525, useBenchmark.ts:62/66/85, useIndices.ts:58/76, portfolioStorage.ts:219, worker:6116/7645 他多数 | `isRecord` / typeof ガードの直後。実行時検証と対になっている。 |
| `as` + primitive | chartData.ts:113 (`Number.isFinite(val)` 後の `val as number`), indexEngine.ts:360 (`first ? first.close as number : 0`), portfolioStorage.ts:674/676, marketDataService.ts:1833-1852/2574-2575, worker:7044/7486/7760 等 | 直前の typeof/isFinite チェックで確定済み、または DB 行の型付け。 |
| `JSON.parse` | 全 25 箇所ローカル + worker 9 箇所 | try/catch 内（worker:4477/8133/8172/9718 も同 try 内、:10071 は :10075 catch を確認）。 |
| `readJsonBody` 非 await | 0 件 | — |
| `void ...` / .then | App.tsx:459（catch 付き）, useIndices:503, CalendarPage:327, PortfolioManagerPage:580, StockAnalysisPage:242, MarketOverviewPage:165, ScreenerPage:244, StockDetailPage:192/220, StockTechnicalChart:718, useAuth:180（.catch 付き）, useTurnstileConfig:52（.catch 付き）, TurnstileWidget:150（.then 内 try/catch） | 意図的な fire-and-forget。各ローダが mountedRef/requestId で unmount 後更新を防ぐ（既存テスト: *loadingOwnership*, *requestIdentity*, *staleState* 等）。 |
| `useEffect` の依存配列 | 124 件 | `npx eslint . --max-warnings=0` が exit 0（exhaustive-deps 警告ゼロ）。 |
| `**as**` 以外の SQL 断片 | worker:9897 | プレースホルダ生成のみ |
| 非JST 日時 | marketDataService.ts:3007-3036（`jstRef` を JST カレンダー部品から生成しているので内部演算は一貫）, 5008/5027 makeJstCalendarDate, CalendarPage.tsx:63/423-440（カレンダー UI の月グリッドはローカル月末計算として正しい）, StockTechnicalChart.tsx:352-367（デモ系列の営業日生成。表示ラベルのみ）, worker:3880（W2-03 で REAL 計上、:5254 は JST 修正済み） | 表示専用または JST 成分起点のため TZ ずれの実害なし |
| `setTimeout` 未クリア | downloadFile.ts:16 | 1 秒後に ObjectURL を revoke するだけの fire-and-forget、再実行なし |
| `addEventListener` 差分 | TurnstileWidget.tsx:83 | `{ once: true }` |
| `console.*` | worker 85 行中、:2139 は accountId+IP、:1696 は accountId をログ。src 側は err オブジェクトのみ | トークン・パスワード・ハッシュ・レスポンス JSON は不出力。エラー本文のエコーも `reportAdminFailure` 等で操作。 |

---

## 6. 担当別ハンドオフ（水平展開の要点）

- **w3（設定・共通）**: W2-03 の JST 年ヘルパ参照（worker 内）、W2-06（テストの @ts-expect-error 除去）。`as unknown as` は 16 件すべて DOM 境界で妥当、置換不要。
- **w4（データ）**: 動的 SQL はホワイトリストのみで注入なし。N+1 は有界フォールバックのみ。金額丸めは行単位済み（portfolioStorage.ts:683-765）。:3880 の UTC 年のみ W2-03。
- **w5（API境界）**: W2-08 の `Array.isArray` 防御。`parseJsonBody`（worker:6064）は Content-Length 非依存のストリーム上限 1MB（:6062）と Content-Type 検査を実装済み。クライアント `readJsonBody` にはサイズ上限がないが、同一オリジン API の応答なので低リスク（必要ならストリーム上限追加を検討）。
- **w6（セキュリティ）**: 認可は全変更系で確認済み。IDOR: owner token はヘッダ限定（7917/9437）、期限付き（isOwnerTokenExpired）。`target=_blank` 17 箇所全 rel 付き。CSV インジェクション対策あり（csv.ts:135-137）。CSP は worker:10186-10199 で設定。W2-05（ErrorFallback の本番メッセージ）のみ。
- **w7（業務ロジック）**: fetch は全数 timeout 付き、AbortController は apiContract に一元化。リトライはログインロックアウト・レート制限・同期失敗バックオフ（worker:698-760）で明示的に設計。タイマー/リスナー解除は平衡。
- **w8（UI）**: W2-01（import サイズ上限）、W2-02（timeZone 明示）、W2-04（ページ境界 ErrorBoundary）、W2-05（本番文言）、W2-07（任意の再レンダリング計測）。
- **w9（テスト）**: 上記各 REAL に対する追加テスト。W2-06 の抑制除去。

---

## 7. 生データ（ヒット全件の所在）

- 抑制コメント: 本番 0 / テスト: src/lib/comprehensiveGoalAuditFixes.test.ts:42（@ts-expect-error）、src/lib/comprehensiveGoalCodeReviewFinalPass.test.ts:159 と src/components/Tutorial3DCanvas.test.tsx:217 は「eslint-disable が存在しないこと」を検査する文字列リテラル（FP）。
- 非null: 0。
- タイマー: src/lib/downloadFile.ts:16, src/lib/apiContract.ts:813, src/components/AdminDashboard.tsx:902, src/components/Tutorial3DScene.ts:188,944, src/components/Sidebar.tsx:133, src/components/IndexBuilderContent.tsx:596, src/components/TradingViewTickerTape.tsx:403,431,488, src/components/TurnstileWidget.tsx:93, src/components/PortfolioManagerPage.tsx:348, src/components/StockTechnicalChart.tsx:761,806,811, src/components/StockDetailPage.tsx:189, src/hooks/useSimulation.ts:636, src/components/TradingViewChartModal.tsx:163,177,267,411,525,549, src/main.tsx:26, src/components/Toast.tsx:92,134, src/hooks/useLockoutCountdown.ts:58, src/App.tsx:553.
- リスナー: src/lib/mediaQuery.ts:80, src/lib/theme.ts:156, src/components/IndexBuilderPage.tsx:48,67, src/components/Sidebar.tsx:167, src/lib/apiContract.ts:827, src/components/Tutorial3DCanvas.tsx:137,138,149,247, src/components/TradingViewTickerTape.tsx:450, src/components/TurnstileWidget.tsx:83, src/components/GlobalSearchModal.tsx:568, src/components/ModalBase.tsx:37, src/hooks/useAuth.ts:82,83, src/components/ThemeControls.tsx:35,36, src/components/PortfolioManagerPage.tsx:283, src/hooks/useLockoutCountdown.ts:60, src/components/TradingViewChartModal.tsx:239,360, src/hooks/useIndices.ts:505, src/App.tsx:360,491,586,850, src/components/StockTechnicalChart.tsx:417,500, src/hooks/useModalFocus.ts:276, src/components/TutorialPage.tsx:171, src/components/StockAnalysisPage.tsx:157,177,178,181,182.
- ループ内 await: worker/internal-impl.ts:397,794,1074,3932,5745,7206,9285,9704,9826,9886,9927,9944,10059（詳細は §2/#9, §4）。
- 動的 SQL: worker/internal-impl.ts:397,1015,1780,7124,7147。
- 認可ルート一覧: worker/internal-impl.ts:6403,6411,6455,6681,6741,6767,7243,7342,7456,7572,8046,8310,8399,8468,8545,8614,8693,8851,9422,9515,9985,10168。

### 検証コマンド結果（このパスで実行）
- `npx eslint . --max-warnings=0` → exit 0（エラー・警告とも 0）。
- 本番ソース 106 ファイル / 61,036 行。テストは改変なし。作業ツリーは本ファイル新規追加のみ。
