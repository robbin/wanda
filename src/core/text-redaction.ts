import { checkedRedaction, hidden, redactSecrets } from "./secrets.js";

const sensitiveName = String.raw`(?:[\w-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|authorization|credential)[\w-]*|key|auth|sig|signature|session|cookie)`;
const secretValue = String.raw`(?:\[(?:sensitive field|credential|sensitive argument) hidden\]|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|` +
  "`(?:\\\\[\\s\\S]|[^`\\\\])*`" + String.raw`|[^\s,;}&#]+)`;
const assignment = new RegExp(String.raw`(^|[^\w])(["']?)(${sensitiveName})\2(\s*[:=]\s*)${secretValue}`, "gim");
const cliArgument = new RegExp(String.raw`(--${sensitiveName})([ \t]+)${secretValue}`, "gi");
const queryNames = new Set("token access_token refresh_token id_token api_key apikey key secret password passwd auth authorization sig signature credential session cookie".split(" "));
const hiddenField = "[sensitive field hidden]";

/** Unlike log redaction, ordinary web links remain useful in the archive. */
export function redactHistory(text: string): string {
  return checkedHistoryRedaction(text) ?? hidden;
}

export function checkedHistoryRedaction(input: string): string | undefined {
  const text = checkedRedaction(input);
  if (text === undefined) return;
  let secrets: Set<string> | undefined;
  const learn = (raw: string): string => {
    const value = /^(["'`])[\s\S]*\1$/.test(raw) ? raw.slice(1, -1) : raw;
    if (value.length >= 8 && !/^\[(?:sensitive field|credential|sensitive argument) hidden\]$/.test(value) &&
      !/^(?:true|false|null|undefined|password|localhost)$/i.test(value)) (secrets ??= new Set()).add(value);
    return "[credential hidden]";
  };
  const redacted = text
    .replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g, learn)
    .replace(/\b[^\s/:@<>"']+:[^\s/@<>"']*@/g, all => {
      learn(all.slice(all.indexOf(":") + 1, -1)); return "[credential hidden]@";
    })
    .replace(/([?&])([^\s=&#<>"']+)=(\[sensitive field hidden\]|[^\s&#<>"']*)/g, (all, separator: string, key: string, value: string) => {
      let decoded = key;
      try { decoded = decodeURIComponent(key); } catch { /* Leave malformed keys alone. */ }
      if (!queryNames.has(decoded.toLowerCase())) return all;
      learn(value); return `${separator}${key}=${hiddenField}`;
    })
    .replace(/\bBearer\s+([^\s,;"'<>]+)/gi, (_all, value: string) => learn(value))
    .replace(assignment, (all: string, prefix: string, quote: string, name: string, separator: string) => {
      learn(all.slice(prefix.length + quote.length * 2 + name.length + separator.length));
      return `${prefix}${quote}${name}${quote}${separator}${hiddenField}`;
    })
    .replace(cliArgument, (all: string, flag: string, space: string) => {
      learn(all.slice(flag.length + space.length)); return `${flag}${space}[sensitive argument hidden]`;
    })
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, learn)
    .replace(/\b(?:AIza[\w-]{20,}|sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|xox[baprs]-[\w-]{10,}|AKIA[A-Z0-9]{16})\b/g, learn);
  if (!secrets?.size) return redacted;
  const pattern = [...secrets].sort((a, b) => b.length - a.length).map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return redacted.replace(new RegExp(pattern, "g"), "[credential hidden]");
}

export function containsHighRiskSecret(text: string) {
  if (redactSecrets(text) !== text) return true;
  // Ordinary note headings and example placeholders are not credentials.
  const checked = text.replace(/^(?:key|session):[ \t]+/gim, "")
    .replace(/\b(?:password|token|api[_-]?key)\s*[:=]\s*<[^>\n]+>/gi, "");
  return redactHistory(checked) !== checked ||
    /\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|xox[baprs]-[\w-]{10,}|AKIA[A-Z0-9]{16}|\d{6,}:[\w-]{20,})\b/.test(text) ||
    /\bprivate[_-]?key["']?\s*[:=]\s*\S/i.test(text);
}

export function cleanHistoryField(value: string): string {
  return redactHistory(value.replace(/[\p{Cc}\p{Cf}]/gu, c => c === "\n" || c === "\t" ? c : ""));
}
