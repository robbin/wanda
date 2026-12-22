import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { PromptCommandRegistry, sanitizeChatHistoryBlocks, sanitizeSlashText } from "../src/backend/agy/prompt-sanitize.js";
import { scanHistory } from "../src/bridge/memory/history.js";
import { memoryConsolidationPrompt, skillDraftPrompt } from "../src/bridge/session/prompts.js";
import { MEMORY_FLUSH_PROMPT } from "../src/bridge/session/manager.js";
import { setup, until } from "./helpers.js";
import { busySetup } from "./busy-helpers.js";

test("only standalone known slash commands change, preserving case and surrounding Unicode prose", () => {
  const names = ["teamwork", "swarm", "plan", "compact", "goal", "schedule", "browser", "grill-me", "learn", "boost", "review"];
  assert.equal(sanitizeSlashText(names.map(n => "/" + n).join(" ")), names.map(n => "／" + n).join(" "));
  assert.equal(sanitizeSlashText("用/TeamWork启动，`/GRILL-me` (/PLAN). /unknown"), "用／TeamWork启动，`／GRILL-me` (／PLAN). /unknown");
  assert.equal(sanitizeSlashText("ordinary text"), "ordinary text");
  const unchanged = ["https://例子.测试/teamwork?next=/swarm", "https://[::1]/plan", "https://host/?q=/goal#x=/learn",
    "file:///home/u/review", "/项目/swarm", "/home/u/teamwork", "/swarm/board.jsonl", "~/plan", "./plan", "a/plan",
    "/plan.md", "/plan.中文", "/plan.４", "/plan/", "/plan-more", "/plan:other", "/plan:other.txt", "/unknown"].join(" ");
  assert.equal(sanitizeSlashText(unchanged), unchanged);
  const dotted = "word.".repeat(20_000);
  assert.equal(sanitizeSlashText(dotted + " /plan"), dotted + " ／plan");
});

test("JSON command escapes round-trip exact memory, including literal fullwidth slashes and backslashes", () => {
  const registry = new PromptCommandRegistry();
  registry.observe("s", [{ name: "ns:run" }]);
  const original = { memory: "Prefers /plan but not ／plan. Keep \\u002f and \\/plan.",
    events: ["/compact /Ns:Run", "https://例子.测试/plan?next=/compact", "/项目/plan", "/plan.md"] };
  const sanitized = registry.sanitize("s", JSON.stringify(original), "json");
  assert.ok(sanitized.includes("Prefers \\u002fplan but not ／plan"));
  assert.ok(sanitized.includes("\\u002fcompact \\u002fNs:Run"));
  for (const value of original.events.slice(1)) assert.ok(sanitized.includes(value));
  assert.deepEqual(JSON.parse(sanitized), original);
  assert.equal(registry.sanitize("s", "/plan"), "／plan");
});

test("only consecutive complete chat history prefixes change, never examples in user prose or code", () => {
  const block = "<chat-history-summary>/plan</chat-history-summary>";
  const prefix = " \t\n" + block + "\n\n" + block;
  const user = "\n\n用户正文 /plan " + block;
  const expected = prefix.replaceAll("/plan", "／plan") + user;
  assert.equal(sanitizeChatHistoryBlocks(prefix + user), expected);
  assert.equal(sanitizeChatHistoryBlocks(expected), expected);
  for (const input of [user, "/compact " + block, "```xml\n" + block + "\n```", "<chat-history-summary>/compact"])
    assert.equal(sanitizeChatHistoryBlocks(input), input);
});

