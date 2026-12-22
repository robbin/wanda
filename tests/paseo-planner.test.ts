import test from "node:test";
import assert from "node:assert/strict";
import { resolveProfileLayout } from "../src/profiles.js";
import { parsePaseoArgs } from "../src/commands/cli/paseo.js";
import { planPaseo, validateAndExtractObjects } from "../src/commands/paseo/planner.js";

test("Paseo diff is repeatable and cannot mutate either input document or detection results", () => {
  const config = { agents: { providers: { pi: { models: [{ id: "small" }] } } } };
  const brainMap = { providers: {} };
  const input = {
    args: parsePaseoArgs(["sync"]), configPath: "/example/config.json", providersMapPath: "/example/providers.json",
    canonicalPaseoHome: "/example", nonDefaultPaseoHome: false, wandaBinary: "wanda", bpaPluginEnabled: false, brainPluginEnabled: true,
    bots: [{ profile: resolveProfileLayout("/example", "default", "linux", "/example"), backend: "pi" as const,
      historyArchiveEnabled: false, mcpEnabled: false, piModel: "small" }],
    documents: { ...validateAndExtractObjects(config, brainMap), brainMap },
  };
  const original = structuredClone(input);
  const first = planPaseo(input);
  assert.equal(first.kind, "changes");
  assert.ok(first.brainMapDirty && first.paseoConfigDirty);
  assert.equal(first.changes[0]?.action, "create");
  assert.equal(first.changes[0]?.label, "Wanda · Shared Brain");
  assert.deepEqual(planPaseo(input), first);
  assert.deepEqual(input, original);
});

const custom = "better-paseo-antigravity-custom", canonical = "better-paseo-antigravity-wanda";
const command = ["wanda", "-p", "default", "acp-proxy", "acp", "--disable-telemetry", "--process-per-session"];
const owner = { profile: "default", mode: "plugin", paseoHome: "/paseo" };

function planner(providers: Record<string, unknown>, brainMap: Record<string, unknown> = {},
  { backend = "agy", profile = "default", bpa = true, wandaHome = "/wanda" }:
  { backend?: "agy" | "pi" | "claude" | "codex"; profile?: string; bpa?: boolean; wandaHome?: string | null } = {}) {
  const documents = { ...validateAndExtractObjects({ agents: { providers } }, brainMap), brainMap };
  const run = (...args: string[]) => {
    const input = {
      args: parsePaseoArgs(args), configPath: "/paseo/config.json", providersMapPath: "/wanda/providers.json",
      canonicalPaseoHome: "/paseo", nonDefaultPaseoHome: false, canonicalWandaHome: wandaHome ?? undefined, wandaBinary: "wanda",
      bpaPluginEnabled: bpa, brainPluginEnabled: true,
      bots: [{ profile: resolveProfileLayout("/wanda", profile, "linux", "/example"), backend,
        historyArchiveEnabled: true, mcpEnabled: true }], documents,
    };
    const original = structuredClone(input);
    try {
      const result = planPaseo(input);
      assert.deepEqual(planPaseo(input), result);
      return result;
    } finally { assert.deepEqual(input, original); }
  };
  return {
    status() {
      const plan = run("status");
      assert.equal(plan.kind, "status");
      return plan.items[0]!;
    },
    changes(...args: string[]) {
      const plan = run(...args);
      assert.equal(plan.kind, "changes");
      return plan;
    },
  };
}

test("manual proxy discovery and adoption are repeatable and do not mutate either document", () => {
  const entry = { command, label: "Manual", enabled: false, env: {
    WANDA_HOME: "/wanda", WANDA_PROFILE: "default", WANDA_BOT: "default", WANDA_ENV_FILE: "", OTHER: "kept",
  } };
  const p = planner({ [custom]: entry });
  assert.equal(p.status().status, "unlinked");
  const skip = p.changes("sync");
  assert.equal(skip.changes[0]?.action, "skip");
  assert.equal(skip.brainMapDirty, false);
  assert.equal(skip.paseoConfigDirty, false);
  const adopt = p.changes("sync", "--provider-id", custom);
  assert.equal(adopt.paseoConfigDirty, false);
  assert.equal(adopt.brainMapDirty, true);
  assert.deepEqual(adopt.managedProviders, { [custom]: owner });
  const rename = p.changes("sync", "--provider-id", custom, "--label", "Renamed");
  assert.deepEqual(rename.paseoProviders[custom], { ...entry, label: "Renamed" });
  assert.deepEqual(p.changes("unlink", "--provider-id", custom).changes, []);
});

