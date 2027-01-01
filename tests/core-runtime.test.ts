import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import * as core from "../src/core-runtime.js";
import { createCore } from "../src/runtime/create-core.js";
import type { BridgeEventView } from "../src/bridge/session/types.js";
import { loadConfig } from "../src/config.js";
import { isValidInboxRelativePath } from "../src/bridge/knowledge/paths.js";
import { buildSessionInstructions } from "../src/bridge/session/instructions.js";
import { knowledgeSearch } from "../src/bridge/knowledge/search.js";
import { knowledgeOverview } from "../src/bridge/knowledge/overview.js";
import { readSkillUsage, recordSkillUsage } from "../src/bridge/skills/usage.js";
import { temp } from "./fixture-helpers.js";
import { ok, piReviewProfileFixture } from "./review-helpers.js";
import type { AgentBackend, UploadDirName } from "../src/core-runtime.js";
import { AGY_CAPABILITIES, type SessionUpdate } from "../src/backend/types.js";

test("headless frontends share mode defaults and safe wire indices with Telegram", () => {
  assert.equal(core.configuredApprovalMode({ piApprovalMode: "plan" }, "pi"), "plan");
  assert.equal(core.configuredApprovalMode({ piApprovalMode: "auto" }, "agy"), "default");
  const request = { sessionId: "s", rpcId: 1, toolCall: { rawInput: {} }, options: [
    { optionId: "always", name: "Always", kind: "allow_always" },
    { optionId: "once", name: "Once", kind: "allow_once" },
    { optionId: "no", name: "Deny", kind: "reject_once" },
  ] };
  assert.deepEqual(core.singleCardOptions(request).map(choice => choice.index), [1, 2]);
  request.options[1]!.optionId = "always";
  assert.deepEqual(core.singleCardOptions(request), []);
});

test("core configuration and state errors use the supplied environment without changing the public API", t => {
  const home = temp(t), stateFile = resolve(home, "state.json");
  assert.equal("systemLocale" in core, false);
  assert.throws(() => core.loadCoreRuntimeConfig({ BOT_LOCALE: " zh " }), { message: core.t("en", "invalidEnvConfig") });
  assert.throws(() => core.loadCoreRuntimeConfig({ BOT_LOCALE: "invalid", LANG: "zh_CN.UTF-8" }, home),
    { message: core.t("zh", "invalidEnvConfig") });
  writeFileSync(stateFile, "{broken");
  for (const locale of ["en", "zh"] as const) {
    const env = { BOT_LOCALE: locale, STATE_FILE: stateFile, DEFAULT_CWD: resolve(home, "work") };
    assert.throws(() => core.loadCoreRuntimeConfig({ ...env, AGENT_BACKEND: "unknown" }, home, { readOnly: true }),
      { message: core.t(locale, "invalidEnvConfig") });
    const config = core.loadCoreRuntimeConfig(env, home);
    assert.equal(config.locale, locale);
    assert.throws(() => createCore(config, { kind: "unresolved" }, env), { message: core.t(locale, "invalidStateFile") });
  }
  assert.equal(readFileSync(stateFile, "utf8"), "{broken");
});

