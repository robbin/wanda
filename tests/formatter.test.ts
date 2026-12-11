import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { splitText, toSafeHtml, sendFormatted, telegramRetry, renderTables } from "../src/telegram/formatter.js";
import { displayWidth } from "../src/telegram/markdown.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { createTelegramBot, isAuthorized, COMMANDS } from "../src/telegram/bot.js";
import { redact, log } from "../src/logger.js";
import { setup, sleep, until } from "./helpers.js";
import type { Update } from "grammy/types";
import type { Bot } from "grammy";

test("long fenced code splits <=4096, closes and reopens language fences", () => {
  const text = "Intro\n\n```typescript\n" + "const value = '中文🙂';\n".repeat(600) + "```\n\nEnd";
  const chunks = splitText(text);
  assert.ok(chunks.length > 2);
  assert.ok(chunks.every(c => c.length <= 4096));
  assert.ok(chunks.every(c => (c.match(/^```/gm)?.length ?? 0) % 2 === 0));
  assert.ok(chunks.slice(1, -1).every(c => c.startsWith("```typescript\n")));
  assert.equal(chunks.join("").match(/const value/g)?.length, 600);
  assert.ok(chunks.at(-1)!.endsWith("End"));
});
test("hard cuts, paragraph preference, unclosed fences and emoji boundaries", () => {
  for (const text of ["x".repeat(20000), "🙂".repeat(9000), "```js\n" + "x".repeat(12000)]) {
    const chunks = splitText(text);
    assert.ok(chunks.every(c => c.length <= 4096));
    assert.ok(chunks.every(c => !/[\uD800-\uDBFF]$/.test(c) && !/^[\uDC00-\uDFFF]/.test(c)));
    if (text.startsWith("```")) assert.ok(chunks.every(c => (c.match(/^```/gm)?.length ?? 0) === 2));
    else assert.equal(chunks.join(""), text);
  }
  const chunks = splitText("a".repeat(100) + "\n\n" + "b".repeat(4000));
  assert.equal(chunks[0], "a".repeat(100) + "\n\n");
  assert.deepEqual(splitText(""), []);
});
test("oversized code language headers are preserved as body, without oversized or broken fences", () => {
  const chunks = splitText("```" + "x".repeat(5000) + "\nbody\n```");
  assert.ok(chunks.every(c => c.length <= 4096 && (c.match(/^```/gm)?.length ?? 0) === 2));
  assert.equal(chunks.join("").match(/x/g)?.length, 5000);
  const small = splitText("```" + "language".repeat(30) + "\nbody\n```", 64);
  assert.ok(small.every(c => c.length <= 64));
});
test("safe HTML escaping; 429 backoff then parse failure immediately falls back to plaintext", async () => {
  assert.equal(toSafeHtml("<script>& `x<y`"), "&lt;script&gt;&amp; <code>x&lt;y</code>");
  assert.equal(toSafeHtml("```js\n<x>\n```"), '<pre><code class="language-js">&lt;x&gt;</code></pre>');
  const calls: Array<[string, string | undefined]> = [], waits: number[] = [];
  await sendFormatted("<text>", async (text, mode) => {
    calls.push([text, mode]);
    if (calls.length === 1) throw { error_code: 429, parameters: { retry_after: 2 } };
    if (mode) throw { error_code: 400, description: "Bad Request: can't parse entities" };
    return true;
  }, async ms => { waits.push(ms); });
  assert.deepEqual(waits, [2000]);
  assert.deepEqual(calls, [["&lt;text&gt;", "HTML"], ["&lt;text&gt;", "HTML"], ["<text>", undefined]]);
  let attempts = 0;
  await assert.rejects(telegramRetry(async () => { attempts++; throw { error_code: 403 }; }));
  assert.equal(attempts, 1);
});
test("Markdown headings, emphasis, quotes and rules use only Telegram HTML tags", () => {
  for (let level = 1; level <= 6; level++) assert.equal(toSafeHtml("#".repeat(level) + " Title & <x>"), "<b>Title &amp; &lt;x&gt;</b>");
  assert.equal(toSafeHtml("**bold** __also bold__ *italic* ~~old~~"), "<b>bold</b> <b>also bold</b> <i>italic</i> <s>old</s>");
  assert.equal(toSafeHtml("**bold and *italic***"), "<b>bold and <i>italic</i></b>");
  assert.equal(toSafeHtml("**bold\ncontinued**"), "<b>bold\ncontinued</b>");
  assert.equal(toSafeHtml("> **quote**\n> next & <x>\n\nafter"), "<blockquote><b>quote</b>\nnext &amp; &lt;x&gt;</blockquote>\n\nafter");
  assert.equal(toSafeHtml("before\n---\n***\n___\nafter"), "before\n\n\n\nafter");
  for (const value of ["foo_bar_baz", "foo__bar__baz", "_identifier_", "/tmp/*/file", "src/*.ts", "a*b*c", "2 * 3 * 4", "*2*", "a---b", "####### nope"])
    assert.equal(toSafeHtml(value), value);
  assert.equal(toSafeHtml(String.raw`\*literal\* \_x\_ \[link\]`), "*literal* _x_ [link]");
});
test("code is opaque, supports backtick runs and safe language names, and preserves surrounding newlines", () => {
  const body = "# **bold** ~~old~~ [x](https://example.com) <b>&";
  const escaped = body.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  assert.equal(toSafeHtml("`" + body + "`"), "<code>" + escaped + "</code>");
  assert.equal(toSafeHtml("``a`b|c``"), "<code>a`b|c</code>");
  assert.equal(toSafeHtml("`**literal\ntext**`"), "<code>**literal text**</code>");
  assert.equal(toSafeHtml("before\n\n```c++\n" + body + "\n```\n\nafter"), 'before\n\n<pre><code class="language-c++">' + escaped + "</code></pre>\n\nafter");
  for (const info of ["", 'js" onclick="bad', "html <script>", "a b"])
    assert.equal(toSafeHtml("```" + info + "\n**raw**\n```"), "<pre><code>**raw**</code></pre>");
  assert.equal(toSafeHtml("  ````js\n```\n**raw**\n  ````"), '<pre><code class="language-js">```\n**raw**</code></pre>');
  assert.equal(toSafeHtml("~~~\n**raw**\n~~~"), "<pre><code>**raw**</code></pre>");
  assert.equal(toSafeHtml("> ```\n> **raw**\n> ```"), "<blockquote><pre><code>**raw**</code></pre></blockquote>");
});
test("links balance parentheses, escape attributes and labels, and reject unsafe protocols", () => {
  assert.equal(toSafeHtml('[**A** & <x>](https://example.com/a_(b)?q=1&x="yes")'),
    '<a href="https://example.com/a_(b)?q=1&amp;x=&quot;yes&quot;"><b>A</b> &amp; &lt;x&gt;</a>');
  assert.equal(toSafeHtml(String.raw`[a\]b](https://example.com/a\(b\))`), '<a href="https://example.com/a(b)">a]b</a>');
  assert.equal(toSafeHtml("[ok](HTTP://example.com)"), '<a href="HTTP://example.com">ok</a>');
  for (const url of ["javascript:alert(1)", "data:text/html,evil", "tg://user?id=1", "//example.com", "https://", "https://x/\u0000evil", "https://x/\nnext"])
    assert.ok(!toSafeHtml("[bad](" + url + ")").includes("<a "));
  assert.equal(toSafeHtml('[x](https://x/"onmouseover="bad)'), '<a href="https://x/&quot;onmouseover=&quot;bad">x</a>');
  assert.equal(toSafeHtml('<img src=x onerror="bad"> &lt;b&gt;'), '&lt;img src=x onerror="bad"&gt; &amp;lt;b&amp;gt;');
  assert.equal(toSafeHtml("[unclosed](https://x/(a)"), "[unclosed](https://x/(a)");
});
test("local file:// links render as copyable monospace paths with ~/ home folding", () => {
  const home = homedir().replace(/\/+$/, "");
  assert.equal(
    toSafeHtml(`[SKILL.md](file://${home}/.gemini/skills/guide/SKILL.md)`),
    "<code>~/.gemini/skills/guide/SKILL.md</code>",
  );
  assert.equal(
    toSafeHtml(`[SKILL.md](file://${home}/.gemini/skills/guide/SKILL.md#L10-L20)`),
    "<code>~/.gemini/skills/guide/SKILL.md#L10-L20</code>",
  );
  assert.equal(
    toSafeHtml(`[使用手册](file://${home}/.gemini/skills/my%20guide/SKILL.md#L5)`),
    "使用手册 (<code>~/.gemini/skills/my guide/SKILL.md#L5</code>)",
  );
  assert.equal(
    toSafeHtml(`[**配置**](file:///etc/hosts)`),
    "<b>配置</b> (<code>/etc/hosts</code>)",
  );
  assert.equal(
    toSafeHtml(`[notes.md](file://${home}2/notes.md)`),
    `<code>${home}2/notes.md</code>`,
  );
  assert.equal(
    toSafeHtml("[bad](file://evil.example/share/a.txt)"),
    "[bad](file://evil.example/share/a.txt)",
  );
  assert.equal(
    toSafeHtml(`[x](file://${home}/a%00b)`),
    `[x](file://${home}/a%00b)`,
  );
  assert.equal(
    toSafeHtml(`[x](file://${home}/<b>tag</b>)`),
    "x (<code>~/&lt;b&gt;tag&lt;/b&gt;</code>)",
  );
});
const pairs = "| 项目 | 值 |\n| :--- | ---: |\n| 模型 | agy |\n| 状态 | 就绪 |";
const grid = "| 名称 | CPU | RAM |\n| :--- | ---: | ---: |\n| 本机 | 8 | 16G |\n| Mac | 12 | 32G |";
const cards = "| 方案 | 说明 | 链接 |\n| --- | --- | --- |\n| Alpha | 较长的说明，需要使用卡片保留全部内容。 | [文档](https://example.com) |\n| Beta |  | `a|b` |";
test("short two-column pairs become compact bullets without repeated headings", () => {
  assert.equal(renderTables(pairs), "• 模型：agy\n• 状态：就绪");
  assert.equal(renderTables("key | value\n--- | ---\nempty | \n | present"), "• empty\n• present");
  assert.equal(renderTables("| key | value |\n| --- | --- |\n| both | **yes** |"), "• both：**yes**");
});
test("narrow data tables use visual-width padding and alignment for ASCII, CJK and fullwidth", () => {
  assert.equal(displayWidth("ABC中文Ａ🙂"), 11);
  assert.equal(displayWidth("e\u0301"), 1);
  assert.equal(renderTables(grid), "```\n名称  CPU  RAM\n本机    8  16G\nMac    12  32G\n```");
  const input = "| Ａ | B | C |\n| --- | :---: | --- |\n| X | 中文 | 1 |";
  const result = renderTables(input);
  assert.ok(result.startsWith("```\n"));
  assert.ok(result.split("\n").every(line => displayWidth(line) <= 34));
  assert.equal(result.split("\n")[1], "Ａ   B    C");
  const boundary = (count: number) => "| A | B | C |\n| --- | --- | --- |\n| " + ["中".repeat(count), "Ａ".repeat(count), "x".repeat(10)].join(" | ") + " |";
  assert.ok(renderTables(boundary(5)).startsWith("```")); // 10 + 10 + 10 + 4 = 34
  assert.ok(renderTables(boundary(6)).startsWith("**"));
});
test("wide or rich tables become row cards; blank values are omitted and links remain rich", () => {
  assert.equal(renderTables(cards), "**Alpha**\n说明：较长的说明，需要使用卡片保留全部内容。\n链接：[文档](https://example.com)\n\n**Beta**\n链接：`a|b`");
  const html = toSafeHtml(renderTables(cards));
  assert.match(html, /<b>Alpha<\/b>/); assert.match(html, /<a href="https:\/\/example.com">文档<\/a>/);
  assert.match(html, /<code>a\|b<\/code>/); assert.ok(!html.includes("<pre>"));
  assert.ok(renderTables("A|B|C|D|E\n-|-|-|-|-\na|b|c|d|e").startsWith("**a**"));
  assert.ok(renderTables("A|B\n-|-\na|" + "long description ".repeat(10)).startsWith("**a**"));
  assert.match(toSafeHtml(renderTables("A|B\n-|-\n*italic*|" + "long description ".repeat(10))), /^<b><i>italic<\/i><\/b>\nB：/);
});
test("table tokenizer ignores escaped pipes and pipes in matching inline code runs", () => {
  const input = String.raw`| Key | Value |
| --- | --- |
| a\|b | \`c|d\` |
| x | \`\`a\`b|c\`\` |`.replace(/\\`/g, "`");
  assert.equal(toSafeHtml(renderTables(input)), "• a|b：<code>c|d</code>\n• x：<code>a`b|c</code>");
  assert.equal(toSafeHtml(renderTables("A|B\n-|-\nx|`a\\|b`")), "• x：<code>a|b</code>");
  assert.equal(renderTables(String.raw`A|B
-|-
a\\|b`), String.raw`• a\\：b`);
});
test("only complete GFM tables outside fences are transformed", () => {
  for (const text of ["ordinary a | b\nnext | line", "A | B\n-- nope | ---\na | b", "A | B\n--- | ---", "A | B\n--- | --- | ---\na | b"])
    assert.equal(renderTables(text), text);
  for (const [start, end] of [["```md", "```"], ["  ````md", "  ````"], ["~~~md", "~~~"], ["```md", ""]]) {
    const text = start + "\n" + pairs + "\n" + end;
    assert.equal(renderTables(text), text);
    assert.ok(!toSafeHtml(text).includes("<b>"));
  }
  assert.equal(renderTables("```\n" + pairs + "\n```\n\n" + pairs), "```\n" + pairs + "\n```\n\n• 模型：agy\n• 状态：就绪");
});
test("long adaptive tables split only after conversion, preserving rows, fences and emoji", () => {
  for (const row of ["| key | value |", "| key | 中 | 🙂 |", "| key | " + "说明🙂".repeat(1800) + " | [link](https://example.com) |"] ) {
    const header = row.split("|").length === 4 ? "A|B\n-|-\n" : "A|B|C\n-|-|-\n";
    const count = row.length > 4096 ? 3 : 600;
    const prepared = renderTables(header + (row + "\n").repeat(count));
    const chunks = splitText(prepared);
    assert.ok(chunks.length > 1); assert.ok(chunks.every(c => c.length <= 4096 && c.isWellFormed()));
    assert.equal(chunks.join("").match(/key/g)?.length, count);
    assert.ok(chunks.every(c => (toSafeHtml(c).match(/<pre>/g)?.length ?? 0) === (toSafeHtml(c).match(/<\/pre>/g)?.length ?? 0)));
    // Telegram's 4096 limit applies after parsing entities, not to HTML wire bytes.
    assert.ok(chunks.every(c => toSafeHtml(c).replace(/<[^>]+>/g, "").replace(/&(amp|lt|gt|quot|#39);/g, "x").length <= 4096));
  }
});
test("long extended fences reopen with the same marker and safe language", () => {
  for (const marker of ["````", "~~~"]) {
    const chunks = splitText(marker + "ts\n" + "中文🙂\n".repeat(2000) + marker);
    assert.ok(chunks.every(c => c.length <= 4096 && c.isWellFormed()));
    assert.ok(chunks.slice(1).every(c => c.startsWith(marker + "ts\n")));
    assert.equal(chunks.map(toSafeHtml).join("").match(/中文🙂/g)?.length, 2000);
  }
});
test("progress keeps streaming tables plain and formats final tables in place", async () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = pairs;
  const calls: Array<[string, string | undefined]> = [];
  const renderer = new ProgressRenderer({ send: async (text, mode) => { calls.push([text, mode]); return 1; },
    edit: async (_, text, mode) => { calls.push([text, mode]); } }, turn, 60000);
  renderer.flush(); await until(() => calls.length === 2);
  assert.ok(calls[1]![0].includes(pairs)); assert.equal(calls[1]![1], undefined);
  await renderer.finish(turn, "completed");
  assert.deepEqual(calls.at(-1), ["• 模型：agy\n• 状态：就绪", "HTML"]);
});
for (const count of [25, 27, 60]) test("progress edit threshold uses expanded cards, not raw table length: " + count, async () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = "A|" + "Header".repeat(20) + "|C\n-|-|-\n" + "item|value|extra\n".repeat(count);
  assert.ok(turn.currentSegmentText.length < 3800);
  const prepared = renderTables(turn.currentSegmentText), chunks = splitText(prepared);
  const sends: string[] = [], edits: string[] = [];
  const renderer = new ProgressRenderer({ send: async text => { sends.push(text); return 1; }, edit: async (_, text) => { edits.push(text); } }, turn, 60000);
  await renderer.finish(turn, "completed");
  if (prepared.length <= 3800) { assert.equal(sends.length, 1); assert.equal(edits.at(-1), toSafeHtml(prepared)); }
  else { assert.deepEqual(sends.slice(1), chunks.map(toSafeHtml)); assert.ok(!edits.at(-1)!.includes("Header")); }
});
test("table shrinkage allows an in-place final edit even when the original exceeded 4096", async () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = "| " + "header".repeat(1000) + " | Value |\n| --- | --- |\n| Key | OK |";
  const sends: string[] = [], edits: string[] = [];
  const renderer = new ProgressRenderer({ send: async text => { sends.push(text); return 1; }, edit: async (_, text) => { edits.push(text); } }, turn, 60000);
  await renderer.finish(turn, "completed");
  assert.equal(sends.length, 1); assert.deepEqual(edits, ["• Key：OK"]);
});
for (const value of [grid, cards]) test("progress final renders grid/card layout: " + value.split("\n")[0], async () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = value;
  const edits: string[] = [];
  const renderer = new ProgressRenderer({ send: async () => 1, edit: async (_, text) => { edits.push(text); } }, turn, 60000);
  await renderer.finish(turn, "completed");
  assert.deepEqual(edits, [toSafeHtml(renderTables(value))]);
});
test("rule-only formatted output is weakened without sending an empty message", async () => {
  const sends: string[] = [];
  await sendFormatted("---\n***", async text => { sends.push(text); });
  assert.deepEqual(sends, ["—"]);
});
test("small split budgets and pathological delimiters always terminate with bounded chunks", () => {
  for (const marker of ["````", "`".repeat(300)]) {
    const input = marker + "\n" + "🙂".repeat(500) + "\n" + marker;
    const chunks = splitText(input, 32);
    assert.ok(chunks.length > 1); assert.ok(chunks.every(c => c.length <= 32 && c.isWellFormed()));
    assert.equal(chunks.join("").match(/🙂/g)?.length, 500);
  }
  const mixed = "```" + "language".repeat(10) + "\n" + "x".repeat(500) + "\n```\n" + "~".repeat(32) + "\n" + "y".repeat(500) + "\n" + "~".repeat(32);
  assert.ok(splitText(mixed, 100).every(c => c.length <= 100));
  assert.throws(() => splitText("x", NaN));
});
test("progress defaults to 1.5s throttle, deduplicates, and delivers final in place", async t => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  const sends: string[] = [], edits: string[] = [];
  const renderer = new ProgressRenderer({ send: async text => { sends.push(text); return 1; }, edit: async (_, text) => { edits.push(text); } }, turn, 1500, "zh");
  t.after(() => renderer.dispose());
  tracker.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
  renderer.update(turn);
  await sleep(100); assert.equal(edits.length, 0);
  await until(() => edits.length === 1, 2200); assert.equal(sends.length, 1);
  renderer.flush(); await sleep(10); assert.equal(edits.length, 1);
  await renderer.finish(turn, "completed"); assert.equal(edits.at(-1), "hello");
});
test("progress sends typing indicator periodically, pauses on user prompts, ignores errors, and stops on finish", async t => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  const events: string[] = [];
  let typings = 0;
  const renderer = new ProgressRenderer({
    send: async () => { events.push("send"); return 1; },
    edit: async () => { events.push("edit"); },
    typing: async () => {
      events.push("typing");
      if (++typings === 2) throw new Error("transient network error");
    },
  }, turn, 60000, "zh", 40);
  t.after(() => renderer.dispose());
  await until(() => typings >= 2, 500);
  assert.equal(events[0], "send");
  assert.equal(events[1], "typing");
  turn.pendingApprovals.add("a");
  const pausedAt = typings;
  await sleep(100);
  assert.equal(typings, pausedAt);
  turn.pendingApprovals.clear();
  await until(() => typings > pausedAt, 500);
  await renderer.finish(turn, "completed");
  const finishedAt = typings;
  await sleep(100);
  assert.equal(typings, finishedAt);
});
test("long final progress output is serialized, complete, and <=4096 per message", async () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = "x".repeat(9000);
  const sends: string[] = [], edits: string[] = [];
  const renderer = new ProgressRenderer({ send: async text => { sends.push(text); return 1; }, edit: async (_, text) => { edits.push(text); } }, turn, 1500, "zh");
  await renderer.finish(turn, "completed");
  assert.equal(sends.slice(1).join(""), "x".repeat(9000));
  assert.ok(sends.every(s => s.length <= 4096)); assert.match(edits.at(-1)!, /共 3 段输出/);
});
test("short raw output whose normalized fence exceeds 3800 is delivered in full, not edited in place", async () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = "```js\n" + "x".repeat(3794);
  assert.equal(turn.currentSegmentText.length, 3800);
  const chunks = splitText(turn.currentSegmentText);
  assert.ok(chunks[0]!.length > 3800);
  const sends: string[] = [], edits: string[] = [];
  const renderer = new ProgressRenderer({ send: async text => { sends.push(text); return 1; }, edit: async (_, text) => { edits.push(text); } }, turn, 1500, "zh");
  await renderer.finish(turn, "completed");
  assert.match(edits.at(-1)!, /已完成.*共 1 段输出/);
  assert.deepEqual(sends.slice(1), chunks.map(toSafeHtml));
});
for (const outcome of ["completed", "cancelled", "failed"] as const) test("every final segment and status survives: " + outcome, async () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = "prefix\n\n```js\n" + "const n = 42;\n".repeat(800) + "```\n\nTAIL";
  const status = outcome === "cancelled" ? "已取消当前任务" : outcome === "failed" ? "任务中断（后端错误），已保留部分输出" : "已完成";
  const result = outcome === "completed" ? turn.currentSegmentText : status + "\n\n" + turn.currentSegmentText;
  const chunks = splitText(result), sends: string[] = [], edits: string[] = [];
  assert.ok(chunks.length > 1);
  const renderer = new ProgressRenderer({ send: async text => { sends.push(text); return 1; }, edit: async (_, text) => { edits.push(text); } }, turn, 1500, "zh");
  await renderer.finish(turn, outcome);
  assert.ok(edits.at(-1)!.startsWith(status));
  assert.deepEqual(sends.slice(1), chunks.map(toSafeHtml));
  assert.ok(sends.at(-1)!.endsWith("TAIL"));
  if (outcome !== "completed") assert.ok(sends[1]!.startsWith(status));
});
test("authorization rejects all non-private and non-whitelisted users", () => {
  const allowed = new Set([123]);
  assert.equal(isAuthorized({ type: "private" }, { id: 123 }, allowed), true);
  for (const type of ["group", "supergroup", "channel"]) assert.equal(isAuthorized({ type }, { id: 123 }, allowed), false);
  assert.equal(isAuthorized({ type: "private" }, { id: 456 }, allowed), false);
  assert.equal(isAuthorized(undefined, { id: 123 }, allowed), false);
  assert.equal(isAuthorized({ type: "private" }, undefined, allowed), false);
});
const botInfo: Bot["botInfo"] = { id: 42, is_bot: true, first_name: "fixture", username: "fixture_bot", can_join_groups: false,
  can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
  has_topics_enabled: false, allows_users_to_create_topics: false, supports_guest_queries: false,
  needs_inline_query_location: false, has_topic_sidebar: false, can_manage_bots: false, supports_join_request_queries: false };
function mockTelegram(t: Parameters<typeof setup>[0]) {
  const h = setup(t), ui = createTelegramBot({ token: "42:offline-test-only", allowedIds: new Set([1]) }, h.manager,
    () => ({ version: "1.5.22", pid: h.client.pid, connected: h.client.connected }));
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  let next = 100, updateId = 1;
  ui.bot.botInfo = botInfo;
  ui.bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as unknown as Record<string, unknown> });
    const result = method === "sendMessage" ? { message_id: next++, date: 0, chat: { id: 1, type: "private" }, text: (payload as { text?: string }).text }
      : true;
    return { ok: true, result } as Awaited<ReturnType<typeof _prev>>;
  });
  t.after(() => ui.dispose());
  const message = (text: string, user = 1, type = "private") => ui.bot.handleUpdate({
    update_id: updateId++, message: { message_id: updateId, date: 0, chat: { id: user, type }, from: { id: user, is_bot: false, first_name: "test", language_code: "zh" }, text,
      entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] : [] },
  } as Update);
  const callback = (data: string, messageId: number, user = 1) => ui.bot.handleUpdate({
    update_id: updateId++, callback_query: { id: String(updateId), chat_instance: "test", from: { id: user, is_bot: false, first_name: "test", language_code: "zh" }, data,
      message: { message_id: messageId, date: 0, chat: { id: user, type: "private" }, text: "menu" } },
  } as Update);
  return { ...h, ui, calls, message, callback, lastId: () => next - 1 };
}
test("grammy middleware gates messages and callbacks without touching ACP or Telegram", async t => {
  const h = mockTelegram(t);
  await h.message("hello", 2); await h.message("/new", 1, "group"); await h.callback("p:deadbeef:0", 1, 2);
  assert.equal(h.launches(), 0); assert.equal(h.calls.length, 0);
  await h.message("/help"); assert.equal(h.calls[0]?.method, "sendMessage");
  await h.ui.registerCommands();
  assert.deepEqual(h.calls.find(c => c.method === "setMyCommands")?.payload.commands, COMMANDS);
});
test("real command handlers use dynamic menus; stale message/version callbacks cannot change config", async t => {
  const h = mockTelegram(t);
  await h.message("/model"); const oldId = h.lastId();
  await h.message("/model"); const currentId = h.lastId();
  await h.callback("m:1", oldId);
  assert.equal(h.manager.snapshot("1").state.preferredModel, undefined);
  await h.callback("m:1", currentId);
  assert.equal(h.manager.snapshot("1").state.preferredModel, "carbon");
  await h.callback("m:2", currentId); // consumed already
  assert.equal(h.manager.snapshot("1").state.preferredModel, "carbon");
  await h.message("/effort"); const effortId = h.lastId();
  await h.message("/model orchestrator"); await h.callback("e:low", effortId);
  assert.equal(h.manager.snapshot("1").state.preferredEffort, undefined);
  await h.message("/effort");
  assert.ok(h.calls.some(c => String(c.payload.text).includes("当前模型不支持独立调整思考档位")));
  await h.message("/sessions all"); const sessionsId = h.lastId();
  await h.callback("r:0", sessionsId);
  assert.equal(h.manager.snapshot("1").state.activeSessionId, "history-11");
  await h.message("/status"); assert.ok(h.calls.some(c => String(c.payload.text).includes("CLI：1.5.22")));
});
test("multi-part command replies attach the keyboard only to the final mapped message", async t => {
  const h = mockTelegram(t);
  const sessions = Array.from({ length: 8 }, (_, index) => ({
    sessionId: "menu-session-" + index, cwd: h.cwd, title: "title".repeat(24),
    updatedAt: "date-" + "x".repeat(600),
  }));
  t.mock.method(h.manager, "listSessions", async () => sessions);
  await h.message("/sessions");
  const sends = h.calls.filter(call => call.method === "sendMessage");
  assert.ok(sends.length > 1);
  assert.ok(sends.slice(0, -1).every(call => call.payload.reply_markup === undefined));
  assert.ok(sends.at(-1)!.payload.reply_markup);
  await h.callback("r:0", h.lastId());
  assert.equal(h.manager.snapshot("1").state.activeSessionId, "menu-session-0");
  assert.ok(!h.calls.some(call => call.method === "answerCallbackQuery" && String(call.payload.text).includes("失效")));
});
test("expired configuration menus cannot mutate a session", async t => {
  const h = mockTelegram(t);
  await h.message("/model"); const messageId = h.lastId();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 11 * 60 * 1000);
  await h.callback("m:1", messageId);
  assert.equal(h.manager.snapshot("1").state.preferredModel, undefined);
  assert.ok(h.calls.some(c => c.method === "answerCallbackQuery" && String(c.payload.text).includes("失效")));
});
test("approval callback emits short data and single response via real bot handler", async t => {
  const h = mockTelegram(t);
  await h.message("permission");
  await until(() => h.events.some(e => e.kind === "approval" && e.approval.messageId));
  const event = h.events.find(e => e.kind === "approval")!;
  assert.equal(event.kind, "approval");
  const a = event.approval;
  await h.callback("p:" + a.token + ":0", a.messageId!);
  await h.callback("p:" + a.token + ":0", a.messageId!);
  assert.equal(h.sent.filter(f => f.id === a.request.rpcId && f.result).length, 1);
  assert.ok(h.calls.some(c => c.method === "answerCallbackQuery" && c.payload.text === "该审批已处理或已失效"));
});
test("cancel while approval card send is delayed still removes its eventual keyboard", async t => {
  const h = mockTelegram(t);
  let unblock!: () => void, waiting = false;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendMessage" && String((payload as { text?: string }).text).startsWith("Run command")) {
      waiting = true; await gate;
    }
    return prev(method, payload, signal);
  });
  try {
    await h.message("permission"); await until(() => waiting);
    await h.message("/cancel");
  } finally { unblock(); }
  await until(() => h.calls.some(c => c.method === "editMessageText" && String(c.payload.text).includes("操作已失效")));
  const edit = h.calls.find(c => c.method === "editMessageText" && String(c.payload.text).includes("操作已失效"))!;
  assert.deepEqual(edit.payload.reply_markup, { inline_keyboard: [] });
});
test("logs are closed-schema and permission summaries redact common credentials", () => {
  const lines: string[] = [], original = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
  try { log("backend_reset", { pid: 12, ...({ text: "prompt-secret", token: "token-secret", error: "https://accounts.google.com" } as {}) }); }
  finally { console.log = original; }
  assert.ok(!lines.join().includes("secret")); assert.ok(!lines.join().includes("http"));
  const result = redact("command --api_key=SUPERSECRET password='private value' Bearer abc.def https://accounts.google.com/oauth?code=foo");
  for (const secret of ["SUPERSECRET", "private value", "abc.def", "https://"]) assert.ok(!result.includes(secret));
  assert.ok(!redact('--token HIDDEN {"api_key":"HIDDEN"}').includes("HIDDEN"));
});
