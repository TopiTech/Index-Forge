import { useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, AlertCircle } from "lucide-react";
import { ModalBase } from "./ModalBase";

interface ConfirmModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: string;
  description: string;
  confirmText?: string;
  cancelText?: string;
  variant?: "danger" | "primary" | "warning";
  loading?: boolean;
}

export function ConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  title,
  description,
  confirmText = "実行する",
  cancelText = "キャンセル",
  variant = "danger",
  loading = false,
}: ConfirmModalProps) {
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const [busy, setBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const descriptionId = `confirm-description-${useId().replace(/:/g, "")}`;
  const isBusy = busy || loading;
  const handleClose = () => {
    if (!isBusy) onClose();
  };
  // A failed attempt's error must not greet the next confirmation: the
  // instance stays mounted while parents swap targets behind `isOpen`.
  useEffect(() => {
    if (isOpen) setConfirmError(null);
  }, [isOpen]);
  const handleConfirm = async () => {
    if (isBusy) return;
    setBusy(true);
    setConfirmError(null);
    try {
      await onConfirm();
    } catch (err) {
      // Never let a rejected confirmation become an unhandled rejection with
      // the dialog silently stuck: keep the dialog open and say why.
      if (isMountedRef.current) {
        setConfirmError(
          err instanceof Error ? err.message : "処理に失敗しました。もう一度お試しください。",
        );
      }
    } finally {
      if (isMountedRef.current) {
        setBusy(false);
      }
    }
  };

  const isDanger = variant === "danger";

  return (
    <ModalBase
      isOpen={isOpen}
      onClose={handleClose}
      role="alertdialog"
      ariaDescribedBy={descriptionId}
      maxWidth={420}
      variant={isDanger ? "danger" : "default"}
      initialFocusRef={isDanger ? cancelBtnRef : confirmBtnRef}
      icon={
        isDanger ? (
          <AlertTriangle size={18} style={{ color: "var(--neon-red)" }} />
        ) : (
          <AlertCircle size={18} style={{ color: "var(--accent-text)" }} />
        )
      }
      title={title}
      footer={
        <div className="row" style={{ justifyContent: "flex-end", gap: 10 }}>
          <button
            ref={cancelBtnRef}
            type="button"
            className="btn btn-sm btn-outline"
            onClick={handleClose}
            disabled={isBusy}
          >
            {cancelText}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            className={`btn btn-sm ${isDanger ? "btn-danger" : "btn-default"}`}
            onClick={handleConfirm}
            disabled={isBusy}
            style={{
              background: isDanger ? "var(--neon-red)" : undefined,
              color: isDanger ? "#ffffff" : undefined,
              border: "none",
            }}
          >
            {isBusy ? "処理中..." : confirmText}
          </button>
        </div>
      }
    >
      {confirmError && (
        <p role="alert" className="tiny" style={{ color: "var(--color-negative, #f43f5e)", marginBottom: 8 }}>
          {confirmError}
        </p>
      )}
      <p
        id={descriptionId}
        style={{
          fontSize: 13,
          margin: 0,
          lineHeight: 1.6,
          color: "var(--text-primary)",
          whiteSpace: "pre-line",
        }}
      >
        {description}
      </p>
    </ModalBase>
  );
}
