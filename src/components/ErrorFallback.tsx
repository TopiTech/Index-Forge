import { Component, type ErrorInfo, type ReactNode } from "react";
import { motion } from "framer-motion";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { Card } from "./ui";

interface ErrorFallbackProps {
  error: string;
  onRetry?: () => void;
}

export function ErrorFallback({ error, onRetry }: ErrorFallbackProps) {
  return (
    <div
      className="app"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        height: "100vh",
        padding: 24,
      }}
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.4 }}
        style={{ width: "100%", maxWidth: 480 }}
      >
        <Card
          className="section"
          role="alert"
          style={{ textAlign: "center", borderColor: "var(--neon-red)" }}
        >
          <div
            style={{
              width: 56,
              height: 56,
              borderRadius: "50%",
              background: "rgba(255, 0, 68, 0.1)",
              border: "1px solid var(--neon-red)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              margin: "0 auto 20px",
              color: "var(--neon-red)",
            }}
          >
            <AlertTriangle size={28} />
          </div>
          <h2 style={{ color: "var(--neon-red)", marginBottom: 12 }}>システムエラー</h2>
          <p className="muted" style={{ marginBottom: 24, lineHeight: 1.6 }}>
            {error}
          </p>
          <div className="row" style={{ justifyContent: "center", gap: 12 }}>
            {onRetry && (
              <button type="button" className="btn btn-default" onClick={onRetry}>
                <RefreshCw size={14} style={{ marginRight: 6 }} />
                再試行
              </button>
            )}
            <button type="button" className="btn btn-outline" onClick={() => window.location.reload()}>
              ページを更新
            </button>
          </div>
        </Card>
      </motion.div>
    </div>
  );
}

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public state: ErrorBoundaryState = {
    hasError: false,
    error: null,
  };

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error("Uncaught error in component tree:", error, errorInfo);
  }

  private handleReset = () => {
    this.setState({ hasError: false, error: null });
  };

  public render() {
    if (this.state.hasError) {
      return (
        <ErrorFallback
          error={this.state.error?.message || "予期しないエラーが発生しました"}
          onRetry={this.handleReset}
        />
      );
    }

    return this.props.children;
  }
}

/**
 * Page-level fallback shown inside the application shell when one view throws.
 *
 * The root `ErrorBoundary` in `main.tsx` replaces the whole app (no header,
 * sidebar or navigation) and offers no way back to another page, so a render
 * error in a single lazy view — or a chunk that is no longer served after a
 * deploy — used to strand the user on the full-screen error page. The view
 * fallback keeps the shell usable: the user can retry the view or reload the
 * page, and navigating to another view clears the boundary through `resetKey`.
 */
export function ViewErrorFallback({
  error,
  onRetry,
}: {
  error: string;
  onRetry: () => void;
}) {
  return (
    <Card className="section" role="alert" style={{ maxWidth: 560, margin: "24px auto" }}>
      <div
        className="row"
        style={{ gap: 10, alignItems: "center", marginBottom: 12, color: "var(--neon-red)" }}
      >
        <AlertTriangle size={20} aria-hidden="true" />
        <h2 style={{ margin: 0, fontSize: "1.05rem" }}>ページの表示中にエラーが発生しました</h2>
      </div>
      <p className="muted" style={{ marginBottom: 18, lineHeight: 1.6 }}>
        {error}
      </p>
      <div className="row" style={{ gap: 10 }}>
        <button type="button" className="btn btn-sm btn-default" onClick={onRetry}>
          <RefreshCw size={14} style={{ marginRight: 6 }} aria-hidden="true" />
          再試行
        </button>
        <button
          type="button"
          className="btn btn-sm btn-outline"
          onClick={() => window.location.reload()}
        >
          ページを更新
        </button>
      </div>
    </Card>
  );
}

interface ViewErrorBoundaryProps {
  children: ReactNode;
  /**
   * Identity of the view currently rendered. Changing it clears a caught error
   * so navigating away from a broken page (or to a different stock) recovers
   * without a manual retry.
   */
  resetKey?: string | number;
}

export class ViewErrorBoundary extends Component<ViewErrorBoundaryProps, ErrorBoundaryState> {
  public state: ErrorBoundaryState = {
    hasError: false,
    error: null,
  };

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error("Uncaught error in view:", error, errorInfo);
  }

  public componentDidUpdate(prevProps: ViewErrorBoundaryProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null });
    }
  }

  private handleRetry = () => {
    this.setState({ hasError: false, error: null });
  };

  public render() {
    if (this.state.hasError) {
      return (
        <ViewErrorFallback
          error={this.state.error?.message || "予期しないエラーが発生しました"}
          onRetry={this.handleRetry}
        />
      );
    }

    return this.props.children;
  }
}