test("loadCoreRuntimeConfig validates without Telegram credentials, enforces isolation, and works with backendCli", t => {
  const home = temp(t);
  const workspace = resolve(home, "workspace");
  const stateFile = resolve(home, "state/state.json");
  const baseEnv = {
    DEFAULT_CWD: workspace,
    ALLOWED_CWD_ROOTS: home,
    STATE_FILE: stateFile,
    AGENT_BACKEND: "pi",
    PI_MODEL: "provider/model-a",
    PI_BINARY: "/custom/bin/pi",
  };

  const ro = core.loadCoreRuntimeConfig(baseEnv, home, { readOnly: true });
  assert.equal(existsSync(workspace), false);
  assert.deepEqual(core.APPROVAL_MODES, ["default", "auto", "plan"]);
  assert.equal(core.isApprovalMode("accept-edits"), false);
  assert.equal("permissionPolicy" in ro, false);
  assert.equal(core.loadCoreRuntimeConfig({ ...baseEnv, PI_APPROVAL_MODE: "accept-edits" }, home, { readOnly: true }).piApprovalMode, "default");
  assert.equal(ro.agentBackend, "pi");
  assert.equal(ro.piModel, "provider/model-a");
  assert.equal(ro.stateFile, stateFile);
  assert.equal("token" in ro, false);
  assert.equal("allowedIds" in ro, false);

  const rw = core.loadCoreRuntimeConfig(baseEnv, home);
  assert.equal(existsSync(workspace), true);
  assert.equal(rw.defaultCwd, workspace);

  // Full loadConfig still requires Telegram credentials.
  assert.throws(() => loadConfig(baseEnv, home));

  // State/workspace isolation and schema validation remain enforced.
  assert.throws(() => core.loadCoreRuntimeConfig({ ...baseEnv, STATE_FILE: resolve(workspace, "state.json") }, home));
  assert.throws(() => core.loadCoreRuntimeConfig({ ...baseEnv, ALLOWED_CWD_ROOTS: resolve(home, "other") }, home));
  assert.throws(() => core.loadCoreRuntimeConfig({ ...baseEnv, AGENT_BACKEND: "unknown" }, home));

  // CoreRuntimeConfig is directly accepted by backendCli.binary() and createSessionClient().
  assert.equal(core.backendCli.pi.binary(rw), "/custom/bin/pi");
  for (const kind of core.AGENT_BACKENDS) {
    assert.equal(typeof core.backendCli[kind].binary(rw), "string");
  }
  const piProfileFiles: core.PiProfileFiles = { "settings.json": resolve(home, "managed.json") };
  const server: core.PiMcpServerConfig = { name: "doc-tools", command: "node" };
  const options: core.CreateSessionClientOptions = { piProfileFiles, piExtensions: [], piMcpServers: [server],
    capabilityPolicy: { disableUntrustedExtensions: true } };
  assert.throws(() => core.createSessionClient("pi", rw, { kind: "unresolved" }, {},
    { ...options, piMcpServers: [server, server] }), /invalid_pi_mcp_server/);
  assert.throws(() => core.createSessionClient("pi", rw, { kind: "unresolved" }, {},
    { ...options, piProfileFiles: { "mcp.json": resolve(home, "managed.json") } }), /invalid_pi_profile_file/);
  const client = core.createSessionClient("pi", rw, { kind: "unresolved" }, {}, options);
  assert.equal(client.capabilities.kind, "pi");
});

test("internal core assembly is neutral, cold and independent of Telegram services", async t => {
  const root = temp(t);
  const config = core.loadCoreRuntimeConfig({ DEFAULT_CWD: resolve(root, "work"), STATE_FILE: resolve(root, "state/state.json"),
    AGENT_BACKEND: "pi" }, root);
  assert.ok(!("createCore" in core));
  for (const channel of [undefined, "telegram"]) {
    const runtime = createCore(config, { kind: "unresolved" }, { HOME: root }, channel ? { channel } : undefined);
    try {
      assert.equal(runtime.manager.client, runtime.client);
      assert.equal(runtime.client.pid, undefined);
      assert.equal(runtime.manager["config"].channel, channel ?? "headless");
      assert.equal(runtime.manager["config"].uploadDirName, channel ? undefined : core.CORE_UPLOAD_DIR_NAME);
      assert.equal(runtime.manager["runtimes"].size, 0);
      assert.ok(runtime.review instanceof core.ReviewService);
      assert.equal(runtime.review.options.agentBackend, "pi");
      assert.equal(typeof runtime.skillProposals.approve, "function");
      assert.ok(!existsSync(config.stateFile));
    } finally { await runtime.dispose(); }
  }
});

test("assembled Pi reviews use the bot profile without forwarding unrelated secrets", async t => {
  const f = piReviewProfileFixture(t);
  f.archive([f.row("profile")]);
  const env = { ...f.env, HOME: f.home, TELEGRAM_BOT_TOKEN: "fixture", OTHER_API_KEY: "fixture" };
  const runtime = createCore(core.loadCoreRuntimeConfig(env, f.home), { kind: "unresolved" }, env);
  try {
    assert.equal(ok(await runtime.review.run()).consumed, 1);
    assert.deepEqual(f.trace(), { dir: f.profile, leaked: [] });
  } finally { await runtime.dispose(); }
});

