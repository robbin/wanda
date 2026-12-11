import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Bot } from "grammy";
import type { Update } from "grammy/types";
import { PI_CAPABILITIES, type AgentBackend, type SessionUsageStats } from "../src/backend/types.js";
import type { AcpConfigOption, ElicitationRequest, PermissionRequest, PromptResult, RpcId, SessionUpdate } from "../src/backend/types.js";
import { SessionManager, type IsolatedTaskOptions } from "../src/bridge/session/manager.js";
import { StateStore } from "../src/bridge/state-store.js";
import { createTelegramBot, type BotServices } from "../src/telegram/bot.js";
import { ReviewService } from "../src/bridge/review/review.js";
import { t as text, type Locale } from "../src/i18n.js";
import { temp, until } from "./helpers.js";
import { mockTelegram, type TelegramCall } from "./telegram-helpers.js";
import { piSetup } from "./pi-helpers.js";
import { idleClock } from "./hibernation-helpers.js";

// In-memory backend plus a fully intercepted Telegram API: no CLI/model/network access.
function backend() {
  const updates = new Set<(id: string, update: SessionUpdate) => void>();
  const permissions = new Set<(req: PermissionRequest) => void>();
  const questions = new Set<(req: ElicitationRequest) => void>();
  const disconnects = new Set<(reason: string, id?: string) => void>();
  const sessions = new Map<string, AcpConfigOption[]>(), pending = new Map<string, (result: PromptResult) => void>();
  const created: Array<Parameters<AgentBackend["newSession"]>[1]> = [], closed: string[] = [];
  const answers: Array<{ id: RpcId; outcome: unknown }> = [], statsCalls: string[] = [];
  let resumed = 0, connections = 0, rpc = 0;
  const stats: SessionUsageStats = { sessionId: "pi-1", userMessages: 2, assistantMessages: 3, totalMessages: 9,
    toolCalls: 4, toolResults: 4, tokens: { input: 1000, output: 200, cacheRead: 300, cacheWrite: 400, total: 1900 },
    cost: 0.123456, contextUsage: { tokens: 25, contextWindow: 1000, percent: 2.5 } };
  const options = (): AcpConfigOption[] => [
    { id: "model", name: "Model", type: "select", currentValue: "test/model", options: [{ value: "test/model", name: "Model" }] },
    { id: "thought_level", name: "Thinking", type: "select", currentValue: "high", options: [{ value: "high", name: "High" }] },
    { id: "mode", name: "Mode", type: "select", currentValue: "default", options: ["default", "accept-edits", "auto", "plan"].map(value => ({ value, name: value })) },
  ];
  const client: AgentBackend & Required<Pick<AgentBackend, "getSessionStats">> = {
    capabilities: PI_CAPABILITIES, connected: true,
    ensureConnected: async () => { connections++; },
    newSession: async (_cwd, opts) => {
      created.push(opts); const sessionId = "pi-" + created.length, configOptions = options();
      sessions.set(sessionId, configOptions); return { sessionId, configOptions };
    },
    resumeSession: async () => { resumed++; throw new Error("usage must not restore a session"); },
    closeSession: async id => { closed.push(id); pending.get(id)?.({ stopReason: "cancelled" }); pending.delete(id); },
    listSessions: async () => [],
    setConfigOption: async (id, key, value) => {
      const next = sessions.get(id)!.map(option => option.id === key ? { ...option, currentValue: value } : option);
      sessions.set(id, next); return next;
    },
    prompt: (id, _content, opts) => {
      opts?.onSent?.();
      return { rpcId: ++rpc, promise: new Promise(resolve => { pending.set(id, resolve); }) };
    },
    getSessionStats: async id => { statsCalls.push(id); return { ...stats, sessionId: id }; },
    cancel: async id => { pending.get(id)?.({ stopReason: "cancelled" }); pending.delete(id); },
    respondPermission: async (id, outcome) => { answers.push({ id, outcome }); },
    respondElicitation: async (id, outcome) => { answers.push({ id, outcome }); },
    onSessionUpdate: fn => { updates.add(fn); return () => { updates.delete(fn); }; },
    onPermissionRequest: fn => { permissions.add(fn); return () => { permissions.delete(fn); }; },
    onElicitationRequest: fn => { questions.add(fn); return () => { questions.delete(fn); }; },
    onDisconnect: fn => { disconnects.add(fn); return () => { disconnects.delete(fn); }; },
    forceReset: async () => { assert.fail("must not reset the pool"); },
    dispose: async () => { for (const done of pending.values()) done({ stopReason: "cancelled" }); pending.clear(); },
  };
  const permission = (sessionId = "pi-1", id: RpcId = "permission-1") => {
    const req: PermissionRequest = { rpcId: id, sessionId, toolCall: { toolCallId: "tool-1", title: "Write fixture", kind: "edit", rawInput: { path: "fixture.txt" } },
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }] };
    permissions.forEach(fn => fn(req));
  };
  const question = (sessionId = "pi-1", id: RpcId = "question-1") => questions.forEach(fn => fn({
    rpcId: id, sessionId, mode: "form", message: "Choose a fixture", requestedSchema: { type: "object", properties: {
      choice: { type: "string", enum: ["first", "second"] },
    }, required: ["choice"] },
  }));
  return { client, created, closed, pending, answers, stats, statsCalls, permission, question,
    resumed: () => resumed, connections: () => connections,
    disconnect: (id: string) => { pending.get(id)?.({ stopReason: "cancelled" }); pending.delete(id); disconnects.forEach(fn => fn("test", id)); },
  };
}