test("command snapshots normalize raw ACP names, replace old entries and isolate sessions", () => {
  const registry = new PromptCommandRegistry(), long = "x".repeat(128);
  registry.observe("one", [null, {}, { name: 1 }, { name: "" }, { name: "bad cmd" }, { name: "a::b" },
    { name: " //Ns:Cmd " }, { name: "/Demo" }, { name: long }, { name: long + "x" }]);
  registry.observe("one", null);
  assert.equal(registry.sanitize("one", "/NS:Cmd /demo /plan"), "／NS:Cmd ／demo ／plan");
  assert.equal(registry.sanitizeChatHistory("one", "<chat-history-summary>/ns:cmd</chat-history-summary>/demo"),
    "<chat-history-summary>／ns:cmd</chat-history-summary>/demo");
  assert.equal(registry.sanitize("two", "/demo /plan"), "/demo ／plan");
  assert.ok(registry.commandsFor("one").has(long));
  for (const bad of ["bad cmd", "a::b", long + "x"]) assert.equal(registry.commandsFor("one").has(bad), false);
  registry.observe("one", []);
  assert.equal(registry.sanitize("one", "/demo /plan"), "/demo ／plan");
});

test("registry bounds retained commands and sessions, and forgets closed and reset sessions", () => {
  const registry = new PromptCommandRegistry();
  registry.observe("first", Array.from({ length: 600 }, (_, i) => ({ name: "cmd" + i })));
  assert.equal(registry.commandsFor("first").size, 512);
  assert.equal(registry.sanitize("first", "/cmd0 /cmd599 /plan"), "／cmd0 /cmd599 ／plan");
  for (let i = 0; i < 512; i++) registry.observe(String(i), [{ name: "cmd" + i }]);
  assert.equal(registry.sanitize("first", "/cmd0"), "/cmd0");
  assert.equal(registry.sanitize("0", "/cmd0"), "／cmd0");
  registry.delete("0");
  assert.equal(registry.sanitize("0", "/cmd0"), "/cmd0");
  assert.equal(registry.sanitize("511", "/cmd511"), "／cmd511");
  registry.clear();
  assert.equal(registry.sanitize("511", "/cmd511 /swarm"), "/cmd511 ／swarm");
});

const prompts = (h: ReturnType<typeof setup>) => h.sent.filter(f => f.method === "session/prompt")
  .map(f => (f.params as { prompt: { text: string }[] }).prompt[0]!.text);
const idle = (h: ReturnType<typeof setup>) => until(() => !h.manager.snapshot("1").turn);

test("AGY observes raw advertisements before session/new completes and before bridge command filtering", async t => {
  const h = setup(t, { mode: "native-commands" });
  const { sessionId } = await h.client.newSession(h.cwd);
  assert.equal(h.client.sanitizeInjectedContext(sessionId, "/Mixed-Case"), "／Mixed-Case");
  const advertise = (sessionId: string) => h.client["receive"]({ jsonrpc: "2.0", method: "session/update", params: {
    sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "new" }, { name: "/ns:cmd" }] },
  } });
  advertise(sessionId); advertise("other");
  assert.equal(h.client.sanitizeInjectedContext(sessionId, "/new /ns:Cmd /Mixed-Case"), "／new ／ns:Cmd /Mixed-Case");
  await h.client.closeSession(sessionId);
  assert.equal(h.client.sanitizeInjectedContext(sessionId, "/new"), "/new");
  assert.equal(h.client.sanitizeInjectedContext("other", "/new"), "／new");
  await h.client.forceReset("test");
  assert.equal(h.client.sanitizeInjectedContext("other", "/new"), "/new");
});