test("frontend event views accept live events but cannot mutate their collections", () => {
  const inspect = (event: BridgeEventView) => {
    if (event.kind === "turn-update") {
      // @ts-expect-error Live turn properties are read-only.
      event.turn.currentSegmentText = "";
      // @ts-expect-error ReadonlyMap does not allow deletion.
      event.turn.activeTools.clear();
      // @ts-expect-error ReadonlySet does not allow insertion.
      event.turn.pendingQuestions.add("token");
      // @ts-expect-error Segments must not be consumed by the renderer.
      event.turn.completedSegments.pop();
    } else if (event.kind === "question") {
      // @ts-expect-error Only the interaction coordinator may change selections.
      event.question.selected.clear();
    } else if (event.kind === "approval") {
      // @ts-expect-error Only the public compatibility type retains a writable field.
      event.approval.messageId = 1;
    }
  };
  const listener: (event: core.BridgeEvent) => void = inspect;
  assert.equal(listener, inspect);
});

test("headless session, brain and review options retain workspace settings without wider runtime fields", async t => {
  const root = temp(t);
  const workspace = { defaultCwd: resolve(root, "work"), stateFile: resolve(root, "state/state.json"), wandaHome: root,
    knowledgeRoot: resolve(root, "notes"), knowledgeInbox: "inbox", knowledgeSkills: ["research"], rgBinary: resolve(root, "bin/rg"),
    sharedContextEnabled: true, rosterEnabled: true };
  const brain = { ...workspace, allowedCwdRoots: [root], historyArchiveEnabled: false, mcpEnabled: false };
  const wide = { ...brain, token: "fixture", allowedIds: new Set([1]), geminiFallbackApiKey: "fixture", agyBinary: "offline",
    cancelTimeoutMs: 100, quietNoticeMs: 0, channel: "custom", uploadDirName: core.CORE_UPLOAD_DIR_NAME } as const;
  const config = core.loadCoreRuntimeConfig({ DEFAULT_CWD: workspace.defaultCwd, STATE_FILE: workspace.stateFile }, root);
  const client = core.createSessionClient("pi", config, { kind: "unresolved" }, { HOME: root });
  const configure = t.mock.fn<NonNullable<AgentBackend["configureBrain"]>>();
  client.configureBrain = configure;
  const manager = new core.SessionManager(client, new core.StateStore(workspace.stateFile), wide);
  t.after(() => manager.dispose());
  const received = configure.mock.calls[0]!.arguments[0];
  assert.deepEqual(received, brain);
  assert.notEqual(received.allowedCwdRoots, wide.allowedCwdRoots);
  assert.notEqual(received.knowledgeSkills, wide.knowledgeSkills);
  assert.deepEqual(manager.memoryOptions(), { ...workspace, allowedRoots: [root] });
  const review = new core.ReviewService({ ...wide, allowedRoots: [root], includeTopics: false, maxProposals: 2 });
  assert.equal(review.options.includeTopics, false);
  assert.equal(review.options.maxProposals, 2);
  assert.equal(review.options.historyArchiveEnabled, false);
  assert.equal(review.options.rosterEnabled, true);
  for (const field of ["token", "allowedIds", "geminiFallbackApiKey", "agyBinary", "mcpEnabled", "channel"])
    assert.equal(field in review.options, false, field);
});

test("headless clients resolve skills after configuration at Pi open and Codex connect", async t => {
  const root = temp(t), cwd = resolve(root, "work"), knowledge = resolve(root, "knowledge");
  mkdirSync(knowledge);
  const pi = resolve(root, "pi.mjs"), codex = resolve(root, "codex.mjs");
  const args = resolve(root, "args"), trace = resolve(root, "trace");
  writeFileSync(pi, `#!${process.execPath}
    import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(args)}, JSON.stringify(process.argv.slice(2)));
    await import(${JSON.stringify(new URL("./fixture-pi.mjs", import.meta.url).href)});`, { mode: 0o700 });
  writeFileSync(codex, `#!${process.execPath}
    process.argv.splice(2, 0, ${JSON.stringify(trace)}, "normal");
    await import(${JSON.stringify(new URL("./fixture-codex.mjs", import.meta.url).href)});`, { mode: 0o700 });
  const config = core.loadCoreRuntimeConfig({ DEFAULT_CWD: cwd, KNOWLEDGE_ROOT: knowledge, ALLOWED_CWD_ROOTS: root,
    STATE_FILE: resolve(root, "state/state.json"), PI_BINARY: pi, CODEX_BINARY: codex }, root);
  const create = (kind: "pi" | "codex") => {
    const client = core.createSessionClient(kind, config, { kind: "unresolved" }, { HOME: root });
    t.after(() => client.dispose());
    client.configureBrain!(config);
    return client;
  };
  const piClient = create("pi"), codexClient = create("codex");
  const privateRoot = resolve(cwd, ".agents/skills"), visible = resolve(knowledge, ".agents/skills/visible");
  mkdirSync(privateRoot, { recursive: true });
  mkdirSync(visible, { recursive: true });
  writeFileSync(resolve(visible, "SKILL.md"), "---\nname: visible\ndescription: fixture\n---\n");
  await piClient.newSession(cwd);
  const argv: string[] = JSON.parse(readFileSync(args, "utf8"));
  assert.equal(argv[argv.indexOf("--skill") + 1], privateRoot);
  await codexClient.ensureConnected();
  const rows = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.find(row => row.method === "skills/extraRoots/set")?.params.extraRoots, [visible]);
});

