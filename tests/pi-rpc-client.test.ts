import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import fs, { readdirSync, existsSync, appendFileSync, chmodSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { BackendRpcError, PI_CAPABILITIES } from "../src/backend/types.js";
import { captureEmptyPiSession, createPiSessionSeed, ensurePiSessionDirectory, findPiSession, findPiSessionFile,
  listPiSessions, MAX_SESSION_HEADER_BYTES, MAX_SESSION_SCAN_BYTES, piSessionDirectory } from "../src/backend/pi/sessions.js";
import { formatPiToolTitle } from "../src/backend/pi/protocol.js";
import { backendCli } from "../src/backend/registry.js";
import { registerSecret } from "../src/core/secrets.js";
import { typedJsonl, MAX_FRAME_BYTES, type TypedFrame } from "../src/backend/jsonl.js";
const { parse: parseSupportedPiVersion, checkVersion: checkPiVersion } = backendCli.pi;
import { temp, until } from "./fixture-helpers.js";
import { serializeCapabilityPolicy, type CapabilityPolicy } from "../src/policy/capability-policy.js";
import { idleClock } from "./hibernation-helpers.js";
import { piExtensionPath } from "../src/backend/pi/resources.js";
import { createSessionClient, loadCoreRuntimeConfig } from "../src/core-runtime.js";
import { piSetup } from "./pi-helpers.js";

const restricted = (root: string) => ({
  disableShell: true, disableDynamicToolDiscovery: true, disableUntrustedExtensions: true,
  allowedTools: ["web_search", "fetch_content", "bash", "read", "tool_search"],
  allowedMcpServers: ["wanda-brain", "wanda-fs"], filesystem: { enforceRoots: true, allowedRoots: [root],
    preWriteSnapshot: { dir: resolve(root, ".history"), relativeTo: root, lockPath: resolve(root, "history.lock"), includePaths: [root] } },
});

test("Pi copies only bounded private auth and model files into a disposable restricted profile", async t => {
  const root = temp(t), source = resolve(root, "profile");
  mkdirSync(source);
  for (const file of ["auth.json", "models.json", "mcp.json", "settings.json"]) writeFileSync(resolve(source, file), JSON.stringify({ file }));
  for (const dir of ["extensions", "packages"]) mkdirSync(resolve(source, dir));
  const h = piSetup(t, { capabilityPolicy: { allowedMcpServers: [] }, env: { PI_CODING_AGENT_DIR: source } }, root);
  const { sessionId } = await h.client.newSession(h.cwd);
  const profile = h.launches[0]!.env.PI_CODING_AGENT_DIR!;
  assert.notEqual(profile, source);
  assert.equal(h.launches[0]!.args.includes("--no-extensions"), false);
  assert.equal(statSync(profile).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(profile).sort(), ["auth.json", "models.json"]);
  for (const file of ["auth.json", "models.json"]) {
    assert.equal(statSync(resolve(profile, file)).mode & 0o777, 0o600);
    assert.equal(readFileSync(resolve(profile, file), "utf8"), JSON.stringify({ file }));
  }
  writeFileSync(resolve(profile, "auth.json"), "{}");
  assert.notEqual(readFileSync(resolve(source, "auth.json"), "utf8"), "{}");
  await h.client.closeSession(sessionId);
  assert.equal(existsSync(profile), false);
});

test("restricted Pi resolves provider files against the client's HOME", async t => {
  const home = temp(t), fallback = temp(t);
  t.mock.method(os, "homedir", () => fallback);
  for (const PI_CODING_AGENT_DIR of ["~/profile", undefined]) {
    const source = resolve(home, PI_CODING_AGENT_DIR ? "profile" : ".pi/agent");
    mkdirSync(source, { recursive: true });
    const files = ["auth.json", "models.json"];
    for (const file of files) writeFileSync(resolve(source, file), JSON.stringify({ file }));
    const h = piSetup(t, { capabilityPolicy: { allowedTools: ["read"] }, env: { HOME: home, PI_CODING_AGENT_DIR } });
    await h.client.newSession(h.cwd);
    const profile = h.launches[0]!.env.PI_CODING_AGENT_DIR!;
    assert.notEqual(profile, source);
    assert.deepEqual(readdirSync(profile).sort(), files);
    for (const file of files) assert.equal(readFileSync(resolve(profile, file), "utf8"), JSON.stringify({ file }));
  }
});

test("Pi discards a partially copied profile when provider data exceeds the bound", async t => {
  const source = temp(t);
  writeFileSync(resolve(source, "auth.json"), "{}");
  writeFileSync(resolve(source, "models.json"), Buffer.alloc(4 * 1024 * 1024 + 1, 32));
  const h = piSetup(t, { capabilityPolicy: { allowedTools: ["read"] }, env: { PI_CODING_AGENT_DIR: source } });
  await assert.rejects(h.client.newSession(h.cwd), { message: "pi_provider_config_unavailable" });
  assert.equal(h.launches.length, 0);
  assert.deepEqual(readdirSync(h.client.sessionDir), []);
});

test("Pi ignores linked profile files and never falls back to the home profile for an explicit empty directory", async t => {
  const home = temp(t), profile = resolve(home, ".pi/agent"), linked = resolve(home, "linked");
  mkdirSync(profile, { recursive: true }); mkdirSync(linked);
  writeFileSync(resolve(profile, "models.json"), "{}");
  symlinkSync(resolve(profile, "models.json"), resolve(linked, "models.json"));
  linkSync(resolve(profile, "models.json"), resolve(linked, "auth.json"));
  writeFileSync(resolve(profile, "auth.json"), "{}");
  t.mock.method(os, "homedir", () => home);
  for (const PI_CODING_AGENT_DIR of [undefined, "", linked, "relative", "~/.pi/../.pi/agent"]) {
    const h = piSetup(t, { capabilityPolicy: { disableUntrustedExtensions: true }, env: { HOME: "", PI_CODING_AGENT_DIR } });
    await h.client.newSession(h.cwd);
    assert.deepEqual(readdirSync(h.launches[0]!.env.PI_CODING_AGENT_DIR!), PI_CODING_AGENT_DIR === undefined ? ["auth.json"] : []);
  }
});

test("Pi disables project approval exactly once for each isolation policy, not for ordinary sessions", async t => {
  const root = temp(t);
  const cases: Array<[CapabilityPolicy | undefined, number]> = [
    [undefined, 0], [{ disableShell: true }, 0], [{ allowedMcpServers: ["wanda-brain"] }, 1],
    [{ allowedMcpServers: [] }, 1], [{ allowedTools: ["read"] }, 1], [{ filesystem: { enforceRoots: true, allowedRoots: [root] } }, 1],
    [{ disableUntrustedExtensions: true }, 1], [restricted(root), 1],
  ];
  for (const [capabilityPolicy, count] of cases) {
    const h = piSetup(t, { capabilityPolicy });
    const { sessionId } = await h.client.newSession(h.cwd);
    const { args } = h.launches[0]!;
    assert.equal(args.filter(arg => arg === "--no-approve").length, count, JSON.stringify(capabilityPolicy));
    assert.equal(args.includes("--no-extensions"), !!capabilityPolicy?.disableUntrustedExtensions);
    await h.client.closeSession(sessionId);
  }
});

test("shell-only policy preserves local resources and verifies the extension without a temporary profile", async t => {
  const source = temp(t), skill = resolve(source, "skills");
  const h = piSetup(t, { capabilityPolicy: { disableShell: true }, resolveSkillPaths: () => [skill], env: { PI_CODING_AGENT_DIR: source } });
  await h.client.newSession(h.cwd);
  const { args, env } = h.launches[0]!;
  assert.equal(env.PI_CODING_AGENT_DIR, source);
  for (const flag of ["--agent-dir", "--no-extensions", "--no-approve", "--no-prompt-templates", "--no-context-files", "--no-skills", "--no-mcp", "builtin:mcp"])
    assert.ok(!args.includes(flag), flag);
  assert.equal(args[args.indexOf("--exclude-tools") + 1], "bash,powershell");
  assert.equal(args[args.indexOf("--skill") + 1], skill);
  assert.ok(h.sent().some(f => f.message === "/wanda-internal-policy"));
});

test("Pi snapshots host-approved extension paths, keeps explicit skills only on persistent sessions and rejects invalid paths", async t => {
  const root = temp(t), first = resolve(root, "extension one.js"), second = resolve(root, "two.ts"), skill = resolve(root, "skills");
  const piExtensions = [first, second];
  const h = piSetup(t, { piExtensions, capabilityPolicy: { disableUntrustedExtensions: true }, resolveSkillPaths: () => [skill] }, root);
  piExtensions[0] = "changed";
  for (const ephemeral of [false, true]) {
    await h.client.newSession(h.cwd, { ephemeral });
    const { args } = h.launches.at(-1)!;
    assert.ok(args.includes("--no-extensions") && args.includes("--no-skills"));
    assert.deepEqual(args.flatMap((flag, i) => flag === "-e" ? [args[i + 1]] : []), [piExtensionPath(), first, second, "builtin:mcp"]);
    assert.equal(args.includes("--skill"), !ephemeral);
    if (!ephemeral) assert.equal(args[args.indexOf("--skill") + 1], skill);
  }
  const config = loadCoreRuntimeConfig({ DEFAULT_CWD: h.cwd, STATE_FILE: h.stateFile }, root, { readOnly: true });
  for (const path of ["", "relative.js", "builtin:mcp", "/bad\0file", "/bad\nname", "/bad\u007fname"]) {
    assert.throws(() => createSessionClient("pi", config, { kind: "unresolved" }, {}, { piExtensions: [path] }), /invalid_pi_extension/);
  }
});

test("Pi restricts native discovery, enforces both MCP mounts and re-verifies after mode, compact and hibernation", async t => {
  const root = temp(t), capabilityPolicy = restricted(root), wire = serializeCapabilityPolicy(capabilityPolicy);
  const h = piSetup(t, { capabilityPolicy, approvalMode: "auto", env: { PI_CODING_AGENT_DIR: "inherited",
    WANDA_PI_CAPABILITY_POLICY: "bad", WANDA_PI_SANDBOXED_FS_MCP: "bad" } }, root);
  capabilityPolicy.allowedTools.push("other"); capabilityPolicy.filesystem.allowedRoots.push("/");
  const idle = idleClock(h.manager);
  await h.manager.ensureSession("1");
  const id = h.manager.snapshot("1").state.activeSessionId!;
  assert.equal(h.client.hasSandboxedFs(id), true);
  await h.manager.setConfig("1", "mode", "plan");
  await h.manager.compact("1", undefined, { skipFlush: true });
  await idle(); assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated");
  assert.equal(h.client.hasSandboxedFs(id), false);
  await h.manager.ensureSession("1"); assert.equal(h.manager.snapshot("1").state.activeSessionId, id);
  assert.equal(h.client.hasSandboxedFs(id), true);
  assert.equal(h.manager.snapshot("1").options.find(o => o.id === "mode")?.currentValue, "plan");
  const background = await h.client.newSession(h.cwd, { ephemeral: true, interactive: true, approvalMode: "auto" });
  await h.client.closeSession(background.sessionId);
  assert.equal(h.launches.length, 3);
  assert.equal(h.launches[1]!.args.includes("--session"), true);
  assert.equal(h.launches[2]!.args.includes("--no-session"), true);
  for (const { args, env } of h.launches) {
    for (const flag of ["--no-extensions", "--no-approve", "--no-prompt-templates", "--no-context-files", "builtin:mcp"]) assert.ok(args.includes(flag));
    assert.equal(args[args.indexOf("-e") + 1], piExtensionPath());
    const flag = (key: string) => args[args.indexOf(key) + 1]!.split(",").sort();
    assert.deepEqual(flag("--exclude-tools"), ["bash", "powershell", "codemode", "tool_search", "read", "write", "edit", "grep", "find", "ls"].sort());
    assert.deepEqual(flag("--tools"), ["fetch_content", "web_search", "mcp__wanda_brain__*", "mcp__wanda_fs__*"].sort());
    assert.equal(env.WANDA_PI_CAPABILITY_POLICY, wire);
    assert.ok(env.WANDA_PI_BRAIN_MCP); assert.ok(!args.includes("--no-mcp"));
    const fs = JSON.parse(env.WANDA_PI_SANDBOXED_FS_MCP!);
    assert.deepEqual(JSON.parse(fs.env.WANDA_FS_POLICY).allowedRoots, [root]);
    assert.deepEqual(JSON.parse(fs.env.WANDA_FS_POLICY).preWriteSnapshot, JSON.parse(wire!).filesystem.preWriteSnapshot);
    assert.equal(fs.env.STATE_FILE, h.stateFile);
    assert.equal(env.PI_CODING_AGENT_DIR, args[args.indexOf("--agent-dir") + 1]);
    assert.notEqual(env.PI_CODING_AGENT_DIR, "inherited");
  }
  assert.equal(new Set(h.launches.map(l => l.env.PI_CODING_AGENT_DIR)).size, 3);
  assert.equal(existsSync(h.launches[0]!.env.PI_CODING_AGENT_DIR!), false);
  assert.ok(h.sent().filter(f => f.message === "/wanda-internal-policy").length >= 5);
  assert.throws(() => h.client.prompt(id, "/wanda-internal-policy"), BackendRpcError);
});

test("Pi revokes the filesystem mount and reports unidentified tool activity on tool ID overflow", async t => {
  const root = temp(t), h = piSetup(t, { capabilityPolicy: restricted(root) }, root);
  const { sessionId } = await h.client.newSession(h.cwd);
  assert.equal(h.client.hasSandboxedFs(sessionId), true);
  const frames = Array.from({ length: 2049 }, (_, i) => ({ type: "tool_execution_start", toolCallId: String(i),
    toolName: "mcp__wanda_fs__fs_read", args: { path: `note-${i}` } }));
  await assert.rejects(h.client.prompt(sessionId, "frames:" + JSON.stringify({ frames })).promise, /backend_closed/);
  assert.deepEqual(h.disconnects, [{ id: sessionId, reason: "invalid_protocol" }]);
  assert.deepEqual(h.updates.at(-1)?.update, { sessionUpdate: "tool_call" });
  assert.equal(h.client.hasSandboxedFs(sessionId), false);
});

test("Pi clears inherited private mounts and disables MCP when no servers are allowed", async t => {
  for (const capabilityPolicy of [undefined, { allowedMcpServers: [] }, { allowedTools: ["web_search"] }]) {
    const h = piSetup(t, { capabilityPolicy, env: { WANDA_PI_CAPABILITY_POLICY: "bad", WANDA_PI_SANDBOXED_FS_MCP: "bad", WANDA_FS_POLICY: "bad" } });
    const { sessionId } = await h.client.newSession(h.cwd);
    assert.equal(h.client.hasSandboxedFs(sessionId), false);
    const { env, args } = h.launches[0]!;
    assert.equal(env.WANDA_PI_SANDBOXED_FS_MCP, undefined); assert.equal(env.WANDA_FS_POLICY, undefined);
    assert.equal(env.WANDA_PI_CAPABILITY_POLICY, serializeCapabilityPolicy(capabilityPolicy));
    assert.equal(args.includes("--no-mcp"), !!capabilityPolicy);
    if (capabilityPolicy?.allowedMcpServers) assert.equal(env.WANDA_PI_BRAIN_MCP, undefined);
    if (!capabilityPolicy) assert.ok(!args.includes("--agent-dir") && !args.includes("--no-extensions"));
  }
});

test("Pi rejects missing or mismatched verification, forbidden tools and failed mounts before admission", async t => {
  for (const mode of ["missing-extension", "missing-policy", "bad-policy", "no-report", "missing-fs",
    ...["bash", "powershell", "codemode", "tool_search", "read", "write", "edit", "grep", "find", "ls",
      "untrusted", "mcp__other__x"].map(name => "exposed:" + name)]) {
    const root = temp(t), h = piSetup(t, { capabilityPolicy: restricted(root), env: { PI_FIXTURE_MODE: mode } }, root);
    await assert.rejects(h.client.newSession(h.cwd), /pi_capability_policy_mismatch/, mode);
    assert.equal(h.stops.length, 1); assert.equal(h.disconnects.length, 0);
    assert.equal(existsSync(h.launches[0]!.env.PI_CODING_AGENT_DIR!), false);
    assert.deepEqual(readdirSync(h.client.sessionDir), [], mode);
  }
  const h = piSetup(t, { capabilityPolicy: { filesystem: { enforceRoots: false, allowedRoots: [], deniedPaths: ["/private"] } } });
  await assert.rejects(h.client.newSession(h.cwd), /pi_filesystem_unavailable/);
  assert.equal(h.launches.length, 0);
});

test("Pi rejects both missing enabled trash and unexpectedly exposed disabled trash at handshake", async t => {
  for (const enabled of [false, true]) for (const reported of [false, true]) {
    const root = temp(t), base = restricted(root);
    const trash = { dir: resolve(root, ".trash"), relativeTo: root, lockPath: resolve(root, "trash.lock"), includePaths: [root] };
    const capabilityPolicy = { ...base, filesystem: { ...base.filesystem, ...(enabled ? { trash } : {}) } };
    const h = piSetup(t, { capabilityPolicy, env: { PI_FIXTURE_MODE: reported ? "exposed:mcp__wanda_fs__fs_trash" : "normal" } }, root);
    const opening = h.client.newSession(h.cwd);
    if (enabled === reported) {
      const { sessionId } = await opening;
      await h.client.closeSession(sessionId);
    } else {
      await assert.rejects(opening, /pi_capability_policy_mismatch/);
      assert.equal(h.stops.length, 1);
    }
    const mounted = JSON.parse(h.launches[0]!.env.WANDA_PI_SANDBOXED_FS_MCP!);
    assert.equal(!!JSON.parse(mounted.env.WANDA_FS_POLICY).trash, enabled);
  }
});

test("live Pi policy drift during mode changes or compact tears down the affected process", async t => {
  for (const change of ["mode", "compact"]) {
    const h = piSetup(t, { capabilityPolicy: { disableShell: true }, env: { PI_FIXTURE_MODE: "drift" } });
    const { sessionId } = await h.client.newSession(h.cwd);
    await assert.rejects(change === "mode" ? h.client.setConfigOption(sessionId, "mode", "auto") : h.client.compact(sessionId),
      /pi_capability_policy_mismatch/);
    assert.deepEqual(h.disconnects, [{ reason: "pi_capability_policy_mismatch", id: sessionId }]);
    assert.ok(!h.updates.some(e => e.update.compacted));
    assert.throws(() => h.client.prompt(sessionId, "not sent"));
  }
});

test("Pi versions >=1.8.0 only; probe is injectable and failures never expose output", async () => {
  for (const version of ["1.8.0", "1.8.1", "2.0.0", "1.9.0-rc.1"]) assert.equal(parseSupportedPiVersion("pi " + version), version);
  for (const version of ["1.7.99", "0.99.0", "1.8.0-rc.1", "secret=PRIVATE"]) assert.throws(() => parseSupportedPiVersion(version));
  assert.equal(await checkPiVersion("offline-pi", async binary => { assert.equal(binary, "offline-pi"); return "1.8.0"; }), "1.8.0");
  await assert.rejects(checkPiVersion("offline-pi", async () => { throw new Error("secret=PRIVATE"); }), error => error instanceof Error && !error.message.includes("PRIVATE"));
});
test("Pi handshake, image prompt, model provider split, thinking and sanitized child env", async t => {
  const h = piSetup(t, { model: "provider-a/model/one", thinking: "low", env: { ...process.env,
    TELEGRAM_BOT_TOKEN: "private", TELEGRAM_ALLOWED_USER_IDS: "123", GEMINI_FALLBACK_API_KEY: "private", GEMINI_API_KEY: "private" } });
  assert.deepEqual(h.client.capabilities, PI_CAPABILITIES);
  await h.client.ensureConnected(); assert.equal(h.launches.length, 0);
  const session = await h.client.newSession(h.cwd);
  assert.deepEqual(session.configOptions.map(o => [o.id, o.currentValue]), [["model", "provider-a/model/one"], ["thought_level", "low"], ["mode", "default"]]);
  assert.deepEqual(session.configOptions[0]!.options[0], { value: "provider-a/model/one", name: "Model One (provider-a)" });
  assert.ok(h.launches[0]!.detached); assert.ok(!h.launches[0]!.args.includes("--approve"));
  const commands = h.updates.find(e => e.update.sessionUpdate === "available_commands_update")!.update.availableCommands;
  assert.ok(Array.isArray(commands));
  assert.deepEqual(commands.find(c => c.name === "good-command"), { name: "good-command", description: "[sensitive field hidden] help" });
  assert.ok(commands?.some(c => c.name === "model"), "the session layer owns reserved names");
  await h.client.prompt(session.sessionId, "env").promise;
  const envText = h.updates.map(e => e.update.content).find(c => (c as { text?: string })?.text?.startsWith('{"args"')) as { text: string };
  const env = JSON.parse(envText.text);
  assert.equal(env.agent, "1");
  for (const key of ["telegram", "fallback", "gemini", "allowedIds"]) assert.equal(env[key], null);
  const result = await h.client.prompt(session.sessionId, [{ type: "text", text: "image" }, { type: "image", data: "AAAA", mimeType: "image/png" }]).promise;
  assert.equal(result.stopReason, "end_turn"); assert.ok(h.updates.some(e => (e.update.content as { text?: string })?.text === "reply:image:images=1"));
  const options = await h.client.setConfigOption(session.sessionId, "model", "provider-b/two");
  assert.equal(options[0]!.currentValue, "provider-b/two"); assert.deepEqual(options[1]!.options.map(o => o.value), ["off", "high"]);
  assert.equal((await h.client.setConfigOption(session.sessionId, "thought_level", "high"))[1]!.currentValue, "high");
});
test("Pi refuses colliding model labels without splitting them into a different native pair", async t => {
  const h = piSetup(t, { env: { PI_FIXTURE_MODE: "provider-collision" } });
  const { sessionId } = await h.client.newSession(h.cwd);
  const value = "alpha/beta/model";
  assert.equal(h.client.resolveModelSelection(sessionId, { requestedModel: value }), undefined);
  await assert.rejects(h.client.setConfigOption(sessionId, "model", value), BackendRpcError);
  assert.ok(!h.sent().some(r => r.type === "set_model"));
  assert.deepEqual(h.client.getModelSnapshot(sessionId).current, { provider: "alpha/beta", id: "model" });
});

test("Pi response acknowledgement does not settle a started prompt before agent_settled", async t => {
  const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
  let done = false;
  const req = h.client.prompt(sessionId, "delayed-settled"); void req.promise.then(() => { done = true; });
  await until(() => h.updates.some(e => e.update.sessionUpdate === "usage_update")); assert.equal(done, false);
  assert.equal((await req.promise).stopReason, "end_turn");
  assert.equal((await h.client.prompt(sessionId, "handled").promise).stopReason, "end_turn");
});
test("Pi maps text/thought/tools/usage and synthetically closes unfinished tools at both boundaries", async t => {
  const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
  for (const prompt of ["normal", "tool-fail", "unclosed-turn", "unclosed-settled"]) {
    h.updates.length = 0; await h.client.prompt(sessionId, prompt).promise;
    assert.ok(h.updates.some(e => e.update.sessionUpdate === "agent_thought_chunk"));
    const start = h.updates.find(e => e.update.sessionUpdate === "tool_call")!.update;
    assert.deepEqual([start.toolCallId, start.name, start.title, start.status, start.rawInput], ["tool-1", "read", "read: test.txt", "in_progress", { path: "test.txt" }]);
    const end = h.updates.find(e => e.update.sessionUpdate === "tool_call_update")!.update;
    assert.equal(end.title, "read: test.txt");
    assert.equal(end.status, prompt.startsWith("unclosed") ? "cancelled" : prompt === "tool-fail" ? "failed" : "completed");
    assert.ok(h.updates.some(e => e.update.sessionUpdate === "usage_update" && e.update.used === 1200 && e.update.size === 10000));
  }
});
test("Pi search titles redact before truncating and count additional queries", () => {
  for (const name of ["web_search", "search_web"]) {
    assert.equal(formatPiToolTitle(name, { query: "  one\n\u0000two\u202ethree  " }), name + ": one two three");
    assert.equal(formatPiToolTitle(name, { queries: ["one", "two", "three"] }), name + ": one (+2)");
    assert.equal(formatPiToolTitle(name, { query: "x".repeat(50) }), name + ": " + "x".repeat(47) + "…");
    assert.equal(formatPiToolTitle(name, { queries: ["secret=PRIVATE", "two"] }), name + ": [sensitive field hidden] (+1)");
    for (const args of [{}, { query: "\n\u0000" }, { queries: [] }, { queries: [1] }, { queries: ["a", null] }])
      assert.equal(formatPiToolTitle(name, args), name);
  }
});

test("Pi fetch titles expose only the first HTTP(S) hostname, never credentials, port or URL details", () => {
  const url = "https://alice:PRIVATE@Example.org:8443/PRIVATE?token=PRIVATE#PRIVATE";
  for (const name of ["fetch_content", "get_search_content", "web_fetch", "fetch_url", "fetch"]) {
    assert.equal(formatPiToolTitle(name, { url }), name + ": example.org");
    assert.equal(formatPiToolTitle(name, { urls: [url, "https://hidden.invalid"] }), name + ": example.org (+1)");
    assert.equal(formatPiToolTitle(name, { urls: ["http://example.com/\nsecret=PRIVATE"] }), name + ": example.com");
    for (const args of [{}, { url: "not a URL" }, { url: "file:///tmp/foo" }, { url: "ftp://example.org" },
      { url: "https://bad host/" }, { urls: [] }, { urls: [null] }, { urls: ["invalid", url] }])
      assert.equal(formatPiToolTitle(name, args), name);
  }
});

test("Pi download titles show only the normalized command and first public hostname", () => {
  for (const [command, title] of [
    ['curl -s "https://www.reuters.com/world?story=1&source=web" | head -n 50', "curl www.reuters.com"],
    ["\n  command /usr/bin/CURL -fsSL 'https://Reuters.com:8443/world/#news'", "curl reuters.com"],
    ["wget -qO- http://example.org/story?id=42", "wget example.org"],
    ["WGET2.exe --quiet https://example.com https://example.org", "wget2 example.com"],
    ["curl --url https://example.org./news", "curl example.org"],
    ['curl --url="https://www.reuters.com/world"', "curl www.reuters.com"],
    ["wget -q -O - https://example.org/story", "wget example.org"],
    ["curl https://" + "a".repeat(50) + ".com", "curl " + "a".repeat(47) + "…"],
  ] as const) assert.equal(formatPiToolTitle("bash", { command }), "bash: " + title, command);
  assert.equal(formatPiToolTitle("powershell", { command: 'C:\\bin\\Curl.EXE -s "https://example.com/news"' }), "powershell: curl example.com");
});

test("Pi download titles suppress the hostname for sensitive arguments anywhere in the command", () => {
  const url = "https://reuters.com/";
  for (const flag of ["-H", "-sH", "-sLHu", "--header", "-u", "-su", "--user", "-b", "-sb", "--cookie", "-d", "-sd", "--data",
    "--data-raw", "--oauth2-bearer", "--netrc", "--netrc-file", "--proxy-user", "-U", "--cert", "--key", "--password",
    "--http-user", "--http-password", "--proxy-password", "'--header'", "--header=value"]) {
    assert.equal(formatPiToolTitle("bash", { command: `curl ${flag} value ${url}` }), "bash: curl", flag);
  }
  const marker = "pi-registered-fixture";
  registerSecret(marker);
  for (const command of [
    `curl ${url} -sHvalue`, `curl ${url} \\\n  -u alice`, `curl ${url}\n--header value`, `curl ${url} | head -H value`,
    `curl ${url} | echo ${marker}`, `curl ${url} https://alice@example.com/`, `curl ${url}?token=`, `curl ${url} | curl -n`,
    `curl ${url}${marker}`, `curl https://${marker.toUpperCase()}.com`, "curl https://alice:pass@reuters.com/",
    "curl https://alice@reuters.com/", `curl ${url} 'Bearer value'`, `curl ${url}?token=value`, `curl ${url}?secret=value`,
    `curl ${url}?password=value`, `curl ${url}?api_key=value`, `curl ${url}?access_token=value`,
  ]) assert.equal(formatPiToolTitle("bash", { command }), "bash: curl", command);
  assert.equal(formatPiToolTitle("powershell", { command: `wget2.exe ${url} --http-user=alice` }), "powershell: wget2");
});

test("Pi download titles omit local, reserved, numeric and ambiguous destinations", () => {
  for (const host of ["localhost", "127.0.0.1", "10.0.0.1", "127.1", "2130706433", "0x7f000001", "0177.0.0.1", "[::1]",
    "intranet", "api.internal", "box.local", "foo.lan", "host.home.arpa", "private.invalid", "foo.localhost", "box.home",
    "host.corp", "foo.localdomain", "foo.intranet", "host.arpa", "API.INTERNAL.", "bad..example.org", "bad\u0000.example.org"]) {
    assert.equal(formatPiToolTitle("bash", { command: `curl https://${host}/` }), "bash: curl", host);
  }
  for (const args of ["", "--version", "file:///etc/passwd", "ftp://example.org", "https://$VAR.example.org/",
    '"https://example.org/$VAR"', "https://example.org/$(id)", "https://example.org/`id`", "'https://example.org/",
    "| echo https://example.org", "; echo https://example.org", "# https://example.org", "https:///example.org",
    "https://box.local https://example.org"]) {
    assert.equal(formatPiToolTitle("bash", { command: `curl ${args}` }), "bash: curl", args);
  }
});

test("Pi tool title formatter shows bounded redacted summaries for bash, files, search and MCP", () => {
  assert.equal(formatPiToolTitle("bash", { command: "wanda profile list --json\necho second" }), "bash: wanda profile list --json");
  assert.equal(formatPiToolTitle("bash", { command: "curl -H 'Bearer secret123' https://private.invalid/?k=1" }), "bash: curl");
  assert.equal(formatPiToolTitle("bash", { command: "git status" }), "bash: git status");
  assert.equal(formatPiToolTitle("powershell", { command: "echo curl https://example.org" }), "powershell: echo curl [URL hidden]");
  assert.equal(formatPiToolTitle("read", { path: "/Users/alice/.wanda/profiles/pepper/workspace/BOT.md" }), "read: workspace/BOT.md");
  assert.equal(formatPiToolTitle("edit", { file_path: "src/config.ts" }), "edit: src/config.ts");
  assert.equal(formatPiToolTitle("grep", { pattern: "PI_MODEL", path: "src/config.ts" }), "grep: PI_MODEL (src/config.ts)");
  assert.equal(formatPiToolTitle("ls", { path: "/Users/alice/.wanda/profiles" }), "ls: .wanda/profiles");
  assert.equal(formatPiToolTitle("mcp__wanda_brain__memory_read", {}), "wanda-brain: memory_read");
  assert.equal(formatPiToolTitle("mcp__wanda_brain__knowledge_search", { query: "budget 2026" }), "wanda-brain: knowledge_search (budget 2026)");
  assert.equal(formatPiToolTitle("mcp__chrome_devtools__take_snapshot", {}), "chrome_devtools: take_snapshot");
  assert.equal(formatPiToolTitle("codemode", { code: "return 1" }), "codemode");
});
for (const [prompt, kind] of [["429", "rate_limited"], ["503", "overloaded"], ["unknown", "unknown"], ["retry-fail", "overloaded"]] as const)
  test("Pi classifies and redacts final errors: " + prompt, async t => {
    const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
    await assert.rejects(h.client.prompt(sessionId, prompt).promise, error => error instanceof BackendRpcError && error.kind === kind && !JSON.stringify(error).includes("PRIVATE"));
  });
test("Pi steer delivered queued/handled/started and explicit rejection; started race retains same-chunk output", async t => {
  const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
  const hold = h.client.prompt(sessionId, "hold");
  await until(() => h.updates.some(e => (e.update.content as { text?: string })?.text === "holding"));
  assert.deepEqual(await h.client.steer(sessionId, "queued"), { status: "delivered", disposition: "queued" });
  assert.deepEqual(await h.client.steer(sessionId, "handled"), { status: "delivered", disposition: "handled" });
  assert.deepEqual(await h.client.steer(sessionId, "reject"), { status: "not_delivered", reason: "backend_rejected" });
  const raced = await h.client.steer(sessionId, "race-started");
  assert.equal((await hold.promise).stopReason, "end_turn");
  assert.equal(raced.status, "delivered");
  if (raced.status !== "delivered") throw new Error("expected delivery");
  assert.equal(raced.disposition, "started"); assert.ok(raced.rpcId); assert.ok(raced.promise);
  assert.equal((await raced.promise!).stopReason, "end_turn");
  assert.ok(h.updates.some(e => (e.update.content as { text?: string })?.text === "reply:race-started"));
  const aborted = new AbortController(); aborted.abort();
  assert.equal((await h.client.steer(sessionId, "never-sent", { signal: aborted.signal })).status, "not_delivered");
  assert.equal((await h.client.steer("missing", "never-sent")).status, "not_delivered");
});
for (const message of ["exit-before-ack", "hang-ack", "bad-ack", "invalid"]) test("Pi steer possibly_delivered after write: " + message, async t => {
  const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
  const result = await h.client.steer(sessionId, message, { timeoutMs: 60 });
  assert.equal(result.status, "possibly_delivered"); assert.doesNotMatch(JSON.stringify(result), /PRIVATE|secret=/);
  assert.equal(h.sent().filter(req => req.message === message).length, 1);
});
test("Pi compact uses native RPC/stats; blocking extension UI auto-cancels while notifications are ignored", async t => {
  const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
  const result = await h.client.compact(sessionId, "keep decisions");
  assert.equal(result.tokensBefore, 1200); assert.equal(result.estimatedTokensAfter, 200); assert.doesNotMatch(result.summary!, /PRIVATE/);
  assert.ok(h.sent().some(f => f.type === "compact" && f.customInstructions === "keep decisions"));
  assert.equal((await h.client.getSessionStats(sessionId)).contextUsage?.tokens, 200);
  await h.client.prompt(sessionId, "ui").promise;
  const replies = h.sent().filter(f => f.type === "extension_ui_response");
  assert.equal(replies.length, 4); assert.ok(replies.every(f => f.cancelled === true));
  const hold = h.client.prompt(sessionId, "hold"); await until(() => h.sent().some(f => f.message === "hold"));
  await h.client.cancel(sessionId); assert.equal((await hold.promise).stopReason, "cancelled");
  const sent = h.sent(); assert.ok(sent.findIndex(f => f.type === "clear_queue") < sent.findIndex(f => f.type === "abort"));
});
for (const [mode, expected] of [["compact-stats-null", 175], ["compact-stats-failed", 175], ["compact-stats-zero", 0]] as const)
  test("Pi compact preserves response estimate unless fresh stats provide tokens: " + mode, async t => {
    const h = piSetup(t, { env: { PI_FIXTURE_MODE: mode } }), { sessionId } = await h.client.newSession(h.cwd);
    const result = await h.client.compact(sessionId);
    assert.equal(result.tokensBefore, 1200); assert.equal(result.estimatedTokensAfter, expected);
    if (mode === "compact-stats-null") assert.equal((await h.client.getSessionStats(sessionId)).contextUsage?.tokens, null);
    assert.ok(h.sent().some(f => f.type === "get_session_stats"));
  });
test("Pi compact classifies nothing-to-compact and already-compacted without rejecting unexpected errors", async t => {
  for (const [mode, reason] of [["compact-too-small", "nothing_to_compact"], ["compact-already", "already_compacted"]] as const) {
    const h = piSetup(t, { env: { PI_FIXTURE_MODE: mode } }), { sessionId } = await h.client.newSession(h.cwd);
    const result = await h.client.compact(sessionId);
    assert.deepEqual(result, { skippedReason: reason });
  }
  const h = piSetup(t, { env: { PI_FIXTURE_MODE: "compact-error" } }), { sessionId } = await h.client.newSession(h.cwd);
  await assert.rejects(h.client.compact(sessionId), err => err instanceof Error && err.name === "BackendRpcError");
});
test("Pi restores an empty session's original model and thinking before the first prompt, without CLI overrides", async t => {
  const h = piSetup(t, { model: "provider-b/two", thinking: "high" });
  const { sessionId } = await h.client.newSession(h.cwd);
  const created = h.launches[0]!.args;
  const seed = findPiSessionFile(h.client.sessionDir, sessionId, h.cwd)!;
  assert.equal(created[created.indexOf("--session") + 1], seed);
  assert.equal(created[created.indexOf("--session-dir") + 1], h.client.sessionDir);
  assert.equal(statSync(seed).mode & 0o777, 0o600);
  const entries = () => readFileSync(seed, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(entries()[0].version, 3);
  assert.deepEqual(await h.client.listSessions(), []);
  assert.equal(created[created.indexOf("--model") + 1], "provider-b/two");
  assert.equal(created[created.indexOf("--thinking") + 1], "high");
  await h.client.closeSession(sessionId);
  const { configOptions } = await h.client.resumeSession(sessionId, h.cwd);
  assert.deepEqual(configOptions.map(o => o.currentValue), ["provider-b/two", "high", "default"]);
  assert.deepEqual(configOptions[1]!.options.map(o => o.value), ["off", "high"]);
  assert.deepEqual(entries().slice(1).map(e => e.modelId ?? e.thinkingLevel), ["two", "high", "model/one", "medium", "two", "high"]);
  const resumed = h.launches[1]!.args;
  assert.equal(resumed[resumed.indexOf("--session") + 1], seed);
  assert.ok(!resumed.includes("--model")); assert.ok(!resumed.includes("--thinking"));
});
test("Pi confirms empty sessions past the listing prefix and refuses an inconclusive byte-limited scan", async t => {
  const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
  await h.client.closeSession(sessionId);
  const dir = h.client.sessionDir, file = findPiSessionFile(dir, sessionId)!;
  const model = { provider: "provider-b", modelId: "two" };
  appendFileSync(file, '{"type":"thinking_level_change","thinkingLevel":"low"}\n'.repeat(132) +
    JSON.stringify({ type: "model_change", ...model }) + '\n{"type":"thinking_level_change","thinkingLevel":"high"}\n');
  assert.deepEqual(listPiSessions(dir).map(s => s.sessionId), [sessionId]);
  assert.deepEqual(findPiSession(dir, sessionId), { file, hasMessage: false, model, thinkingLevel: "high" });
  const resumed = await h.client.resumeSession(sessionId, h.cwd);
  assert.deepEqual(resumed.configOptions.map(o => o.currentValue), ["provider-b/two", "high", "default"]);
  await h.client.closeSession(sessionId);
  appendFileSync(file, JSON.stringify({ type: "custom", data: "x".repeat(MAX_SESSION_SCAN_BYTES) }) + "\n");
  assert.deepEqual(listPiSessions(dir).map(s => s.sessionId), [sessionId]);
  assert.equal(findPiSession(dir, sessionId)?.unconfirmed, true);
  await assert.rejects(h.client.resumeSession(sessionId, h.cwd), { message: "pi_resume_failed" });
  const img = await h.client.newSession(h.cwd);
  await h.client.setConfigOption(img.sessionId, "model", "provider-b/two");
  await h.client.setConfigOption(img.sessionId, "thought_level", "high");
  await h.client.closeSession(img.sessionId);
  const imgFile = findPiSessionFile(dir, img.sessionId)!;
  appendFileSync(imgFile, JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "image", data: "x".repeat(MAX_SESSION_SCAN_BYTES) }] } }) + "\n");
  assert.equal(findPiSession(dir, img.sessionId)?.unconfirmed, true);
  const restoredImg = await h.client.resumeSession(img.sessionId, h.cwd);
  assert.deepEqual(restoredImg.configOptions.map(o => o.currentValue), ["provider-b/two", "high", "default"]);
});
test("Pi leaves sessions with messages to native restore even when the catalog changes", async t => {
  const h = piSetup(t, { model: "provider-a/model/one", thinking: "low" });
  const { sessionId } = await h.client.newSession(h.cwd);
  await h.client.prompt(sessionId, "first").promise;
  await h.client.setConfigOption(sessionId, "model", "provider-b/two");
  await h.client.setConfigOption(sessionId, "thought_level", "high");
  await h.client.closeSession(sessionId);
  const before = h.sent().length;
  const restored = await h.client.resumeSession(sessionId, h.cwd);
  assert.deepEqual(restored.configOptions.map(o => o.currentValue), ["provider-b/two", "high", "default"]);
  assert.ok(!h.launches[1]!.args.some(a => a === "--model" || a === "--thinking"));
  await h.client.closeSession(sessionId);
  const changed = piSetup(t, { env: { PI_FIXTURE_MODE: "missing-model" } }, h.root);
  await changed.client.resumeSession(sessionId, h.cwd);
  assert.ok(!h.sent().slice(before).some(r => r.type === "set_model" || r.type === "set_thinking_level"));
});
test("Pi retains the last valid selection and rejects a colliding provider/model label on empty restore", async t => {
  const h = piSetup(t, { env: { PI_FIXTURE_MODE: "provider-collision-missing" } });
  const { sessionId } = await h.client.newSession(h.cwd);
  await h.client.closeSession(sessionId);
  const file = findPiSessionFile(h.client.sessionDir, sessionId)!;
  const model = { provider: "alpha", modelId: "beta/model" };
  appendFileSync(file, [{ type: "model_change", ...model }, { type: "thinking_level_change", thinkingLevel: "low" },
    { type: "model_change", provider: "alpha/beta", modelId: 42 }, { type: "thinking_level_change", thinkingLevel: null }]
    .map(e => JSON.stringify(e) + "\n").join(""));
  const expected = { file, hasMessage: false, model, thinkingLevel: "low" };
  assert.deepEqual(findPiSession(h.client.sessionDir, sessionId), expected);
  await assert.rejects(h.client.resumeSession(sessionId, h.cwd), { message: "pi_resume_failed" });
  assert.deepEqual(findPiSession(h.client.sessionDir, sessionId), expected);
  assert.ok(!h.sent().some(r => r.type === "set_model" || r.type === "set_thinking_level"));
});
test("Pi rolls back extension metadata and startup defaults before retrying an empty session", async t => {
  const h = piSetup(t, { model: "provider-b/two", thinking: "high", env: { PI_FIXTURE_MODE: "custom-handshake" } });
  const { sessionId } = await h.client.newSession(h.cwd);
  await h.client.closeSession(sessionId);
  const file = findPiSessionFile(h.client.sessionDir, sessionId)!, before = readFileSync(file);
  await assert.rejects(h.client.resumeSession(sessionId, h.cwd), { message: "pi_resume_failed" });
  assert.deepEqual(readFileSync(file), before);
  const restarted = piSetup(t, {}, h.root);
  const resumed = await restarted.client.resumeSession(sessionId, h.cwd);
  assert.deepEqual(resumed.configOptions.map(o => o.currentValue), ["provider-b/two", "high", "default"]);
});
test("Pi retries the original selection after atomic rollback fails and forgets it after success", async t => {
  const h = piSetup(t, { model: "provider-b/two", thinking: "high", env: { PI_FIXTURE_MODE: "custom-handshake" } });
  const { sessionId } = await h.client.newSession(h.cwd);
  await h.client.closeSession(sessionId);
  const dir = h.client.sessionDir, file = findPiSessionFile(dir, sessionId)!;
  const publish = t.mock.method(fs, "renameSync", () => { throw new Error("injected rollback failure"); });
  await assert.rejects(h.client.resumeSession(sessionId, h.cwd), { message: "pi_resume_failed" });
  publish.mock.restore();
  assert.equal(publish.mock.callCount(), 1);
  assert.match(readFileSync(file, "utf8"), /extension-startup/);
  assert.deepEqual(findPiSession(dir, sessionId), { file, hasMessage: false,
    model: { provider: "provider-a", modelId: "model/one" }, thinkingLevel: "medium" });
  const resumed = await h.client.resumeSession(sessionId, h.cwd);
  assert.deepEqual(resumed.configOptions.map(o => o.currentValue), ["provider-b/two", "high", "default"]);
  await h.client.setConfigOption(sessionId, "thought_level", "off");
  await h.client.closeSession(sessionId);
  const next = await h.client.resumeSession(sessionId, h.cwd);
  assert.equal(next.configOptions[1]!.currentValue, "off");
});
test("Pi rejects matching but unavailable model and thinking values on empty restore", async t => {
  for (const mode of ["missing-current-model", "missing-current-thinking"]) {
    const h = piSetup(t, { env: { PI_FIXTURE_MODE: mode } });
    const { sessionId } = await h.client.newSession(h.cwd);
    await h.client.closeSession(sessionId);
    await assert.rejects(h.client.resumeSession(sessionId, h.cwd), { message: "pi_resume_failed" }, mode);
    assert.ok(!h.sent().some(r => r.type === "set_model" || r.type === "set_thinking_level"));
  }
});
test("Pi rejects ignored selection RPCs and unsupported thinking on empty restore", async t => {
  for (const mode of ["ignore-model", "ignore-thinking", "unsupported-thinking"]) {
    const h = piSetup(t, { model: "provider-b/two", thinking: "high", env: { PI_FIXTURE_MODE: mode } });
    const { sessionId } = await h.client.newSession(h.cwd);
    await h.client.closeSession(sessionId);
    if (mode === "unsupported-thinking") appendFileSync(findPiSessionFile(h.client.sessionDir, sessionId)!,
      '{"type":"thinking_level_change","thinkingLevel":"max"}\n');
    await assert.rejects(h.client.resumeSession(sessionId, h.cwd), { message: "pi_resume_failed" }, mode);
    assert.equal(h.sent().some(r => r.type === "set_thinking_level"), mode === "ignore-thinking");
    assert.equal(h.stops.length, 2);
    assert.deepEqual(h.disconnects, []);
  }
});
test("Pi lists without spawning, restores exact sessions, closing one process preserves siblings", async t => {
  const h = piSetup(t), a = await h.client.newSession(h.cwd), b = await h.client.newSession(h.cwd);
  await h.client.prompt(a.sessionId, "title secret=PRIVATE").promise;
  const list = await h.client.listSessions(h.cwd);
  assert.deepEqual(list.map(s => s.sessionId), [a.sessionId]); assert.equal(h.launches.length, 2);
  assert.doesNotMatch(JSON.stringify(list), /PRIVATE/);
  assert.equal(statSync(h.client.sessionDir).mode & 0o777, 0o700);
  await h.client.closeSession(a.sessionId);
  assert.equal((await h.client.prompt(b.sessionId, "sibling").promise).stopReason, "end_turn");
  const restored = await h.client.resumeSession(a.sessionId, h.cwd); assert.equal(restored.sessionId, a.sessionId);
  assert.ok(h.launches.at(-1)!.args.includes("--session"));
  const launches = h.launches.length;
  await assert.rejects(h.client.resumeSession("absent", h.cwd), /pi_session_not_found/);
  assert.equal(h.launches.length, launches);
  assert.deepEqual(h.stops[0], { pid: h.captures[0]!.pid, options: { expectedStartTime: h.captures[0]!.startTime } });
});
test("Pi pool caps concurrent openings and ephemeral tasks never persist transcripts", async t => {
  const h = piSetup(t, { maxSessions: 2 });
  const results = await Promise.allSettled(Array.from({ length: 3 }, () => h.client.newSession(h.cwd, { ephemeral: true })));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 2); assert.equal(h.launches.length, 2);
  assert.ok(h.launches.every(l => l.args.includes("--no-session") && !l.args.includes("--session-dir") && !l.args.includes("--session")));
  await assert.rejects(h.client.newSession(h.cwd), { message: "pi_pool_full" });
  assert.deepEqual(readdirSync(h.client.sessionDir), []);
  assert.deepEqual(await h.client.listSessions(), []);
});
test("Pi single-session crash/parser failure never resets a healthy sibling", async t => {
  const h = piSetup(t), a = await h.client.newSession(h.cwd), b = await h.client.newSession(h.cwd);
  await assert.rejects(h.client.prompt(a.sessionId, "invalid").promise);
  await until(() => h.disconnects.length > 0);
  assert.deepEqual(h.disconnects.map(d => d.id), [a.sessionId]);
  assert.equal((await h.client.prompt(b.sessionId, "healthy").promise).stopReason, "end_turn");
});
test("Pi failed launches and handshakes discard only the new seed", async t => {
  for (const mode of ["hang-state", "crash-state", "bad-state", "invalid-models", "missing-extension", "empty-seed", "wrong-session"]) {
    const h = piSetup(t, { env: { PI_FIXTURE_MODE: mode }, startupTimeoutMs: mode === "hang-state" ? 100 : 2000 });
    await assert.rejects(h.client.newSession(h.cwd), { message: "pi_start_failed" }, mode);
    assert.deepEqual(readdirSync(h.client.sessionDir), [], mode);
    assert.equal(h.stops.length, 1);
  }
});
test("Pi resume mismatch/startup failure destroys only the failed process; no blank fallback", async t => {
  for (const mode of ["wrong-session", "hang-state", "bad-state", "crash-state", "invalid-models"]) {
    const h = piSetup(t, { env: { ...process.env, PI_FIXTURE_MODE: mode }, startupTimeoutMs: 80 });
    ensurePiSessionDirectory(h.stateFile);
    writeFileSync(resolve(h.client.sessionDir, "saved.jsonl"), JSON.stringify({ type: "session", id: "saved", cwd: h.cwd, timestamp: new Date().toISOString() }) + "\n");
    await assert.rejects(h.client.resumeSession("saved", h.cwd), /pi_resume_failed/);
    assert.equal(h.launches.length, 1); assert.equal(h.stops.length, 1);
    assert.deepEqual(h.disconnects, [], "an unregistered restore must not broadcast a disconnect");
    assert.equal(readFileSync(resolve(h.client.sessionDir, "saved.jsonl"), "utf8").split("\n").filter(Boolean).length, 1);
  }
});
test("Pi shutdown reaps detached stubborn worker groups with the captured fingerprint", async t => {
  const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
  const prompt = h.client.prompt(sessionId, "worker"); const rejected = assert.rejects(prompt.promise, /backend_closed/);
  await until(() => h.updates.some(e => (e.update.content as { text?: string })?.text?.startsWith("worker:")));
  const update = h.updates.find(e => (e.update.content as { text?: string })?.text?.startsWith("worker:"))!;
  const workerPid = Number((update.update.content as { text: string }).text.split(":")[1]);
  await h.client.closeSession(sessionId); await rejected;
  await until(() => { try { process.kill(workerPid, 0); return false; } catch { return true; } });
  assert.equal(h.stops[0]!.options.expectedStartTime, h.captures[0]!.startTime);
});
test("Pi lists messages and unscanned tails, but restores even metadata-only sessions by ID", t => {
  const root = temp(t), dir = ensurePiSessionDirectory(resolve(root, "state.json"));
  const alias = resolve(root, "alias"); symlinkSync(root, alias);
  const metadata = JSON.stringify({ type: "model_change" }) + "\n";
  const write = (id: string, body: string) => {
    const file = resolve(dir, id + ".jsonl");
    writeFileSync(file, JSON.stringify({ type: "session", id, cwd: alias, timestamp: new Date().toISOString() }) + "\n" + body);
    return file;
  };
  const empty = write("empty", metadata.repeat(128));
  assert.equal(findPiSessionFile(dir, "empty", root), empty);
  const message = JSON.stringify({ type: "message", message: { role: "assistant" } }) + "\n";
  const assistant = write("assistant", metadata);
  const rollback = captureEmptyPiSession(assistant);
  appendFileSync(assistant, metadata + message);
  const withMessage = readFileSync(assistant);
  assert.equal(rollback(), false);
  assert.deepEqual(readFileSync(assistant), withMessage);
  write("lines", metadata.repeat(128) + metadata + message);
  assert.equal(findPiSession(dir, "lines")?.hasMessage, true);
  write("bytes", JSON.stringify({ type: "custom", data: "x".repeat(MAX_SESSION_SCAN_BYTES) }) + "\n" + message);
  assert.deepEqual(listPiSessions(dir, root).map(s => s.sessionId).sort(), ["assistant", "bytes", "lines"]);
});

