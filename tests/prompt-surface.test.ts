import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { buildSessionInstructions } from "../src/bridge/session/instructions.js";
import { BUILTIN_SKILL_MANAGER_MD, parseSkillFrontmatter, SKILL_MANAGER_NAME } from "../src/bridge/skills/skills.js";
import { McpSession } from "../src/mcp/server.js";
import { skillDraftPrompt } from "../src/bridge/session/prompts.js";

// Growth-budget ceilings guard Wanda's lightweight positioning across both channels and MCP.
// Includes the shared [Security baseline] (~659 B) introduced in v2.7.0.
const MAX_TELEGRAM_BUILTIN_BYTES = 5500;
const MAX_ACP_BUILTIN_BYTES = 3900;
const MAX_BRIDGE_BUILTIN_BYTES = 4300;
const MAX_MCP_TOOLS_BYTES = 3072;
const MAX_BUILTIN_SKILL_MANAGER_BYTES = 4096;

test("builtin byte budgets include bounded path growth, even for long and CJK paths", t => {
  const root = mkdtempSync(resolve(tmpdir(), "wanda-prompt-surface-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const channels = [
    { channel: "telegram", cronTools: "full" as const, budget: MAX_TELEGRAM_BUILTIN_BYTES, paths: 3 },
    { channel: "acp", budget: MAX_ACP_BUILTIN_BYTES, paths: 3 },
    { channel: "acp", indexLocalSkills: true, budget: MAX_ACP_BUILTIN_BYTES, paths: 3 },
    { channel: "custom_bridge", budget: MAX_BRIDGE_BUILTIN_BYTES, paths: 3 },
  ];
  for (const defaultCwd of [
    resolve(root, "workspace"),
    resolve(root, "Users", "robbin", ".wanda", "workspace"),
    resolve(root, "Users", "example-user", ".wanda", "bots", "engineer", "workspace"),
    resolve(root, "Users", "主人测试", ".wanda", "bots", "科研助手", "workspace"),
    resolve(root, "nested-".repeat(25) + "root", "workspace"),
  ]) {
    const options = { defaultCwd, allowedRoots: [root], stateFile: resolve(root, "state/state.json") };
    for (const { budget, paths, ...variant } of channels) {
      const { text } = buildSessionInstructions({ ...options, ...variant });
      // Charge the actual UTF-8 path delta only for memory, history and skills.
      const limit = budget + paths * (Buffer.byteLength(defaultCwd) - Buffer.byteLength("/wanda/workspace"));
      const bytes = Buffer.byteLength(text);
      assert.ok(bytes <= limit, `${JSON.stringify(variant)} at ${defaultCwd}: ${bytes}B > ${limit}B`);
    }
  }
});

test("builtin rules preserve channel boundaries and skill correction priorities", t => {
  const root = mkdtempSync(resolve(tmpdir(), "wanda-prompt-surface-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = { defaultCwd: resolve(root, "workspace"), allowedRoots: [root], stateFile: resolve(root, "state/state.json") };
  const build = (channel: string, indexLocalSkills = false) =>
    buildSessionInstructions({ ...options, channel, indexLocalSkills }).text;
  const telegram = build("telegram"), bridge = build("custom_bridge"), acp = build("acp"), generic = build("acp", true);
  for (const prompt of [telegram, bridge, acp, generic]) {
    for (const phrase of [
      "Long-term memory:", "History archive:", "Skill responsibilities:",
      "patch outdated lines in place: first the skill used in this task, then a related skill; create only if none fits",
      "Never append patches or duplicate in MEMORY.md",
      "used skill needed fixes or revealed new pitfalls", "user corrected a recurring workflow",
      "multi-step work yielded a reusable method", "offer an update or new draft in one brief closing line",
      "Stay silent on routine/one-off tasks", "Never write without confirmation",
      "Limit changes to " + resolve(options.defaultCwd, ".agents/skills") + "/",
      "present a draft (name, triggers, core steps) and wait for explicit user confirmation",
    ]) assert.ok(prompt.includes(phrase), phrase);
  }
  for (const prompt of [telegram, bridge]) {
    assert.deepEqual(prompt.split("\n").filter(line => line.includes("[[send-file")), ["[[send-file: <path> | optional short caption]]"]);
    assert.match(prompt, /ask the user to run \/new for native discovery/);
  }
  assert.match(telegram, /Scheduled tasks:/);
  assert.doesNotMatch(bridge, /Telegram|Scheduled tasks:|\/cron/);
  for (const prompt of [acp, generic]) {
    assert.match(prompt, /shared-brain ACP proxy/);
    assert.doesNotMatch(prompt, /Telegram|send-file|file directives|\/new|\/cron|Scheduled tasks:/);
  }
  assert.match(acp, /native discovery in new sessions/);
  assert.match(generic, /New sessions refresh the skill index/);
  assert.doesNotMatch(generic, /native discovery/);
});

test("MCP tools/list schema stays within strict tool count and byte budget", () => {
  const session = new McpSession({
    defaultCwd: "/tmp/wanda-workspace",
    allowedRoots: ["/tmp/wanda-workspace"],
    stateFile: "/tmp/wanda-state/state.json",
    historyArchiveEnabled: true,
    mcpEnabled: true,
  });
  session.handle(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
  }));
  session.handle(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  const reply = session.handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })) as {
    result: { tools: Array<{ name: string; description: string }> };
  };
  assert.deepEqual(reply.result.tools.map(tool => tool.name), ["session_search", "memory_read", "memory_list", "memory_write"]);
  const { description } = reply.result.tools.find(tool => tool.name === "memory_write")!;
  assert.match(description, /patch\b[^.]*batch operations[^.]*oldText with text \(not newText\)/);
  const serialized = JSON.stringify(reply.result.tools);
  const bytes = Buffer.byteLength(serialized, "utf8");
  assert.ok(bytes <= MAX_MCP_TOOLS_BYTES, `MCP tools/list ${bytes}B > ${MAX_MCP_TOOLS_BYTES}B`);
});