test("buildSessionInstructions supports neutral default for custom channels, custom intro, label sanitization, and cron toggle", t => {
  const root = temp(t);
  const cwd = resolve(root, "workspace");
  const stateFile = resolve(root, "state/state.json");
  mkdirSync(cwd, { recursive: true });
  const base = { defaultCwd: cwd, allowedRoots: [root], stateFile };

  const telegram = buildSessionInstructions(base);
  assert.match(telegram.text, /^\[Telegram Bridge Session Instructions\]/);
  assert.match(telegram.text, /sessions, cwd changes and topics/);
  assert.match(telegram.text, /Scheduled tasks:/);

  const acp = buildSessionInstructions({ ...base, channel: "acp" });
  assert.match(acp.text, /^\[Shared Brain Session Instructions\]/);
  assert.match(acp.text, /sessions and cwd changes\./);
  assert.doesNotMatch(acp.text, /Scheduled tasks:/);

  // Non-telegram, non-acp channel without custom instructions uses neutral bridge defaults (no Telegram/cron promises).
  const neutralCustom = buildSessionInstructions({ ...base, channel: "custom_bridge" });
  assert.match(neutralCustom.text, /^\[Bridge Session Instructions\]/);
  assert.match(neutralCustom.text, /\[End Bridge Session Instructions\]$/);
  assert.match(neutralCustom.text, /You are talking to the user through a Wanda chat bridge\./);
  assert.match(neutralCustom.text, /sessions and cwd changes\./);
  assert.doesNotMatch(neutralCustom.text, /Telegram/);
  assert.doesNotMatch(neutralCustom.text, /Scheduled tasks:/);

  const customNoCron = buildSessionInstructions({
    ...base,
    channel: "custom_bridge",
    channelInstructions: { label: "Headless Channel", intro: "You are connected via a custom bridge.", includeCron: false },
  });
  assert.match(customNoCron.text, /^\[Headless Channel Session Instructions\]/);
  assert.match(customNoCron.text, /\[End Headless Channel Session Instructions\]$/);
  assert.match(customNoCron.text, /You are connected via a custom bridge\./);
  assert.match(customNoCron.text, /sessions and cwd changes\./);
  assert.doesNotMatch(customNoCron.text, /Telegram private-chat bridge/);
  assert.doesNotMatch(customNoCron.text, /Scheduled tasks:/);

  const customWithCron = buildSessionInstructions({
    ...base,
    channel: "custom_bridge",
    channelInstructions: { intro: "Custom intro with cron.", includeCron: true },
  });
  assert.match(customWithCron.text, /^\[Bridge Session Instructions\]/);
  assert.match(customWithCron.text, /Custom intro with cron\./);
  assert.match(customWithCron.text, /Scheduled tasks:/);

  // Unsafe label characters (newlines, brackets, control chars) are stripped and length is bounded.
  const hostileLabel = buildSessionInstructions({
    ...base,
    channel: "custom_bridge",
    channelInstructions: { label: "Bad]\n[End\u0000\u202e " + "x".repeat(100), intro: "Safe." },
  });
  const firstLine = hostileLabel.text.split("\n", 1)[0]!;
  assert.match(firstLine, /^\[Bad End x+ Session Instructions\]$/);
  assert.ok(firstLine.length <= "[".length + 64 + " Session Instructions]".length);

  const emptyAfterSanitize = buildSessionInstructions({
    ...base,
    channel: "custom_bridge",
    channelInstructions: { label: "[\n\r\t]", intro: "Safe." },
  });
  assert.match(emptyAfterSanitize.text, /^\[Bridge Session Instructions\]/);
});