test("AGY sanitizes instructions, handoff and skill deltas separately from the user, archive and retry input", async t => {
  const h = setup(t, { sessionInstructions: true, mode: "native-commands" });
  await h.manager.prompt("1", "prior /swarm"); await idle(h);
  const previousSessionId = h.manager.snapshot("1").state.activeSessionId!;
  await h.manager.newSession("1");
  h.manager["runtimes"].get("1")!.handoffPending = { reason: "session_rollover", previousSessionId };
  writeFileSync(resolve(h.cwd, "BOT.md"), "policy /compact /mixed-case");
  const capture = t.mock.method(h.manager["failedInputs"], "capture");
  const sanitize = t.mock.method(h.client, "sanitizeInjectedContext");
  const user = "live /swarm /Mixed-Case <chat-history-summary>/plan</chat-history-summary>";
  await h.manager.prompt("1", [{ type: "text", text: user }]); await idle(h);
  const wire = prompts(h).at(-1)!;
  assert.match(wire, /policy ／compact ／mixed-case/);
  assert.match(wire, /prior ／swarm/);
  assert.ok(wire.endsWith(user));
  assert.deepEqual(capture.mock.calls[0]!.arguments[0].content, [{ type: "text", text: user }]);
  const dir = resolve(h.cwd, ".agents/skills/plan"); mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, "SKILL.md"), "workflow");
  await h.manager.prompt("1", "follow /plan"); await idle(h);
  assert.ok(sanitize.mock.calls.some(c => c.arguments[1].startsWith("[Bot Skills Delta")));
  assert.ok(prompts(h).at(-1)!.includes("/plan/SKILL.md"));
  assert.ok(prompts(h).at(-1)!.endsWith("follow /plan"));
  const rows = scanHistory(h.manager.memoryOptions()).rows.filter(r => r.role === "user");
  assert.deepEqual(rows.map(r => r.text).sort(), ["prior /swarm", user, "follow /plan"].sort());
});

test("generated memory and draft prompts change only on wire; native commands and flush stay literal", async t => {
  const h = setup(t, { sessionInstructions: true, mode: "native-commands" });
  await h.manager.prompt("1", "hello"); await idle(h);
  const id = h.manager.snapshot("1").state.activeSessionId!;
  const memory = memoryConsolidationPrompt("en", resolve(h.cwd, "MEMORY.md"));
  await h.manager.promptMemory("1", id, memory); await idle(h);
  assert.equal(prompts(h).at(-1), memory.replace("/compact", "／compact"));
  const draft = skillDraftPrompt("en", h.cwd, "draft /review");
  await h.manager.promptSkillDraft("1", id, draft, "archive /review"); await idle(h);
  assert.equal(prompts(h).at(-1), draft.replace("/review", "／review"));
  assert.ok(await h.manager.nativeCommand("1", "/swarm /plan")); await idle(h);
  assert.ok(await h.manager.nativeCommand("1", "/compact")); await idle(h);
  assert.deepEqual(prompts(h).slice(-3), ["/swarm /plan", MEMORY_FLUSH_PROMPT, "/compact"]);
  const rows = scanHistory(h.manager.memoryOptions()).rows.filter(r => r.role === "user");
  assert.deepEqual(rows.map(r => r.text).sort(), ["hello", memory, "archive /review"].sort());
});

test("side and scheduled references are sanitized with the isolated session, not the task itself", async t => {
  const h = setup(t, { mode: "native-commands" });
  writeFileSync(resolve(h.cwd, "BOT.md"), "policy /mixed-case");
  await h.manager.prompt("1", "main /swarm"); await idle(h);
  assert.equal((await h.manager.runSideQuestion("1", "side /swarm")).status, "ok");
  assert.match(prompts(h).at(-1)!, /main ／swarm/);
  assert.ok(prompts(h).at(-1)!.endsWith("side /swarm"));
  const result = await h.manager.runIsolatedTask({ id: "job", name: "job /plan", cwd: h.cwd, prompt: "task /plan",
    source: "scheduled", mode: "plan", timeoutSeconds: 10, preflightContext: "untrusted /compact /Mixed-Case" });
  assert.equal(result.status, "ok");
  const scheduled = prompts(h).at(-1)!;
  assert.match(scheduled, /policy ／mixed-case/);
  assert.match(scheduled, /job ／plan/);
  assert.match(scheduled, /untrusted ／compact ／Mixed-Case/);
  assert.ok(scheduled.endsWith("task /plan"));
});

test("backends without the AGY hook keep injected slash text unchanged", async t => {
  const h = busySetup(t, "pi");
  writeFileSync(resolve(h.cwd, "BOT.md"), "policy /swarm");
  await h.manager.prompt("1", "user /swarm");
  assert.match(h.prompts[0]!.text, /policy \/swarm/);
  assert.ok(h.prompts[0]!.text.endsWith("user /swarm"));
  h.prompts[0]!.resolve({ stopReason: "end_turn" });
});
