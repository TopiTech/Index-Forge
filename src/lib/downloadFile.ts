/**
 * Safely triggers a browser download for a Blob by creating an object URL
 * and revoking it asynchronously after a delay to prevent race conditions.
 */
export function downloadBlob(blob: Blob, filename: string): void {
  if (
    typeof document === "undefined" ||
    !document.body ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  try {
    document.body.appendChild(a);
    a.click();
  } finally {
    // Always detach the anchor and release the object URL, even when click()
    // or DOM cleanup throws: a leaked blob URL keeps the Blob alive for the
    // document lifetime.
    try {
      if (document.body && a.parentNode === document.body) {
        document.body.removeChild(a);
      }
    } finally {
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 1000);
    }
  }
}