test("skill usage supports extended channels, rejects reserved prototype keys, and enforces 16-channel cap", t => {
  const root = temp(t);
  const cwd = resolve(root, "workspace");
  const stateDir = resolve(root, "state");
  const stateFile = resolve(stateDir, "state.json");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const options = { defaultCwd: cwd, allowedRoots: [root], stateFile };
  const at1 = new Date("2026-06-01T10:00:00.000Z");
  const at2 = new Date("2026-06-02T10:00:00.000Z");

  // Pre-existing legacy { telegram, acp } store remains readable and updatable.
  const usagePath = resolve(stateDir, "skill-usage.json");
  writeFileSync(usagePath, JSON.stringify({
    version: 1,
    updatedAt: at1.toISOString(),
    skills: {
      demo: {
        uses: 2, explicitUses: 1, turnFailures: 0,
        firstUsedAt: at1.toISOString(), lastUsedAt: at1.toISOString(),
        channels: { telegram: 1, acp: 1 },
        recentDays: ["2026-06-01"],
      },
    },
  }) + "\n", { mode: 0o600 });

  const legacy = readSkillUsage(options);
  assert.equal(legacy.kind, "ok");
  assert.deepEqual(legacy.store.skills.demo?.channels, { telegram: 1, acp: 1 });

  assert.deepEqual(recordSkillUsage(options, {
    skills: ["demo", "fresh"], channel: "custom_bridge", hadFailure: false, at: at2,
  }), { kind: "ok" });

  const updated = readSkillUsage(options);
  assert.equal(updated.kind, "ok");
  assert.equal(updated.store.skills.demo?.uses, 3);
  assert.deepEqual(updated.store.skills.demo?.channels, { telegram: 1, acp: 1, custom_bridge: 1 });
  assert.equal(updated.store.skills.fresh?.uses, 1);
  assert.deepEqual(updated.store.skills.fresh?.channels, { telegram: 0, acp: 0, custom_bridge: 1 });

  // Invalid and prototype-reserved channel names fail closed without corrupting the store.
  t.mock.method(console, "log", () => {});
  for (const bad of ["", "UPPER", "../bad", "1digit", "has space", "a".repeat(33), "__proto__", "constructor", "prototype"]) {
    assert.deepEqual(recordSkillUsage(options, { skills: ["demo"], channel: bad, hadFailure: false, at: at2 }), { kind: "degraded" });
  }
  assert.equal(readSkillUsage(options).store.skills.demo?.uses, 3);

  // 16 total channels (telegram + acp + 14 custom) succeed; 17th fails closed.
  for (let i = 1; i <= 13; i++) {
    assert.deepEqual(recordSkillUsage(options, { skills: ["demo"], channel: `chan-${i}`, hadFailure: false, at: at2 }), { kind: "ok" });
  }
  assert.equal(Object.keys(readSkillUsage(options).store.skills.demo!.channels).length, 16);
  assert.deepEqual(recordSkillUsage(options, { skills: ["demo"], channel: "chan-14", hadFailure: false, at: at2 }), { kind: "degraded" });
  assert.equal(Object.keys(readSkillUsage(options).store.skills.demo!.channels).length, 16);

  // Valid skill names matching SKILL_NAME_PATTERN (including "constructor" and "prototype") remain readable and updatable.
  assert.deepEqual(recordSkillUsage(options, {
    skills: ["constructor", "prototype"], channel: "custom_bridge", hadFailure: false, at: at2,
  }), { kind: "ok" });
  const reservedSkills = readSkillUsage(options);
  assert.equal(reservedSkills.kind, "ok");
  assert.equal(reservedSkills.store.skills["constructor"]?.channels.custom_bridge, 1);
  assert.equal(reservedSkills.store.skills["prototype"]?.channels.custom_bridge, 1);
  assert.deepEqual(recordSkillUsage(options, {
    skills: ["another"], channel: "telegram", hadFailure: false, at: at2,
  }), { kind: "ok" });
  assert.equal(readSkillUsage(options).store.skills.another?.uses, 1);

  // Raw JSON files containing __proto__, constructor, or prototype keys in channels degrade safely.
  for (const reserved of ["__proto__", "constructor", "prototype"]) {
    const rawJson = `{"version":1,"updatedAt":"${at1.toISOString()}","skills":{"demo":{"uses":2,"explicitUses":0,"turnFailures":0,"firstUsedAt":"${at1.toISOString()}","lastUsedAt":"${at1.toISOString()}","channels":{"telegram":1,"acp":0,"${reserved}":1},"recentDays":["2026-06-01"]}}}\n`;
    writeFileSync(usagePath, rawJson, { mode: 0o600 });
    assert.equal(readSkillUsage(options).kind, "degraded", `expected degraded for reserved key ${reserved}`);
  }

  // Tampered totals with extended channels still degrade safely.
  writeFileSync(usagePath, JSON.stringify({
    version: 1,
    updatedAt: at1.toISOString(),
    skills: {
      demo: {
        uses: 2, explicitUses: 0, turnFailures: 0,
        firstUsedAt: at1.toISOString(), lastUsedAt: at1.toISOString(),
        channels: { telegram: 1, acp: 0, custom_bridge: 5 },
        recentDays: ["2026-06-01"],
      },
    },
  }) + "\n", { mode: 0o600 });
  assert.equal(readSkillUsage(options).kind, "degraded");
});

