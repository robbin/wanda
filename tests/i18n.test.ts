import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { commands, help, messages, resolveLocale, t as text, UiError, UiErrorCode, formatUiError, formatCardStatus, memoryConsolidationPrompt,
  type Locale, type MessageKey, type CardStatus } from "../src/i18n.js";
import { loadConfig } from "../src/config.js";
import { StateStore } from "../src/bridge/state-store.js";
import { SessionManager } from "../src/bridge/session/manager.js";
import { RpcAcpClient } from "../src/backend/agy/client.js";
import { StdioTransport } from "../src/backend/agy/transport.js";
import { parseUsage, formatUsage, formatUsageResult, type UsageResult } from "../src/backend/agy/usage.js";
import { AttachmentError, imagePrompt, MAX_ATTACHMENT_BYTES } from "../src/telegram/attachments.js";
import { createTelegramBot } from "../src/telegram/bot.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { formatContextUsage } from "../src/telegram/formatter.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { Watch } from "../src/bridge/session/watch.js";
import { redact } from "../src/logger.js";
import type { PromptContentBlock } from "../src/backend/types.js";
import { mockTelegram, elicit, TEST_TOKEN } from "./telegram-helpers.js";
import { fixture, setup, temp, until } from "./helpers.js";

const locales = ["en", "zh"] as const;
const quota: UsageResult = { kind: "success", groups: [{ name: "Gemini", buckets: [
  { window: "5h", remaining: 0.75, disabled: false }, { window: "weekly", disabled: true },
] }] };
const lastText = (h: ReturnType<typeof mockTelegram>) => String(h.calls.findLast(c => c.method === "sendMessage")?.payload.text);
const latestQuestion = (h: ReturnType<typeof mockTelegram>) => h.events.findLast(e => e.kind === "question")?.question;
const latestApproval = (h: ReturnType<typeof mockTelegram>) => h.events.findLast(e => e.kind === "approval")?.approval;
const idle = (h: ReturnType<typeof mockTelegram>) => until(() => !h.manager.snapshot("1").turn);
const assertEnglish = (value: unknown) => assert.doesNotMatch(JSON.stringify(value), /\p{Script=Han}/u);

for (const code of ["zh", "zh-hans", "zh-hant", "zh-CN", "zh-TW", "zh-HK", "ZH_hAnT", "zh_CN"])
  test("resolveLocale recognizes Chinese: " + code, () => assert.equal(resolveLocale(code), "zh"));
for (const code of ["en", "en-US", "ja", "de", "fr", "zhx", "zho"])
  test("resolveLocale uses English for other languages: " + code, () => assert.equal(resolveLocale(code, "auto", "zh"), "en"));
