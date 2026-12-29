import React, { useRef, useState, useEffect } from "react";
import { KeyRound, Shield, AlertCircle, Eye, EyeOff, User, Lock } from "lucide-react";
import { useAuth } from "../hooks/useAuth";
import { useLockoutCountdown } from "../hooks/useLockoutCountdown";
import { useTurnstileConfig } from "../hooks/useTurnstileConfig";
import { ModalBase } from "./ModalBase";
import { TurnstileWidget, type TurnstileWidgetRef } from "./TurnstileWidget";
import { useTheme } from "../lib/theme";

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
  title?: string;
  description?: string;
}

export function AuthModal({
  isOpen,
  onClose,
  onSuccess,
  title = "ログイン認証",
  description = "独自指数の作成や銘柄編集、ポートフォリオ管理を行うにはログインしてください。",
}: AuthModalProps) {
  const { login, adminLogin, loading } = useAuth();
  const { theme } = useTheme();

  // Mode: "admin" (default to fulfill Turnstile + Secret Code requirement) or "user"
  const [authMode, setAuthMode] = useState<"admin" | "user">("admin");

  // Fields
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [secretCode, setSecretCode] = useState("");
  const [showSecretCode, setShowSecretCode] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");

  // Lockout / Rate limit info
  const [remainingAttempts, setRemainingAttempts] = useState<number | null>(null);

  /**
   * UI-06: the administrator login lockout, kept in a dedicated state.
   *
   * The lockout reported by `/api/auth/turnstile-config` counts *administrator*
   * attempts (password + secret code + Turnstile). It must never disable the
   * general-user form, which keeps its own server-side rate limit and stays
   * usable while the administrator login is locked. This flag is therefore
   * only consumed while the administrator mode is selected.
   */
  const [adminLockout, setAdminLockout] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const authModeRef = useRef(authMode);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    authModeRef.current = authMode;
  }, [authMode]);
  useEffect(() => {
    if (!isOpen) {
      setError(null);
      setPassword("");
      setSecretCode("");
      setTurnstileToken("");
      setShowPassword(false);
      setShowSecretCode(false);
    }
  }, [isOpen]);
  const {
    isLocked,
    remainingSeconds: lockoutRemainingSeconds,
    syncLockout,
  } = useLockoutCountdown({
    onExpire: () => {
      if (authModeRef.current === "admin") {
        setError(null);
      }
      // The countdown ended: the administrator login is available again and
      // the server starts a fresh attempt window.
      setAdminLockout(false);
      setRemainingAttempts(null);
    },
  });

  const passwordInputRef = useRef<HTMLInputElement>(null);
  const turnstileRef = useRef<TurnstileWidgetRef>(null);

  /**
   * UI-06: the lockout applies to the administrator form only. The
   * general-user tab stays usable (the server enforces its own rate limit
   * for it) and never shows the administrator lockout message.
   */
  const adminLocked = authMode === "admin" && (adminLockout || isLocked);

  /**
   * C1: a lockout invalidates the solved Turnstile token. The widget is
   * unmounted while locked and remounts fresh at expiry; clearing the token
   * here prevents the pre-lockout value from being submitted then.
   */
  useEffect(() => {
    if (!adminLocked) return;
    setTurnstileToken("");
    turnstileRef.current?.reset();
  }, [adminLocked]);

  // Fetch Turnstile configuration and admin lockout state when opened
  const { siteKey: turnstileSiteKey, loading: turnstileConfigLoading } = useTurnstileConfig({
    enabled: isOpen,
    onUnavailable: () => {
      setTurnstileToken("");
      setError("ロボット確認の設定を取得できませんでした。時間をおいて再試行してください");
    },
    onLockout: (lockout) => {
      // UI-06: this lockout is the administrator one.
      syncLockout(lockout.locked, lockout.remainingSeconds);
      setAdminLockout(lockout.locked);
      setRemainingAttempts(lockout.remainingAttempts);
    },
  });

  /**
   * Arrow-key navigation between the two mode buttons.
   *
   * UI-13: these are toggle buttons (`role="group"` + `aria-pressed`), not
   * ARIA tabs — the two modes share one form, so there is no tabpanel for a
   * tab to control. Both buttons stay in the tab order; the arrow keys are
   * kept as a convenience.
   */
  const handleModeKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(event.key)) {
      return;
    }
    event.preventDefault();
    const buttons = Array.from(
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("button") || [],
    );
    const currentIndex = buttons.indexOf(event.currentTarget);
    if (currentIndex < 0) return;

    let nextIndex = currentIndex;
    if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = buttons.length - 1;
    else if (event.key === "ArrowRight" || event.key === "ArrowDown")
      nextIndex = (currentIndex + 1) % buttons.length;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp")
      nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;

    buttons[nextIndex]?.focus();
    buttons[nextIndex]?.click();
  };

  const handleClose = () => {
    if (!loading && !isSubmitting) {
      setError(null);
      setPassword("");
      setSecretCode("");
      setTurnstileToken("");
      onClose();
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || loading) return;
    setError(null);

    if (authMode === "admin") {
      // Admin Login flow (Password + Secret Code + Turnstile)
      // UI-06: only the administrator login is subject to this lockout.
      if (adminLocked) {
        setError(`管理者ログインが一時ロックされています。残り約${Math.ceil(lockoutRemainingSeconds / 60)}分後に再試行してください。一般ユーザーでのログインは引き続き利用できます。`);
        return;
      }
      if (!password.trim()) {
        setError("管理者パスワードを入力してください");
        return;
      }
      if (!secretCode.trim()) {
        setError("秘密の暗号を入力してください（ひらがな・カタカナも入力可能です）");
        return;
      }
      if (!turnstileToken.trim()) {
        setError("Turnstile認証（ロボット確認）を完了してください");
        return;
      }

      setIsSubmitting(true);
      try {
        const res = await adminLogin(
          password.trim(),
          secretCode.normalize("NFC").trim(),
          turnstileToken.trim(),
        );
        if (!isMountedRef.current) return;

        if (res.ok) {
          setPassword("");
          setSecretCode("");
          setTurnstileToken("");
          setShowPassword(false);
          setShowSecretCode(false);
          // A successful administrator login means the lockout is over.
          syncLockout(false, 0);
          setAdminLockout(false);
          if (onSuccess) onSuccess();
          onClose();
        } else if (res.cancelled) {
          // The attempt was superseded (a newer attempt or a logout). It did
          // not fail, so no error is shown and the solved Turnstile token is
          // kept.
          return;
        } else {
          if (res.locked) {
            // UI-06: the server locked the administrator login; the
            // general-user login is unaffected. The lockout effect discards
            // the token that was just used.
            syncLockout(true, res.remainingSeconds || 900);
            setAdminLockout(true);
            setRemainingAttempts(0);
          } else if (typeof res.remainingAttempts === "number") {
            setRemainingAttempts(res.remainingAttempts);
          }
          setError(res.error || "管理者認証に失敗しました");
          if (turnstileRef.current) {
            turnstileRef.current.reset();
            setTurnstileToken("");
          }
        }
      } catch (err) {
        if (!isMountedRef.current) return;
        // A rejected login must release the busy state so cancel/retry work.
        setError(err instanceof Error ? err.message : "管理者認証に失敗しました");
      } finally {
        if (isMountedRef.current) {
          setIsSubmitting(false);
        }
      }
    } else {
      // General User Login flow (Password only)
      if (!password.trim()) {
        setError("アクセスパスワードを入力してください");
        return;
      }

      setIsSubmitting(true);
      try {
        const res = await login(password.trim());
        if (!isMountedRef.current) return;
        if (res.ok) {
          setPassword("");
          setShowPassword(false);
          if (onSuccess) onSuccess();
          onClose();
        } else if (!res.cancelled) {
          setError(res.error || "パスワードが正しくありません");
        }
      } catch (err) {
        if (!isMountedRef.current) return;
        setError(err instanceof Error ? err.message : "認証処理中にエラーが発生しました");
      } finally {
        if (isMountedRef.current) {
          setIsSubmitting(false);
        }
      }
    }
  };

  return (
    <ModalBase
      isOpen={isOpen}
      onClose={handleClose}
      title={title}
      icon={authMode === "admin" ? <Shield size={18} style={{ color: "var(--neon-cyan)" }} /> : <KeyRound size={18} style={{ color: "var(--accent-text)" }} />}
      maxWidth={460}
      initialFocusRef={passwordInputRef}
      ariaDescribedBy="auth-modal-description"
    >
      <form id="auth-modal-form" onSubmit={handleSubmit} style={{ padding: "4px 0" }}>
        {/* Mode Selector (toggle buttons: both modes share this form) */}
        <div
          role="group"
          aria-label="認証モード切替"
          style={{
            display: "flex",
            gap: 6,
            padding: 4,
            background: "var(--surface-inset)",
            borderRadius: 10,
            border: "1px solid var(--border-subtle)",
            marginBottom: 16,
          }}
        >
          <button
            type="button"
            id="auth-modal-mode-admin"
            aria-pressed={authMode === "admin"}
            // Switching modes while a request is in flight let the settled
            // result (error text / lockout / Turnstile reset) land on the other
            // mode's form. Every other control is locked during submit; keep
            // the mode fixed until the attempt settles.
            disabled={loading || isSubmitting}
            onKeyDown={handleModeKeyDown}
            onClick={() => {
              if (authMode !== "admin") {
                setTurnstileToken("");
                turnstileRef.current?.reset();
              }
              setAuthMode("admin");
              setError(null);
            }}
            style={{
              flex: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              padding: "8px 12px",
              borderRadius: 8,
              border: "none",
              cursor: loading || isSubmitting ? "not-allowed" : "pointer",
              opacity: loading || isSubmitting ? 0.6 : 1,
              fontSize: 13,
              fontWeight: 600,
              transition: "all 0.15s ease",
              background: authMode === "admin" ? "var(--accent-subtle)" : "transparent",
              color: authMode === "admin" ? "var(--accent-text)" : "var(--text-muted)",
              boxShadow: authMode === "admin" ? "0 1px 3px rgba(0,0,0,0.2)" : "none",
            }}
          >
            <Shield size={14} />
            管理者ログイン
          </button>
          <button
            type="button"
            id="auth-modal-mode-user"
            aria-pressed={authMode === "user"}
            disabled={loading || isSubmitting}
            onKeyDown={handleModeKeyDown}
            onClick={() => {
              if (authMode !== "user") {
                setTurnstileToken("");
                turnstileRef.current?.reset();
              }
              setAuthMode("user");
              setError(null);
            }}
            style={{
              flex: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              padding: "8px 12px",
              borderRadius: 8,
              border: "none",
              cursor: loading || isSubmitting ? "not-allowed" : "pointer",
              opacity: loading || isSubmitting ? 0.6 : 1,
              fontSize: 13,
              fontWeight: 600,
              transition: "all 0.15s ease",
              background: authMode === "user" ? "var(--bg-card)" : "transparent",
              color: authMode === "user" ? "var(--text-primary)" : "var(--text-muted)",
              boxShadow: authMode === "user" ? "0 1px 3px rgba(0,0,0,0.2)" : "none",
            }}
          >
            <User size={14} />
            一般ユーザー
          </button>
        </div>

        <p
          id="auth-modal-description"
          className="muted"
          style={{ fontSize: 13, marginTop: 0, marginBottom: 16, lineHeight: 1.5 }}
        >
          {authMode === "admin"
            ? "マスター管理者としてログインします。パスワード、秘密の暗号、Turnstileロボット認証を入力してください。"
            : description}
        </p>

        {/* Admin lockout warning (the general-user tab is not affected) */}
        {adminLocked && (
          <div
            role="alert"
            aria-live="assertive"
            className="row"
            style={{
              gap: 8,
              padding: "10px 12px",
              background: "rgba(255, 51, 102, 0.2)",
              border: "1px solid var(--neon-red)",
              borderRadius: 8,
              color: "var(--neon-red)",
              fontSize: 12,
              marginBottom: 16,
            }}
          >
            <Lock size={16} style={{ flexShrink: 0 }} />
            <div>
              <strong>管理者ログインのセキュリティロック発動中</strong>
              <div style={{ marginTop: 2 }}>
                管理者ログインの試行回数の上限に達したため一時ロックされています。
                残り約{Math.ceil(lockoutRemainingSeconds / 60)}分（{lockoutRemainingSeconds}秒）後に再試行できます。
                「一般ユーザー」でのログインは引き続き利用できます。
              </div>
            </div>
          </div>
        )}

        {/* Error Alert */}
        {error && !adminLocked && (
          <div
            id="auth-modal-error"
            role="alert"
            aria-live="assertive"
            className="row"
            style={{
              gap: 8,
              padding: "10px 12px",
              background: "rgba(255, 51, 102, 0.15)",
              border: "1px solid var(--neon-red)",
              borderRadius: 8,
              color: "var(--neon-red)",
              fontSize: 12,
              marginBottom: 16,
            }}
          >
            <AlertCircle size={15} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </div>
        )}

        {/* Password input (Common for admin and user) */}
        <div style={{ marginBottom: 16 }}>
          <label
            htmlFor="auth-modal-password-input"
            style={{
              display: "block",
              fontSize: 12,
              fontWeight: 600,
              color: "var(--text-secondary)",
              marginBottom: 6,
            }}
          >
            {authMode === "admin" ? "管理者パスワード" : "アクセスパスワード"} <span style={{ color: "var(--neon-red)" }}>*必須</span>
          </label>
          <div style={{ position: "relative" }}>
            <input
              id="auth-modal-password-input"
              type={showPassword ? "text" : "password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={authMode === "admin" ? "管理者パスワード" : "ユーザー用アクセスパスワード"}
              ref={passwordInputRef}
              autoComplete="current-password"
              disabled={adminLocked || loading || isSubmitting}
              aria-invalid={Boolean(error) && !adminLocked}
              aria-describedby={
                error && !adminLocked ? "auth-modal-error auth-modal-hint" : "auth-modal-hint"
              }
              style={{
                width: "100%",
                padding: "10px 40px 10px 12px",
                background: "var(--bg-input)",
                border: "1px solid var(--border-subtle)",
                borderRadius: 8,
                color: "var(--text-primary)",
                fontSize: 14,
                boxSizing: "border-box",
              }}
            />
            <button
              type="button"
              className="password-visibility-btn"
              onClick={() => setShowPassword(!showPassword)}
              aria-label={showPassword ? "パスワードを隠す" : "パスワードを表示"}
              aria-pressed={showPassword}
              style={{
                position: "absolute",
                right: 10,
                top: "50%",
                transform: "translateY(-50%)",
                background: "transparent",
                border: "none",
                color: "var(--text-secondary)",
                cursor: "pointer",
                fontSize: 11,
                padding: "4px",
                display: "flex",
                alignItems: "center",
              }}
            >
              {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>
          <div id="auth-modal-hint" className="muted tiny" style={{ marginTop: 6 }}>
            {authMode === "admin"
              ? "※ マスター管理者のパスワードを入力してください"
              : "※ 管理者が発行したユーザーパスワード（アクセスパスワード）を入力してください（管理者の方は「管理者ログイン」タブをご利用ください）"}
          </div>
        </div>

        {/* Admin-only fields: Secret Code + Turnstile */}
        {authMode === "admin" && (
          <>
            {/* Secret Code Input (Hiragana, Katakana, Alpha-numeric supported via IME-enabled text input + WebkitTextSecurity) */}
            <div style={{ marginBottom: 16 }}>
              <label
                htmlFor="auth-modal-secret-code-input"
                style={{
                  display: "block",
                  fontSize: 12,
                  fontWeight: 600,
                  color: "var(--text-secondary)",
                  marginBottom: 6,
                }}
              >
                秘密の暗号 (Admin Secret Code) <span style={{ color: "var(--neon-red)" }}>*必須</span>
              </label>
              <div style={{ position: "relative" }}>
                <input
                  id="auth-modal-secret-code-input"
                  type={showSecretCode ? "text" : "password"}
                  inputMode="text"
                  lang="ja"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck="false"
                  value={secretCode}
                  onChange={(e) => setSecretCode(e.target.value)}
                  placeholder="ひらがな・カタカナ・英数字・記号で入力"
                  disabled={adminLocked || loading || isSubmitting}
                  style={{
                    width: "100%",
                    padding: "10px 40px 10px 12px",
                    background: "var(--bg-input)",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: 8,
                    color: "var(--text-primary)",
                    fontSize: 14,
                    boxSizing: "border-box",
                    WebkitTextSecurity: showSecretCode ? "none" : "disc",
                  } as React.CSSProperties}
                />
                <button
                  type="button"
                  className="password-visibility-btn"
                  onClick={() => setShowSecretCode(!showSecretCode)}
                  aria-label={showSecretCode ? "秘密の暗号を隠す" : "秘密の暗号を表示"}
                  aria-pressed={showSecretCode}
                  style={{
                    position: "absolute",
                    right: 10,
                    top: "50%",
                    transform: "translateY(-50%)",
                    background: "transparent",
                    border: "none",
                    color: "var(--text-secondary)",
                    cursor: "pointer",
                    fontSize: 11,
                    padding: "4px",
                    display: "flex",
                    alignItems: "center",
                  }}
                >
                  {showSecretCode ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              <div className="muted tiny" style={{ marginTop: 6, lineHeight: 1.4 }}>
                ※ ひらがな・カタカナ・漢字・英数記号も自由に入力できます（全角・半角完全対応）。
                {remainingAttempts !== null && (
                  <span style={{ marginLeft: 6, color: remainingAttempts <= 2 ? "var(--neon-red)" : "inherit" }}>
                    (残り試行可能回数: {remainingAttempts}回)
                  </span>
                )}
              </div>
            </div>

            {/* Cloudflare Turnstile Verification Widget */}
            {!adminLocked && turnstileConfigLoading && (
              <div className="muted tiny" style={{ marginBottom: 16 }}>
                ロボット確認を読み込み中...
              </div>
            )}
            {!adminLocked && !turnstileConfigLoading && !turnstileSiteKey && (
              <div role="alert" style={{ marginBottom: 16, color: "var(--neon-red)", fontSize: 12 }}>
                ロボット確認を利用できません。時間をおいてダイアログを開き直してください。
              </div>
            )}
            {!adminLocked && turnstileSiteKey && (
              <div style={{ marginBottom: 16 }}>
                <span
                  id="auth-modal-turnstile-label"
                  style={{
                    display: "block",
                    fontSize: 12,
                    fontWeight: 600,
                    color: "var(--text-secondary)",
                    marginBottom: 4,
                  }}
                >
                  ロボット検証 (Turnstile) <span style={{ color: "var(--neon-red)" }}>*必須</span>
                </span>
                <TurnstileWidget
                  ref={turnstileRef}
                  siteKey={turnstileSiteKey}
                  theme={theme}
                  onVerify={(token) => {
                    setTurnstileToken(token);
                    setError(null);
                  }}
                  onError={(err) => {
                    setError(err || "セキュリティ認証エラーが発生しました");
                  }}
                  onExpire={() => {
                    setTurnstileToken("");
                  }}
                />
              </div>
            )}
          </>
        )}

        <div className="row" style={{ gap: 10, justifyContent: "flex-end", paddingTop: 8 }}>
          <button
            type="button"
            onClick={handleClose}
            className="btn btn-sm btn-outline"
            disabled={loading || isSubmitting}
          >
            キャンセル
          </button>
          <button
            type="submit"
            className="btn btn-sm btn-default"
            disabled={
              loading ||
              isSubmitting ||
              adminLocked ||
              !password.trim() ||
              (authMode === "admin" &&
                (!turnstileSiteKey || !secretCode.trim() || !turnstileToken.trim()))
            }
            style={{
              minWidth: 110,
              background: authMode === "admin" ? "var(--accent-color, #00e5ff)" : undefined,
              color: authMode === "admin" ? "var(--text-on-accent, #0a0e17)" : undefined,
              fontWeight: 600,
            }}
          >
            {loading || isSubmitting
              ? "認証中..."
              : authMode === "admin"
              ? "管理者ログイン"
              : "ロック解除"}
          </button>
        </div>
      </form>
    </ModalBase>
  );
}
