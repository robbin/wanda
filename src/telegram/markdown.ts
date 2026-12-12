import { homedir } from "node:os";
// A deliberately small Markdown subset, not a general-purpose CommonMark renderer.
// Parse source tokens before escaping; generated HTML is never parsed as Markdown.
export interface Fence { marker: string; info: string }
export function openingFence(line: string): Fence | undefined {
  const match = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?$/.exec(line);
  if (!match || (match[1]![0] === "`" && match[2]!.includes("`"))) return;
  return { marker: match[1]!, info: match[2]!.trim() };
}
export function closingFence(line: string, fence: Fence): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
  return !!match && match[1]![0] === fence.marker[0] && match[1]!.length >= fence.marker.length;
}
export const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttribute = (s: string): string => escapeHtml(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const escapable = /[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/;
interface Span { body: string; end: number }
function codeSpan(text: string, start: number): Span | undefined {
  if (text[start] !== "`") return;
  let size = 1;
  while (text[start + size] === "`") size++;
  for (let i = start + size; i < text.length;) {
    if (text[i] !== "`") { i++; continue; }
    let length = 1;
    while (text[i + length] === "`") length++;
    if (length === size) {
      let body = text.slice(start + size, i).replace(/\n/g, " ");
      if (body.startsWith(" ") && body.endsWith(" ") && body.trim()) body = body.slice(1, -1);
      return { body, end: i + size };
    }
    i += length;
  }
}
interface Link extends Span { url: string }
function linkSpan(text: string, start: number): Link | undefined {
  if (text[start] !== "[") return;
  let level = 1, i = start + 1;
  for (; i < text.length; i++) {
    if (text[i] === "\\") { i++; continue; }
    const code = codeSpan(text, i);
    if (code) { i = code.end - 1; continue; }
    if (text[i] === "[") level++;
    if (text[i] === "]" && --level === 0) break;
  }
  if (text[i + 1] !== "(") return;
  const labelEnd = i;
  let url = ""; level = 1;
  for (i += 2; i < text.length; i++) {
    const char = text[i]!;
    if (char === "\\" && escapable.test(text[i + 1] ?? "")) { url += text[++i]; continue; }
    if (char === "(") level++;
    if (char === ")" && --level === 0) return { body: text.slice(start + 1, labelEnd), url, end: i + 1 };
    url += char;
  }
}
function safeUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url) || /[\s\u0000-\u001f\u007f]/.test(url)) return false;
  try { return !!new URL(url).hostname; } catch { return false; }
}
function fileLinkHtml(label: string, url: string, depth: number, home = homedir()): string | undefined {
  if (/[\u0000-\u001f\u007f]/.test(url)) return;
  const match = /^file:\/\/(?:localhost)?(\/[^#\r\n]*)(#[^\r\n]*)?$/i.exec(url);
  if (!match) return;
  let path = match[1]!;
  try { path = decodeURIComponent(path); } catch { /* keep raw path if percent-encoding is malformed */ }
  const fragment = match[2] ?? "";
  if (/[\u0000-\u001f\u007f]/.test(path)) return;
  const normalizedHome = home.replace(/\/+$/, "");
  const displayPath = normalizedHome && (path === normalizedHome || path.startsWith(normalizedHome + "/"))
    ? "~" + path.slice(normalizedHome.length) : path;
  const target = displayPath + fragment;
  const name = path.split("/").filter(Boolean).at(-1) ?? "";
  const plainLabel = label.trim().replace(/^`(.*)`$/, "$1").trim();
  const redundant = !plainLabel || [name, displayPath, path].some(value => value && (plainLabel === value || plainLabel === value + fragment));
  const code = "<code>" + escapeHtml(target) + "</code>";
  return redundant ? code : inlineHtml(label, depth + 1, false) + " (" + code + ")";
}
const wordOrPath = /[\p{L}\p{N}_/\\*]/u;
function canOpen(text: string, i: number, marker: string): boolean {
  const after = text[i + marker.length];
  if (!after || /\s/.test(after) || after === marker[0]) return false;
  return marker !== "__" && marker !== "*" || !wordOrPath.test(text[i - 1] ?? "");
}
function emphasisEnd(text: string, start: number, marker: string): number {
  for (let i = start + marker.length; i < text.length; i++) {
    if (text[i] === "\\") { i++; continue; }
    const atom = codeSpan(text, i) ?? linkSpan(text, i);
    if (atom) { i = atom.end - 1; continue; }
    if (!text.startsWith(marker, i)) continue;
    let length = marker.length;
    while (text[i + length] === marker[0]) length++;
    // In **bold *italic*** the final two stars close the outer strong span.
    const close = marker === "**" && length === 3 ? i + 1 : i;
    if (length > marker.length && !(marker === "**" && length === 3)) { i += length - 1; continue; }
    if (/\s/.test(text[close - 1] ?? " ")) continue;
    if ((marker === "__" || marker === "*") && wordOrPath.test(text[close + marker.length] ?? "")) continue;
    if (marker === "*" && (/[\\/]/.test(text.slice(start + 1, close)) || /^\d[\d\s.+-]*$/.test(text.slice(start + 1, close)))) continue;
    return close;
  }
  return -1;
}
function inlineHtml(text: string, depth = 0, links = true): string {
  if (depth >= 16) return escapeHtml(text);
  let html = "";
  for (let i = 0; i < text.length;) {
    if (text[i] === "\\" && escapable.test(text[i + 1] ?? "")) {
      html += escapeHtml(text[i + 1]!); i += 2; continue;
    }
    const code = codeSpan(text, i);
    if (code) { html += "<code>" + escapeHtml(code.body) + "</code>"; i = code.end; continue; }
    const link = links ? linkSpan(text, i) : undefined;
    if (link) {
      html += safeUrl(link.url) ? '<a href="' + escapeAttribute(link.url) + '">' + inlineHtml(link.body, depth + 1, false) + "</a>"
        : fileLinkHtml(link.body, link.url, depth) ?? escapeHtml(text.slice(i, link.end));
      i = link.end; continue;
    }
    let matched = false;
    for (const [marker, tag] of [["**", "b"], ["__", "b"], ["~~", "s"], ["*", "i"]] as const) {
      if (!text.startsWith(marker, i) || !canOpen(text, i, marker)) continue;
      const end = emphasisEnd(text, i, marker);
      if (end <= i + marker.length) continue;
      html += "<" + tag + ">" + inlineHtml(text.slice(i + marker.length, end), depth + 1, links) + "</" + tag + ">";
      i = end + marker.length; matched = true; break;
    }
    if (!matched) { html += escapeHtml(text[i]!); i++; }
  }
  return html;
}
const headingPattern = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const rulePattern = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/;
const heading = (line: string): string => {
  const match = headingPattern.exec(line);
  return match ? "<b>" + inlineHtml(match[1]!) + "</b>" : inlineHtml(line);
};
export function markdownToHtml(text: string): string { return blockHtml(text, true); }
function blockHtml(text: string, quotes: boolean): string {
  const lines = text.split("\n"), output: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!, fence = openingFence(line);
    if (fence) {
      const body: string[] = [];
      while (++i < lines.length && !closingFence(lines[i]!, fence)) body.push(lines[i]!);
      const language = /^[A-Za-z0-9][A-Za-z0-9_+.-]{0,39}$/.test(fence.info) ? ' class="language-' + fence.info + '"' : "";
      output.push("<pre><code" + language + ">" + escapeHtml(body.join("\n")) + "</code></pre>");
    } else if (quotes && /^ {0,3}>/.test(line)) {
      const quote: string[] = [];
      do { quote.push(lines[i]!.replace(/^ {0,3}> ?/, "")); i++; }
      while (i < lines.length && /^ {0,3}>/.test(lines[i]!));
      // Telegram does not support nested blockquotes. Keep further > markers literal.
      i--; output.push("<blockquote>" + blockHtml(quote.join("\n"), false) + "</blockquote>");
    } else if (rulePattern.test(line)) output.push("");
    else if (headingPattern.test(line)) output.push(heading(line));
    else {
      const paragraph = [line];
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        if (!next.trim() || !lines[i]!.trim() || openingFence(next) || headingPattern.test(next) || rulePattern.test(next) ||
          (quotes && /^ {0,3}>/.test(next))) break;
        paragraph.push(next); i++;
      }
      output.push(inlineHtml(paragraph.join("\n")));
    }
  }
  return output.join("\n");
}