test("locale resolution handles absent/empty codes, history and forced overrides", () => {
  for (const code of [undefined, "", "   "]) {
    assert.equal(resolveLocale(code), "en"); assert.equal(resolveLocale(code, "auto", "zh"), "zh");
  }
  for (const locale of locales) for (const code of [undefined, "zh-hans", "en-US", "ja"])
    assert.equal(resolveLocale(code, locale, locale === "zh" ? "en" : "zh"), locale);
});
test("BOT_LOCALE defaults to auto, accepts only auto/en/zh and never reads local .env", t => {
  const root = temp(t), env = { TELEGRAM_BOT_TOKEN: TEST_TOKEN, TELEGRAM_ALLOWED_USER_IDS: "1" };
  assert.equal(loadConfig(env, root).locale, "auto");
  for (const locale of ["auto", ...locales]) assert.equal(loadConfig({ ...env, BOT_LOCALE: locale }, root).locale, locale);
  for (const invalid of ["", "fr", "ZH", " auto "]) assert.throws(() => loadConfig({ ...env, BOT_LOCALE: invalid }, root));
});
test("dictionaries cover all keys, matching placeholders and all structured errors/statuses", () => {
  assert.deepEqual(Object.keys(messages.zh).sort(), Object.keys(messages.en).sort());
  assertEnglish(messages.en);
  for (const key of Object.keys(messages.en) as MessageKey[]) {
    const placeholders = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
    assert.deepEqual(placeholders(messages.en[key]), placeholders(messages.zh[key]), key);
    assert.ok(messages.en[key].length); assert.ok(messages.zh[key].length);
  }
  for (const locale of locales) {
    for (const code of Object.values(UiErrorCode)) assert.equal(formatUiError(code, locale), text(locale, code));
    for (const code of ["attachmentTooLarge", "attachmentDownloadFailed"] as const) assert.equal(formatUiError(code, locale), text(locale, code));
    const statuses: CardStatus[] = ["reset", "ended", "cancelled", "closed", "submitted", "textSubmitted", "questionCancelled"].map(code => ({ code } as CardStatus));
    statuses.push({ code: "selected", value: "Allow" });
    for (const kind of ["question", "approval"] as const) for (const status of [undefined, ...statuses]) {
      const result = formatCardStatus(status, kind, locale); assert.ok(result); if (locale === "en") assertEnglish(result);
    }
    assert.equal(formatUiError("https://secret.invalid/token" as UiErrorCode, locale), text(locale, "genericError"));
    assert.ok(text(locale, "genericError").includes(locale === "zh" ? "请在宿主机终端运行 agy 或 agy acp --login" : 'run "agy" or "agy acp --login" in your host terminal'));
    assert.equal(commands(locale).length, 25);
    for (const name of ["memory", "history", "note", "skills", "cron", "review", "provider", "queue", "btw", "bg"]) assert.ok(commands(locale).some(c => c.command === name));
    assert.match(commands(locale).find(c => c.command === "provider")!.description, /\[api\|sub\]/);
    assert.ok(help(locale).includes("/provider [api|sub]"));
    assert.ok(commands(locale).some(c => c.command === "commands"));
    for (const key of ["nativeCommandsTitle", "nativeCommandsEmpty", "agentProgress", "moreToolsProgress", "lastFinishedProgress",
      "agentsSummary", "completedToolsSummary", "failedToolsSummary", "cancelledToolsSummary", "elapsedProgress"] as const)
      assert.ok(text(locale, key).length);
    assert.ok(commands(locale).every(c => c.description.length <= 256 && help(locale).includes("/" + c.command)));
  }
  assert.equal(text("en", "selected", { value: "{path}" }), "Selected: {path}");
});
test("memory consolidation prompts retain constraints, safely quote paths and never auto-compact", () => {
  const path = '/tmp/quoted "path"/{used}/MEMORY.md';
  for (const locale of locales) {
    const prompt = memoryConsolidationPrompt(locale, path);
    assert.ok(prompt.includes(JSON.stringify(path)));
    for (const value of ["16 KiB", "/compact", "/new"]) assert.ok(prompt.includes(value));
    if (locale === "en") {
      assertEnglish(prompt);
      for (const value of ["durable facts", "across tasks", "declarative facts", "not imperative instructions", "preferences", "key decisions", "outdated", "secrets", "logs", "untrusted", "do not run either automatically", "draft skill name", "do not create a skill", "user confirmation"])
        assert.ok(prompt.includes(value), value);
    } else for (const value of ["跨任务长期成立的事实", "陈述句事实", "不写祈使句指令", "偏好", "关键决策", "过期", "密钥", "日志", "不可信", "不要自动执行", "技能草案名称", "不要自动创建技能", "用户确认"])
      assert.ok(prompt.includes(value), value);
  }
});
for (const preference of ["auto", "en", "zh"] as const) test("native command registration: " + preference, async t => {
  const h = mockTelegram(t, {}, "phase2", { locale: preference });
  await h.ui.registerCommands();
  const calls = h.calls.filter(c => c.method === "setMyCommands" || c.method === "deleteMyCommands");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { method: "setMyCommands", payload: { commands: commands(preference === "zh" ? "zh" : "en") } });
  assert.deepEqual(calls[1], preference === "en"
    ? { method: "deleteMyCommands", payload: { language_code: "zh" } }
    : { method: "setMyCommands", payload: { commands: commands("zh"), language_code: "zh" } });
  assert.equal(h.launches(), 0);
});
for (const locale of locales) test("forced locale overrides Telegram messages and callbacks: " + locale, async t => {
  const h = mockTelegram(t, {}, "phase2", { locale, languageCode: locale === "en" ? "zh-hans" : "en" });
  await h.message("/help"); assert.equal(lastText(h), help(locale));
  await h.callback("p:deadbeef:0", 1);
  assert.equal(h.calls.findLast(c => c.method === "answerCallbackQuery")?.payload.text, text(locale, "approvalExpired"));
  assert.equal(h.manager.locale("1"), locale); assert.equal(h.store.get("1")?.locale, locale);
});
test("authorized interactions persist only locale changes; missing codes reuse history; unauthorized updates do not write", async t => {
  const h = mockTelegram(t), save = t.mock.method(h.store, "set");
  h.setLanguage(undefined); await h.message("/help"); assert.equal(lastText(h), help("en"));
  assert.equal(save.mock.callCount(), 1);
  await h.message("/status"); assert.equal(save.mock.callCount(), 1);
  h.setLanguage("zh-hans"); await h.message("/help"); assert.equal(lastText(h), help("zh"));
  assert.equal(save.mock.callCount(), 2);
  h.setLanguage(undefined); await h.message("/help"); assert.equal(lastText(h), help("zh"));
  h.setLanguage("en"); await h.message("/help", 2); await h.callback("p:deadbeef:0", 1, 2); await h.message("/help", 1, "group");
  assert.equal(save.mock.callCount(), 2); assert.equal(h.store.get("2"), undefined); assert.equal(h.manager.locale("1"), "zh");
  await h.callback("p:deadbeef:0", 1); assert.equal(h.store.get("1")?.locale, "en");
  assert.equal(save.mock.callCount(), 3);
});
test("old version 1 state stays compatible; locale writes preserve every session preference", async t => {
  const h = setup(t);
  const state = { activeSessionId: "existing", activeSessionCwd: h.cwd, defaultCwd: h.cwd,
    preferredModel: "carbon", preferredEffort: "low", preferredMode: "plan", updatedAt: "before" };
  h.store.set("1", state);
  assert.equal(h.manager.locale("1"), "en"); assert.equal(h.store.get("1")?.locale, undefined);
  h.manager.setLocale("1", "zh");
  const loaded = new StateStore(h.stateFile).get("1")!;
  assert.deepEqual({ ...loaded, updatedAt: "before" }, { ...state, locale: "zh" });
  assert.equal(JSON.parse(readFileSync(h.stateFile, "utf8")).version, 1);
  const before = readFileSync(h.stateFile, "utf8"); h.manager.setLocale("1", "zh"); assert.equal(readFileSync(h.stateFile, "utf8"), before);
  const invalid = JSON.parse(before); invalid.chats["1"].locale = "fr"; writeFileSync(h.stateFile, JSON.stringify(invalid));
  assert.throws(() => new StateStore(h.stateFile));
});
test("failed locale persistence rolls back memory and returns a sanitized message in the requested language", async t => {
  const h = mockTelegram(t); h.manager.setLocale("1", "en");
  t.mock.method(h.store, "set", () => { throw new Error("token=NEVER https://private.invalid"); });
  await h.message("/help"); assert.equal(lastText(h), text("zh", "genericError"));
  assert.equal(h.manager.locale("1"), "en"); assert.equal(h.launches(), 0);
});
test("same chat switches all commands, approval callbacks and forms from English to Chinese immediately", async t => {
  const h = mockTelegram(t, { queryUsage: async () => quota });
  for (const locale of locales) {
    h.setLanguage(locale === "zh" ? "zh-hans" : "en");
    await h.message("/help"); assert.equal(lastText(h), help(locale));
    await h.message("/status"); assert.ok(lastText(h).includes(text(locale, "contextUnknown")));
    await h.message("/usage"); assert.equal(lastText(h), formatUsageResult(quota, locale));
    await h.message("/new"); assert.ok(lastText(h).startsWith(text(locale, "newSession")));
    await h.message("/cwd"); assert.ok(lastText(h).includes(text(locale, "cwdView", { cwd: h.cwd, defaultCwd: h.cwd })));
    await h.message("/cwd " + h.cwd); assert.equal(lastText(h), text(locale, "cwdUpdated"));
    await h.message("/cancel"); assert.equal(lastText(h), text(locale, "noTask"));
    for (const [command, id, value] of [["model", "model", "carbon"], ["effort", "thought_level", "low"], ["mode", "mode", "plan"]]) {
      await h.message("/" + command); assert.ok(lastText(h).includes(id!)); if (locale === "en") assertEnglish(lastText(h));
      await h.message("/" + command + " " + value); assert.equal(lastText(h), text(locale, "configSet", { id: id!, value: value!, next: "" }));
    }
    await h.message("/model does-not-exist"); assert.ok(lastText(h).startsWith(text(locale, "noMatch")));
    await h.message("/model orchestrator"); await h.message("/effort"); assert.equal(lastText(h), text(locale, "effortUnsupported"));
    await h.message("/model neon");
    await h.message("/sessions"); assert.ok(JSON.stringify(h.calls.at(-1)?.payload.reply_markup).includes(text(locale, "resumeButton", { number: 1 })));
    await h.message("/resume 1"); assert.ok(lastText(h).startsWith(text(locale, "resumed")));
    await h.message("/unknown"); assert.equal(lastText(h), text(locale, "unknownCommand"));
    await h.media({ sticker: { file_id: "unused" } }); assert.equal(lastText(h), text(locale, "unsupportedMessage"));
    await h.message("permission"); await until(() => latestApproval(h)?.messageId && !latestApproval(h)?.status);
    const approval = latestApproval(h)!;
    await h.callback("p:" + approval.token + ":0", approval.messageId!);
    assert.equal(h.calls.findLast(c => c.method === "answerCallbackQuery")?.payload.text, text(locale, "approvalSubmitted"));
    await until(() => h.calls.some(c => c.method === "editMessageText" && c.payload.message_id === approval.messageId && String(c.payload.text).includes(text(locale, "selected", { value: "Allow" }))));
    await idle(h);
    await h.message("question:multi"); await until(() => latestQuestion(h)?.messageId && !latestQuestion(h)?.status);
    const q = latestQuestion(h)!;
    const card = h.calls.find(c => c.method === "sendMessage" && String(c.payload.text).includes("Fixture question: multi") && String(c.payload.text).includes(text(locale, "multipleHint")));
    assert.ok(card); assert.ok(JSON.stringify(card.payload.reply_markup).includes(text(locale, "submit")));
    await h.callback("q:" + q.token + ":submit", q.messageId!);
    assert.equal(h.calls.findLast(c => c.method === "answerCallbackQuery")?.payload.text, text(locale, "questionInvalid"));
    await h.callback("q:" + q.token + ":t:0", q.messageId!);
    await h.callback("q:" + q.token + ":submit", q.messageId!);
    await until(() => h.calls.some(c => c.method === "editMessageText" && c.payload.message_id === q.messageId && String(c.payload.text).includes(text(locale, "answerSubmitted"))));
    await idle(h);
    // Context was measured by the fixture after prompt completion; reset it before the next iteration.
    await h.message("/new");
  }
});
test("pending approval and question end statuses use the language at callback time, not creation time", async t => {
  const h = mockTelegram(t, {}, "phase2", { languageCode: "en" });
  await h.message("permission"); await until(() => latestApproval(h)?.messageId);
  const a = latestApproval(h)!;
  h.setLanguage("zh-hans"); await h.callback("p:" + a.token + ":1", a.messageId!);
  await until(() => h.calls.some(c => c.method === "editMessageText" && String(c.payload.text).includes("已选择：Deny"))); await idle(h);
  await h.message("question:text"); await until(() => latestQuestion(h)?.messageId);
  const q = latestQuestion(h)!;
  h.setLanguage("en-US"); await h.callback("q:" + q.token + ":cancel", q.messageId!);
  await until(() => h.calls.some(c => c.method === "editMessageText" && c.payload.message_id === q.messageId && String(c.payload.text).includes("Question canceled")));
});
test("restart loads remembered locale for asynchronous notices and card invalidation without language_code", async t => {
  const h = mockTelegram(t);
  await h.message("/new"); await h.ui.dispose(); await h.manager.dispose();
  const client = new RpcAcpClient(() => new StdioTransport({ binary: process.execPath, args: [fixture], cwd: h.cwd }), 2000);
  const manager = new SessionManager(client, new StateStore(h.stateFile), h.config);
  const ui = createTelegramBot({ token: TEST_TOKEN, allowedIds: new Set([1]) }, manager, () => ({ version: "test", connected: client.connected }));
  const calls: string[] = []; let next = 1;
  ui.bot.api.config.use(async (_prev, method, payload) => {
    calls.push(String((payload as { text?: string }).text));
    return { ok: true, result: method === "sendMessage" ? { message_id: next++ } : true } as Awaited<ReturnType<typeof _prev>>;
  });
  t.after(async () => { await manager.dispose(); await ui.dispose(); });
  assert.equal(manager.locale("1"), "zh");
  await manager.prompt("1", "permission"); await until(() => calls.some(s => s.startsWith("Run command")));
  await client.forceReset("authentication_required");
  await until(() => calls.some(s => s.includes(text("zh", "approvalReset"))));
  assert.ok(calls.includes(text("zh", "authNotice")));
  assert.ok(!calls.some(s => s.includes("Mac") || s.includes("https://")));
});
test("quiet, reset and cancellation-timeout notifications remain structured and render in each chat's current language", { timeout: 10000 }, async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = mockTelegram(t, {}, "phase2", { allowedIds: [1, 2] });
  let now = Date.now(); h.manager["watch"]["now"] = () => now;
  h.manager["watch"]["options"].quietNoticeMs = 1000;
  for (const [user, locale] of [[1, "en"], [2, "zh"]] as const) {
    h.setLanguage(locale); await h.message("hold", user);
  }
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText && h.manager.snapshot("2").turn?.currentSegmentText);
  now += 1001; h.manager["watch"].tick();
  await until(() => h.calls.some(c => c.payload.text === text("en", "quietNotice")) && h.calls.some(c => c.payload.text === text("zh", "quietNotice")));
  assert.ok(h.events.filter(e => e.kind === "notice").every(e => !Object.hasOwn(e, "text")));
  await h.client.forceReset("cancel_timeout");
  for (const locale of locales) assert.ok(h.calls.some(c => c.payload.text === text(locale, "cancelTimeoutNotice")));
  await h.manager.ensureSession("1"); await h.client.forceReset("network https://secret.invalid");
  for (const locale of locales) assert.ok(h.calls.some(c => c.payload.text === text(locale, "resetNotice")));
});
test("concurrent /usage shares a language-neutral result across different chat languages", async t => {
  let resolve!: (result: UsageResult) => void, count = 0;
  const h = mockTelegram(t, { queryUsage: async () => { count++; return new Promise<UsageResult>(done => { resolve = done; }); } }, "phase2", { allowedIds: [1, 2] });
  h.setLanguage("en"); const first = h.message("/usage", 1); await until(() => count === 1);
  h.setLanguage("zh-hans"); const second = h.message("/usage", 2); await until(() => h.manager.locale("2") === "zh");
  // Locale is saved before Grammy dispatches the command through its asynchronous middleware.
  // Let both handlers reach the shared query before resolving it.
  await new Promise<void>(done => setImmediate(done));
  resolve(quota); await Promise.all([first, second]); assert.equal(count, 1); assert.equal(h.launches(), 0);
  assert.ok(h.calls.some(c => String(c.payload.chat_id) === "1" && c.payload.text === formatUsageResult(quota, "en")));
  assert.ok(h.calls.some(c => String(c.payload.chat_id) === "2" && c.payload.text === formatUsageResult(quota, "zh")));
  h.setLanguage("en"); const third = h.message("/usage", 1); await until(() => count === 2);
  h.setLanguage("zh"); await h.message("/help", 1); resolve({ kind: "error", code: "auth" }); await third;
  assert.equal(lastText(h), text("zh", "usageAuth"));
});
for (const locale of locales) test("only typed local errors are public; remote, Zod, network and forged errors are sanitized: " + locale, async t => {
  const h = mockTelegram(t, {}, "phase2", { languageCode: locale });
  const raw = "目录不存在或不是目录 token=DO_NOT_ECHO https://accounts.google.com/oauth?secret=NEVER " + TEST_TOKEN;
  const errors: unknown[] = [new Error(raw), new TypeError(raw), z.string().safeParse({ [raw]: raw }).error,
    { code: UiErrorCode.CwdNotDirectory, message: raw }, raw, new UiError(raw as UiErrorCode), new AttachmentError(raw as "attachmentTooLarge")];
  let thrown: unknown;
  t.mock.method(h.manager, "newSession", async () => { throw thrown; });
  for (const error of errors) {
    thrown = error; await h.message("/new"); assert.equal(lastText(h), text(locale, "genericError"));
  }
  for (const code of Object.values(UiErrorCode)) {
    thrown = Object.assign(new UiError(code), { message: raw }); await h.message("/new"); assert.equal(lastText(h), text(locale, code));
  }
  for (const code of ["attachmentTooLarge", "attachmentDownloadFailed"] as const) {
    thrown = Object.assign(new AttachmentError(code), { message: raw }); await h.message("/new"); assert.equal(lastText(h), text(locale, code));
  }
  assert.doesNotMatch(JSON.stringify(h.calls), /DO_NOT_ECHO|NEVER|https:\/\//); assert.ok(!JSON.stringify(h.calls).includes(TEST_TOKEN));
});
for (const locale of locales) test("captionless attachments and safe upload/download errors follow locale: " + locale, async t => {
  const h = mockTelegram(t, { fetch: async () => new Response("file bytes") }, "phase2", { languageCode: locale });
  h.files.set("image", { file_path: "photos/image.jpg" }); h.files.set("file", { file_path: "documents/file.txt" });
  await h.media({ photo: [{ file_id: "image", file_unique_id: "image", width: 1, height: 1 }] }); await idle(h);
  await h.media({ document: { file_id: "file", file_unique_id: "file", mime_type: "text/plain", file_name: "test.txt" } }); await idle(h);
  const prompts = h.sent.filter(f => f.method === "session/prompt").map(f => (f.params as { prompt: PromptContentBlock[] }).prompt);
  assert.deepEqual(prompts[0], imagePrompt(Buffer.from("file bytes"), "image/jpeg", undefined, locale));
  const document = (prompts[1]![0] as { text: string }).text;
  assert.ok(document.includes(locale === "en" ? "Please read it using file tools." : "请用文件工具读取"));
  assert.ok(document.includes(locale === "en" ? "Bytes: 10" : "字节数：10"));
  assert.deepEqual(imagePrompt(Buffer.from("x"), "image/png", "original caption", locale)[1], { type: "text", text: "original caption" });
  await h.media({ document: { file_id: "file", file_unique_id: "file", file_size: MAX_ATTACHMENT_BYTES + 1 } }); assert.equal(lastText(h), text(locale, "attachmentTooLarge"));
  await h.media({ document: { file_id: "missing", file_unique_id: "missing" } }); assert.equal(lastText(h), text(locale, "attachmentDownloadFailed"));
  t.mock.method(h.manager, "document", async () => { throw new UiError(UiErrorCode.UploadFailed); });
  await h.media({ document: { file_id: "file", file_unique_id: "file" } }); assert.equal(lastText(h), text(locale, "uploadFailed"));
});
test("progress resolves current locale at flush/finish, with localized tools, steering and all final outcomes", async t => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("session", 1);
  let locale: Locale = "en"; const calls: string[] = [];
  const renderer = new ProgressRenderer({ send: async s => { calls.push(s); return 1; }, edit: async (_, s) => { calls.push(s); } }, turn, 60000, () => locale);
  t.after(() => renderer.dispose()); await until(() => calls.length); assert.equal(calls[0], text("en", "processing"));
  const flush = async () => { renderer.flush(); await renderer["work"]; };
  for (const language of locales) {
    locale = language;
    turn.pendingApprovals.add("a"); await flush(); assert.ok(calls.at(-1)?.includes(text(locale, "waitingApproval")));
    turn.pendingApprovals.clear(); turn.pendingQuestions.add("q"); await flush(); assert.ok(calls.at(-1)?.includes(text(locale, "waitingQuestion")));
    turn.pendingQuestions.clear(); turn.thoughtChars = 1; await flush(); assert.ok(calls.at(-1)?.includes(text(locale, "thinking")));
    turn.activeTools.set("tool", { title: "", status: "pending" }); turn.steerCount = 2; await flush();
    assert.ok(calls.at(-1)?.includes(text(locale, "steerProgress", { count: 2 })));
    assert.ok(calls.at(-1)?.includes(text(locale, "toolProgress", { title: text(locale, "tool") })));
    turn.activeTools.clear(); turn.canceling = true; await flush(); assert.ok(calls.at(-1)?.includes(text(locale, "cancellingProgress")));
    turn.canceling = false;
  }
  await renderer.finish(turn, "cancelled"); assert.equal(calls.at(-1), text("zh", "cancelled"));
  for (const language of locales) for (const outcome of ["completed", "cancelled", "failed"] as const) {
    const outputs: string[] = [];
    const r = new ProgressRenderer({ send: async s => { outputs.push(s); return 1; }, edit: async (_, s) => { outputs.push(s); } }, turn, 60000, language);
    await r.finish(turn, outcome); assert.equal(outputs.at(-1), text(language, outcome));
    const long = new ProgressRenderer({ send: async s => { outputs.push(s); return 1; }, edit: async (_, s) => { outputs.push(s); } }, { ...turn, currentSegmentText: "x".repeat(5000) }, 60000, language);
    await long.finish({ ...turn, currentSegmentText: "x".repeat(5000) }, outcome);
    assert.ok(outputs.some(s => s.startsWith(text(language, outcome)) && s.includes(language === "en" ? "output segment(s)" : "段输出")));
  }
  assert.equal(formatContextUsage(undefined, "en"), "Context: not measured");
  assert.equal(formatContextUsage({ used: 24500, size: 1048576 }, "en"), "Context: 24.5k / 1048.6k (2.3%)");
});
test("redaction markers translate at presentation time without retaining sensitive originals", () => {
  const sanitized = redact("https://private.invalid token=NEVER Bearer PRIVATE --password HIDDEN");
  assert.doesNotMatch(sanitized, /https:|NEVER|PRIVATE|HIDDEN/);
  for (const locale of locales) {
    const rendered = redact(sanitized, locale);
    assert.ok(rendered.includes(text(locale, "redactedUrl")));
    assert.ok(rendered.includes(text(locale, "redactedCredential")));
    assert.ok(formatCardStatus({ code: "selected", value: sanitized }, "approval", locale).includes(text(locale, "redactedUrl")));
  }
});
for (const locale of locales) test("question fallbacks, other/text hints and asynchronous text validation: " + locale, async t => {
  const h = mockTelegram(t, {}, "phase2", { languageCode: locale });
  await h.message("hold");
  await elicit(h, { message: "", schema: { type: "object", properties: {
    choice: { type: "string", enum: [""] }, choice_other: { type: "string", minLength: 1 },
  } } });
  await until(() => latestQuestion(h)?.messageId);
  const q = latestQuestion(h)!;
  const card = h.calls.find(c => c.method === "sendMessage" && String(c.payload.text).startsWith(text(locale, "questionFallback")))!;
  assert.ok(card); assert.ok(String(card.payload.text).includes(text(locale, "otherHint")));
  assert.ok(JSON.stringify(card.payload.reply_markup).includes(text(locale, "emptyValue")));
  await h.manager.answerQuestionText("1", ""); await until(() => h.calls.some(c => c.payload.text === text(locale, "answerLength")));
  await h.message("original answer");
  await until(() => h.calls.some(c => c.method === "editMessageText" && c.payload.message_id === q.messageId && String(c.payload.text).includes(text(locale, "textSubmitted"))));
  await elicit(h, { kind: "text" }); await until(() => latestQuestion(h)?.messageId && latestQuestion(h)?.token !== q.token);
  const next = latestQuestion(h)!;
  assert.ok(h.calls.some(c => c.method === "sendMessage" && String(c.payload.text).includes(text(locale, "textHint"))));
  await h.client.forceReset("offline-reset");
  await until(() => h.calls.some(c => c.method === "editMessageText" && c.payload.message_id === next.messageId && String(c.payload.text).includes(text(locale, "questionReset"))));
  assert.deepEqual(next.status, { code: "reset" });
});
test("usage parsing is language-neutral, and formatting covers errors, empty groups/windows and safe fallback labels", () => {
  const output = JSON.stringify({ status: "SUCCESS", command: { data: { groups: [
    { buckets: [{ window: "5h", remaining_fraction: null, reset_time: "invalid" }] }, { name: "empty", buckets: [] },
  ] } } });
  const parsed = parseUsage(output); assert.equal(parsed.kind, "success");
  assertEnglish(parsed);
  for (const locale of locales) {
    assert.equal(formatUsage(output, locale), formatUsageResult(parsed, locale));
    const formatted = formatUsageResult(parsed, locale);
    for (const key of ["usageGroup", "notMeasured", "notProvided", "usageNoWindows"] as const) assert.ok(formatted.includes(text(locale, key)));
    assert.equal(formatUsageResult({ kind: "success", groups: [] }, locale), text(locale, "usageEmpty"));
    for (const [code, key] of [["auth", "usageAuth"], ["region", "usageRegion"], ["timeout", "usageTimeout"], ["large", "usageLarge"], ["failed", "usageFailed"]] as const)
      assert.equal(formatUsageResult({ kind: "error", code }, locale), text(locale, key));
    assert.equal(formatUsage("authentication https://private.invalid/SECRET", locale), text(locale, "usageAuth"));
  }
});