test("Pi refuses missing, corrupt, ambiguous, linked or wrong-cwd restores before launching", async t => {
  const h = piSetup(t), dir = ensurePiSessionDirectory(h.stateFile);
  const header = (id: string, cwd = h.cwd) => JSON.stringify({ type: "session", id, cwd, timestamp: new Date().toISOString() }) + "\n";
  const write = (name: string, data: string) => writeFileSync(resolve(dir, name + ".jsonl"), data);
  write("empty", "");
  write("bad", header("bad") + "{broken}\n");
  write("duplicate", header("duplicate"));
  write("other", header("duplicate", h.root));
  write("wrong", header("wrong", h.root));
  for (const [id, link] of [["symlink", symlinkSync], ["hardlink", linkSync]] as const) {
    const outside = resolve(h.root, id);
    writeFileSync(outside, header(id));
    link(outside, resolve(dir, id + ".jsonl"));
  }
  const before = readdirSync(dir);
  for (const id of ["missing", "empty", "bad", "duplicate", "wrong", "symlink", "hardlink", ""]) {
    await assert.rejects(h.client.resumeSession(id, h.cwd), e => e instanceof Error && e.message === "pi_session_not_found", id);
  }
  assert.equal(h.launches.length, 0);
  assert.deepEqual(readdirSync(dir), before);
});

