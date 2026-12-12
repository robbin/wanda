import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig, loadBrainConfig, validateKnowledgeRoot } from "../src/config.js";
import { isProtectedStatePath, protectedStatePaths } from "../src/bridge/file-safety.js";
import { prepareOutboundFile } from "../src/bridge/outbound-files.js";
import { StateStore } from "../src/bridge/state-store.js";
import { PI_CAPABILITIES } from "../src/backend/types.js";
import { ReviewService } from "../src/bridge/review/review.js";
import { t as text } from "../src/i18n.js";
import { emitUpdate, mockTelegram } from "./telegram-helpers.js";
import { temp, until } from "./helpers.js";

test("backend env defaults, Pi selection and enum validation are backwards compatible", t => {
  const root = temp(t), env = { TELEGRAM_BOT_TOKEN: "fixture", TELEGRAM_ALLOWED_USER_IDS: "1", DEFAULT_CWD: resolve(root, "work"), STATE_FILE: resolve(root, "state/state.json") };
  const defaults = loadConfig(env, root);
  assert.deepEqual([defaults.agentBackend, defaults.piBinary, defaults.piModel, defaults.piThinking, defaults.piApprovalMode], ["agy", "pi", "", "", "default"]);
  const pi = loadConfig({ ...env, AGENT_BACKEND: "pi", PI_BINARY: "offline-pi", PI_MODEL: "provider/model", PI_THINKING: "max", PI_APPROVAL_MODE: "plan" }, root);
  assert.deepEqual([pi.agentBackend, pi.piBinary, pi.piModel, pi.piThinking, pi.piApprovalMode], ["pi", "offline-pi", "provider/model", "max", "plan"]);
  for (const [key, value] of [["AGENT_BACKEND", "other"], ["PI_BINARY", " "], ["PI_THINKING", "extra"], ["PI_APPROVAL_MODE", "full"]])
    assert.throws(() => loadConfig({ ...env, [key!]: value }, root), /配置无效/);
  for (const thinking of ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"])
    assert.equal(loadConfig({ ...env, PI_THINKING: thinking }, root).piThinking, thinking);
});
test("pi-sessions protected directory/aliases block outbound and cwd/knowledge before any creation", t => {
  const root = temp(t), stateFile = resolve(root, "state/state.json"), sessions = resolve(root, "state/pi-sessions"), cwd = resolve(root, "work");
  mkdirSync(cwd);
  const env = { TELEGRAM_BOT_TOKEN: "fixture", TELEGRAM_ALLOWED_USER_IDS: "1", STATE_FILE: stateFile, DEFAULT_CWD: resolve(sessions, "nested") };
  for (const readOnly of [false, true]) {
    assert.throws(() => loadConfig(env, root, { readOnly }));
    assert.throws(() => loadBrainConfig(env, root, { readOnly }));
  }
  assert.equal(existsSync(sessions), false);
  mkdirSync(sessions, { recursive: true });
  const file = resolve(sessions, "private.jsonl"); writeFileSync(file, "private");
  const alias = resolve(cwd, "alias"); symlinkSync(sessions, alias);
  const states = protectedStatePaths(stateFile);
  for (const path of [file, sessions + ".tmp", sessions + "-wal"]) assert.equal(isProtectedStatePath(path, states), true);
  for (const path of [file, resolve(alias, "private.jsonl")])
    assert.throws(() => prepareOutboundFile(path, { baseCwd: cwd, stateFile, allowedRoots: [root] }));
  for (const path of [sessions, alias]) assert.throws(() => validateKnowledgeRoot(path, [root], stateFile, root));
});
test("state v1 retains optional backend tag and accepts missing legacy tags", t => {
  const root = temp(t), file = resolve(root, "state/state.json"), store = new StateStore(file);
  store.set("legacy", { defaultCwd: root, updatedAt: new Date().toISOString() });
  store.set("pi", { defaultCwd: root, activeSessionBackend: "pi", updatedAt: new Date().toISOString() });
  const reopened = new StateStore(file);
  assert.equal(reopened.get("legacy")!.activeSessionBackend, undefined); assert.equal(reopened.get("pi")!.activeSessionBackend, "pi");
});
test("Telegram model menus filter multiple matches and cap large current-provider lists at 20", async t => {
  const h = mockTelegram(t);
  await h.manager.ensureSession("1");
  const options = Array.from({ length: 72 }, (_, i) => ({ value: `${i < 35 ? "first" : "second"}/model-${i}`, name: `Model ${i}` }));
  await emitUpdate(h, { sessionUpdate: "config_option_update", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "second/model-71", options }] });
  const chosen: string[] = [];
  t.mock.method(h.manager, "setConfig", async (_key: string, _id: string, value: string) => { chosen.push(value); });
  const lastMenu = () => h.calls.filter(c => c.method === "sendMessage").at(-1)!;
  const buttons = () => (lastMenu().payload.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard.flat();
  await h.message("/model");
  assert.equal(buttons().length, 20); assert.equal(buttons()[0]!.text, "Model 71");
  assert.ok(buttons().every(b => Number(b.text.slice(6)) >= 35)); assert.match(String(lastMenu().payload.text), /关键词/);
  await h.callback(buttons()[0]!.callback_data, h.lastId()); assert.equal(chosen.at(-1), "second/model-71");
  await h.message("/model model-6");
  assert.equal(buttons().length, 11); assert.ok(buttons().every(b => /Model 6\d?$/.test(b.text)));
  assert.doesNotMatch(String(lastMenu().payload.text), /无唯一匹配/);
  await h.message("/model first"); assert.equal(buttons().length, 20); assert.match(String(lastMenu().payload.text), /关键词/);
  await h.message("/model does-not-exist"); assert.equal(buttons().length, 0);
});
for (const locale of ["en", "zh"] as const) test("Telegram compact routes native result to localized confirmation: " + locale, async t => {
  const h = mockTelegram(t, {}, "phase2", { locale });
  const instructions: Array<string | undefined> = [];
  t.mock.method(h.manager, "compact", async (_chat: string, text?: string) => {
    instructions.push(text); return { tokensBefore: 1200, estimatedTokensAfter: 200, summary: "do not echo full summary" };
  });
  await h.message("/compact keep decisions");
  assert.deepEqual(instructions, ["keep decisions"]);
  const text = String(h.calls.filter(c => c.method === "sendMessage").at(-1)!.payload.text);
  assert.match(text, locale === "zh" ? /已压缩/ : /Context compacted/); assert.match(text, /1200.*200/); assert.doesNotMatch(text, /full summary/);
  assert.equal(h.launches(), 0);
});
test("Telegram honors usage and fallback capabilities independently of backend branding", async t => {
  const h = mockTelegram(t, { queryUsage: async () => assert.fail("must not query agy") }, "phase2", { locale: "en" });
  const caps = h.manager.backendCapabilities();
  t.mock.method(h.manager, "backendCapabilities", () => ({ ...caps, usageQuery: "none" as const, providerFallback: false }));
  const lastText = () => String(h.calls.findLast(c => c.method === "sendMessage")?.payload.text);
  await h.message("/usage");
  assert.equal(lastText(), text("en", "notProvided"));
  await h.message("/status");
  assert.match(lastText(), /Backend: agy/);
  assert.doesNotMatch(lastText(), /Frontend provider:/);
  assert.equal(h.launches(), 0);
});
test("Pi UI queries active-session usage only, allows review and refuses agy provider fallback", async t => {
  const root = temp(t), review = new ReviewService({ defaultCwd: root, allowedRoots: [root], stateFile: resolve(root, "state/state.json") });
  const run = t.mock.method(review, "run", async () => ({ kind: "ok" as const, noNew: true }));
  const h = mockTelegram(t, { review, queryUsage: async () => { assert.fail("must not query agy"); } });
  t.mock.method(h.manager, "backendKind", () => "pi"); t.mock.method(h.manager, "backendCapabilities", () => PI_CAPABILITIES);
  const lastText = () => h.calls.findLast(c => c.method === "sendMessage")?.payload.text;
  await h.message("/usage"); assert.equal(lastText(), text("zh", "piUsageNoSession"));
  await h.message("/review run"); await until(() => lastText() === text("zh", "reviewNoNew"));
  assert.equal(run.mock.callCount(), 1);
  await h.message("/provider api"); assert.equal(lastText(), text("zh", "piProviderUnsupported"));
  assert.equal(h.manager.activeProvider(), "subscription"); assert.equal(h.launches(), 0);
  assert.equal(h.calls.filter(c => c.method === "sendMessage" && String(c.payload.text).includes("暂未开放")).length, 0);
});