test("built-in skill-manager template stays concise and includes in-place correction discipline", () => {
  const bytes = Buffer.byteLength(BUILTIN_SKILL_MANAGER_MD, "utf8");
  assert.ok(bytes <= MAX_BUILTIN_SKILL_MANAGER_BYTES, `BUILTIN_SKILL_MANAGER_MD ${bytes}B > ${MAX_BUILTIN_SKILL_MANAGER_BYTES}B`);
  const fm = parseSkillFrontmatter(BUILTIN_SKILL_MANAGER_MD);
  assert.equal(fm.valid, true);
  assert.equal(fm.name, SKILL_MANAGER_NAME);
  assert.ok(!BUILTIN_SKILL_MANAGER_MD.includes("~/Workspace/.agents/skills/"));
  for (const phrase of [
    "skill used in the current task needed fixes or uncovered new pitfalls",
    "Proactive check-in:",
    "Do not dump a full draft unprompted or write anything to disk",
    "first update the skill used in the current task",
    "Route recurring task-procedure corrections",
    "edit the original sentence in place",
    "Nothing worth saving is a normal, valid outcome",
    "# Skill Manager v8",
    "<KNOWLEDGE_ROOT>/.agents/skills/",
    "Summarize the proposal conversationally in plain language",
    "Optional files: at most 8",
    "scripts/ default 0600",
    "executable: true",
    "references/ always 0600",
    "wanda skills propose",
    "[[skill-proposal: <id>]]",
    "Never directly write/delete skills or supporting files",
    "Never self-approve",
    "8-character proposalId",
    "next ordinary message",
  ]) assert.ok(BUILTIN_SKILL_MANAGER_MD.includes(phrase), `missing skill-manager phrase: ${phrase}`);
});

for (const locale of ["en", "zh"] as const) test("draft proposes without granting direct-write or self-approval authority: " + locale, () => {
  const prompt = skillDraftPrompt(locale, "/workspace/.agents/skills", "verified workflow");
  for (const phrase of ["wanda skills propose", "--stdin --json", "[[skill-proposal: <id>]]", "proposalId",
    "name", "description", "content", "rationale", "32 KiB"]) {
    assert.ok(prompt.includes(phrase), `missing ${phrase}`);
  }
  for (const phrase of locale === "en"
    ? ["Do not write anything directly", "explicit user confirmation", "Never self-approve", "never invent it", "outside code fences"]
    : ["严禁直接写盘", "明确确认", "不得自行批准", "不得编造", "代码围栏外"]) assert.ok(prompt.includes(phrase), phrase);
  assert.doesNotMatch(prompt, /Do not write anything to disk this time|包括任何技能或配套文件/);
});