test("Pi scanner rejects symlinks/hardlinks/nonregular/corrupt/oversized headers and ambiguous IDs", t => {
  const root = temp(t), state = resolve(root, "state/state.json"), dir = ensurePiSessionDirectory(state);
  const header = (id: string) => JSON.stringify({ type: "session", id, cwd: root, timestamp: new Date().toISOString() }) + "\n";
  const valid = resolve(dir, "valid.jsonl"); writeFileSync(valid, header("good") + JSON.stringify({ type: "session_info", name: "secret=PRIVATE title" }) + '\n{"type":"message"}\n');
  const outside = resolve(root, "outside.jsonl"); writeFileSync(outside, header("outside"));
  symlinkSync(outside, resolve(dir, "link.jsonl")); linkSync(outside, resolve(dir, "hardlink.jsonl")); mkdirSync(resolve(dir, "directory.jsonl"));
  writeFileSync(resolve(dir, "broken.jsonl"), "{broken}\n");
  writeFileSync(resolve(dir, "oversized.jsonl"), " ".repeat(MAX_SESSION_HEADER_BYTES + 1) + header("too-large"));
  writeFileSync(resolve(dir, "bad-entry.jsonl"), header("bad-entry") + "{bad}\n");
  assert.deepEqual(listPiSessions(dir).map(s => s.sessionId), ["good"]);
  assert.doesNotMatch(JSON.stringify(listPiSessions(dir)), /PRIVATE/);
  assert.equal(findPiSessionFile(dir, "good"), valid); assert.equal(findPiSessionFile(dir, "goo"), undefined);
  for (const id of ["outside", "bad-entry", "../good", "too-large"]) assert.equal(findPiSessionFile(dir, id), undefined);
  writeFileSync(resolve(dir, "duplicate.jsonl"), header("good")); assert.equal(findPiSessionFile(dir, "good"), undefined);
  assert.deepEqual(listPiSessions(dir), []);
  const linkedState = resolve(root, "linked/state.json"); mkdirSync(resolve(root, "linked")); symlinkSync(dir, piSessionDirectory(linkedState));
  assert.throws(() => ensurePiSessionDirectory(linkedState));
  assert.throws(() => createPiSessionSeed(piSessionDirectory(linkedState)), /unsafe_pi_sessions/);
  const seed = createPiSessionSeed(dir);
  assert.equal(statSync(seed).size, 0); assert.equal(statSync(seed).mode & 0o777, 0o600);
  chmodSync(dir, 0o755); ensurePiSessionDirectory(state); assert.equal(statSync(dir).mode & 0o777, 0o700);
  appendFileSync(valid, "x".repeat(300000)); // Transcript bodies are not loaded in full just to list a header.
});

