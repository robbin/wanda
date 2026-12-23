import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { piCapabilityTool } from "../src/backend/pi/capabilities.js";
import { PiRpcClient } from "../src/backend/pi/rpc-client.js";
import type { PiMcpServerConfig } from "../src/core-runtime.js";
import { temp } from "./fixture-helpers.js";
import { piSetup } from "./pi-helpers.js";

const docs = { name: "doc-tools", command: "node", args: ["docs.js", ""], env: { FORMAT: "text" }, description: "Document search" };
const other = { name: "other", command: "other" };
const search = "mcp__doc_tools__search";
const policy = { allowedMcpServers: [docs.name], disableUntrustedExtensions: true, failClosed: true };

test("Pi validates every stdio registration at construction, even for disabled servers", t => {
  const stateFile = resolve(temp(t), "state.json");
  const make = (servers: unknown) => new PiRpcClient({ stateFile, noTools: true, piMcpServers: servers as PiMcpServerConfig[] });
  const invalid = { message: "invalid_pi_mcp_server" };
  for (const value of [null, {}, "docs", [null], [new Date()], Array(1), [docs, docs], [docs, { ...docs, name: "doc_tools" }]])
    assert.throws(() => make(value), invalid);
  for (const patch of [
    ...[undefined, 1, "", "-start", "doc--index", "doc-", "x".repeat(49), "Doc", "doc_tools", "doc.tools", "a\n", "a\0b",
      "wanda-brain", "wanda_brain", "wanda-fs", "wanda_fs"].map(name => ({ name })),
    ...[undefined, false, "", " ", " node", "node ", "no\0de", "no\tde", "no\nde", "no\u007fde"].map(command => ({ command })),
    ...[null, "arg", [1], ["\0"], Array(1)].map(args => ({ args })),
    ...[null, [], new Map(), { "": "value" }, { "a=b": "x" }, { "a\0": "b" }, { KEY: 5 }, { KEY: "x\0y" }].map(env => ({ env })),
    ...[null, 1, "bad\0", "x".repeat(513)].map(description => ({ description })),
    { url: "https://invalid" }, { exposure: "hidden" }, { cwd: "/" }, { [Symbol()]: true },
  ]) assert.throws(() => make([{ ...docs, ...patch }]), invalid);
  const getter = { get command() { return assert.fail("must not evaluate host accessors"); } };
  for (const server of [getter, { ...docs, env: getter }, { ...docs, args: Object.defineProperty([], 0, { get: () => assert.fail() }) }])
    assert.throws(() => make([server]), invalid);
  make([{ ...docs, name: "1".repeat(48), description: "x".repeat(512), env: { EMPTY: "" } }]);
});

test("Pi rejects command and template syntax in env before launch, including Pi escape sequences", t => {
  const stateFile = resolve(temp(t), "state.json");
  const make = (value: string) => new PiRpcClient({ stateFile, piMcpServers: [{ ...docs, env: { FORMAT: value } }] });
  for (const value of ["!", "!invalid", "$VAR", "${VAR}", "/data/$VAR/file", "prefix-${VAR}", "$$", "$!", "cost$5"])
    assert.throws(() => make(value), { message: "invalid_pi_mcp_server" });
  for (const value of ["", "/data/notes", "/data/!notes", "plain text"]) make(value);
});

test("Pi requires exactly three direct name segments and one registered identity", () => {
  const ambiguous = "mcp__doc__index__list";
  for (const servers of [undefined, ["doc"], ["doc--index"], ["doc", "doc--index"]])
    assert.equal(piCapabilityTool(ambiguous, servers), undefined);
  assert.equal(piCapabilityTool(search, ["doc-tools", "doc_tools"]), undefined);
  assert.equal(piCapabilityTool(search, ["doc", "doc-tools"])?.mcpServer, "doc-tools");
  assert.equal(piCapabilityTool("mcp__doc__index_list", ["doc"])?.mcpServer, "doc");
});

test("Pi RPC narrows unattended mounts without changing the foreground destination", async t => {
  const h = piSetup(t);
  h.client.configureBrain({ ...h.config, cronTools: "full", allowedIds: new Set([1]) });
  for (const ephemeral of [true, false]) {
    await h.client.newSession(h.cwd, { ephemeral, cronDestination: { chatId: 1, threadId: 7 } });
    const { env } = JSON.parse(h.launches.at(-1)!.env.WANDA_PI_BRAIN_MCP!);
    assert.equal(env.WANDA_CRON_TOOLS, ephemeral ? "readonly" : "full");
    assert.deepEqual(JSON.parse(env.WANDA_CRON_CONFIG).cronDestination, ephemeral ? undefined : { chatId: 1, threadId: 7 });
  }
});