function telegram(t: TestContext, manager: SessionManager, locale: Locale, services: BotServices = {}) {
  const ui = createTelegramBot({ token: "42:offline-fixture", allowedIds: new Set([1, 2]), locale }, manager,
    () => ({ version: "1.8.0", connected: manager.client.connected ?? false }), {
      fetch: async () => { assert.fail("network forbidden"); },
      queryUsage: async () => { assert.fail("agy usage forbidden for Pi"); }, ...services,
    });
  ui.bot.botInfo = { id: 42, is_bot: true, first_name: "fixture", username: "fixture_bot" } as Bot["botInfo"];
  const calls: TelegramCall[] = [];
  let next = 100, update = 1;
  ui.bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: structuredClone(payload) as unknown as Record<string, unknown> });
    return { ok: true, result: method === "sendMessage" ? { message_id: next++, date: 0,
      chat: { id: 1, type: "private" }, text: "text" } : true } as Awaited<ReturnType<typeof _prev>>;
  });
  t.after(() => ui.dispose());
  const message = (body: string, chat = 1) => ui.bot.handleUpdate({ update_id: update++, message: {
    message_id: update, date: 0, chat: { id: chat, type: "private" }, from: { id: chat, is_bot: false, first_name: "fixture", language_code: locale },
    text: body, entities: body.startsWith("/") ? [{ type: "bot_command", offset: 0, length: body.split(/\s/)[0]!.length }] : [],
  } } as Update);
  const callback = (data: string, messageId: number, chat = 1) => ui.bot.handleUpdate({ update_id: update++, callback_query: {
    id: String(update), chat_instance: "fixture", from: { id: chat, is_bot: false, first_name: "fixture", language_code: locale }, data,
    message: { message_id: messageId, date: 0, chat: { id: chat, type: "private" }, text: "card" },
  } } as Update);
  return { ui, calls, message, callback, lastId: () => next - 1,
    lastText: () => String(calls.findLast(c => c.method === "sendMessage")?.payload.text ?? ""),
    buttons: () => (calls.findLast(c => c.method === "sendMessage")?.payload.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    }).inline_keyboard.flat(),
  };
}
function setup(t: TestContext, locale: Locale = "en", services?: BotServices) {
  const root = temp(t), cwd = resolve(root, "work"), stateFile = resolve(root, "state/state.json"); mkdirSync(cwd);
  const b = backend(), store = new StateStore(stateFile);
  const manager = new SessionManager(b.client, store, { defaultCwd: cwd, stateFile, allowedCwdRoots: [root],
    cancelTimeoutMs: 100, quietNoticeMs: 0, sessionInstructions: false, historyArchiveEnabled: false, locale });
  const ui = telegram(t, manager, locale, services);
  t.after(() => manager.dispose());
  return { ...b, ...ui, manager, store, cwd };
}