test("selectors, non-object env and inexact commands prevent both discovery and adoption", () => {
  for (const env of [null, [], "bad", { WANDA_ENV_FILE: "/private" }, { AGY_BOT_ENV_FILE: "/private" },
    { WANDA_HOME: "/other" }, { WANDA_HOME: "~/.wanda" }, { WANDA_PROFILE: "other" }, { WANDA_BOT: "other" },
    { WANDA_PROFILE: 1 }]) {
    const p = planner({ [custom]: { command, env } });
    assert.equal(p.status().note, undefined);
    assert.equal(p.changes("sync").changes[0]?.action, "create");
    assert.throws(() => p.changes("sync", "--provider-id", custom), /Refusing to overwrite/);
  }
  const unknown = planner({ [custom]: { command, env: { WANDA_HOME: "/wanda" } } }, {}, { wandaHome: null });
  assert.throws(() => unknown.changes("sync", "--provider-id", custom), /Refusing to overwrite/);
  for (const argv of [["~/bin/wanda", ...command.slice(1)], [...command, "--extra"], command.slice(0, -1)]) {
    const p = planner({ [custom]: { command: argv } });
    assert.equal(p.changes("sync").changes[0]?.action, "create");
    assert.throws(() => p.changes("sync", "--provider-id", custom), /Refusing to overwrite/);
  }
  const altered = planner({ [custom]: { command, env: { WANDA_BOT: "other" } } }, { managedProviders: { [custom]: owner } });
  assert.equal(altered.status().status, "drift");
  assert.deepEqual(altered.changes("unlink").warnings, ["Changed provider kept: " + custom]);
});

test("brain and runtime overrides prevent discovery, adoption and deletion, including literal wrapper paths", () => {
  for (const env of [
    { WANDA_HOME: "   " }, { WANDA_HOME: " /wanda " }, { KNOWLEDGE_ROOT: "" },
    { HOME: "" }, { PATH: "" }, { NODE_OPTIONS: "" }, { WANDA_RUNTIME_ROUTE: "" },
    ...["STATE_FILE", "DEFAULT_CWD", "ALLOWED_CWD_ROOTS", "KNOWLEDGE_ROOT", "KNOWLEDGE_INBOX", "KNOWLEDGE_SKILLS", "RG_BINARY",
      "SHARED_CONTEXT_ENABLED", "HISTORY_ARCHIVE_ENABLED", "WANDA_MCP_ENABLED", "AGENT_BACKEND", "AGY_BINARY",
      "WANDA_RUNTIME_ROUTE", "NODE_OPTIONS", "HOME", "PATH"].map(key => ({ [key]: "other" })),
  ]) {
    const providers = { [custom]: { command, env } };
    const manual = planner(providers);
    assert.equal(manual.status().note, undefined);
    assert.equal(manual.changes("sync").changes[0]?.action, "create");
    assert.throws(() => manual.changes("sync", "--provider-id", custom), /Refusing to overwrite/);
    const managed = planner(providers, { managedProviders: { [custom]: owner } });
    assert.equal(managed.status().status, "drift");
    assert.throws(() => managed.changes("sync"), /Refusing to overwrite/);
    const unlink = managed.changes("unlink");
    assert.deepEqual(unlink.warnings, ["Changed provider kept: " + custom]);
    assert.deepEqual(unlink.paseoProviders, providers);
    assert.equal(unlink.brainMapDirty, false);
  }
  const env = { WANDA_HOME: "", WANDA_ENV_FILE: "", AGY_BOT_ENV_FILE: "", WANDA_PROFILE: "", WANDA_BOT: "" };
  const fallback = planner({ [custom]: { command, env } });
  assert.equal(fallback.changes("sync").changes[0]?.action, "skip");
  assert.deepEqual(fallback.changes("sync", "--provider-id", custom).managedProviders[custom], owner);
});

test("a brain mapping on a managed proxy is a conflict even when bound to the same bot", () => {
  const p = planner({ [custom]: { command } }, { providers: { [custom]: "default" }, managedProviders: { [custom]: owner } });
  assert.equal(p.status().status, "drift");
  assert.match(p.status().note!, /conflicting brain mapping/);
  assert.throws(() => p.changes("sync"), /already has a mapping/);
  const unlink = p.changes("unlink");
  assert.deepEqual(unlink.warnings, ["Changed provider kept: " + custom]);
  assert.equal(unlink.brainMapDirty || unlink.paseoConfigDirty, false);
});

test("missing canonical providers reserved in the map cannot trigger misleading skip or creation advice", () => {
  for (const map of [{ managedProviders: { [canonical]: { ...owner, paseoHome: "/other" } } },
    { providers: { [canonical]: "other" } }]) {
    const p = planner({ [custom]: { command } }, map);
    assert.equal(p.status().status, "drift");
    assert.doesNotMatch(p.status().note ?? "", /--provider-id/);
    assert.throws(() => p.changes("sync"), /Refusing to overwrite|already has a mapping/);
  }
});