// Approximate terminal cells, deliberately conservative for emoji and wide scripts.
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const cp = char.codePointAt(0)!;
    if (/\p{Mark}/u.test(char) || cp === 0x200d || cp === 0xfe0f) continue;
    width += cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff01 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f000 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)) ? 2 : 1;
  }
  return width;
}
function tableRow(line: string): string[] | undefined {
  if (!line.includes("|")) return;
  const cells: string[] = []; let cell = "", pipes = 0;
  for (let i = 0; i < line.length;) {
    if (line[i] === "\\" && i + 1 < line.length) { cell += line.slice(i, i + 2); i += 2; continue; }
    const code = codeSpan(line, i);
    if (code) {
      // GFM's table-level pipe escape also applies inside a code span.
      cell += line.slice(i, code.end).replace(/\\([\\|])/g, (raw, char: string) => char === "|" ? "|" : raw);
      i = code.end; continue;
    }
    if (line[i] === "|") { cells.push(cell.trim()); cell = ""; pipes++; }
    else cell += line[i];
    i++;
  }
  if (!pipes) return;
  cells.push(cell.trim());
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells;
}
function renderTable(headers: string[], rows: string[][], alignment: string[]): string {
  const all = [headers, ...rows];
  // Raw source widths are conservative: markup can only make the rendered pair shorter.
  if (headers.length === 2 && rows.every(row => displayWidth(row[0]!) <= 16 && displayWidth(row[1]!) <= 24 &&
    displayWidth(row[0]! + row[1]!) + 4 <= 34))
    return rows.map(row => "• " + (row[0] ? row[0] + (row[1] ? "：" + row[1] : "") : row[1] || "—")).join("\n");
  const widths = headers.map((_, col) => all.reduce((width, row) => Math.max(width, displayWidth(row[col]!)), 0));
  if (headers.length <= 4 && widths.every(w => w <= 10) && widths.reduce((a, b) => a + b, 0) + (headers.length - 1) * 2 <= 34 &&
    all.every(row => row.every(cell => !/[`*_~\[\]<>\\\t]/.test(cell)))) {
    const aligned = all.map(row => row.map((cell, col) => {
      const pad = widths[col]! - displayWidth(cell), align = alignment[col]!;
      const left = align.endsWith(":") ? (align.startsWith(":") ? Math.floor(pad / 2) : pad) : 0;
      return " ".repeat(left) + cell + " ".repeat(pad - left);
    }).join("  ").trimEnd());
    return "```\n" + aligned.join("\n") + "\n```";
  }
  return rows.map(row => {
    const title = row[0] || headers[0] || "—";
    const bold = /^(\*\*|__)(.+)\1$/.test(title) ? title
      : !title.startsWith("*") && !title.endsWith("*") ? "**" + title + "**"
      : !title.startsWith("_") && !title.endsWith("_") ? "__" + title + "__" : title;
    return [bold, ...row.slice(1).flatMap((cell, col) => cell ? [(headers[col + 1] ? headers[col + 1] + "：" : "") + cell] : [])].join("\n");
  }).join("\n\n");
}
// Call on the complete final output BEFORE splitText; never on streaming fragments.
export function renderTables(text: string): string {
  const lines = text.split("\n"), output: string[] = [];
  let fence: Fence | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) { output.push(line); if (closingFence(line, fence)) fence = undefined; continue; }
    fence = openingFence(line);
    if (fence) { output.push(line); continue; }
    const separatorLine = lines[i + 1] ?? "";
    if (!/^[ |:\t\r-]+$/.test(separatorLine)) { output.push(line); continue; }
    const headers = tableRow(line), separator = tableRow(separatorLine);
    if (!headers?.length || headers.length !== separator?.length || !separator.every(cell => /^:?-+:?$/.test(cell))) {
      output.push(line); continue;
    }
    const rows: string[][] = []; let end = i + 2;
    for (; end < lines.length && !openingFence(lines[end]!); end++) {
      const row = tableRow(lines[end]!);
      if (!row?.length || row.length > headers.length) break;
      rows.push([...row, ...Array<string>(headers.length - row.length).fill("")]);
    }
    if (!rows.length) { output.push(line); continue; }
    output.push(renderTable(headers, rows, separator)); i = end - 1;
  }
  return output.join("\n");
}
