# 包括コードレビュー 2026-12-28 — 修正課題台帳

ベースライン: lint 0違反 / test 345 files・2988 tests PASS / build PASS / check:first-paint PASS / wrangler dry-run PASS。
範囲: 追跡508ファイル中、本番コード（worker 5 / src 非テスト約105 / scripts / public / config）を全文精査。テスト346ファイルは runner 対象として確認。
前回台帳（2026-11-19, 約70件FIXED）との突合済み。本台帳は残件のみ。

## 台帳（検証済みのみ。誤検知は除外理由を付記）

| ID | Area | Sev | ファイル:行 | 課題（根本原因） | 修正方針 | 状態 |
|---|---|---|---|---|---|---|
| W-F1 | worker/auth | P2 | worker/internal-impl.ts:7173-7182 | マスター PW ローテーションで currentPassword 任意（未指定で step-up スキップ）。sibling の secret-code は必須で一貫性なし | 未指定/空なら 400、必須化（verify は既存ロジック温存） | DONE |
| W-F2 | worker/CORS境界 | P2 | worker/internal-impl.ts:6005 parseJsonBody | Content-Type を見ずに JSON パース。sync-prices は未認証 POST のため simple-request でクロスサイト駆動可能（レスポンス不可読でも状態変更発生） | parseJsonBody が application/json（charset 等許容）を要求し不一致は 415。既存テストは全て json 送信のため影響なしを確認してから実施 | DONE |
| W-F3 | worker/admin | P2 | worker/internal-impl.ts:7015-7024 | PUT passwords の isActive が真値フォールスルー（{} 等で有効化） | enum（boolean/0/1/"0"/"1"/"true"/"false"）以外は 400 | DONE |
| W-F4 | worker/admin | P2 | worker/internal-impl.ts:6958-6971 | role 省略時の既存 role ルックアップ失敗を握り潰し、admin 衝突検査を素通り | ルックアップ失敗は 503 fail-closed（promotion 分岐と同水準） | DONE |
| W-F5 | worker/quota | P3 | worker/internal-impl.ts:9491, 1578-1582 | sync_quota の day が UTC。JST 09:00 リセットで1トレーディング日が2分割（事実上2倍予算） | jstDateString（marketCache共有）で day を導出（insert/purge 両方）。purge は文字列比較のため旧UTC行も安全に消える | DONE |
| W-F6 | worker/cache | P3 | worker/internal-impl.ts:2648-2651, 9821-9826 | generateETag の64bit截断を calc キャッシュキーにも流用。衝突で他バスケットの応答を返す | キャッシュ指紋はフルSHA-256、ETagヘッダは截断維持 | DONE |
| W-F7 | worker/ratelimit | P3 | worker/internal-impl.ts:6245-6311 | checkRateLimit が D1 エラー時 fail-open。mutation 系（indices POST/DELETE, indices/stock）も failClosed なし | mutation 系4箇所に failClosed=true。sync は quota が fail-closed のため対象外。公開GETは現行維持。**独立監査指摘対応**: fail-closed リミッタは bootstrap（ensurePasswordTable）後に実行（fresh DB での恒常 429 ロックアウト回避） | DONE |
| W-F8 | worker/cron | P3 | worker/internal-impl.ts:10016-10024 | scheduled purge の失敗を握り潰し、成功扱い（waitUntil） | catch 後 rethrow しプラットフォームの失敗可視化に委ねる（daily のため次回再試行で回復） | DONE |
| W-F9 | worker/sync | P3 | worker/internal-impl.ts:~9695-9755 | legacy フォールバック書込みが非アトミック（DELETE→INSERT 連番）。途中失敗で stock_prices 欠落 | per-ticker を DB.batch 化。**独立監査指摘対応**: supported 部分集合の再試行ガードを撤去し batch 再試行を優先、batch 不在環境のみ逐次 fallback | DONE |
| L-F1 | lib/data | P2 | src/lib/marketDataService.ts:1715 sanitizeQuote | price の >0 検査なし（0/負数が通過） | `!(record.price > 0)` で null 化（fundamentals/screener と同水準） | DONE |
| L-F2 | lib/data | P2 | src/lib/apiContract.ts:348 readJsonBody / marketDataService fetchScreenerStocks | レスポンス本文・行数に上限なし。巨大応答を text+parsed+sanitized で保持 | fetchScreenerStocks で行数上限（例 10000）で切断。readJsonBody は既存契約（null返し）を壊さず reader で上限超過を打ち切るのは影響範囲が広いため screener 側に限定 | DONE |
| L-F3 | lib/data | P3 | src/lib/marketDataService.ts:1549, ~2285, cacheStockFundamentals / useCalculation.ts:116 | 正規化が trim().toUpperCase() の再実装で全角ティッカー（７２０３）を素通りさせ偽データフォールバック/二重キー化 | normalizeTicker（yahooSymbol）へ統一 | DONE |
| L-F4 | lib/data | P3 | src/lib/marketDataService.ts:2151 readNumber | price/volume 等の負数を素通し（防御の穴。呼び出し側で事前フィルタ済みのため潜在） | price は >0、volume は >=0 を要求（フォールバックへ）。他指標は現行維持（負の成長率等は正当） | DONE |
| L-F5 | lib/data | P3 | src/lib/tradingView.ts:132-160 | getTradingViewWebUrl の colon/US 分岐が slug 未エンコード（`/` `?` `#` 混入） | 全分岐で encodeURIComponent（既存 slug は英数のみのため無害） | DONE |
| L-F6 | lib/data | P3 | src/lib/portfolioStorage.ts:384, 552 | save が無検証で書込み。NaN は null 化され次回読込で黙って消える（成功扱い） | save 時に sanitize し、欠落・**id 修復**のいずれかがあれば false + lastSaveFailed（独立監査指摘対応） | DONE |
| L-F7 | lib/data | P3 | src/hooks/useSimulation.ts:953-963 | デモ系列の日付生成が局所時刻から固定24h引き。DST 落下日に JST 日付が重複 | JST YMD を日数算術で遡り（UTC 日付として扱う）重複を解消 | DONE |
| U-F1 | UI/auth | P2 | src/components/PortfolioManagerPage.tsx:375-440 | インラインログインに try/catch/finally なし。login/adminLogin の reject で isSubmittingAuth が永久 true（再試行不能・未処理拒否） | try/catch/finally 化。catch は authError 表示、finally は mounted 時のみ解除 | DONE |
| U-F2 | UI/modal | P2 | src/components/ConfirmModal.tsx:68-71 | onConfirm の reject が未処理。loading=false 時の二重クリックで二重実行 | 内部 busy 状態を追加（実行中は両ボタン無効化）、catch して握り潰さない表示。**独立監査指摘対応**: isOpen 遷移で confirmError をリセット（別対象への再表示時の残留防止） | DONE |
| U-F3 | UI/freshness | P2 | src/contexts/FreshnessContext.tsx:137-185 | useRegisterFreshness の cleanup が依存変更の度に旧値を再登録し stale を復活。unmount でも未登録解除。globalLatest が単調増加で未来時刻に恒常汚染 | 登録は変更時、解除は unmount 専用に分離し unregisterFreshness 追加。globalLatest は map から再計算 | DONE |
| U-F4 | UI/admin | P2 | src/components/AdminDashboard.tsx:1433,2944,2996,3053 | 秘密の暗号が type="text" + -webkit-text-security のみ。Firefox では平文露出 | type={show ? "text" : "password"} 化（既存 PW フィールドと同方式） | DONE |
| U-F5 | UI/admin | P2 | src/components/AdminDashboard.tsx:490 | 壊れた応答本文を console に丸ごと出力 | ステータスのみログ（本文は出力しない） | DONE |
| U-F6 | UI/chart | P2 | src/components/TradingViewChartModal.tsx:552 | symbol.proName/title を JSON.stringify のまま script text へ（`</script>` 未エスケープ、exported API の潜在 XSS） | stringify 後に `<` を `\u003c` エスケープ（StockTechnicalChart 側も横断適用） | DONE |
| U-F7 | UI/display | P2 | StockDetailPage:513, ScreenerPage:1245, MarketOverviewPage:635, ThemeBreakdown/Heatmap, PerformanceChart:394 | price 等の表示が Number.isFinite ガードなし（NaN 表示）。PerformanceChart の syncProgress は clamp なし | 既存ガード様式で `---` フォールバック、syncProgress は 0..100 に clamp | DONE |
| U-F8 | UI/admin | P3 | src/components/AdminDashboard.tsx:863-886 | handleCopy が await 後に mounted チェックなしで setState | await 後のガード追加 | DONE |
| U-F9 | UI/admin | P3 | src/components/AdminDashboard.tsx:640-660 handleAdminLogin | 成功時に PW/秘密/Turnstile トークンを state に残留 | res.ok 時にクリア（変更フォームと同水準） | DONE |
| U-F10 | UI/chart | P3 | src/components/TradingViewChartModal.tsx:136 | useRef(getSavedDimensions()) が毎レンダで storage 読取+parse | 遅延初期化パターンへ | DONE |
| U-F11 | UI/chart | P3 | src/components/PerformanceChart.tsx:287-288, 640-651 | Math.min/max スプレッド（大Nでスタック超過）/ ReferenceLine の baseValue が NaN 未ガード | 単一パス min/max、safeBase 流用 | DONE |
| U-F12 | UI/3D | P3 | src/components/Tutorial3DCanvas.tsx:201-205 | setPointerCapture が無ガード（InactivePointer でドラッグ固着） | try/catch で囲み、失敗時は isDragging を戻す | DONE |
| U-F13 | UI/state | P3 | src/components/PortfolioManagerPage.tsx:350-356 | isAuthTransitionRef の解除が [positions,watchlist] 依存。同一参照時は初回編集の保存を取りこぼす | 解除を同一コミット完了後の macrotask（setTimeout 0）で行う（microtask では読込コミット前に解除されうるため採用しない。独立監査指摘対応） | DONE |
| U-F14 | UI/async | P3 | ConstituentsTable:141, IndexSelector:~330, StockAnalysisPage:457 | await 後の setState/toast が mounted ガードなし | 既存の mountedRef 様式でガード | DONE |
| U-F15 | UI/modal | P3 | src/App.tsx:369-392 SearchModalLoadingShell | chunk ロード中に Escape/スクロールロックなし（実モーダルと非対称） | Escape→onClose を追加（ロックは一時的画面のため見送り理由を残す） | DONE |
| U-F16 | UI/misc | P3 | Footer.tsx:82 / IndexBuilderContent.tsx:636 / ModalBase.tsx:125 | フッター年が閲覧者ローカル年 / execCommand の戻り値無視 / ModalBase exit は AnimatePresence なしで死にコード | 年は JST / execCommand は戻り値確認 / exit は削除（挙動不変） | DONE |
| U-F17 | UI/admin | P3 | src/components/AdminDashboard.tsx:873 | execCommand("copy") の戻り値無視（false でも成功表示） | 戻り値 false なら例外扱い | DONE |