for (const locale of ["en", "zh"] as const) {
  test(`Pi /status and /usage remain read-only before/after hibernation (${locale})`, async t => {
    const h = setup(t, locale), idle = idleClock(h.manager);
    await h.message("/status"); assert.ok(h.lastText().includes(text(locale, "notLoaded")));
    assert.equal(h.created.length, 0);
    await h.manager.ensureSession("1"); await idle(1);
    await h.message("/status"); assert.ok(h.lastText().includes(text(locale, "sessionRunning")));
    await h.message("/usage"); assert.equal(h.manager["runtimes"].get("1")!.idleMs, 1000);
    await idle(2); const before = h.statsCalls.length;
    await h.message("/status"); assert.ok(h.lastText().includes(text(locale, "sessionHibernated")));
    assert.ok(h.lastText().includes(text(locale, "hibernatedOptions"))); assert.ok(!h.lastText().includes(text(locale, "notLoaded")));
    await h.message("/usage"); assert.equal(h.lastText(), text(locale, "piUsageNoSession"));
    assert.equal(h.statsCalls.length, before); assert.equal(h.resumed(), 0); assert.equal(h.created.length, 1);
    h.manager["runtimes"].delete("1"); await h.message("/status");
    assert.ok(h.lastText().includes(text(locale, "sessionHibernated"))); assert.equal(h.resumed(), 0);
  });
  test(`Pi Telegram /usage is read-only for empty and saved-but-unloaded sessions (${locale})`, async t => {
    const h = setup(t, locale);
    h.store.set("2", { defaultCwd: h.cwd, activeSessionId: "saved-pi", activeSessionBackend: "pi", updatedAt: new Date().toISOString() });
    for (const chat of [1, 2]) {
      await h.message("/usage", chat); assert.equal(h.lastText(), text(locale, "piUsageNoSession"));
    }
    assert.equal(h.created.length, 0); assert.equal(h.resumed(), 0); assert.equal(h.connections(), 0); assert.deepEqual(h.statsCalls, []);
    assert.equal(h.store.get("2")!.activeSessionId, "saved-pi");
  });
  test(`Pi Telegram /usage compact card contains session stats, not account quotas (${locale})`, async t => {
    const h = setup(t, locale); await h.manager.prompt("1", "hold");
    await h.message("/usage"); const card = h.lastText();
    assert.match(card, /test\/model/); assert.match(card, /high/); assert.match(card, /25 \/ 1000.*2\.5%/);
    for (const n of [1000, 200, 300, 400, 1900]) assert.ok(card.includes(String(n)));
    assert.match(card, locale === "en" ? /Estimated session cost: \$0\.1235/ : /估算会话费用：\$0\.1235/);
    assert.match(card, locale === "en" ? /Messages: 9 \(user 2, assistant 3\)/ : /消息：9（用户 2，助手 3）/);
    assert.match(card, locale === "en" ? /Tools: 4 calls · 4 results/ : /工具：4 次调用 · 4 条结果/);
    assert.ok(h.manager.snapshot("1").turn); assert.equal(h.created.length, 1); assert.deepEqual(h.statsCalls, ["pi-1"]);
    h.stats.contextUsage = { tokens: null, contextWindow: 1000, percent: null };
    await h.message("/usage"); assert.match(h.lastText(), /\? \/ 1000.*\?%/);
    h.stats.contextUsage = { tokens: 0, contextWindow: 1000, percent: 0 }; h.stats.cost = 0;
    await h.message("/usage"); assert.match(h.lastText(), /0 \/ 1000.*0\.0%/); assert.match(h.lastText(), /\$0\.0000/);
    delete h.stats.contextUsage; await h.message("/usage"); assert.match(h.lastText(), /\? \/ \?.*\?%/);
    t.mock.method(h.client, "getSessionStats", async () => { throw new Error("PRIVATE_BACKEND_ERROR"); });
    await h.message("/usage"); assert.equal(h.lastText(), text(locale, "piUsageFailed"));
  });
  test(`Pi Telegram /status, /provider and /mode preserve backend semantics (${locale})`, async t => {
    const h = setup(t, locale);
    await h.message("/status"); assert.match(h.lastText(), locale === "en" ? /Backend: pi/ : /后端：pi/);
    assert.ok(h.lastText().includes(text(locale, "piPoolReady"))); assert.doesNotMatch(h.lastText(), /PID|ACP|Subscription|订阅/);
    assert.equal(h.created.length, 0);
    for (const arg of ["", " api", " sub", " bogus"]) {
      await h.message("/provider" + arg); assert.equal(h.lastText(), text(locale, "piProviderUnsupported"));
    }
    assert.equal(h.created.length, 0);
    await h.message("/mode"); const plan = h.buttons().find(b => b.callback_data === "md:plan")!;
    assert.ok(plan); await h.callback(plan.callback_data, h.lastId());
    assert.equal(h.manager.snapshot("1").state.preferredMode, "plan");
    await h.message("/status"); assert.match(h.lastText(), /mode[:：] ?plan/);
    await h.message("/mode accept-edits"); assert.equal(h.manager.snapshot("1").state.preferredMode, "accept-edits");
    await h.message("/new"); assert.equal(h.manager.snapshot("1").options.find(o => o.id === "mode")?.currentValue, "accept-edits");
    await h.message("/mode"); const stale = h.lastId(); await h.message("/mode auto");
    await h.callback("md:plan", stale); assert.equal(h.manager.snapshot("1").state.preferredMode, "auto");
    assert.equal(h.calls.findLast(c => c.method === "answerCallbackQuery")?.payload.text, text(locale, "menuExpired"));
  });
  test(`Pi approval and elicitation cards complete through Telegram, reject cross-chat and duplicate actions (${locale})`, async t => {
    const h = setup(t, locale); await h.manager.prompt("1", "hold");
    h.permission(); await until(() => h.calls.some(c => c.method === "sendMessage" && String(c.payload.text).includes("Write fixture")));
    const allow = h.buttons()[0]!.callback_data, card = h.lastId();
    assert.equal(h.manager.snapshot("1").turn!.pendingApprovals.size, 1);
    await h.callback(allow, card, 2); assert.equal(h.answers.length, 0);
    await h.callback(allow, card); await h.callback(allow, card);
    assert.deepEqual(h.answers, [{ id: "permission-1", outcome: { outcome: "selected", optionId: "allow" } }]);
    assert.equal(h.manager.snapshot("1").turn!.pendingApprovals.size, 0);
    await until(() => h.calls.some(c => c.method === "editMessageText" && c.payload.message_id === card));
    const edited = h.calls.findLast(c => c.method === "editMessageText" && c.payload.message_id === card)!;
    assert.ok(String(edited.payload.text).includes(text(locale, "selected", { value: "Allow once" })));
    assert.deepEqual(edited.payload.reply_markup, { inline_keyboard: [] });
    h.question(); await until(() => h.calls.some(c => c.method === "sendMessage" && String(c.payload.text).includes("Choose a fixture")));
    const select = h.buttons()[0]!.callback_data, qcard = h.lastId();
    await h.callback(select, qcard, 2); assert.equal(h.answers.length, 1);
    await h.callback(select, qcard); await h.callback(select, qcard);
    assert.deepEqual(h.answers.at(-1), { id: "question-1", outcome: { action: "accept", content: { choice: "first" } } });
    assert.equal(h.answers.length, 2); assert.equal(h.manager.snapshot("1").turn!.pendingQuestions.size, 0);
    h.permission("pi-1", "deny"); await until(() => h.manager.snapshot("1").turn!.pendingApprovals.size === 1);
    await until(() => h.lastId() > qcard); await h.callback(h.buttons()[1]!.callback_data, h.lastId());
    assert.deepEqual(h.answers.at(-1), { id: "deny", outcome: { outcome: "selected", optionId: "deny" } });
  });
}

