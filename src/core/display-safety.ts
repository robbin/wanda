// These markers are translated at presentation time. Literal identifiers
// containing one cannot be displayed verbatim in every locale.
export const REDACTION_MARKER_RE = /\[(URL|credential|sensitive field|sensitive argument) hidden\]/;

// Allow LF, TAB and ZWJ for compound emoji, but not other controls or invisible separators.
export const UNSAFE_DISPLAY_CONTROL_RE = /(?![\n\t\u200D])[\p{Cc}\p{Cf}\u034F\u2028\u2029]/u;
export const hasUnsafeDisplayControl = (text: string): boolean => UNSAFE_DISPLAY_CONTROL_RE.test(text);
const UNSAFE_CONTROL_GLOBAL_RE = new RegExp(UNSAFE_DISPLAY_CONTROL_RE.source, "gu");

/** Defense-in-depth escaping: normalizes legitimate CRLF to LF for display, escapes bare CR and unsafe controls. */
export function escapeUnsafeDisplayText(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!hasUnsafeDisplayControl(normalized)) return normalized;
  return normalized.replace(UNSAFE_CONTROL_GLOBAL_RE, ch => {
    if (ch === "\r") return "\\r";
    const code = ch.codePointAt(0)!;
    return code <= 0xffff ? `\\u${code.toString(16).padStart(4, "0")}` : `\\u{${code.toString(16)}}`;
  });
}