## 除外したもの（誤検知・仕様・製品判断）
- W: "unknown" IP 共有バケット — 本番 CF は常時 CF-Connecting-IP を付与し、public hostname では fallback ヘッダを意図的に無視する C-1 設計済み。fail-closed 変更はローカル開発/テストの正規経路を壊すため除外（記録のみ）。
- W: /api/calculate のメモリ制限のみ — D1 書込みクォータ保護の意図されたトレードオフ。ログイン不要の公開計算は製品仕様。今回は failClosed 化のみ（F7）。
- W: Yahoo 日付の UTC 解釈 — 実ペイロード未確認のため推測で変更しない。
- L: 7203 vs 7203.T の別キー — toYahooSymbol が意図的に保持する仕様。計算は統合済み。除外。
- L: formatDynamicRelativeTime のヒューリック — 仕様として文書化済み、低影響。除外。
- L: useAuth.logout の fire-and-forget — 意図されたトレードオフ。除外。
- L: vite host:true / workers_dev:true — 開発/プレビュー設定。除外。
- U: ModalBase exit は削除のみ（AnimatePresence ラップはリスク大のため見送り）。
- scripts: JSON.parse の生例外 / symlink 巡回 / shell fallback — repo 管理下の開発ツールのみ。除外。

## 横断展開
- script textContent 埋込み: TradingViewChartModal + StockTechnicalChart の2箇所（U-F6 で両方）。
- execCommand: AdminDashboard + IndexBuilderContent の2箇所（U-F16/U-F17）。
- trim().toUpperCase() 再実装: marketDataService 3箇所 + useCalculation 1箇所（L-F3）。
- WebkitTextSecurity: AdminDashboard 4箇所（U-F4、新規追加1箇所含む要確認）。
- await 後ガードなし: U-F8/U-F14 + PortfolioManager（U-F1 で finally ガード）。
