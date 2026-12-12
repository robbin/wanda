import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createContribution } from "../index.server.js";
import { loadProviderBinding } from "../server/config.js";
import { buildChildEnv, buildSelectorArgs, type BrainContextPayload, type HistoryAppendRequest, type WandaCliRunner } from "../server/wanda-cli.js";

function makeTempConfig(t: test.TestContext, body: unknown, mode = 0o600) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-wanda-brain-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "paseo-providers.json");
  if (typeof body === "string") writeFileSync(configPath, body, { encoding: "utf8", mode });
  else writeFileSync(configPath, JSON.stringify(body, null, 2), { encoding: "utf8", mode });
  chmodSync(configPath, mode);
  return { root, configPath };
}

function makeFakeBrain(overrides: Partial<BrainContextPayload> = {}): BrainContextPayload {
  return {
    profile: "karen",
    defaultCwd: "/tmp/karen",
    historyArchiveEnabled: true,
    mcpEnabled: true,
    proxySource: "paseo",
    instructions: "[Shared Brain Session Instructions]\nYou are Karen.",
    mcpServer: {
      name: "wanda-brain",
      type: "stdio",
      command: "/usr/bin/node",
      args: ["/opt/wanda/dist/mcp/entry.js"],
      env: { DEFAULT_CWD: "/tmp/karen", ALLOWED_CWD_ROOTS: "/tmp", STATE_FILE: "/tmp/state.json", WANDA_MCP_ENABLED: "true" },
    },
    ...overrides,
  };
}

function makeOpenRequest(provider: string, agentId: string, cwd: string) {
  return {
    agentId,
    workspaceId: "w1",
    provider,
    cwd,
    reason: "create" as const,
    purpose: "interactive" as const,
    title: null,
    background: false,
    labels: {},
    metadata: {},
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    appendSystemPrompt: ["Base prompt"],
    tools: [],
    env: {},
    mcpServers: {},
  };
}

test("loadProviderBinding distinguishes config_error vs invalid_binding and enforces permissions and symlinks (B7/B9)", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-wanda-brain-sec-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const realTarget = join(root, "real.json");
  writeFileSync(realTarget, JSON.stringify({ providers: { "wanda-karen": "karen" } }), { encoding: "utf8", mode: 0o600 });
  chmodSync(realTarget, 0o600);
  const linkPath = join(root, "link.json");
  symlinkSync(realTarget, linkPath);
  assert.deepEqual(loadProviderBinding("wanda-karen", { home: root, configPath: linkPath }), {
    kind: "config_error",
    reason: "unsafe_config_file",
  });

  const worldWritable = join(root, "writable.json");
  writeFileSync(worldWritable, JSON.stringify({ providers: { "wanda-karen": "karen" } }), "utf8");
  chmodSync(worldWritable, 0o666);
  assert.deepEqual(loadProviderBinding("wanda-karen", { home: root, configPath: worldWritable }), {
    kind: "config_error",
    reason: "unsafe_config_permissions",
  });

  const hugePath = join(root, "huge.json");
  writeFileSync(hugePath, " ".repeat(70 * 1024), { encoding: "utf8", mode: 0o600 });
  chmodSync(hugePath, 0o600);
  assert.deepEqual(loadProviderBinding("wanda-karen", { home: root, configPath: hugePath }), {
    kind: "config_error",
    reason: "config_too_large",
  });

  const brokenPath = join(root, "broken.json");
  writeFileSync(brokenPath, "{ not json", { encoding: "utf8", mode: 0o600 });
  chmodSync(brokenPath, 0o600);
  assert.deepEqual(loadProviderBinding("wanda-karen", { home: root, configPath: brokenPath }), {
    kind: "config_error",
    reason: "invalid_json",
  });

  const reservedPath = join(root, "reserved.json");
  writeFileSync(reservedPath, JSON.stringify({ providers: { bad: "all" } }), { encoding: "utf8", mode: 0o600 });
  chmodSync(reservedPath, 0o600);
  assert.deepEqual(loadProviderBinding("bad", { home: root, configPath: reservedPath }), {
    kind: "invalid_binding",
    reason: "invalid_profile_name",
  });

  const conflictPath = join(root, "conflict.json");
  writeFileSync(conflictPath, JSON.stringify({ providers: { bad: { profile: "karen", envFile: "/tmp/a.env" } } }), { encoding: "utf8", mode: 0o600 });
  chmodSync(conflictPath, 0o600);
  assert.deepEqual(loadProviderBinding("bad", { home: root, configPath: conflictPath }), {
    kind: "invalid_binding",
    reason: "conflicting_profile_and_env_file",
  });

  assert.deepEqual(loadProviderBinding("pi", { home: root, configPath: realTarget }), { kind: "unbound" });

  // N5: Built-in reserved provider IDs are always skipped even if manually listed in paseo-providers.json.
  const withReserved = join(root, "with-reserved.json");
  writeFileSync(withReserved, JSON.stringify({ providers: { pi: "karen", codex: "loki" } }), { encoding: "utf8", mode: 0o600 });
  chmodSync(withReserved, 0o600);
  assert.deepEqual(loadProviderBinding("pi", { home: root, configPath: withReserved }), { kind: "unbound" });
  assert.deepEqual(loadProviderBinding("codex", { home: root, configPath: withReserved }), { kind: "unbound" });
});