test("an existing ACP provider drifts when default sync switches to plugin mode", () => {
  const p = planner({ wanda: { extends: "acp", command } }, { managedProviders: { wanda: { ...owner, mode: "acp" } } });
  const status = p.status();
  assert.equal(status.status, "drift");
  assert.equal(status.configuredMode, "acp");
  assert.match(status.note!, /acp mode.*create a plugin provider.*--mode acp/);
  assert.equal(p.changes("sync").changes[0]?.action, "create");
  assert.equal(p.changes("sync", "--mode", "acp").changes[0]?.providerId, "wanda");
});

test("occupied canonical ID wins over alternatives, even with an older managed mode", () => {
  const both = planner({ [canonical]: { command }, [custom]: { command } });
  assert.equal(both.status().configuredProviderId, canonical);
  assert.deepEqual(both.changes("sync").managedProviders, { [canonical]: owner });
  const old = { managedProviders: { wanda: { ...owner, mode: "acp" } } };
  const providers = { wanda: { extends: "acp", command }, [custom]: { command } };
  const conflict = planner({ ...providers, [canonical]: { command: ["other", ...command.slice(1)] } }, old);
  assert.equal(conflict.status().status, "drift");
  assert.throws(() => conflict.changes("sync"), /Refusing to overwrite/);
  const switched = planner(providers, old);
  assert.equal(switched.status().status, "unlinked");
  assert.ok(switched.status().note?.includes(custom));
  assert.equal(switched.changes("sync").changes[0]?.action, "skip");
});

test("multiple candidates need disambiguation; invalid suffixes and wrong prefixes never qualify", () => {
  const other = "better-paseo-antigravity-personal";
  const p = planner({ [custom]: { command }, [other]: { command }, "better-paseo-antigravity--bad": { command }, manual: { command } });
  const change = p.changes("sync").changes[0]!;
  assert.equal(change.action, "skip");
  assert.equal(change.providerId, canonical);
  for (const message of [change.reason!, p.status().note!]) {
    assert.ok(message.includes(custom) && message.includes(other));
    assert.match(message, /--provider-id <id>/);
    assert.doesNotMatch(message, /--bad|manual/);
  }
  assert.deepEqual(p.changes("sync", "--provider-id", other).managedProviders, { [other]: owner });
  const named = planner({ [custom]: { command: command.map(arg => arg === "default" ? "custom" : arg) } }, {}, { profile: "custom" });
  assert.equal(named.changes("sync").managedProviders[custom]?.profile, "custom");
});

test("owners in any home and existing brain bindings exclude a manual candidate", () => {
  for (const brainMap of [{ managedProviders: { [custom]: { ...owner, paseoHome: "/other" } } },
    { managedProviders: { [custom]: { ...owner, profile: "other" } } }, { providers: { [custom]: "default" } }]) {
    const p = planner({ [custom]: { command } }, brainMap);
    assert.equal(p.changes("sync").changes[0]?.action, "create");
    assert.throws(() => p.changes("sync", "--provider-id", custom), /Refusing to overwrite|already has a mapping/);
    assert.equal(p.changes("unlink").paseoConfigDirty, false);
  }
});

test("ACP adoption requires an exact ACP launch under a non-reserved, non-plugin ID", () => {
  const acp = { command, extends: "acp" };
  const ignored = { [custom]: { command }, "better-paseo-antigravity-wrong": acp, pi: acp, constructor: acp };
  assert.equal(planner(ignored, {}, { bpa: false }).changes("sync").changes[0]?.action, "create");
  const p = planner({ ...ignored, personal: acp }, {}, { bpa: false });
  assert.equal(p.status().status, "unlinked");
  assert.equal(p.changes("sync").changes[0]?.providerId, "personal");
  assert.equal(p.changes("sync", "--provider-id", "personal").managedProviders.personal?.mode, "acp");
  assert.throws(() => p.changes("sync", "--provider-id", custom), /prefix/);
  const unsafe = planner({ personal: { ...acp, env: { AGY_BOT_ENV_FILE: "/other" } } }, {}, { bpa: false });
  assert.throws(() => unsafe.changes("sync", "--provider-id", "personal"), /Refusing to overwrite/);
});

test("native hook modes never infer a match from extends alone", () => {
  for (const backend of ["pi", "claude", "codex"] as const) {
    const p = planner({ personal: { extends: backend } }, {}, { backend });
    assert.equal(p.status().note, undefined);
    assert.equal(p.changes("sync").changes[0]?.action, "create");
    assert.throws(() => p.changes("sync", "--provider-id", "personal"), /Refusing to overwrite/);
  }
});
