/**
 * Builds a safe download file name from arbitrary user-supplied text.
 *
 * Control characters and reserved filesystem characters are replaced with "_",
 * the result is trimmed, clamped to a conservative length, and a fallback is
 * used when nothing usable remains. Download file names flow into DOM
 * attributes and OS-level paths, so unbounded or control-character input from
 * an index name must never reach them verbatim.
 */
export function toSafeDownloadFileName(raw: unknown, fallback = "download"): string {
  // The boundary receives index names, calendar titles and event ids from
  // several screens: the type states that anything can arrive. `null` and
  // `undefined` mean "no name" (the fallback), while other scalars are
  // stringified so a numeric title still produces a usable file name instead
  // of silently becoming the fallback.
  let text: string;
  try {
    text = typeof raw === "string" ? raw : raw == null ? "" : String(raw);
  } catch {
    // Objects without a usable primitive conversion (e.g. Object.create(null)
    // or a throwing toString) name nothing.
    return fallback;
  }
  const characters = Array.from(text, (character) => {
    const code = character.codePointAt(0) ?? 0;
    // C0/C1 control characters and DEL are unusable in file names.
    if (code <= 31 || (code >= 127 && code <= 159)) return "_";
    // BOM and bidi/format controls are invisible and can make a file name
    // display differently from its real bytes (e.g. a spoofed extension).
    if (
      code === 0xfeff ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return "_";
    }
    return character;
  });

  const cleaned = characters
    .join("")
    .replace(/[/\\?%*:|"<>]/g, "_")
    .trim();
  // The suffix (_constituents_YYYY-MM-DD.csv) adds roughly 30 characters; keep
  // the user portion modest so total length stays filesystem-safe. Clamp by
  // code points so an astral character (emoji) is never split into lone
  // surrogates at the boundary.
  const cleanedChars = Array.from(cleaned);
  if (cleanedChars.length === 0) return fallback;

  // Keep a trailing extension (".json", ".csv", ".ics", ...) even when the
  // base name has to be clamped: truncating the whole string used to drop the
  // extension as soon as the base exceeded the budget.
  const extensionMatch = /\.[A-Za-z0-9]{1,10}$/.exec(cleaned);
  // A dot-only extension input like ".csv" has no base name and would create a
  // hidden file on Unix or an unnamed extension on Windows.
  if (extensionMatch && extensionMatch[0].length === cleaned.length) {
    return fallback;
  }
  const extensionChars = extensionMatch ? Array.from(extensionMatch[0]) : [];
  const hasBaseBeforeExtension = cleanedChars.length > extensionChars.length;
  const extension = extensionChars.length > 0 && hasBaseBeforeExtension ? extensionChars.join("") : "";
  const baseChars = extension
    ? cleanedChars.slice(0, cleanedChars.length - extensionChars.length)
    : cleanedChars;
  const maxBaseLength = Math.max(1, 80 - Array.from(extension).length);
  // Strip leading/trailing dots and spaces so ".", "..", "..json", and Windows
  // trailing-dot/space truncation cannot produce invalid or hidden names.
  const trimmedBase = baseChars
    .slice(0, maxBaseLength)
    .join("")
    .replace(/^[\s.]+|[\s.]+$/g, "");
  if (trimmedBase.length === 0) return fallback;
  // Prefix Windows reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9)
  // so saving works cleanly on Windows filesystems.
  const safeBase = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(trimmedBase)
    ? `_${trimmedBase}`
    : trimmedBase;
  return `${safeBase}${extension}`;
}

/**
 * Parses a numeric input value without ever producing NaN.
 *
 * `<input type="number">` reports "" while the user is clearing the field and
 * partial values such as "12." while typing; Number("") is 0 (not the intended
 * fallback) and Number("12.") is NaN. A NaN that reaches state would poison
 * saved baskets, quota settings, and index calculations, so every numeric
 * input handler funnels through this helper.
 */
export function toFiniteNumberOr(raw: unknown, fallback: number): number {
  if (raw === null || raw === undefined) return fallback;
  let text: string;
  try {
    text = typeof raw === "string" ? raw : String(raw);
  } catch {
    return fallback;
  }
  const trimmed = text.trim();
  if (trimmed === "") return fallback;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : fallback;
}
