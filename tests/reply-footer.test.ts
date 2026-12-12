import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { StateStore } from "../src/bridge/state-store.js";
import { loadConfig } from "../src/config.js";
import { t as text } from "../src/i18n.js";
import { formatReplyFooter, replyChunks, TELEGRAM_LIMIT } from "../src/telegram/formatter.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { temp, until } from "./helpers.js";
import { emitUpdate, mockTelegram, TEST_TOKEN } from "./telegram-helpers.js";

type Harness = ReturnType<typeof mockTelegram>;
const messages = (h: Harness) => h.calls.flatMap(c => typeof c.payload.text === "string" ? [c.payload.text] : []);
const last = (h: Harness) => messages(h).at(-1)!;
const preview = "⏱ 4.2s · gemini-4-neon (medium) · 28%";
async function finish(h: Harness) {
  await h.client["request"]("test/finish", { sessionId: h.manager.snapshot("1").state.activeSessionId }).promise;
  await until(() => !h.manager.snapshot("1").turn);
}

test("REPLY_FOOTER_ENABLED defaults off and accepts only exact boolean strings", t => {
  const home = temp(t), env = { TELEGRAM_BOT_TOKEN: TEST_TOKEN, TELEGRAM_ALLOWED_USER_IDS: "1" };
  assert.equal(loadConfig(env, home).replyFooterEnabled, false);
  for (const value of ["true", "false"]) assert.equal(loadConfig({ ...env, REPLY_FOOTER_ENABLED: value }, home).replyFooterEnabled, value === "true");
  for (const value of ["", "TRUE", "1", "off", " true "]) assert.throws(() => loadConfig({ ...env, REPLY_FOOTER_ENABLED: value }, home));
});

for (const locale of ["zh", "en"] as const) test(`/footer is local, bilingual and leaves pending input alone: ${locale}`, async t => {
  const h = mockTelegram(t, {}, "phase2", { languageCode: locale, messageBatchMs: 60_000 });
  await h.message("still pending");
  const before = readFileSync(h.stateFile, "utf8");
  await h.message("/footer StAtUs");
  assert.equal(last(h), text(locale, "footerOff") + "\n" + preview);
  for (const arg of ["other", "on off"]) {
    await h.message("/footer " + arg);
    assert.match(last(h), locale === "zh" ? /^用法：\/footer/ : /^Usage: \/footer/);
  }
  assert.equal(readFileSync(h.stateFile, "utf8"), before);
  for (const [command, enabled] of [["/footer", true], ["/footer STATUS", true], ["/footer", false], ["/footer On", true], ["/footer OFF", false]] as const) {
    await h.message(command);
    assert.equal(last(h), text(locale, enabled ? "footerOn" : "footerOff") + "\n" + preview);
    assert.equal(h.manager.footerEnabled("1"), enabled);
  }
  await h.message("/help");
  assert.match(last(h), locale === "zh" ? /\/footer .*回复底栏/ : /\/footer .*reply/);
  assert.equal(await h.manager.nativeCommand("1", "/footer"), false);
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0);
});

test("legacy v1 state falls back to config; topics inherit only the initial preference, including explicit false", async t => {
  const h = mockTelegram(t);
  Object.assign(h.config, { replyFooterEnabled: true });
  h.store.set("1", { defaultCwd: h.cwd, updatedAt: new Date().toISOString() });
  assert.equal(new StateStore(h.stateFile).get("1")?.footerEnabled, undefined);
  assert.equal(h.manager.footerEnabled("1"), true);
  await h.message("/footer off");
  assert.equal(h.manager.footerEnabled("1:10"), false);
  await h.message("/footer off", 1, "private", 10);
  await h.message("/footer on");
  assert.equal(h.manager.footerEnabled("1:10"), false);
  assert.equal(h.manager.snapshot("1:11").state.footerEnabled, true);
  await h.message("/footer", 1, "private", 11);
  assert.equal(h.manager.footerEnabled("1"), true);
  const persisted = new StateStore(h.stateFile);
  assert.equal(JSON.parse(readFileSync(h.stateFile, "utf8")).version, 1);
  assert.equal(persisted.get("1")?.footerEnabled, true);
  for (const key of ["1:10", "1:11"]) assert.equal(persisted.get(key)?.footerEnabled, false);
  assert.equal(h.launches(), 0);
  t.mock.method(h.store, "set", () => { throw new Error("disk full"); });
  assert.throws(() => h.manager.setFooterEnabled("1", false), /disk full/);
  assert.equal(h.manager.footerEnabled("1"), true);
});

test("/footer bypasses an in-flight session open and survives adoption", async t => {
  const h = mockTelegram(t), original = h.client.newSession.bind(h.client);
  const gate = Promise.withResolvers<void>();
  const open = t.mock.method(h.client, "newSession", async (...args: Parameters<typeof original>) => {
    await gate.promise;
    return original(...args);
  });
  const opening = h.manager.newSession("1");
  try {
    await until(() => open.mock.callCount() === 1);
    await h.message("/footer on");
    assert.equal(h.manager.footerEnabled("1"), true);
  } finally { gate.resolve(); await opening; }
  assert.equal(h.manager.footerEnabled("1"), true);
  assert.equal(new StateStore(h.stateFile).get("1")?.footerEnabled, true);
});

