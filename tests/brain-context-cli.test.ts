import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.js";

function setupBotHome(t: test.TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "wanda-brain-context-cli-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const wandaHome = join(home, ".wanda");
  const botDir = join(wandaHome, "bots", "karen");
  const workspace = join(botDir, "workspace");
  const stateDir = join(botDir, "state");
  const sharedDir = join(wandaHome, "shared");
  const knowledgeDir = join(home, "Vault");

  mkdirSync(join(workspace, ".agents", "skills", "bot-skill"), { recursive: true });
  mkdirSync(join(sharedDir, "skills", "shared-skill"), { recursive: true });
  mkdirSync(join(knowledgeDir, ".agents", "skills", "allowed-vault-skill"), { recursive: true });
  mkdirSync(join(knowledgeDir, ".agents", "skills", "blocked-vault-skill"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  writeFileSync(join(sharedDir, "USER.md"), "Shared user profile line.\n", "utf8");
  writeFileSync(join(workspace, "BOT.md"), "You are Karen.\n", "utf8");
  writeFileSync(join(workspace, "MEMORY.md"), "- Remembers TypeScript.\n", "utf8");
  writeFileSync(
    join(workspace, ".agents", "skills", "bot-skill", "SKILL.md"),
    "---\nname: bot-skill\ndescription: Bot private skill\n---\n",
    "utf8",
  );
  writeFileSync(
    join(sharedDir, "skills", "shared-skill", "SKILL.md"),
    "---\nname: shared-skill\ndescription: Shared layer skill\n---\n",
    "utf8",
  );
  writeFileSync(
    join(knowledgeDir, ".agents", "skills", "allowed-vault-skill", "SKILL.md"),
    "---\nname: allowed-vault-skill\ndescription: Allowed vault skill\n---\n",
    "utf8",
  );
  writeFileSync(
    join(knowledgeDir, ".agents", "skills", "blocked-vault-skill", "SKILL.md"),
    "---\nname: blocked-vault-skill\ndescription: Blocked vault skill\n---\n",
    "utf8",
  );

  const envFile = join(botDir, ".env");
  writeFileSync(
    envFile,
    [
      "TELEGRAM_BOT_TOKEN=123456:TOP_SECRET_BOT_TOKEN_DO_NOT_LEAK",
      "TELEGRAM_ALLOWED_USER_IDS=424242",
      "AGENT_BACKEND=pi",
      `DEFAULT_CWD=${workspace}`,
      `STATE_FILE=${join(stateDir, "state.json")}`,
      `ALLOWED_CWD_ROOTS=${home}`,
      `KNOWLEDGE_ROOT=${knowledgeDir}`,
      "KNOWLEDGE_SKILLS=allowed-vault-skill",
      "SHARED_CONTEXT_ENABLED=false",
      "AUTO_SEED_SKILL_MANAGER=false",
    ].join("\n") + "\n",
    "utf8",
  );

  return { home, wandaHome, botDir, workspace, stateDir, knowledgeDir, envFile };
}

test("wanda brain-context enforces KNOWLEDGE_SKILLS, SHARED_CONTEXT_ENABLED, symlink safety, and never leaks secrets", async (t) => {
  const { home, wandaHome, workspace } = setupBotHome(t);
  const out: string[] = [];
  const err: string[] = [];

  const code = await runCli(["-p", "karen", "brain-context", "--cwd", home, "--json"], {
    home,
    cwd: home,
    env: { WANDA_HOME: wandaHome },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });

  assert.equal(code, 0, err.join("\n"));
  const payload = JSON.parse(out.join("\n")) as {
    profile: string;
    instructions: string;
    mcpServer: { name: string; type: string; command: string; args: string[]; env: Record<string, string> } | null;
  };
  assert.equal(payload.profile, "karen");
  assert.match(payload.instructions, /You are Karen/);
  assert.match(payload.instructions, /Remembers TypeScript/);
  assert.match(payload.instructions, /bot-skill/);
  assert.match(payload.instructions, /allowed-vault-skill/);
  assert.doesNotMatch(payload.instructions, /blocked-vault-skill/);
  assert.doesNotMatch(payload.instructions, /shared-skill/);
  assert.doesNotMatch(payload.instructions, /Shared user profile line/);
  assert.doesNotMatch(out.join("\n"), /TOP_SECRET_BOT_TOKEN_DO_NOT_LEAK/);
  assert.ok(payload.mcpServer);
  assert.equal(payload.mcpServer.name, "wanda-brain");
  assert.equal("TELEGRAM_BOT_TOKEN" in payload.mcpServer.env, false);

  // Replacing BOT.md with a symlink escaping ALLOWED_CWD_ROOTS must be skipped safely.
  const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), "wanda-outside-")));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  const outside = join(outsideDir, "outside.txt");
  writeFileSync(outside, "OUTSIDE_SYMLINK_CONTENT", "utf8");
  rmSync(join(workspace, "BOT.md"));
  symlinkSync(outside, join(workspace, "BOT.md"));

  const out2: string[] = [];
  const code2 = await runCli(["-p", "karen", "brain-context", "--cwd", home, "--json"], {
    home,
    cwd: home,
    env: { WANDA_HOME: wandaHome },
    stdout: (line) => out2.push(line),
    stderr: () => {},
  });
  assert.equal(code2, 0);
  const payload2 = JSON.parse(out2.join("\n")) as { instructions: string };
  assert.doesNotMatch(payload2.instructions, /OUTSIDE_SYMLINK_CONTENT/);
});

