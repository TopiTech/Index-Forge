# 包括コードレビュー 2026-12-28 第2パス — 修正課題台帳

## ベースライン（修正前、実測）

| チェック | 結果 |
|---|---|
| `npm run lint` | PASS（0 warning / exit 0） |
| `npm test` | 346 files / 3003 tests、1 failed（`unit2ModalAsyncAndQuota.test.tsx` が並列実行の負荷でタイムアウト）・exit 1 |
| `npm run build` | PASS（3 × tsc + vite build、exit 0） |
| `npm run check:first-paint` | PASS（exit 0） |

## 修正課題台帳（検証済みのみ）

| ID | Area | Sev | ファイル:行 | 根本原因 / 症状 | 修正 | 状態 |
|---|---|---|---|---|---|---|
| W1 | worker/admin | P2 | `worker/internal-impl.ts` PUT `/api/admin/passwords` | `is_active` エイリアス入力時は `activeInput` に値があるのに、セッション失効判定が `isActive !== undefined` でスキップ。無効化→再有効化で旧管理者セッションが復活 | 判定を `activeInput !== undefined` に統一 | FIX |
| W2 | worker/cache | P3 | `worker/internal-impl.ts` `setMemoryCache` | キャッシュ不能な更新（8MB超・非シリアライズ）で早期 return し、同一キーの旧値が TTL まで残る | 早期 return 前に `targetMap.delete(key)` | FIX |
| W3 | worker/data | P3 | `worker/internal-impl.ts` `fetchYahooQuote` / `fetchAllTickerQuotes` | FX判定が `=X`/`FX_` のみで `FX:` を欠落（`fetchYahooFinance` は共通 `isSubTenFxSymbol` を使用） | 共通 `isSubTenFxSymbol` に統一 | FIX |
| W4 | worker/cache | P3 | `worker/internal-impl.ts` GET `/api/indices` | 15秒メモリキャッシュを `?refresh=1` / `Cache-Control: no-cache` でも無条件に返す（他キャッシュ API と不整合） | `forceRefresh` 時にキャッシュ読み取りをバイパス | FIX |
| W5 | worker/auth | P2 | `worker/internal-impl.ts` セッション失効・再発行 | `revokeAdminSessionsForAccount`/`revokeAllAdminSessions` が D1 エラーを握り潰し、失効失敗でも 200。認証情報更新後のセッション発行失敗も汎用500で状態不明瞭 | 非 missing-table エラーを再throw、`rotateAdminSessionsAfterCredentialChange` で失効/発行を分離報告、失敗時は 503＋具体的文言 | FIX |
| W6 | worker/router | P3 | `worker/internal-impl.ts` 末尾のルータ | パス `/api`（末尾スラッシュなし）が `startsWith("/api/")` に一致せず SPA の index.html を 200 で返す | `pathname === "/api"` も JSON 404 エンベロープに | FIX |
| W7 | worker/admin | P3 | `worker/internal-impl.ts` `/api/admin/system-stats` | `activeUsersCount` が管理者を含む総数で、UI の「一般: N名」に管理者が加算 | `activeAdminUsersCount` / `activeGeneralUsersCount` を追加（既存フィールドは後方互換維持） | FIX |
| L1 | lib/data | P2 | `src/lib/marketDataService.ts` `fetchScreenerStocks` | フォールバック行が `isDemoData` 未設定。UI が LIVE 表示し、静的価格を実価格としてポートフォリオ追加可能 | ベースライン行を全て `isDemoData: true` で返す | FIX |
| L2 | lib/data | P2 | `src/lib/marketDataService.ts` `normalizeMarketOverview` | 不正な `publishedTimestamp` 文字列を受理し、`formatDynamicRelativeTime` が「たった今」と偽装鮮度を表示 | `Date.parse` が有限の値のみ保持 | FIX |
| L3 | lib/format | P3 | `src/lib/marketFormatter.ts` | セクター/業種名が `constructor`・`__proto__` 等の `Object.prototype` キーで関数文字列を返す | `Object.hasOwn` による own-property 参照 | FIX |
| L4 | lib/chart | P3 | `src/lib/chartData.ts` `buildChartData` | ベンチマークのフォワードフィルが日付完全一致時のみ更新。custom 日付の間にベンチマーク観測点があると古い終値を流用 | ソート済みポインタで各日付までの最新ベンチマーク終値へ前進 | FIX |
| L5 | lib/data | P3 | `src/lib/marketDataService.ts` `fetchScreenerStocks` | 空文字・不正文字を含む `ticker` 行がキャッシュ/表示まで通過 | `isValidTicker(normalizeTicker(...))` を要求 | FIX |
| L6 | lib/data | P3 | `src/lib/marketDataService.ts` `getCachedStockFundamentals` | 500件上限の fundamentals キャッシュから溢れた screener 行が静的ベースラインになる（約4.6千件取得でも大半が欠落） | screener スナップショットの正規化 Map を第2読み取り経路として参照 | FIX |
| L7 | lib/weights | P3 | `src/lib/weights.ts` `allocateIntegerWeights` | 巨大有限値（`MAX_VALUE` 等）の合計が `Infinity` になり全 share が 0、結果合計が要求値にならない | 非有限合計は均等配分へフォールバック | FIX |
| L8 | lib/download | P3 | `src/lib/downloadFileName.ts` | 80文字クランプが拡張子ごと切り捨てる（長い指数名の `.json`/`.csv`/`.ics` 消失） | 拡張子を保持し本体のみクランプ（サロゲートペア非分割は維持） | FIX |
| L9 | config/lint | P2 | `eslint.config.js` | `react.configs.flat.recommended` を展開後に `rules` を上書きし、推奨ルール21件が無効化 | recommended rules をスプレッドしてから個別無効化 | FIX |
| L10 | scripts/gate | P2 | `scripts/check-meta-test-gate.mjs` | 戻り値型注釈付きの readFile ヘルパー（`: string =>` / `): string {`）を検出できず、未登録ソースピン15件を含む4ファイルがゲートを素通り | 正規表現を型注釈対応にし、検出された正当な契約ピンを registry に計上（round5 は振る舞いテスト化に伴い 11→8 に縮小） | FIX |
| L11 | schema/docs | P3 | `schema.sql` | `sync_quota.day` のコメントが per-UTC-day だが実装は JST（`jstDateString`） | per-JST-day に修正し `db:schema:generate` で生成物を同期 | FIX |
| L12 | lib/analytics | P3 | `src/lib/analytics.ts` `calculateRiskMetrics` | beta 計算だけ日付文字列を `localeCompare` で再ソート。`2026-1-9` と `2026-1-10` の順序が逆転し beta が破綻 | 正規化済み順序を保持し、比較も `Date.parse` 優先に統一 | FIX |
| L13 | lib/storage | P3 | `src/lib/portfolioStorage.ts` | `sanitizePosition`/`sanitizeWatchlist` が `normalizeTicker` のみで不正文字・空白入りティッカーを受理 | `isValidTicker` で境界検証 | FIX |
| L14 | lib/nav | P3 | `src/lib/navigation.ts`, `src/lib/tutorialStorage.ts` | `/market/`・`/tutorial/` 等の末尾スラッシュ付き URL が dashboard へフォールバック | `normalizePathname` を導入し全ビュー判定と tutorial 判定へ適用 | FIX |
| H1 | UI/App | P2 | `src/App.tsx` モバイル指数ドロワー keydown | モーダル表示中でも drawer の capture ハンドラが Escape で drawer も閉じ、Tab を奪う（Sidebar 側の C3 契約と不一致） | `[data-modal-dialog]` 存在時は early return | FIX |
| H2 | UI/freshness | P2 | `src/App.tsx` `pageLayoutHeaderProps` | ダッシュボード計算の `syncWarnings` を全ビューへ渡し、無関係ページの更新時刻横に「(一部銘柄の取得に失敗)」が出る | `hasSyncWarning` を dashboard view に限定 | FIX |
| H3 | UI/URL | P2 | `src/App.tsx` URL 同期 | 一時プレビュー指数（`temp-` 等）の id を `?index=` に書き込み、再読込時に未解決 pending が永久に URL 同期を停止 | 永続指数一覧に存在する id のみ URL に書く（`indices` 依存を追加） | FIX |
| H4 | UI/modal | P3 | `src/hooks/useModalFocus.ts` フォーカス復元 | ネストダイアログを外側ダイアログ内から開くと、閉じた後 opener がダイアログ内という理由で拒否されフォーカスが背後へ落ちる | 直近 opener は接続中なら許容し、チェーン用 fallback のみダイアログ外に限定 | FIX |
| H5 | UI/modal | P3 | `src/hooks/useModalFocus.ts` `getBackgroundElements` | body 直下の `.toast-container` を inert / aria-hidden にして通知が読めず閉じられない | toast コンテナを背景対象から除外 | FIX |
| H6 | UI/sim | P3 | `src/hooks/useSimulation.ts` | basket 変更の 250ms デバウンス中に手動更新すると、遅れて `runSimulation(false)` が発火し強制リクエストを中断・ローカル再計算へ格下げ | デバウンスタイマーを ref 管理し、`runSimulation` 開始時にキャンセル | FIX |
| C1 | UI/search | P2 | `src/components/GlobalSearchModal.tsx` | 「主要指数・為替」カテゴリでも銘柄・カスタム指数・任意ティッカーが検索結果に混入 | MACRO 時は macro 結果のみ返す | FIX |
| C2 | UI/admin | P2 | `src/components/AdminDashboard.tsx` | 現在の管理者パスワード欄が「任意入力」で `undefined` を送信するが Worker は必須400。UI/契約不一致 | クライアントで必須検証し、placeholder を必須に、常に文字列送信 | FIX |
| C3 | UI/search | P3 | `src/components/GlobalSearchModal.tsx` | 最近閲覧を選択するたび `subtitle` に「 · 最近閲覧」が蓄積し、指数追加時の theme にも混入 | 表示用サフィックスを保存・raw theme から除去 | FIX |
| C4 | UI/admin | P3 | `src/components/AdminDashboard.tsx` | 「一般: N名」に管理者数が含まれていた（W7 のクライアント側） | `activeGeneralUsersCount` を表示（旧 Worker レスポンスは差分でフォールバック） | FIX |
| C5 | UI/nav | P3 | `src/components/Sidebar.tsx` | モーダル表示中も Sidebar の capture listener が Tab フォーカストラップを実行 | `[data-modal-dialog]` 存在時は early return | FIX |
| C6 | UI/screener | P3 | `src/components/ScreenerPage.tsx` `TableSparkline` | 騰落率 0 / neutral のスパークラインが赤色 | `ChangeTone` を受け取り neutral は muted | FIX |
| C7 | UI/tutorial | P3 | `src/components/Tutorial3DScene.ts` `setReducedMotion` | モーション軽減 ON で内部 pause を書き換え、OFF に戻しても scene が停止し UI と状態が乖離 | pause 状態の所有を親 React に固定（`isReducedMotion` のみで回転停止） | FIX |
| C8 | UI/auth | P3 | `AuthModal.tsx` / `AdminDashboard.tsx` / `PortfolioManagerPage.tsx` | ロック解除後も残り試行回数 0 表示が残る | `onExpire` で `remainingAttempts` を `null` に | FIX |
| X1 | UI/portfolio | P2 | `src/components/PortfolioManagerPage.tsx` `loadLiveQuotes` | 一度取得した live USD/JPY が、後続更新で demo/失敗になった後も「リアルタイム為替市場レート適用」として残る | 有効 live FX が無い更新では `usdJpyRate` をクリアし参考レートへ戻す | FIX |
| X2 | lib/portfolio | P2 | `src/lib/portfolioStorage.ts` `calculatePortfolioSummary` | 未アンカー銘柄の live 引用（`isDemoData: undefined`）が静的ベースラインの `isDemoData: true` にフォールバックし誤って参考値表示 | live がある場合は `live.isDemoData === true` のみを demo とみなす | FIX |
| X3 | hooks/data | P3 | `src/hooks/useIndices.ts` `fetchIndices` | `abortRef` をヘッダ受信直後に null にし、本文読み込み中の unmount/新規リクエストで transport を中断できない | `abortRef` の解放を outer `finally` へ移動 | FIX |
| B0 | test | P3 | `src/components/unit2ModalAsyncAndQuota.test.tsx` | 1秒ロックアウト + 1秒 waitFor が並列実行の負荷で競合し失敗 | 3秒ロックアウト＋waitFor 5秒バジェットで決定的に | FIX |