test("duration, optional effort and percentage-only context are compact and redacted", () => {
  assert.equal(formatReplyFooter(-400, {}), "⏱ 0.0s");
  assert.equal(formatReplyFooter(420, { model: "gpt_5<>&", contextUsage: { used: 12, size: 0 } }), "⏱ 0.4s · gpt_5<>&");
  assert.equal(formatReplyFooter(4200, { model: "gemini-4-neon", effort: "medium", contextUsage: { used: 27777, size: 100000 } }), preview);
  assert.equal(formatReplyFooter(60_000, { effort: "high", contextUsage: { used: 0, size: 100 } }), "⏱ 1m 0s · 0%");
  assert.equal(formatReplyFooter(75_000, { model: " A\n B ", effort: " " }), "⏱ 1m 15s · A B");
  assert.doesNotMatch(formatReplyFooter(1, { model: "token=PRIVATE", effort: "https://example.invalid/PRIVATE" }), /PRIVATE|example\.invalid/);
});

test("toggling during a turn neither interrupts nor prompts; footer is absent from history and the next disabled turn", async t => {
  const h = mockTelegram(t, {}, "phase2", { languageCode: "en" });
  await h.message("hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText === "partial");
  const turn = h.manager.snapshot("1").turn, count = h.sent.length;
  await h.message("/footer");
  assert.equal(h.manager.snapshot("1").turn, turn);
  assert.equal(turn?.canceling, false); assert.equal(h.sent.length, count);
  await emitUpdate(h, { sessionUpdate: "usage_update", used: 27500, size: 100000 });
  await finish(h);
  await until(() => last(h)?.startsWith("partial"));
  assert.match(last(h), /^partial\n\n<i>⏱ [\d.]+s · neon \(high\) · 28%<\/i>$/);
  const dir = join(h.cwd, "history");
  const archive = readdirSync(dir).map(file => readFileSync(join(dir, file), "utf8")).join("");
  assert.match(archive, /partial/); assert.doesNotMatch(archive, /⏱|neon|28%|\/footer/);
  await h.message("/footer off");
  await h.message("next");
  await until(() => last(h)?.startsWith("next-start"));
  assert.equal(last(h), "next-start-end");
});

test("turn-end freezes options, usage and the switch before pending delivery, model change and /new", async t => {
  const gate = Promise.withResolvers<void>();
  const h = mockTelegram(t, {}, "phase2", { languageCode: "en", api: async (method, payload) => {
    if (method === "sendMessage" && payload.text === text("en", "processing")) await gate.promise;
  } });
  h.manager.setFooterEnabled("1", true);
  try {
    await h.message("hold");
    await until(() => messages(h).includes(text("en", "processing")));
    await emitUpdate(h, { sessionUpdate: "usage_update", used: 37, size: 100 });
    await finish(h);
    await h.manager.setConfig("1", "model", "carbon");
    await h.message("/new");
    h.manager.setFooterEnabled("1", false);
    assert.equal(h.manager.snapshot("1").contextUsage, undefined);
    assert.equal(h.manager.snapshot("1").options.find(o => o.id === "model")?.currentValue, "carbon");
    assert.ok(!messages(h).some(m => m.startsWith("partial")));
  } finally { gate.resolve(); }
  await until(() => last(h)?.startsWith("partial"));
  assert.match(last(h), /<i>⏱ [\d.]+s · neon \(high\) · 37%<\/i>$/);
});

test("unloaded preferences are used, but a loaded model without thought_level never shows stale effort", async t => {
  const h = mockTelegram(t);
  h.store.set("1", { defaultCwd: h.cwd, updatedAt: new Date().toISOString(), footerEnabled: true, preferredModel: "gpt_5<>&", preferredEffort: "low" });
  const turn = new TurnTracker(() => {}, () => {}).register("s", 1);
  turn.currentSegmentText = "unloaded";
  h.manager["emit"]({ kind: "turn-start", chatKey: "1", turn });
  h.manager["emit"]({ kind: "turn-end", chatKey: "1", turn, outcome: "completed" });
  await until(() => last(h)?.startsWith("unloaded"));
  assert.match(last(h), / · gpt_5&lt;&gt;&amp; \(low\)<\/i>$/);
  await h.manager.newSession("1");
  await h.manager.setConfig("1", "model", "orchestrator");
  await h.message("hold"); await finish(h);
  await until(() => last(h)?.startsWith("partial"));
  assert.match(last(h), / · orchestrator<\/i>$/);
});

for (const outcome of ["cancelled", "failed"] as const) test(`${outcome} partial replies never show metadata`, async t => {
  const h = mockTelegram(t);
  h.manager.setFooterEnabled("1", true);
  await h.message("hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText === "partial");
  if (outcome === "cancelled") await h.message("/cancel"); else await h.client.forceReset("offline-test");
  await until(() => messages(h).some(m => m.includes("partial")));
  assert.ok(h.events.some(e => e.kind === "turn-end" && e.outcome === outcome));
  assert.doesNotMatch(messages(h).join(""), /⏱/);
});

test("scheduled, background, async and non-interactive turn output stay footer-free", async t => {
  const h = mockTelegram(t);
  h.manager.setFooterEnabled("1", true);
  const result = { status: "ok" as const, text: "scheduled result", cwd: h.cwd, durationMs: 1 };
  await h.ui.deliverScheduledResult({ id: "daily", name: "Daily", prompt: "check", enabled: true, cron: "* * * * *", mode: "full", heartbeat: false, timeoutSeconds: 300, chatId: 1, cwd: h.cwd }, result, { source: "scheduled", signal: new AbortController().signal });
  h.manager["emit"]({ kind: "bg-done", chatKey: "1", task: { id: "b", chatKey: "1", promptPreview: "bg", cwd: h.cwd, startedAt: Date.now() }, result: { ...result, text: "background result" } });
  h.manager["emit"]({ kind: "async-output", chatKey: "1", text: "async result" });
  const turn = new TurnTracker(() => {}, () => {}).register("s", 1);
  turn.currentSegmentText = "memory result";
  h.manager["emit"]({ kind: "turn-start", chatKey: "1", turn });
  h.manager["emit"]({ kind: "turn-end", chatKey: "1", turn, outcome: "completed", origin: "memory_consolidation" });
  await until(() => ["scheduled", "background", "async", "memory"].every(name => messages(h).some(m => m.includes(name + " result"))));
  assert.doesNotMatch(messages(h).join(""), /⏱/);
});

test("file-only completed turn appends the footer to the placeholder before sending the file", async t => {
  const h = mockTelegram(t);
  h.manager.setFooterEnabled("1", true);
  writeFileSync(join(h.cwd, "report.txt"), "report");
  await h.message("silent-hold");
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[[send-file: report.txt]]" } });
  await finish(h);
  await until(() => h.calls.some(c => c.method === "sendDocument"));
  assert.ok(last(h).startsWith(text("zh", "outboundCompleted", { count: 1 }) + "\n\n<i>⏱ "));
  assert.doesNotMatch(last(h), /send-file/);
});

test("HTML footer follows a closed code block without Markdown interpretation, including plain retry", async () => {
  const turn = new TurnTracker(() => {}, () => {}).register("s", 1);
  turn.currentSegmentText = "```js\n<x>\n```";
  const edits: [string, string?][] = [];
  const renderer = new ProgressRenderer({ send: async () => 1, edit: async (_, body, mode) => {
    edits.push([body, mode]);
    if (mode) throw { error_code: 400, description: "can't parse entities" };
  } }, turn);
  const footer = "⏱ 0.4s · gpt_5<>&_ (fast_mode)";
  await renderer.finish(turn, "completed", footer);
  assert.deepEqual(edits, [
    ['<pre><code class="language-js">&lt;x&gt;</code></pre>\n\n<i>⏱ 0.4s · gpt_5&lt;&gt;&amp;_ (fast_mode)</i>', "HTML"],
    [turn.currentSegmentText + "\n\n" + footer, undefined],
  ]);
});

test("entity expansion, Markdown shrinkage and oversized labels cannot bypass either length budget", () => {
  const footer = formatReplyFooter(1000, { model: "&".repeat(5000), effort: "<".repeat(5000) });
  for (const body of ["&".repeat(1000), "[link](https://example.com/" + "x".repeat(4000) + ")"]) {
    const chunks = replyChunks(body, footer);
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0]!.plain, body);
    assert.equal(chunks[1]!.plain, footer);
    assert.match(chunks[1]!.html!, /^<i>⏱ .*<\/i>$/);
    assert.ok(chunks.every(chunk => chunk.plain.length <= TELEGRAM_LIMIT && (chunk.html?.length ?? 0) <= TELEGRAM_LIMIT));
  }
});

test("edit and send limits include the footer; overflow and multi-chunk output show it exactly once, last", async () => {
  const suffix = "\n\n<i>" + preview + "</i>";
  for (const length of [3800 - suffix.length, 3801 - suffix.length, 4096 - suffix.length, 4097 - suffix.length, 4092 * 2, 9000]) {
    const turn = new TurnTracker(() => {}, () => {}).register("s", 1);
    turn.currentSegmentText = "x".repeat(length);
    const sends: string[] = [], edits: string[] = [];
    const renderer = new ProgressRenderer({ send: async body => sends.push(body), edit: async (_, body) => { edits.push(body); } }, turn);
    await renderer.finish(turn, "completed", preview);
    const inline = length + suffix.length <= 3800;
    assert.equal(sends.length === 1, inline);
    assert.ok([...sends, ...edits].every(body => body.length <= TELEGRAM_LIMIT));
    const output = inline ? edits : sends.slice(1);
    assert.equal(output.filter(body => body.includes("⏱")).length, 1);
    assert.ok(output.at(-1)?.endsWith("<i>" + preview + "</i>"));
    assert.equal(output.join("").replace(/(?:\n\n)?<i>.*<\/i>$/, ""), turn.currentSegmentText);
  }
});