test("wanda history append redacts secrets with full main-repo rules and deduplicates by idempotencyKey", async (t) => {
  const { home, wandaHome, workspace } = setupBotHome(t);
  const stdinPayload = JSON.stringify({
    role: "user",
    kind: "message",
    sessionId: "agent-1",
    cwd: home,
    text: "Inspect https://example.com?api_key=supersecret999 and password=mySecretPass123 and 123456:TOP_SECRET_BOT_TOKEN_DO_NOT_LEAK",
    idempotencyKey: "paseo:agent-1:turn-7:user",
  });

  const out1: string[] = [];
  const code1 = await runCli(["-p", "karen", "history", "append", "--stdin", "--json"], {
    home,
    cwd: home,
    env: { WANDA_HOME: wandaHome },
    stdinText: stdinPayload,
    stdout: (line) => out1.push(line),
    stderr: () => {},
  });
  assert.equal(code1, 0);
  const res1 = JSON.parse(out1.join("\n")) as { kind: string; status: string; id: string };
  assert.equal(res1.kind, "ok");
  assert.equal(res1.status, "appended");
  assert.match(res1.id, /^idem-[a-f0-9]{32}$/);

  const out2: string[] = [];
  const code2 = await runCli(["-p", "karen", "history", "append", "--stdin", "--json"], {
    home,
    cwd: home,
    env: { WANDA_HOME: wandaHome },
    stdinText: stdinPayload,
    stdout: (line) => out2.push(line),
    stderr: () => {},
  });
  assert.equal(code2, 0);
  const res2 = JSON.parse(out2.join("\n")) as { kind: string; status: string; id: string };
  assert.equal(res2.status, "duplicate");
  assert.equal(res2.id, res1.id);

  const now = new Date();
  const month = `${String(now.getFullYear()).padStart(4, "0")}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const rawHistory = readFileSync(join(workspace, "history", `${month}.jsonl`), "utf8").trim().split("\n");
  assert.equal(rawHistory.length, 1);
  assert.doesNotMatch(rawHistory[0]!, /supersecret999|mySecretPass123|TOP_SECRET_BOT_TOKEN_DO_NOT_LEAK/);

  // Cross-month retry with the same idempotencyKey must still deduplicate via .idempotency.json (B8).
  const { appendHistoryChecked } = await import("../src/bridge/memory/history.js");
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 15, 12, 0, 0);
  const crossMonth = appendHistoryChecked(
    { defaultCwd: workspace, allowedRoots: [home], stateFile: join(home, ".wanda", "bots", "karen", "state", "state.json"), now: nextMonth },
    { role: "user", kind: "message", origin: "interactive", chatKey: "paseo", sessionId: "agent-1", cwd: home, text: "retry next month", idempotencyKey: "paseo:agent-1:turn-7:user" },
  );
  assert.equal(crossMonth.status, "duplicate");
});

test("wanda brain-context rejects symlinked --env-file and history append rejects drifted expectedDefaultCwd (B9/R4)", async (t) => {
  const { home, wandaHome, envFile, workspace } = setupBotHome(t);
  const linkEnv = join(home, "symlink.env");
  symlinkSync(envFile, linkEnv);

  const err: string[] = [];
  const code = await runCli(["brain-context", "--env-file", linkEnv, "--json"], {
    home,
    cwd: home,
    env: { WANDA_HOME: wandaHome },
    stdout: () => {},
    stderr: (line) => err.push(line),
  });
  assert.equal(code, 1);

  // R4: If expectedDefaultCwd does not match the bot's current DEFAULT_CWD, history append refuses to write.
  const otherWorkspace = join(home, "other-bot-workspace");
  mkdirSync(otherWorkspace, { recursive: true });
  const mismatchOut: string[] = [];
  const mismatchCode = await runCli(["-p", "karen", "history", "append", "--stdin", "--json"], {
    home,
    cwd: home,
    env: { WANDA_HOME: wandaHome },
    stdinText: JSON.stringify({
      role: "user",
      kind: "message",
      sessionId: "agent-drift",
      cwd: home,
      expectedDefaultCwd: otherWorkspace,
      text: "Must never land in drifted workspace",
      idempotencyKey: "paseo:agent-drift:turn-1:user",
    }),
    stdout: (line) => mismatchOut.push(line),
    stderr: () => {},
  });
  assert.equal(mismatchCode, 1);
  assert.deepEqual(JSON.parse(mismatchOut.join("\n")), { kind: "error", status: "target_mismatch" });

  // Matching expectedDefaultCwd succeeds cleanly.
  const matchOut: string[] = [];
  const matchCode = await runCli(["-p", "karen", "history", "append", "--stdin", "--json"], {
    home,
    cwd: home,
    env: { WANDA_HOME: wandaHome },
    stdinText: JSON.stringify({
      role: "user",
      kind: "message",
      sessionId: "agent-match",
      cwd: home,
      expectedDefaultCwd: workspace,
      text: "Allowed in matching workspace",
      idempotencyKey: "paseo:agent-match:turn-1:user",
    }),
    stdout: (line) => matchOut.push(line),
    stderr: () => {},
  });
  assert.equal(matchCode, 0);
  assert.equal((JSON.parse(matchOut.join("\n")) as { status: string }).status, "appended");

  // Replacing the frozen workspace directory with a symlink to another allowed directory must be caught (R4).
  rmSync(workspace, { recursive: true, force: true });
  symlinkSync(otherWorkspace, workspace);
  const symOut: string[] = [];
  const symCode = await runCli(["-p", "karen", "history", "append", "--stdin", "--json"], {
    home,
    cwd: home,
    env: { WANDA_HOME: wandaHome },
    stdinText: JSON.stringify({
      role: "user",
      kind: "message",
      sessionId: "agent-symlink-swap",
      cwd: home,
      expectedDefaultCwd: workspace,
      text: "Must never follow swapped symlink into otherWorkspace",
      idempotencyKey: "paseo:agent-symlink-swap:turn-1:user",
    }),
    stdout: (line) => symOut.push(line),
    stderr: () => {},
  });
  assert.equal(symCode, 1);
  assert.deepEqual(JSON.parse(symOut.join("\n")), { kind: "error", status: "target_mismatch" });
});