test("Pi /usage uses the real RPC adapter with only the offline process fixture", async t => {
  const h = piSetup(t), ui = telegram(t, h.manager, "en");
  await h.manager.ensureSession("1"); await ui.message("/usage");
  assert.match(ui.lastText(), /provider-a\/model\/one/); assert.match(ui.lastText(), /1200 \/ 10000.*12\.0%/);
  assert.match(ui.lastText(), /\$0\.0000/); assert.equal(h.launches.length, 1);
  assert.equal(h.sent().filter(f => f.type === "get_session_stats").length, 1);
  assert.equal(h.sent().filter(f => f.type === "prompt").length, 0);
});

for (const locale of ["en", "zh"] as const) test(`Pi real RPC approvals, forms and mode round-trip through Telegram (${locale})`, async t => {
  const h = piSetup(t), ui = telegram(t, h.manager, locale);
  await ui.message("/mode plan");
  assert.equal(h.manager.snapshot("1").state.preferredMode, "plan");
  assert.ok(h.sent().some(f => f.type === "prompt" && f.message === "/wanda-internal-mode plan"));
  await ui.message("/status"); assert.match(ui.lastText(), /mode[:：] ?plan/);
  await ui.message("/mode default");
  const approvalTitle = "[WANDA_APPROVAL] " + JSON.stringify({ toolName: "bash", summary: { command: "echo offline" } });
  for (const choice of ["allow_once", "allow_session", "deny"] as const) {
    const id = "approve-" + choice;
    await ui.message("dialogs:" + JSON.stringify([{ id, method: "select", title: approvalTitle, options: ["allow_once", "allow_session", "deny"] }]));
    await until(() => h.events.some(e => e.kind === "approval" && e.approval.request.rpcId === id && e.approval.messageId !== undefined));
    const approval = h.events.findLast(e => e.kind === "approval")!.approval;
    assert.ok(approval.text.includes("echo offline"));
    const data = "p:" + approval.token + ":" + ["allow_once", "allow_session", "deny"].indexOf(choice);
    await ui.callback(data, approval.messageId!, 2);
    assert.equal(h.sent().filter(f => f.type === "extension_ui_response" && f.id === id).length, 0);
    await ui.callback(data, approval.messageId!); await ui.callback(data, approval.messageId!);
    await until(() => !h.manager.snapshot("1").turn);
    assert.deepEqual(h.sent().filter(f => f.type === "extension_ui_response" && f.id === id), [{ type: "extension_ui_response", id, value: choice }]);
  }
  for (const method of ["select", "confirm", "input", "editor"] as const) {
    const id = "question-" + method;
    await ui.message("dialogs:" + JSON.stringify([{ id, method, title: "Fixture " + method,
      ...(method === "select" ? { options: ["first", "second"] } : {}) }]));
    await until(() => h.events.some(e => e.kind === "question" && e.question.request.rpcId === id && e.question.messageId !== undefined));
    const q = h.events.findLast(e => e.kind === "question")!.question;
    if (method === "input" || method === "editor") await ui.message("fixture answer");
    else await ui.callback("q:" + q.token + ":0", q.messageId!);
    await until(() => !h.manager.snapshot("1").turn);
    assert.deepEqual(h.sent().filter(f => f.type === "extension_ui_response" && f.id === id), [{ type: "extension_ui_response", id,
      ...(method === "confirm" ? { confirmed: true } : { value: method === "select" ? "first" : "fixture answer" }) }]);
  }
  await ui.message("dialogs:" + JSON.stringify([{ id: "cancel-approval", method: "select", title: approvalTitle, options: ["allow_once", "deny"] }]));
  await until(() => h.events.some(e => e.kind === "approval" && e.approval.request.rpcId === "cancel-approval" && e.approval.messageId !== undefined));
  const pending = h.events.findLast(e => e.kind === "approval")!.approval;
  await ui.message("/cancel"); await ui.callback("p:" + pending.token + ":0", pending.messageId!);
  await until(() => h.sent().some(f => f.type === "extension_ui_response" && f.id === "cancel-approval"));
  assert.deepEqual(h.sent().filter(f => f.type === "extension_ui_response" && f.id === "cancel-approval"), [{ type: "extension_ui_response", id: "cancel-approval", cancelled: true }]);
  assert.equal(h.launches.length, 1);
});