## 除外（誤検知・既存仕様・製品判断）

| 対象 | 理由 |
|---|---|
| `src/lib/ownership.ts` の localStorage 書き込み失敗握り潰し | 既存仕様・既存テスト（`ownership.test.ts`）が「storage 利用不可時は永続化しない（null）」ことを明示。in-memory fallback は意図された契約を破るため変更しない |
| `src/lib/ownership.ts` の複数タブ同時 read-modify-write | `localStorage` に compare-and-swap がなく、原子的な保証はプラットフォーム上不可能。既存のベストエフォート設計を維持 |
| `scripts` の JSON.parse 例外等 | 開発者向けリポジトリ管理スクリプトのみで、本番経路に影響しない |

## 横断展開

- `requestsFreshCalculation` によるキャッシュバイパスは既存各エンドポイント（snapshot/ticker-prices/overview/fundamentals/screener/calendar/calculate）と揃えて `/api/indices` にも適用。
- FX 判定は `fetchYahooFinance` で使われていた `isSubTenFxSymbol` を `fetchYahooQuote`/`fetchAllTickerQuotes` へ統一。
- `[data-modal-dialog]` モーダル優先制御を App モバイルドロワーと Sidebar の両方へ展開。
- `remainingAttempts` リセットを 3 つのロックアウト UI（AuthModal / AdminDashboard / PortfolioManagerPage）へ展開。
- `Object.prototype` キー由来の表示不具合を `marketFormatter` で own-property 化。
- 日付文字列の順序不整合を `analytics.ts` の beta 計算で `Date.parse` 優先比較に統一。

