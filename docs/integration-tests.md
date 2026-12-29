# 統合・契約・E2E 回帰テスト（worker/integration）

実 HTTP ハンドラ（`worker.fetch`）と実 SQL（`schema.sql` を適用した in-memory SQLite を
D1 アダプタ経由で渡す）で API 境界を検証する回帰スイートです。ネットワーク・Wrangler・
D1 アカウントは不要で、`npm test` の既存ランナー（vitest）にそのまま含まれます。

## 実行コマンド

```sh
# 統合スイートだけを実行（約 3 秒）
npm run test:integration
# 同等: npx vitest run worker/integration
# 単一ファイル: npx vitest run worker/integration/indicesLifecycle.test.ts

# 全体ゲート（テスト被覆チェック + メタテストゲート + 全 vitest）
npm test

# 静的解析・型・ビルド
npm run lint
npx tsc -p tsconfig.test.json --noEmit
npm run build
```

## 構成

| ファイル | 役割 |
|---|---|
| `src/test-helpers/sqliteD1.ts` | テスト用 D1 アダプタ（`prepare/bind/all/run/first/batch`、batch は BEGIN/COMMIT/ROLLBACK で実トランザクション）、`schema.sql` 適用、ユーザー/指数/シリーズのシード、リクエスト生成、管理セッション発行 |
| `worker/integration/apiEnvelopeContract.test.ts` | エラー封筒の完全一致（キー集合と型）、404/405+Allow、400/401/403/404/413/415/500、不正 JSON・非オブジェクト JSON・Content-Type、1MB 境界（Content-Length とストリーム）、セキュリティ/CORS ヘッダ、422 を返さない規則、500 の内部情報非漏洩 |
| `worker/integration/indicesLifecycle.test.ts` | 指数 CRUD の永続化、二重送信のべき等性、初回作成の並行レース（200/200 or 200/409）、最終枠を巡る並行追加（200 + 400/409、上限ちょうど）、batch 途中失敗のロールバック、重量・件数・sortOrder 境界、unicode/HTML 文字列の往復、所有者トークン 90 日境界（ちょうど有効・+1 秒で 403）、ETag/304 |
| `worker/integration/authLockoutAndSessions.test.ts` | admin-login の 400/401/429 封筒、5 回ロックアウトと 15 分境界（直前 429・ちょうどで再開）、並行失敗カウントの原子性、管理セッション発行（ハッシュのみ保存）・403・8 時間 TTL 境界・logout 冪等・ロール変更/無効化での即時失効、/api/auth/verify の非オラクル応答、D1 障害時 503、レート制限 60/61 境界 |
| `worker/integration/calculateRoundingAndCache.test.ts` | 加重指数の計算と 2 桁丸め、ウェイト再正規化（合計≠100・循環小数）、baseValue 境界（0.01 / 1,000,000 / 範囲外 400）、legacy `stock_prices` フォールバック、不正・非正値の除外、月/年跨ぎの日付文字列保持、テーマ必須・重複・500 件境界・全角ティッカー正規化、計算キャッシュ（HIT / no-cache バイパス / キー分離 / 保存時の無効化 / 空系列は非キャッシュ）、1MB 境界 |
| `worker/integration/syncQuotaTimezone.test.ts` | 日次同期クォータの JST 日付キー（15:00 UTC = 00:00 JST の境界で日が替わる）、予算ちょうど採用・次は 429 で未課金、重複除去とキャッシュヒットは未課金、force 同期の 401/課金、並行予約が予算を超えないこと、ペイロード検証と失敗時バックオフ |
| `worker/integration/adminAccountsCrud.test.ts` | アカウント作成 201 の応答形（平文パスワード非返却）、入力境界 400、管理者パスワード衝突 400、PUT の 400/404/403、is_active エイリアス、ロール変更でのセッション失効、削除時のセッション・所有者トークン・creator_id の一括クリア（トランザクション）、一覧の非機密性 |

## 前提・注意

- Node >= 22.13（`node:sqlite` をフラグなしで使用。既存の `src/lib/schemaContract.test.ts` と同じ前提）。
- テスト実行時は `isTestRuntime()` が真になるため、管理者パスワードのみのフォールバックは
  `setAllowPasswordAdminFallbackForTests(false)` で無効化した状態も検証しています。
- 時刻依存の境界は `vi.useFakeTimers({ toFake: ["Date"] })` + `vi.setSystemTime()` で固定し、
  実タイマー（fetch の AbortSignal 等）はそのまま動かしています。
- グローバル状態（`clearAuthCache` / `clearMemoryCache` / `clearMemoryRateLimits` /
  `resetPasswordTableEnsured` / `resetSyncFailureState`）は各テストの `beforeEach` で初期化します。
- 本番コードは変更していません。ソース側の不具合を見つけた場合は、失敗テストと再現手順を
  追加して報告する方針です。
