import assert from "node:assert/strict";
import test from "node:test";
import { editCandidates } from "../src/core/edit-candidates.js";

const missing = { reason: "not_found", withLineNumbers: true } as const;
const multiple = { reason: "multiple_matches", withLineNumbers: true } as const;

test("rank related lines, fall back to Markdown headings and filter full lines before truncation", () => {
  const text = "# Start\r\nOne item\n## Details\none TWO here\nthree";
  assert.deepEqual(editCandidates(text, "one two missing", missing), ["L4: one TWO here", "L2: One item"]);
  assert.deepEqual(editCandidates(text, "absent", missing), ["L1: # Start", "L3: ## Details"]);
  assert.deepEqual(editCandidates("#not-a-heading\nplain", "", missing), []);
  assert.deepEqual(editCandidates("中文笔记\n今天写了日记\n中文笔试", "中文笔记错字", missing), ["L1: 中文笔记", "L3: 中文笔试"]);
  const unsafe = "keyword " + "x".repeat(300) + " blocked";
  const safe = { withLineNumbers: false, filterLine: (line: string) => !line.includes("blocked") };
  assert.deepEqual(editCandidates(unsafe + "\nkeyword allowed", "keyword absent", { ...missing, ...safe }), ["keyword allowed"]);
  assert.deepEqual(editCandidates(unsafe + "\nkeyword allowed", "keyword", { ...multiple, ...safe }), ["… allowed"]);
});

test("distinct matching lines cover overlap, same-line repetitions, Unicode and multiline CRLF", () => {
  assert.deepEqual(editCandidates("aaaa\nxx aaa yy", "aaa", multiple), ["L1: …a", "L2: xx … yy"]);
  assert.deepEqual(editCandidates("😀前后😀前后", "😀前", multiple), ["L1: …后…后"]);
  assert.deepEqual(editCandidates("零\r\n一😀\r\n二\r\n一😀\r\n二", "😀\r\n二", multiple), ["L2: 一😀", "L4: 一😀"]);
  assert.deepEqual(editCandidates("a\na\na", "a\na", multiple), ["L1: a", "L2: a"]);
  assert.deepEqual(editCandidates("a\n\nb", "\n", multiple), ["L1: a", "L2: "]);
  assert.deepEqual(editCandidates("no", "absent", multiple), []);
  assert.deepEqual(editCandidates("first\nmasked\nlast", "private", { ...multiple, matchSource: "first\nprivate private\nlast" }), ["L2: masked"]);
});

test("fixed token, query, line, count and UTF-8 budgets even for adversarial input", () => {
  const query = "a ".repeat(256) + "outside".repeat(100000);
  assert.deepEqual(editCandidates("outside", query, missing), []);
  assert.deepEqual(editCandidates("zzz", "a b c d e f g h i j k l m n o p zzz", missing), []);
  const many = editCandidates("something\n".repeat(24000), "something absent", missing);
  assert.deepEqual(many, Array.from({ length: 5 }, (_, i) => `L${i + 1}: something`));
  const long = editCandidates(("😀".repeat(100) + "中文".repeat(100) + "\n").repeat(20), "中文错误", missing);
  assert.ok(long.length >= 2 && long.length < 5);
  assert.ok(long.every(line => line.length <= 160 && line.isWellFormed() && line.includes("中文")));
  assert.ok(Buffer.byteLength(long.join("")) <= 1024);
  const huge = "x".repeat(256 * 1024);
  assert.equal(editCandidates(huge, "xx", multiple).length, 1);
  assert.deepEqual(editCandidates(huge + " match", "match missing", missing).map(line => line.endsWith("match")), [true]);
});