## 追加・更新したテスト

- 新規: `src/lib/review2WorkerFixes.test.ts`（11）、`src/lib/review2DataFixes.test.ts`（13）、`src/components/review2AppFixes.test.tsx`（3）、`src/components/review2SearchFixes.test.tsx`（3）、`src/components/review2ScreenerTutorialSidebarFixes.test.tsx`（3）、`src/components/review2LockoutExpiryFixes.test.tsx`（3）
- 既存拡充: `src/hooks/useModalFocus.test.tsx`（+2）、`src/hooks/useSimulation.loadingOwnership.test.tsx`（+1）、`src/components/reviewUnit4Fixes.test.tsx`（+1）、`scripts/check-meta-test-gate.test.mjs`（+1）、`src/components/portfolioFxRateDisclosure.test.tsx`（+1）、`src/lib/portfolioStorage.test.ts`（+1）、`src/hooks/useIndices.conditionalRequest.test.tsx`（+1）
- ソースピン→振る舞いテスト転換: `src/lib/comprehensiveCodeReviewResolutionRound5.test.ts`（FX 4桁精度を `fetchYahooQuote` 実呼び出しで検証）

## 最終検証（全修正後）

| チェック | コマンド | 結果 |
|---|---|---|
| テスト | `npm test` | PASS — **352 files / 3047 tests**（連続2回 PASS。orphan 0、meta-test gate 1235 pins / 90 files） |
| 静的解析 | `npm run lint` | PASS — 0 errors / 0 warnings（exit 0） |
| 型検査・ビルド | `npm run build` | PASS — 3 × `tsc --noEmit` + vite build（exit 0） |
| ファーストペイント | `npm run check:first-paint` | PASS — 811,587 B raw / 227,966 B gzip（exit 0） |
| Worker バンドル検証 | `npx wrangler deploy --dry-run --config wrangler.jsonc --outdir .agent/wrangler-dry` | PASS（exit 0） |
| 差分整合 | `git diff --check` | PASS（exit 0） |
| 独立再監査 | 別エージェントによる差分監査 | NO FINDINGS（2巡） |
