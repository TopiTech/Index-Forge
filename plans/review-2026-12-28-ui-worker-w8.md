# 包括コードレビュー 2026-12-28 — w8: UI（非同期状態・アンマウント後更新・楽観更新・エラー境界・再レンダリング）

担当範囲: `src/components` / `src/hooks` / `src/contexts` / `src/App.tsx` / `src/main.tsx` と UI テスト。
ベースライン（修正前、実測）: `npm run lint` PASS / `tsc`（app・test）PASS / `npm test` 352 files・3047 tests 中 1 failed
（`unit2ModalAsyncAndQuota.test.tsx` の 3 秒ロックアウト試験が並列負荷でタイムアウト）/ `npm run build` PASS。

## 課題・修正

| ID | Sev | 場所 | 根本原因 / 症状 | 修正 |
|---|---|---|---|---|
| W8-1 | P2 | `src/App.tsx`（PageLayout/tutorial/admin）、`src/components/ErrorFallback.tsx` | エラー境界が `main.tsx` のルート 1 つのみ。lazy ページ（`Suspense` のみ）が描画例外やチャンク読込失敗を投げると、ヘッダー・サイドバー・ナビごと全画面エラーに置換され復帰不能（`lazy` の reject はキャッシュされ再試行も再スロー） | `ViewErrorBoundary`（`resetKey` でビュー切替時に自動復帰、`再試行`/`ページを更新` 付き `ViewErrorFallback`）を追加し、`PageLayout` の `<main>` と tutorial/admin ルートを包囲 |
| W8-2 | P2 | `src/components/AuthModal.tsx` | 送信中（`isSubmitting`）にモード切替ボタンだけが有効なまま。管理者ログインの結果（エラー文・ロックアウト・Turnstile リセット）が一般ユーザーフォームへ、逆も同様に適用される（モードを跨いだ stale async 結果） | 入力欄・キャンセルと同じく送信中はモード切替ボタンを `disabled` にし、結果が必ず送信元モードへ適用されるようにした |
| W8-3 | P3 | `src/components/AdminDashboard.tsx` | 発行済みアカウントの `created_at` を `toLocaleDateString("ja-JP")`（timeZone 未指定）で表示。JST 深夜作成のアカウントが日本より西のタイムゾーンで前日表示になる（他画面は JST 明記） | `formatAdminCreatedDate`（`Asia/Tokyo` 固定・不正値は `--`・上限検査）へ集約 |
| W8-4 | P3 | `src/components/IndexBuilderContent.tsx`、`src/components/PortfolioManagerPage.tsx` | JSON/CSV 取込が `file.size` を検査せず `FileReader.readAsText` を実行。巨大ファイル選択でメインスレッドが全文を文字列化して固まる/メモリ枯渇 | 読込前に 5MB 上限で拒否し、進行中の旧 `FileReader` を中断。拒否時は入力欄をクリア |
| W8-5 | P3（テスト） | `src/components/unit2ModalAsyncAndQuota.test.tsx` | ①ロックアウト試験が実時間 3 秒に依存し、並列実行のストールで初回ティックが残 0 秒を観測してバナーが描画されず失敗（ベースライン再現）。②ターンスタイル試験がフォールバック siteKey のウィジェットのコールバックを呼び、設定 fetch 完了後の再描画で `isMounted=false` となりトークンが落ちる競合 | ①`Date.now` を固定し `visibilitychange` で同期的に期限切れさせる決定論的手法へ変更。②設定済み siteKey（`test-site-key`）のウィジェット描画を待ってからコールバックを呼ぶ |

## 除外（誤検知・仕様）

- `ErrorFallback` の `error.message` 表示: クライアント側の描画エラー文言のみでスタックやサーバ情報は含まれない。サポート性のため維持。
- `useAuth.logout` の fire-and-forget / `useIndices` の保存系 fetch に AbortController を足さない判断: 既存の所有権契約（タブ閉鎖後も完了させる書き込み）を維持。
- `ConfirmModal` / `AddStockModal` / `EditPasswordModal` の await 後 setState: `mountedRef` で保護済み、React 19 でアンマウント後の setState は no-op のため追加変更なし。
- イベントリスナー（add/remove 対応済み）、`setTimeout`/`setInterval`（cleanup 済み）、`useEffect` 依存配列（`react-hooks/exhaustive-deps` 警告 0）は確認の結果対応不要。

## 追加・更新したテスト

- 新規: `src/components/viewErrorBoundary.test.tsx`（7）— `ViewErrorBoundary` の基本・再試行復帰・resetKey 復帰・同一鍵での再スロー、`App` 統合（描画失敗ページでもシェル維持→別ビュー遷移で復帰）
- 新規: `src/components/adminDashboardCreatedDate.test.tsx`（4）— JST 日付境界・不正値プレースホルダ・一覧表示
- 追加: `src/components/unit2ModalAsyncAndQuota.test.tsx`（+1: 送信中のモード切替ロック、既存 2 件を決定論化）
- 追加: `src/components/portfolioCsvImportToast.test.tsx`（+2: 5MB 超拒否＋進行中リード中断 / 境界値許可）
- 追加: `src/components/task04UiDraftInput.test.tsx`（+2: 5MB 超は FileReader を生成しない / 境界値は読込む）

## 最終検証

- `npm run lint`: PASS（0 error / 0 warning）
- `npm run build`: PASS（tsc app/worker/test + vite build）
- `npm test`: PASS — 354 files / 3063 tests（orphan 0、meta-test gate PASS）