test("buildChildEnv uses minimal allowlist (N4) and buildSelectorArgs always passes explicit -p (B4)", () => {
  const binding = {
    providerId: "wanda",
    bindingKey: "profile:default",
    wandaHome: "/custom/wanda",
    wandaBinary: "/usr/local/bin/wanda",
    profile: "default",
  };
  const env = buildChildEnv(binding, {
    PATH: "/usr/bin",
    HOME: "/Users/alice",
    WANDA_PROFILE: "loki",
    WANDA_BOT: "pepper",
    DEFAULT_CWD: "/hijack",
    HISTORY_ARCHIVE_ENABLED: "true",
    WANDA_MCP_ENABLED: "true",
    TELEGRAM_BOT_TOKEN: "secret",
    OPENAI_API_KEY: "sk-host-secret",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
  });
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/Users/alice");
  assert.equal(env.WANDA_HOME, "/custom/wanda");
  assert.equal(env.WANDA_PROFILE, undefined);
  assert.equal(env.WANDA_BOT, undefined);
  assert.equal(env.DEFAULT_CWD, undefined);
  assert.equal(env.HISTORY_ARCHIVE_ENABLED, undefined);
  assert.equal(env.WANDA_MCP_ENABLED, undefined);
  assert.equal(env.TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.deepEqual(buildSelectorArgs(binding), { prefix: ["-p", "default"], suffix: [] });
});

test("corrupt global config does not block unrelated providers; bound Pi provider still mounts MCP (B1/B7)", async (t) => {
  const { root, configPath } = makeTempConfig(t, "{ broken json");
  const hooks = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const fakeServer = {
    addHook(name: string, handler: (...args: unknown[]) => Promise<unknown>) {
      hooks.set(name, handler);
      return () => { hooks.delete(name); };
    },
  } as unknown as PluginServerContext;

  const dispose = createContribution({
    home: root,
    configPath,
    cli: {
      async fetchBrainContext() { return makeFakeBrain(); },
      async appendHistory() { return { kind: "ok", status: "appended" }; },
    },
  })(fakeServer);
  t.after(() => dispose());

  const openHook = hooks.get("agent.open.before")!;
  // Must NOT throw on unrelated custom or native providers when global config is broken!
  const unrelated = await openHook(
    { request: makeOpenRequest("custom-other-provider", "a-other", root) },
    { signal: new AbortController().signal },
  );
  assert.equal(unrelated, undefined);

  // Now fix config and verify Pi static capabilities.mcpServers=false still mounts wanda-brain,
  // while bot-level mcpEnabled=false / historyArchiveEnabled=false always take precedence.
  writeFileSync(
    configPath,
    JSON.stringify({
      wandaBinary: "/usr/local/bin/wanda",
      providers: {
        "wanda-karen": { profile: "karen", archiveHistory: true, mcpEnabled: true },
        "wanda-optout": { profile: "karen", archiveHistory: true, mcpEnabled: true },
        "wanda-bad": { profile: "all" },
      },
    }),
    { encoding: "utf8", mode: 0o600 },
  );
  chmodSync(configPath, 0o600);

  const opened = (await openHook(
    { request: makeOpenRequest("wanda-karen", "agent-pi-1", root) },
    { signal: new AbortController().signal },
  )) as { appendSystemPrompt: string[]; mcpServers: Record<string, unknown> };
  assert.equal(opened.appendSystemPrompt.length, 2);
  assert.ok("wanda-brain" in opened.mcpServers);

  // Bot-level opt-out wins over mapping archiveHistory/mcpEnabled: true.
  const optOutHooks = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  let optOutAppends = 0;
  const disposeOptOut = createContribution({
    home: root,
    configPath,
    cli: {
      async fetchBrainContext() { return makeFakeBrain({ mcpEnabled: false, historyArchiveEnabled: false }); },
      async appendHistory() { optOutAppends++; return { kind: "ok", status: "appended" }; },
    },
  })({
    addHook(name: string, handler: (...args: unknown[]) => Promise<unknown>) {
      optOutHooks.set(name, handler);
      return () => { optOutHooks.delete(name); };
    },
  } as unknown as PluginServerContext);
  t.after(() => disposeOptOut());
  const optOutOpened = (await optOutHooks.get("agent.open.before")!(
    { request: makeOpenRequest("wanda-optout", "agent-optout", root) },
    { signal: new AbortController().signal },
  )) as { mcpServers: Record<string, unknown> };
  assert.equal("wanda-brain" in optOutOpened.mcpServers, false);
  await optOutHooks.get("agent.turn.after")!(
    {
      agent: { id: "agent-optout", workspaceId: "w1", parentAgentId: null, provider: "wanda-optout", cwd: root, title: null, background: false, metadata: {} },
      turnId: "t1",
      outcome: { kind: "completed" },
    },
    { paseo: { agents: { ref() { throw new Error("should_not_fetch_timeline_when_disabled"); } } }, signal: new AbortController().signal },
  );
  assert.equal(optOutAppends, 0);

  // Explicitly bound but invalid entry still fails closed.
  await assert.rejects(
    () => openHook({ request: makeOpenRequest("wanda-bad", "agent-bad", root) }, { signal: new AbortController().signal }),
    /Invalid Wanda provider binding/,
  );
});

test("agent.turn.after skips without frozen binding, honors revocation/deletion, deduplicates concurrent notifications, and isolates per-message errors (B2/B3/B8/N3)", async (t) => {
  const { root, configPath } = makeTempConfig(t, {
    wandaBinary: "/usr/local/bin/wanda",
    providers: { "wanda-karen": { profile: "karen", archiveHistory: true } },
  });

  const appended: HistoryAppendRequest[] = [];
  let failUserOnce = false;
  const cli: WandaCliRunner = {
    async fetchBrainContext() { return makeFakeBrain(); },
    async appendHistory(_binding, payload) {
      await new Promise((r) => setTimeout(r, 15));
      if (failUserOnce && payload.role === "user") {
        failUserOnce = false;
        throw new Error("simulated_user_error");
      }
      appended.push(payload);
      return { kind: "ok", status: "appended" };
    },
  };

  const hooks = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const fakeServer = {
    addHook(name: string, handler: (...args: unknown[]) => Promise<unknown>) {
      hooks.set(name, handler);
      return () => { hooks.delete(name); };
    },
  } as unknown as PluginServerContext;

  const dispose = createContribution({ home: root, configPath, cli })(fakeServer);
  t.after(() => dispose());

  const openHook = hooks.get("agent.open.before")!;
  const turnAfter = hooks.get("agent.turn.after")!;

  const fakePaseo = {
    agents: {
      ref() {
        return {
          timeline: {
            async refetch(opts: { direction: string; cursor?: { epoch: string; seq: number } }) {
              if (opts.direction === "tail") {
                return {
                  hasOlder: true,
                  startCursor: { epoch: "ep-1", seq: 10 },
                  entries: [
                    { provider: "wanda-karen", turnId: "turn-2", item: { type: "user_message", text: "Second turn" } },
                    { provider: "wanda-karen", turnId: "turn-2", item: { type: "assistant_message", text: "Second answer" } },
                  ],
                };
              }
              return {
                hasOlder: false,
                startCursor: null,
                entries: [
                  { provider: "wanda-karen", turnId: "turn-1", item: { type: "user_message", text: "First question" } },
                  { provider: "wanda-karen", turnId: "turn-1", item: { type: "assistant_message", text: "First answer" } },
                ],
              };
            },
          },
        };
      },
    },
  };

  const agent = { id: "agent-99", workspaceId: "w1", parentAgentId: null, provider: "wanda-karen", cwd: root, title: null, background: false, metadata: {} };

  // 1. Without a frozen open snapshot (e.g. after plugin reload), turn.after must skip rather than guess!
  await turnAfter(
    { agent, turnId: "turn-1", outcome: { kind: "completed" } },
    { paseo: fakePaseo, signal: new AbortController().signal },
  );
  assert.equal(appended.length, 0);

  // 2. Open agent to establish frozen binding, then fire TWO concurrent identical turn-1 notifications.
  await openHook({ request: makeOpenRequest("wanda-karen", "agent-99", root) }, { signal: new AbortController().signal });
  await Promise.all([
    turnAfter({ agent, turnId: "turn-1", outcome: { kind: "completed" } }, { paseo: fakePaseo, signal: new AbortController().signal }),
    turnAfter({ agent, turnId: "turn-1", outcome: { kind: "completed" } }, { paseo: fakePaseo, signal: new AbortController().signal }),
  ]);
  assert.equal(appended.length, 2, "concurrent duplicate notifications must archive each role only once");
  assert.equal(appended[0]!.expectedDefaultCwd, "/tmp/karen", "frozen defaultCwd must be passed to history append (R4)");

  // 3. Per-message failure isolation: user failure must not drop assistant message.
  failUserOnce = true;
  await turnAfter(
    { agent, turnId: "turn-2", outcome: { kind: "completed" } },
    { paseo: fakePaseo, signal: new AbortController().signal },
  );
  assert.equal(appended.filter((a) => a.idempotencyKey === "paseo:agent-99:turn-2:assistant").length, 1);

  // 4. Revoking archiveHistory=false live must stop archiving even with existing frozen binding.
  writeFileSync(
    configPath,
    JSON.stringify({ wandaBinary: "/usr/local/bin/wanda", providers: { "wanda-karen": { profile: "karen", archiveHistory: false } } }),
    { encoding: "utf8", mode: 0o600 },
  );
  chmodSync(configPath, 0o600);
  await turnAfter(
    { agent, turnId: "turn-2", outcome: { kind: "completed" } },
    { paseo: fakePaseo, signal: new AbortController().signal },
  );
  assert.equal(appended.length, 3);

  // 5. Removing binding completely must also stop archiving.
  writeFileSync(
    configPath,
    JSON.stringify({ wandaBinary: "/usr/local/bin/wanda", providers: {} }),
    { encoding: "utf8", mode: 0o600 },
  );
  chmodSync(configPath, 0o600);
  await turnAfter(
    { agent, turnId: "turn-2", outcome: { kind: "completed" } },
    { paseo: fakePaseo, signal: new AbortController().signal },
  );
  assert.equal(appended.length, 3);
});