test("Pi usage query drops a response after that session disconnects", async t => {
  const h = setup(t); await h.manager.ensureSession("1");
  let finish!: (value: SessionUsageStats) => void;
  t.mock.method(h.client, "getSessionStats", () => new Promise<SessionUsageStats>(resolve => { finish = resolve; }));
  const query = h.message("/usage"); await until(() => !!finish);
  h.disconnect("pi-1"); finish(h.stats); await query;
  assert.equal(h.lastText(), text("en", "piUsageNoSession")); assert.equal(h.created.length, 1);
});

test("Pi cancellation invalidates approval/question callbacks; session disconnect is isolated", async t => {
  const h = setup(t); await h.manager.prompt("1", "hold"); await h.manager.prompt("2", "hold");
  h.permission(); h.question(); await until(() => h.calls.filter(c => c.method === "sendMessage").length >= 2);
  const buttons = h.calls.filter(c => c.method === "sendMessage").flatMap(c =>
    (c.payload.reply_markup as { inline_keyboard?: Array<Array<{ callback_data: string }>> } | undefined)?.inline_keyboard?.flat() ?? []);
  await h.message("/cancel");
  assert.deepEqual(h.answers, [{ id: "permission-1", outcome: { outcome: "cancelled" } }, { id: "question-1", outcome: { action: "cancel" } }]);
  for (const button of buttons) await h.callback(button.callback_data, 100);
  assert.equal(h.answers.length, 2); assert.ok(h.manager.snapshot("2").turn);
  h.permission("pi-1", "idle"); h.question("missing", "unknown");
  assert.deepEqual(h.answers.slice(-2), [{ id: "idle", outcome: { outcome: "cancelled" } }, { id: "unknown", outcome: { action: "decline" } }]);
  h.permission("pi-2", "other"); h.disconnect("pi-2");
  assert.equal(h.manager.snapshot("1").loaded, true); assert.equal(h.manager.snapshot("2").loaded, false);
});