test("saveUpload strictly allows only dedicated upload directories and knowledge tools exclude .wanda-uploads", t => {
  const root = temp(t);
  const cwd = resolve(root, "workspace");
  const stateFile = resolve(root, "state/state.json");
  mkdirSync(cwd, { recursive: true });

  const defPath = core.saveUpload(cwd, "note.txt", Buffer.from("hello"));
  assert.ok(defPath.startsWith(resolve(cwd, core.DEFAULT_UPLOAD_DIR_NAME) + "/"));

  const corePath = core.saveUpload(cwd, "secret-upload.md", Buffer.from("needle-token"), core.CORE_UPLOAD_DIR_NAME);
  assert.ok(corePath.startsWith(resolve(cwd, core.CORE_UPLOAD_DIR_NAME) + "/"));
  assert.equal(readFileSync(corePath, "utf8"), "needle-token");

  for (const bad of [
    "", ".", "..", "../escape", "a/b", ".a..b", "bad dir",
    "memory", "history", ".ssh", ".agents", ".git", ".custom-uploads",
    ".WANDA-UPLOADS", ".Telegram-Uploads",
  ]) {
    assert.throws(
      () => core.saveUpload(cwd, "note.txt", Buffer.from("x"), bad as UploadDirName),
      err => err instanceof core.UiError && err.code === core.UPLOAD_FAILED,
      `expected rejection for upload dir ${bad}`,
    );
  }

  // Knowledge search (both rg and Node fallback), overview, and inbox validation exclude .wanda-uploads.
  writeFileSync(resolve(cwd, "visible.md"), "# Visible\nneedle-token\n");
  const kbOpts = { knowledgeRoot: cwd, allowedRoots: [root], stateFile };
  const rgRes = knowledgeSearch(kbOpts, { query: "needle-token" });
  assert.equal(rgRes.kind, "ok");
  assert.deepEqual(rgRes.results.map(r => r.path), ["visible.md"]);

  const nodeRes = knowledgeSearch({ ...kbOpts, rgBinary: null }, { query: "needle-token" });
  assert.equal(nodeRes.kind, "ok");
  assert.equal(nodeRes.engine, "node");
  assert.deepEqual(nodeRes.results.map(r => r.path), ["visible.md"]);

  const overview = knowledgeOverview({ ...kbOpts, rgBinary: null }, {});
  assert.equal(overview.kind, "ok");
  assert.equal(overview.summary.markdownFiles, 1);

  assert.equal(isValidInboxRelativePath(".wanda-uploads"), false);
  assert.equal(isValidInboxRelativePath(".wanda-uploads/sub"), false);
  assert.equal(isValidInboxRelativePath(".WANDA-UPLOADS"), false);
});

