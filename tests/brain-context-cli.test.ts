import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { temp } from "./fixture-helpers.js";
import { cliFixture } from "./cli-helpers.js";

function setupBotHome(t: test.TestContext) {
  const { home, wandaHome, cli } = cliFixture(t);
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
      "RG_BINARY=~/bin/rg",
      "KNOWLEDGE_SKILLS=allowed-vault-skill",
      "SHARED_CONTEXT_ENABLED=false",
      "AUTO_SEED_SKILL_MANAGER=false",
    ].join("\n") + "\n",
    "utf8",
  );

  return { cli, home, wandaHome, botDir, workspace, stateDir, knowledgeDir, envFile };
}

test("wanda brain-context enforces KNOWLEDGE_SKILLS, SHARED_CONTEXT_ENABLED, symlink safety, and never leaks secrets", async (t) => {
  const { cli, home, workspace } = setupBotHome(t);
  const args = ["-p", "karen", "brain-context", "--cwd", home, "--json"];
  const result = await cli(args);
  assert.equal(result.code, 0, result.err);
  const payload = result.json() as {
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
  assert.doesNotMatch(result.out, /TOP_SECRET_BOT_TOKEN_DO_NOT_LEAK/);
  assert.ok(payload.mcpServer);
  assert.equal(payload.mcpServer.name, "wanda-brain");
  assert.equal(payload.mcpServer.env.RG_BINARY, join(home, "bin/rg"));
  assert.equal("TELEGRAM_BOT_TOKEN" in payload.mcpServer.env, false);

  // Replacing BOT.md with a symlink escaping ALLOWED_CWD_ROOTS must be skipped safely.
  const outside = join(temp(t), "outside.txt");
  writeFileSync(outside, "OUTSIDE_SYMLINK_CONTENT", "utf8");
  rmSync(join(workspace, "BOT.md"));
  symlinkSync(outside, join(workspace, "BOT.md"));

  const swapped = await cli(args);
  assert.equal(swapped.code, 0);
  const payload2 = swapped.json() as { instructions: string };
  assert.doesNotMatch(payload2.instructions, /OUTSIDE_SYMLINK_CONTENT/);
});

test("wanda history append redacts secrets with full main-repo rules and deduplicates by idempotencyKey", async (t) => {
  const { home, cli, workspace } = setupBotHome(t);
  const stdinPayload = JSON.stringify({
    role: "user",
    kind: "message",
    sessionId: "agent-1",
    cwd: home,
    text: "Inspect https://example.com?api_key=supersecret999 and password=mySecretPass123 and 123456:TOP_SECRET_BOT_TOKEN_DO_NOT_LEAK",
    idempotencyKey: "paseo:agent-1:turn-7:user",
  });

  const attempt1 = await cli(appendArgs, { stdinText: stdinPayload });
  assert.equal(attempt1.code, 0);
  const res1 = attempt1.json() as { kind: string; status: string; id: string };
  assert.equal(res1.kind, "ok");
  assert.equal(res1.status, "appended");
  assert.match(res1.id, /^idem-[a-f0-9]{32}$/);

  const attempt2 = await cli(appendArgs, { stdinText: stdinPayload });
  assert.equal(attempt2.code, 0);
  const res2 = attempt2.json() as { kind: string; status: string; id: string };
  assert.equal(res2.status, "duplicate");
  assert.equal(res2.id, res1.id);

  const now = new Date();
  const month = `${String(now.getFullYear()).padStart(4, "0")}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const rawHistory = readFileSync(join(workspace, "history", `${month}.jsonl`), "utf8").trim().split("\n");
  assert.equal(rawHistory.length, 1);
  assert.doesNotMatch(rawHistory[0]!, /supersecret999|mySecretPass123|TOP_SECRET_BOT_TOKEN_DO_NOT_LEAK/);

  // Stable JSONL anchors deduplicate across months through the rebuildable SQLite index.
  const { appendHistoryChecked } = await import("../src/bridge/memory/history.js");
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 15, 12, 0, 0);
  const crossMonth = appendHistoryChecked(
    { defaultCwd: workspace, allowedRoots: [home], stateFile: join(home, ".wanda", "bots", "karen", "state", "state.json"), now: nextMonth },
    { role: "user", kind: "message", origin: "interactive", chatKey: "paseo", sessionId: "agent-1", cwd: home, text: "retry next month", idempotencyKey: "paseo:agent-1:turn-7:user" },
  );
  assert.equal(crossMonth.status, "duplicate");
});

test("wanda brain-context rejects symlinked --env-file and history append rejects drifted expectedDefaultCwd (B9/R4)", async (t) => {
  const { home, cli, envFile, workspace } = setupBotHome(t);
  const linkEnv = join(home, "symlink.env");
  symlinkSync(envFile, linkEnv);

  assert.equal((await cli(["brain-context", "--env-file", linkEnv, "--json"])).code, 1);

  // R4: If expectedDefaultCwd does not match the bot's current DEFAULT_CWD, history append refuses to write.
  const otherWorkspace = join(home, "other-bot-workspace");
  mkdirSync(otherWorkspace, { recursive: true });
  const mismatch = await cli(appendArgs, { stdinText: JSON.stringify({
    role: "user",
    kind: "message",
    sessionId: "agent-drift",
    cwd: home,
    expectedDefaultCwd: otherWorkspace,
    text: "Must never land in drifted workspace",
    idempotencyKey: "paseo:agent-drift:turn-1:user",
  }) });
  assert.equal(mismatch.code, 1);
  assert.deepEqual(mismatch.json(), { kind: "error", status: "target_mismatch" });

  // Matching expectedDefaultCwd succeeds cleanly.
  const match = await cli(appendArgs, { stdinText: JSON.stringify({
    role: "user",
    kind: "message",
    sessionId: "agent-match",
    cwd: home,
    expectedDefaultCwd: workspace,
    text: "Allowed in matching workspace",
    idempotencyKey: "paseo:agent-match:turn-1:user",
  }) });
  assert.equal(match.code, 0);
  assert.equal(match.json().status, "appended");

  // Replacing the frozen workspace directory with a symlink to another allowed directory must be caught (R4).
  rmSync(workspace, { recursive: true, force: true });
  symlinkSync(otherWorkspace, workspace);
  const sym = await cli(appendArgs, { stdinText: JSON.stringify({
    role: "user",
    kind: "message",
    sessionId: "agent-symlink-swap",
    cwd: home,
    expectedDefaultCwd: workspace,
    text: "Must never follow swapped symlink into otherWorkspace",
    idempotencyKey: "paseo:agent-symlink-swap:turn-1:user",
  }) });
  assert.equal(sym.code, 1);
  assert.deepEqual(sym.json(), { kind: "error", status: "target_mismatch" });
});

const appendArgs = ["-p", "karen", "history", "append", "--stdin", "--json"];
function appendCli(t: test.TestContext) {
  const { cli, workspace } = setupBotHome(t);
  const append = (stdinText: string) => cli(appendArgs, { stdinText });
  return { append, history: join(workspace, "history") };
}

test("history append accepts exactly 512 KiB on a real CLI pipe, including a split multibyte character", t => {
  const { home, wandaHome, workspace } = setupBotHome(t);
  const prefix = '{"role":"user","text":"', text = "中文🙂";
  const json = prefix.padStart(65535) + text + '"}';
  const exact = json + " ".repeat(512 * 1024 - Buffer.byteLength(json));
  const pipe = (input: string) => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...appendArgs],
    { input, env: { HOME: home, WANDA_HOME: wandaHome }, encoding: "utf8", timeout: 15000 });
  const rejected = pipe(exact + " ");
  assert.equal(rejected.status, 1); assert.match(rejected.stderr, /History append failed/);
  const dir = join(workspace, "history"); assert.ok(!existsSync(dir));
  const saved = pipe(exact); assert.equal(saved.status, 0, saved.stderr); assert.equal(JSON.parse(saved.stdout).status, "appended");
  const [month] = readdirSync(dir).filter(file => file.endsWith(".jsonl"));
  assert.equal(JSON.parse(readFileSync(join(dir, month!), "utf8")).text, text);
});

test("history append enforces 512 KiB on injected stdin before parsing, including UTF-8", async t => {
  const { append, history } = appendCli(t);
  const payload = JSON.stringify({ role: "user", text: "中文🙂", idempotencyKey: "a".repeat(256) });
  const exact = payload + " ".repeat(512 * 1024 - Buffer.byteLength(payload));
  const rejected = await append(exact + " ");
  assert.equal(rejected.code, 1); assert.match(rejected.err, /History append failed/); assert.equal(existsSync(history), false);
  const result = await append(exact); assert.equal(result.code, 0); assert.equal(JSON.parse(result.out).status, "appended");
});

test("readStdinText preserves split UTF-8 on a real pipe and rejects one byte over its 256 KiB default", t => {
  const { home } = setupBotHome(t);
  const payload = "界".repeat(87380) + "🙂";
  assert.equal(Buffer.byteLength(payload), 256 * 1024);
  const program = [
    'import { readStdinText } from "./src/commands/cli/brain.ts";',
    'try { process.stdout.write(await readStdinText({})); }',
    'catch (e) { process.stderr.write(e.message); process.exitCode = 1; }',
  ].join("\n");
  const pipe = (input: string) => spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program],
    { input, env: { HOME: home }, encoding: "utf8", timeout: 15000 });
  const exact = pipe(payload); assert.equal(exact.status, 0, exact.stderr); assert.equal(exact.stdout, payload);
  const over = pipe(payload + "x"); assert.equal(over.status, 1); assert.equal(over.stdout, ""); assert.match(over.stderr, /stdin_too_large/);
});

for (const [key, value] of Object.entries({ role: "system", kind: "tool", origin: "external", unknown: true, idempotencyKey: "k".repeat(257) }))
  test("history append rejects invalid " + key + " without touching the archive", async t => {
    const { append, history } = appendCli(t);
    const result = await append(JSON.stringify({ role: "assistant", text: "private payload", [key]: value }));
    assert.equal(result.code, 1); assert.equal(result.out, ""); assert.match(result.err, /History append failed/);
    assert.doesNotMatch(result.err, /private payload/); assert.equal(existsSync(history), false);
  });