for (const mode of ["full", "auto", "default", "accept-edits", "plan"] as const) test(`Pi Cron passes approvalMode at creation and fails closed outside auto: ${mode}`, async t => {
  const h = setup(t), options: IsolatedTaskOptions = { id: "fixture", name: "fixture", cwd: h.cwd, prompt: "hold", mode, timeoutSeconds: 5, source: "manual" };
  const job = h.manager.runIsolatedTask(options); await until(() => h.pending.has("pi-1"));
  assert.equal(h.created[0]!.ephemeral, true);
  assert.equal(h.created[0]!.approvalMode, mode === "full" ? "auto" : mode);
  h.permission(); h.question();
  assert.deepEqual(h.answers, [{ id: "permission-1", outcome: mode === "full" || mode === "auto"
    ? { outcome: "selected", optionId: "allow" } : { outcome: "cancelled" } }, { id: "question-1", outcome: { action: "decline" } }]);
  assert.equal(h.calls.filter(c => c.method === "sendMessage").length, 0);
  h.pending.get("pi-1")!({ stopReason: "end_turn" }); assert.equal((await job).status, "ok");
  assert.deepEqual(h.closed, ["pi-1"]); assert.equal(h.manager.snapshot("1").loaded, false);
});

test("Pi /review list and run are no longer blocked, using an injected offline review service", async t => {
  const h = setup(t); await h.ui.dispose();
  const review = new ReviewService({ ...h.manager.memoryOptions() }); let runs = 0;
  t.mock.method(review, "list", () => ({ kind: "ok" as const, proposals: [] }));
  t.mock.method(review, "run", async () => { runs++; return { kind: "ok" as const, noNew: true }; });
  const ui = telegram(t, h.manager, "en", { review });
  await ui.message("/review"); assert.equal(ui.lastText(), text("en", "reviewEmpty"));
  await ui.message("/review run"); await until(() => ui.lastText() === text("en", "reviewNoNew"));
  assert.equal(runs, 1); assert.equal(h.created.length, 0);
});

test("Pi default Telegram ReviewService is bound to Pi, never implicitly agy", async t => {
  const h = setup(t); let selected: string | undefined;
  t.mock.method(ReviewService.prototype, "run", async function(this: ReviewService) {
    selected = this.options.agentBackend; return { kind: "ok" as const, noNew: true };
  });
  await h.message("/review run"); await until(() => h.lastText() === text("en", "reviewNoNew"));
  assert.equal(selected, "pi"); assert.equal(h.created.length, 0);
});

for (const locale of ["en", "zh"] as const) test(`agy /usage and /status keep the account-quota and ACP/PID fields (${locale})`, async t => {
  let queries = 0;
  const h = mockTelegram(t, { queryUsage: async () => { queries++; return { kind: "success", groups: [] }; } }, "phase2", { locale });
  await h.message("/usage"); assert.equal(queries, 1);
  assert.equal(h.calls.findLast(c => c.method === "sendMessage")!.payload.text, text(locale, "usageEmpty"));
  await h.message("/status"); const status = String(h.calls.findLast(c => c.method === "sendMessage")!.payload.text);
  assert.match(status, /ACP[:：]/); assert.match(status, locale === "en" ? /PID: none/ : /PID：无/);
  assert.match(status, locale === "en" ? /Frontend provider: Subscription/ : /前台模式：订阅模式/);
  assert.match(status, locale === "en" ? /Backend: agy/ : /后端：agy/);
  assert.doesNotMatch(status, /RPC pool/); assert.equal(h.launches(), 0);
});