test("SessionManager forwards custom channel, channelInstructions, and CORE_UPLOAD_DIR_NAME", async t => {
  const root = temp(t);
  const cwd = resolve(root, "workspace");
  const stateDir = resolve(root, "state");
  const stateFile = resolve(stateDir, "state.json");
  mkdirSync(resolve(cwd, ".agents/skills/demo"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(resolve(cwd, ".agents/skills/demo/SKILL.md"), "---\nname: demo\ndescription: demo\n---\nbody\n");

  const prompts: Array<{ sessionId: string; content: unknown }> = [];
  const updateListeners = new Set<(id: string, update: SessionUpdate) => void>();
  let resolvePrompt: ((result: { stopReason: string }) => void) | undefined;
  const client: AgentBackend = {
    capabilities: AGY_CAPABILITIES,
    connected: true,
    ensureConnected: async () => {},
    newSession: async () => ({ sessionId: "sess-1", configOptions: [] }),
    resumeSession: async () => ({ sessionId: "sess-1", configOptions: [] }),
    setConfigOption: async () => [],
    listSessions: async () => [],
    prompt: (sessionId, content, options) => {
      prompts.push({ sessionId, content });
      options?.onSent?.();
      const promise = new Promise<{ stopReason: string }>(res => { resolvePrompt = res; });
      return { rpcId: 1, promise };
    },
    cancel: async () => {},
    respondPermission: async () => {},
    respondElicitation: async () => {},
    onSessionUpdate: fn => { updateListeners.add(fn); return () => updateListeners.delete(fn); },
    onPermissionRequest: () => () => {},
    onElicitationRequest: () => () => {},
    onDisconnect: () => () => {},
    closeSession: async () => {},
    forceReset: async () => {},
    dispose: async () => {},
  };
  const store = new core.StateStore(stateFile);
  const manager = new core.SessionManager(client, store, {
    defaultCwd: cwd,
    allowedCwdRoots: [root],
    stateFile,
    cancelTimeoutMs: 5000,
    quietNoticeMs: 0,
    channel: "custom_bridge",
    channelInstructions: { label: "Custom Host", intro: "Headless intro.", includeCron: false },
    uploadDirName: core.CORE_UPLOAD_DIR_NAME,
  });
  let onTurnEnd: (() => void) | undefined;
  const turnEnded = new Promise<void>(res => { onTurnEnd = res; });
  const unsub = manager.onEvent(event => {
    if (event.kind === "turn-end") onTurnEnd?.();
  });
  try {
    await manager.document("peer-1", Buffer.from("payload"), "doc.txt", "text/plain", "read this");
    assert.equal(prompts.length, 1);
    const promptText = JSON.stringify(prompts[0]!.content);
    assert.match(promptText, /\[Custom Host Session Instructions\]/);
    assert.match(promptText, /Headless intro\./);
    assert.doesNotMatch(promptText, /Scheduled tasks:/);
    assert.equal(readdirSync(resolve(cwd, core.CORE_UPLOAD_DIR_NAME)).length, 1);

    // Emit tool usage for demo skill and finish the turn.
    const sessionId = store.get("peer-1")!.activeSessionId!;
    for (const listener of updateListeners) {
      listener(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "read",
        status: "completed",
        rawInput: { path: resolve(cwd, ".agents/skills/demo/SKILL.md") },
      });
    }
    resolvePrompt!({ stopReason: "end_turn" });
    await turnEnded;
    // Usage recording runs synchronously right after turn-end emit in the same microtask.
    const usage = readSkillUsage({ defaultCwd: cwd, allowedRoots: [root], stateFile });
    assert.equal(usage.kind, "ok");
    assert.equal(usage.store.skills.demo?.channels.custom_bridge, 1);
  } finally {
    unsub();
    await manager.dispose();
  }
});

test("headless callers opt into recoverable trash without enabling it by default", t => {
  const root = temp(t), path = resolve(root, "note.md");
  const input: core.SandboxedTrashPolicy = { dir: resolve(root, ".trash"), lockPath: resolve(root, "trash.lock"),
    relativeTo: root, includePaths: [root] };
  const trash: core.TrashPolicy = core.normalizeTrashPolicy(input);
  assert.ok(core.isTrashPathAllowed("note.md", trash));
  for (const { name } of core.SANDBOXED_FS_TOOL_SCHEMAS) {
    assert.equal(core.sandboxedFsToolEnabled(name), name !== "fs_trash");
    assert.equal(core.sandboxedFsToolEnabled(name, { trash }), true);
  }
  const policy = { allowedRoots: [root], trash };
  core.sandboxedWrite(path, "hello", policy);
  const receipt = core.sandboxedTrash(path, core.sandboxedRead(path, policy).version, policy);
  assert.ok(receipt.trashed && !receipt.uncertain && !existsSync(path));
});

test("core exposes bounded standard emoji normalization and validation", () => {
  assert.equal(core.MAX_REACTION_EMOJI_LENGTH, 32);
  for (const [raw, canonical] of [["❤", "❤️"], ["❤‍🔥", "❤️‍🔥"], ["🤷🏽‍♀", "🤷🏽‍♀️"], ["👁‍🗨", "👁️‍🗨️"]] as const) {
    assert.equal(core.isStandardEmoji(raw), true);
    assert.equal(core.normalizeStandardEmoji(raw), canonical);
    assert.equal(core.normalizeStandardEmoji(canonical), canonical);
  }
  assert.equal(core.isStandardEmoji("👍👍"), false);
  assert.equal(core.normalizeStandardEmoji("👍".repeat(17)), undefined);
});

test("core-runtime exports expected headless runtime surface", () => {
  for (const name of [
    "loadCoreRuntimeConfig", "normalizeLaunchEnv", "resolveRuntimeBotRouting",
    "expandPath", "canonicalPath", "within", "isSensitivePath",
    "BACKEND_CAPABILITY_MATRIX", "CapabilityPolicyError", "normalizeCapabilityPolicy", "validateCapabilityPolicy",
    "requiredSecurityCapabilities", "serializeCapabilityPolicy", "deserializeCapabilityPolicy", "capabilityDenial", "mcpServerAllowed",
    "sandboxedRead", "sandboxedWrite", "sandboxedEdit", "sandboxedList", "sandboxedSearch", "SandboxedFsError",
    "SANDBOXED_FS_MCP_SERVER_NAME", "SANDBOXED_FS_TOOLS", "isSandboxedFsTool", "SANDBOXED_FS_TOOL_SCHEMAS",
    "FS_READ_TOOL", "FS_WRITE_TOOL", "FS_EDIT_TOOL", "FS_LIST_TOOL", "FS_SEARCH_TOOL", "FS_TRASH_TOOL",
    "sandboxedTrash", "normalizeTrashPolicy", "isTrashPathAllowed", "sandboxedFsToolEnabled",
    "SandboxedFsMcpSession", "runSandboxedFsMcp", "buildSandboxedFsMcp", "securityBaselineInstructions", "redactStreamingSecrets",
    "runGuardedRuntime", "RestartGuard", "RESTART_WINDOW_MS",
    "acquireInstanceLock", "instanceLockPath", "InstanceLockError",
    "log", "registerSecret", "redact", "redactSecrets", "readWandaVersion",
    "APPROVAL_MODES", "isApprovalMode", "DEFAULT_BACKEND", "AGENT_BACKENDS", "backendCli", "createSessionClient",
    "CRON_LIST_TOOL", "CRON_UPSERT_TOOL", "CRON_DELETE_TOOL", "runCronTool",
    "StateStore", "SessionManager", "MEMORY_FLUSH_PROMPT", "turnText", "rawTurnText", "encodeChatKey", "parseChatKey",
    "seedSkillManager", "loadLongTermMemory", "MAX_MEMORY_BYTES", "queryHistory", "knowledgeCapture",
    "setHistoryReaction", "readHistoryReactions", "parseReactionRecord",
    "extractOutboundFiles", "prepareOutboundFile", "OutboundFileError",
    "parseAgentOutput", "extractReactionDirectives", "normalizeReactionEmoji", "DEFAULT_REACTION_EMOJIS", "resolveTurnReaction", "turnReactionContext", "turnToolCount",
    "extractSkillProposalDirectives", "saveUpload", "UPLOAD_FAILED", "DEFAULT_UPLOAD_DIR_NAME",
    "CORE_UPLOAD_DIR_NAME", "ALLOWED_UPLOAD_DIR_NAMES",
    "UiError", "UiErrorCode", "t", "resolveLocale", "documentPrompt", "formatUiError",
  ] as const) {
    assert.notEqual(core[name], undefined, `missing core-runtime export: ${name}`);
  }
});