test("Pi JSONL uses only LF, retains U+2028/U+2029 and multibyte UTF-8 at every split", () => {
  const frame = { type: "test", text: "你好😀\u2028middle\u2029end" }, data = Buffer.from(JSON.stringify(frame) + "\r\n");
  for (let i = 0; i <= data.length; i++) {
    const received: TypedFrame[] = [], decoder = typedJsonl(f => received.push(f));
    decoder.push(data.subarray(0, i)); decoder.push(data.subarray(i)); decoder.end();
    assert.deepEqual(received, [frame]);
  }
  const received: TypedFrame[] = [], decoder = typedJsonl(f => received.push(f));
  for (const byte of data) decoder.push(Buffer.from([byte]));
  decoder.push(Buffer.from("\n\r\n")); decoder.end(); assert.deepEqual(received, [frame]);
});
test("Pi JSONL byte limits are enforced before decode, including chunked frames", () => {
  const data = Buffer.from('{"type":"test"}'), decoder = typedJsonl(() => {}, data.length);
  decoder.push(data); decoder.push(Buffer.from("\n")); decoder.end();
  const tooBig = typedJsonl(() => {}, data.length - 1);
  tooBig.push(data.subarray(0, 3)); assert.throws(() => tooBig.push(data.subarray(3)), /frame_too_large/);
  assert.throws(() => typedJsonl(() => {}).push(Buffer.alloc(MAX_FRAME_BYTES + 1, 32)), /frame_too_large/);
});
test("Pi JSONL rejects incomplete LF frames, malformed UTF-8/JSON and non-object frames", () => {
  for (const line of ['[]\n', 'null\n', '{}\n', '{bad}\n', '{"type":2}\n'])
    assert.throws(() => typedJsonl(() => {}).push(Buffer.from(line)), /invalid_frame/);
  const decoder = typedJsonl(() => {}); decoder.push(Buffer.from('{"type":"test"}'));
  assert.throws(() => decoder.end(), /incomplete_frame/);
  assert.throws(() => typedJsonl(() => {}).push(Buffer.concat([Buffer.from('{"type":"'), Buffer.from([0xff]), Buffer.from('"}\n')])), /invalid_frame/);
});