test("Pi snapshots stdio servers and admits only policy-approved direct names at handshake and mode changes", async t => {
  const server = structuredClone(docs), piMcpServers = [server, other];
  const h = piSetup(t, { piMcpServers, capabilityPolicy: { ...policy, allowedTools: ["read"] },
    env: { WANDA_PI_EXTRA_MCP: JSON.stringify([other]), PI_FIXTURE_MODE: "exposed:" + search } });
  server.name = "changed"; server.args[0] = "changed"; server.env.FORMAT = "changed"; piMcpServers.length = 0;
  const { sessionId } = await h.client.newSession(h.cwd);
  await h.client.setConfigOption(sessionId, "mode", "plan");
  const { args, env } = h.launches[0]!;
  assert.deepEqual(JSON.parse(env.WANDA_PI_EXTRA_MCP!), [docs]);
  assert.deepEqual(args.slice(args.indexOf("builtin:mcp") - 1, args.indexOf("builtin:mcp") + 1), ["-e", "builtin:mcp"]);
  assert.equal(args[args.indexOf("--tools") + 1], "read,mcp__doc_tools__*");
  assert.ok(args.includes("--no-extensions") && !args.includes("--no-mcp"));
  assert.equal(h.sent().filter(frame => frame.message === "/wanda-internal-policy").length, 2);
});

test("Pi restricts explicit direct tools and rejects unregistered or misnamed servers in the report", async t => {
  const capabilityPolicy = { ...policy, allowedMcpServers: [docs.name, "missing"], allowedTools: [search, "mcp__missing__list"] };
  const setup = (name: string) => piSetup(t, { piMcpServers: [docs, other], capabilityPolicy, env: { PI_FIXTURE_MODE: "exposed:" + name } });
  const h = setup(search);
  await h.client.newSession(h.cwd);
  const { args } = h.launches[0]!;
  assert.equal(args[args.indexOf("--tools") + 1], search);
  for (const name of ["mcp__doc-tools__search", "mcp__doc_tools__search__list", "mcp__doc_tools__edit", "mcp__missing__list", "mcp__other__search"]) {
    const bad = setup(name);
    await assert.rejects(bad.client.newSession(bad.cwd), /pi_capability_policy_mismatch/);
  }
});

test("Pi strips ambient registrations and never passes disabled, denied or tool-excluded servers", async t => {
  for (const options of [{}, { noTools: true, piMcpServers: [docs] }, { capabilityPolicy: policy, piMcpServers: [other] },
    { capabilityPolicy: { allowedTools: ["read"] }, piMcpServers: [docs] },
    { capabilityPolicy: { ...policy, allowedTools: ["mcp__other__read"] }, piMcpServers: [docs] }]) {
    const h = piSetup(t, { ...options, env: { WANDA_PI_EXTRA_MCP: JSON.stringify([docs]) } });
    await h.client.newSession(h.cwd);
    const { env, args } = h.launches[0]!;
    assert.equal(env.WANDA_PI_EXTRA_MCP, undefined);
    if ("piMcpServers" in options) assert.ok(args.includes("--no-mcp") && !args.includes("builtin:mcp"));
  }
});

test("explicit Pi registrations prevent project and profile overrides even without a server list", async t => {
  const h = piSetup(t, { piMcpServers: [docs] });
  await h.client.newSession(h.cwd);
  const { args, env } = h.launches[0]!;
  assert.deepEqual(JSON.parse(env.WANDA_PI_EXTRA_MCP!), [docs]);
  assert.ok(args.includes("--no-approve") && args.includes("--agent-dir"));
  for (const settings of [{ defaultProjectTrust: true }, { mcpServers: {} }]) {
    const root = temp(t), source = resolve(root, "settings.json");
    writeFileSync(source, JSON.stringify(settings));
    const bad = piSetup(t, { piMcpServers: [docs], piProfileFiles: { "settings.json": source } }, root);
    await assert.rejects(bad.client.newSession(bad.cwd), /pi_profile_settings_disallowed/);
    assert.equal(bad.launches.length, 0);
  }
});
