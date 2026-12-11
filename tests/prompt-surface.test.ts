import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { buildSessionInstructions } from "../src/bridge/session/instructions.js";
import { BUILTIN_SKILL_MANAGER_MD, parseSkillFrontmatter, SKILL_MANAGER_NAME } from "../src/bridge/skills/skills.js";
import { McpSession } from "../src/mcp/server.js";
import { skillDraftPrompt } from "../src/i18n.js";

// Growth-budget ceilings guard Wanda's lightweight positioning across both channels and MCP.
const MAX_TELEGRAM_BUILTIN_BYTES = 7168;
const MAX_ACP_BUILTIN_BYTES = 4608;
const MAX_MCP_TOOLS_BYTES = 3072;
const MAX_BUILTIN_SKILL_MANAGER_BYTES = 4096;

test("Telegram and ACP builtin session instructions stay within byte budgets and channel boundaries", t => {
  const root = mkdtempSync(resolve(tmpdir(), "wanda-prompt-surface-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const longBase = resolve(root, "nested-".repeat(25) + "root");
  const normalizeRoot = (text: string, base: string) => text.replaceAll(base, "/wanda");

  for (const base of [root, longBase]) {
    const options = {
      defaultCwd: resolve(base, "workspace"),
      allowedRoots: [base],
      stateFile: resolve(base, "state", "state.json"),
    };

    const telegram = normalizeRoot(buildSessionInstructions({ ...options, channel: "telegram" }).text, base);
    const telegramBytes = Buffer.byteLength(telegram, "utf8");
    assert.ok(telegramBytes <= MAX_TELEGRAM_BUILTIN_BYTES, `Telegram builtin instructions ${telegramBytes}B > ${MAX_TELEGRAM_BUILTIN_BYTES}B`);
    for (const phrase of [
      "[[send-file:",
      "Long-term memory:",
      "History archive:",
      "Skill responsibilities:",
      "prefer patching the relevant skill in place",
      "add one brief closing line offering to update that skill or draft a new one",
      "stay silent on routine/one-off tasks and never write without confirmation",
      "Scheduled tasks:",
    ]) assert.ok(telegram.includes(phrase), `missing Telegram phrase: ${phrase}`);

    const acp = normalizeRoot(buildSessionInstructions({ ...options, channel: "acp" }).text, base);
    const acpBytes = Buffer.byteLength(acp, "utf8");
    assert.ok(acpBytes <= MAX_ACP_BUILTIN_BYTES, `ACP builtin instructions ${acpBytes}B > ${MAX_ACP_BUILTIN_BYTES}B`);
    for (const phrase of [
      "shared-brain ACP proxy",
      "Long-term memory:",
      "History archive:",
      "Skill responsibilities:",
      "prefer patching the relevant skill in place",
      "add one brief closing line offering to update that skill or draft a new one",
      "stay silent on routine/one-off tasks and never write without confirmation",
    ]) assert.ok(acp.includes(phrase), `missing ACP phrase: ${phrase}`);
    assert.equal(acp.includes("[[send-file:"), false);
    assert.equal(acp.includes("Scheduled tasks:"), false);
    assert.equal(acp.includes("/cron"), false);
  }

  // Unnormalized realistic home, named-bot, and multi-byte CJK paths must also fit within raw byte budgets
  // (builtin session instructions only, excluding optional BOT.md / MEMORY.md / shared context / knowledge).
  for (const realisticCwd of [
    resolve(root, "Users", "robbin", ".wanda", "workspace"),
    resolve(root, "Users", "example-user", ".wanda", "bots", "engineer", "workspace"),
    resolve(root, "Users", "主人测试", ".wanda", "bots", "科研助手", "workspace"),
  ]) {
    const rawOptions = {
      defaultCwd: realisticCwd,
      allowedRoots: [root],
      stateFile: resolve(root, "state", "state.json"),
    };
    const rawTelegramBytes = Buffer.byteLength(buildSessionInstructions({ ...rawOptions, channel: "telegram" }).text, "utf8");
    const rawAcpBytes = Buffer.byteLength(buildSessionInstructions({ ...rawOptions, channel: "acp" }).text, "utf8");
    assert.ok(rawTelegramBytes <= MAX_TELEGRAM_BUILTIN_BYTES, `Unnormalized Telegram instructions for ${realisticCwd}: ${rawTelegramBytes}B > ${MAX_TELEGRAM_BUILTIN_BYTES}B`);
    assert.ok(rawAcpBytes <= MAX_ACP_BUILTIN_BYTES, `Unnormalized ACP instructions for ${realisticCwd}: ${rawAcpBytes}B > ${MAX_ACP_BUILTIN_BYTES}B`);
  }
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
    result: { tools: Array<{ name: string }> };
  };
  assert.deepEqual(reply.result.tools.map(tool => tool.name), ["session_search", "memory_read", "memory_write"]);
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
  for (const phrase of [
    "skill used in the current task needed fixes or uncovered new pitfalls",
    "Proactive check-in:",
    "Do not dump a full draft unprompted or write anything to disk",
    "first update the skill used in the current task",
    "Route recurring task-procedure corrections",
    "edit the original sentence in place",
    "Nothing worth saving is a normal, valid outcome",
    "# Skill Manager v6",
    "Summarize the proposal conversationally in plain language",
    "Optional files: at most 8",
    "scripts/ default 0600",
    "executable: true",
    "references/ always 0600",
    "wanda skills propose",
    "[[skill-proposal: <id>]]",
    "Never directly write/delete skills or supporting files",
    "Never self-approve",
    "complete digest",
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
