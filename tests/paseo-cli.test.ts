import test from "node:test";
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { cliFixture } from "./cli-helpers.js";

function setupDefaultSandbox(t: test.TestContext, paseoConfig?: Record<string, unknown>) {
  const { home, wandaHome, appRoot, cli } = cliFixture(t);
  const paseoHome = join(home, ".paseo");
  const invoke = (args: string[], overrides: Parameters<typeof cli>[1] = {}) =>
    cli(args, { env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome }, ...overrides });
  const pluginDir = join(appRoot, "plugins", "paseo-wanda-brain");
  const defaultWs = join(wandaHome, "workspace");

  mkdirSync(defaultWs, { recursive: true });
  mkdirSync(paseoHome, { recursive: true });
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, "paseo-plugin.json"), JSON.stringify({ id: "paseo-wanda-brain" }), "utf8");

  writeFileSync(
    join(wandaHome, ".env"),
    `TELEGRAM_BOT_TOKEN=111111:SECRET_DEFAULT\nDEFAULT_CWD=${defaultWs}\n`,
    "utf8",
  );
  if (paseoConfig !== undefined) {
    writeFileSync(join(paseoHome, "config.json"), JSON.stringify(paseoConfig, null, 2) + "\n", "utf8");
  }

  return { home, wandaHome, paseoHome, cli, invoke, pluginDir };
}

function setupSandbox(t: test.TestContext, paseoConfig?: Record<string, unknown>) {
  const sandbox = setupDefaultSandbox(t, paseoConfig);
  const { wandaHome } = sandbox;
  const lokiDir = join(wandaHome, "bots", "loki");
  const lokiWs = join(lokiDir, "workspace");
  const karenDir = join(wandaHome, "bots", "karen");
  const karenWs = join(karenDir, "workspace");

  mkdirSync(lokiWs, { recursive: true });
  mkdirSync(karenWs, { recursive: true });
  writeFileSync(
    join(lokiDir, ".env"),
    `TELEGRAM_BOT_TOKEN=222222:SECRET_LOKI\nDEFAULT_CWD=${lokiWs}\n`,
    "utf8",
  );
  writeFileSync(
    join(karenDir, ".env"),
    [
      "TELEGRAM_BOT_TOKEN=333333:SECRET_KAREN",
      "AGENT_BACKEND=pi",
      `DEFAULT_CWD=${karenWs}`,
      "PI_MODEL=ollama-cloud/deepseek-v4.1-flash",
    ].join("\n") + "\n",
    "utf8",
  );

  return sandbox;
}

const legacyId = "better-paseo-antigravity-custom", canonicalId = "better-paseo-antigravity-wanda";
function legacySandbox(t: test.TestContext) {
  const { wandaHome, paseoHome, cli } = setupDefaultSandbox(t);
  const config = join(paseoHome, "config.json"), map = join(wandaHome, "paseo-providers.json");
  const wandaBinary = "/usr/local/bin/wanda";
  const entry = { label: "My old sessions", enabled: false,
    command: [wandaBinary, "-p", "default", "acp-proxy", "acp", "--disable-telemetry", "--process-per-session"] };
  writeFileSync(config, JSON.stringify({ pluginsEnabled: true, plugins: { "better-paseo-antigravity": { enabled: true } },
    agents: { providers: { [legacyId]: entry } } }));
  const runWithEnv = async (env: NodeJS.ProcessEnv, ...args: string[]) => {
    const { code, combined } = await cli([...args, "--json"], { wandaBinary, env: { WANDA_HOME: wandaHome, ...env } });
    assert.equal(code, 0, combined.join(""));
    return JSON.parse(combined.join(""));
  };
  const providers = () => JSON.parse(readFileSync(config, "utf8")).agents.providers;
  const owners = () => JSON.parse(readFileSync(map, "utf8")).managedProviders;
  const run = (...args: string[]) => runWithEnv({}, ...args);
  return { run, runWithEnv, config, map, providers, owners, entry, paseoHome, wandaHome };
}

test("v1.3.x manual BPA provider stays unlinked and untouched through status, sync and unlink --all", async t => {
  const { run, config, map } = legacySandbox(t);
  const before = readFileSync(config);
  const [bot] = (await run("paseo", "status", "--all")).bots;
  assert.equal(bot.status, "unlinked");
  assert.equal(bot.expectedProviderId, canonicalId);
  assert.equal(bot.configuredProviderId, undefined);
  assert.match(bot.note, /wanda -p default paseo sync --provider-id better-paseo-antigravity-custom/);
  for (const flags of [["--dry-run"], []]) {
    const { changes } = await run("paseo", "sync", "--all", ...flags);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].providerId, legacyId);
    assert.equal(changes[0].action, "skip");
    assert.ok(changes[0].reason.includes("--provider-id " + legacyId));
    assert.ok(changes[0].reason.includes("--provider-id " + canonicalId));
    assert.deepEqual(readFileSync(config), before);
    assert.equal(existsSync(map), false);
  }
  assert.deepEqual((await run("paseo", "unlink", "--all")).changes, []);
  assert.deepEqual(readFileSync(config), before);
  assert.equal(existsSync(map), false);
});

for (const via of ["--paseo-home", "PASEO_HOME"]) test(`adopt and create suggestions retain ${via} without ambient settings`, async t => {
  const { run, runWithEnv, config, owners, paseoHome } = legacySandbox(t);
  const other = join(paseoHome, "..", "Paseo team's $HOME");
  mkdirSync(other);
  const before = readFileSync(config), alternate = join(other, "config.json");
  const target = JSON.parse(before.toString());
  delete target.agents.providers[legacyId].label; // Adoption will write a label and require a reload.
  writeFileSync(alternate, JSON.stringify(target));
  const inspect = (action: string) => via === "PASEO_HOME"
    ? runWithEnv({ PASEO_HOME: other }, "paseo", action)
    : run("paseo", action, "--paseo-home", other);
  const [bot] = (await inspect("status")).bots;
  const [skip] = (await inspect("sync")).changes;
  assert.equal(skip.action, "skip");
  const adopt = bot.note.match(/run (wanda .*?) to adopt\./)[1];
  const create = skip.reason.match(/instead, run (wanda .*)\.$/)[1];
  assert.ok(skip.reason.includes(adopt));
  // Let a real shell parse each suggestion, but dispatch only to the sandboxed CLI.
  for (const [suggestion, id] of [[adopt, legacyId], [create, canonicalId]] as const) {
    const args = execFileSync("/bin/sh", ["-c", `wanda() { printf '%s\\0' "$@"; }; ${suggestion}`],
      { env: { PATH: "", HOME: other }, encoding: "utf8" }).split("\0").slice(0, -1);
    assert.deepEqual(args, ["-p", "default", "paseo", "sync", "--paseo-home", other, "--provider-id", id]);
    const { nextSteps } = await run(...args);
    assert.equal(owners()[id].paseoHome, other);
    assert.ok(nextSteps.some((step: string) => step.includes(other) && step.includes("better-paseo-antigravity")));
    assert.doesNotMatch(nextSteps.join("\n"), /paseo (plugin )?reload/);
    assert.deepEqual(readFileSync(config), before);
  }
  assert.ok(JSON.parse(readFileSync(alternate, "utf8")).agents.providers[canonicalId]);
  const { nextSteps } = await inspect("unlink");
  assert.ok(nextSteps.some((step: string) => step.includes(other)));
  assert.doesNotMatch(nextSteps.join("\n"), /paseo (plugin )?reload/);
  assert.deepEqual(readFileSync(config), before);
});

test("a remote Paseo host gets scoped reload guidance without disclosing its value", async t => {
  const { runWithEnv, paseoHome } = legacySandbox(t);
  const { nextSteps } = await runWithEnv({ PASEO_HOST: "private-host" }, "paseo", "sync", "--provider-id", canonicalId);
  assert.ok(nextSteps.some((step: string) => step.includes("PASEO_HOST") && step.includes(paseoHome)));
  assert.doesNotMatch(nextSteps.join("\n"), /paseo (plugin )?reload|private-host/);
});

test("explicit adoption preserves a disabled custom ID and reports drift until re-enabled", async t => {
  const { run, config, providers, owners, entry, paseoHome, wandaHome } = legacySandbox(t);
  const original = JSON.parse(readFileSync(config, "utf8"));
  original.agents.providers[legacyId].env = { WANDA_HOME: wandaHome };
  writeFileSync(config, JSON.stringify(original));
  const sync = ["-p", "default", "paseo", "sync", "--provider-id", legacyId];
  const [adopted] = (await run(...sync)).changes;
  assert.equal(adopted.action, "update");
  assert.match(adopted.reason, /adopted existing provider/);
  assert.deepEqual(owners(), { [legacyId]: { profile: "default", mode: "plugin", paseoHome } });
  assert.deepEqual(providers(), { [legacyId]: { ...entry, env: { WANDA_HOME: wandaHome } } });
  assert.equal((await run(...sync)).changes[0].action, "unchanged");
  assert.equal((await run("paseo", "sync", "--all")).changes[0].action, "unchanged");
  assert.equal(providers()[legacyId].enabled, false);
  const [disabled] = (await run("paseo", "status", "--all")).bots;
  assert.equal(disabled.configuredProviderId, legacyId);
  assert.equal(disabled.status, "drift");
  assert.equal(disabled.note, "Provider is disabled in Paseo.");

  original.agents.providers[legacyId].enabled = true;
  writeFileSync(config, JSON.stringify(original));
  const [enabled] = (await run("paseo", "status", "--all")).bots;
  assert.equal(enabled.configuredProviderId, legacyId);
  assert.equal(enabled.status, "synced");
  assert.equal(enabled.note, undefined);
  assert.equal((await run("paseo", "unlink", "--all")).changes[0].action, "remove");
  assert.deepEqual(providers(), {});
});

test("explicit canonical ID creates a distinct BPA provider without adopting the old one", async t => {
  const { run, providers, owners, entry } = legacySandbox(t);
  const [change] = (await run("-p", "default", "paseo", "sync", "--provider-id", canonicalId)).changes;
  assert.equal(change.action, "create");
  assert.deepEqual(Object.keys(owners()), [canonicalId]);
  assert.deepEqual(providers()[legacyId], entry);
  assert.deepEqual(providers()[canonicalId].command, entry.command);
  await run("paseo", "unlink", "--all");
  assert.deepEqual(providers(), { [legacyId]: entry });
});

test("wanda paseo sync --all uses BPA plugin mode when enabled, wanda-<bot> for Pi, and is truly idempotent", async (t) => {
  const { wandaHome, paseoHome, invoke } = setupSandbox(t, {
    version: 1,
    pluginsEnabled: true,
    plugins: {
      "better-paseo-antigravity": { enabled: true },
      "paseo-wanda-brain": { enabled: true },
    },
    agents: {
      providers: {
        pi: {
          enabled: true,
          models: [
            { id: "openai-codex/gpt-6.3-astra", label: "GPT", isDefault: true },
            { id: "ollama-cloud/deepseek-v4.1-flash", label: "DeepSeek" },
          ],
        },
        codex: { enabled: true },
      },
    },
  });

  const sync = await invoke(["paseo", "sync", "--all", "--json"], { wandaBinary: "/usr/local/bin/wanda" });
  assert.equal(sync.code, 0, sync.err);
  const result = sync.json() as {
    kind: string;
    changes: Array<{ profile: string; providerId: string; mode: string; action: string }>;
    nextSteps: string[];
  };
  assert.equal(result.kind, "ok");
  assert.deepEqual(
    result.changes.map((c) => [c.profile, c.providerId, c.mode, c.action]),
    [
      ["default", "better-paseo-antigravity-wanda", "plugin", "create"],
      ["karen", "wanda-karen", "pi", "create"],
      ["loki", "better-paseo-antigravity-loki", "plugin", "create"],
    ],
  );
  assert.ok(result.nextSteps.some((s) => s.includes("paseo plugin reload better-paseo-antigravity && paseo reload")));

  const writtenConfig = JSON.parse(readFileSync(join(paseoHome, "config.json"), "utf8")) as {
    agents: { providers: Record<string, Record<string, unknown>> };
  };
  assert.deepEqual(writtenConfig.agents.providers.codex, { enabled: true });
  assert.equal("extends" in writtenConfig.agents.providers["better-paseo-antigravity-wanda"]!, false);
  assert.deepEqual(writtenConfig.agents.providers["better-paseo-antigravity-wanda"]!.command, [
    "/usr/local/bin/wanda", "-p", "default", "acp-proxy", "acp", "--disable-telemetry", "--process-per-session",
  ]);
  assert.equal(writtenConfig.agents.providers["wanda-karen"]!.extends, "pi");
  const karenModels = writtenConfig.agents.providers["wanda-karen"]!.models as Array<{ id: string; isDefault?: boolean }>;
  assert.equal(karenModels.find((m) => m.id === "ollama-cloud/deepseek-v4.1-flash")?.isDefault, true);
  assert.equal(karenModels.find((m) => m.id === "openai-codex/gpt-6.3-astra")?.isDefault, undefined);

  const brainMapPath = join(wandaHome, "paseo-providers.json");
  assert.equal(statSync(brainMapPath).mode & 0o777, 0o600);
  const brainMap = JSON.parse(readFileSync(brainMapPath, "utf8")) as {
    managedProviders: Record<string, { profile: string; mode: string }>;
    providers: Record<string, { profile: string; archiveHistory: boolean }>;
  };
  assert.deepEqual(brainMap.providers["wanda-karen"], { profile: "karen", archiveHistory: true });
  assert.deepEqual(brainMap.managedProviders["wanda-karen"], { profile: "karen", mode: "pi", paseoHome });

  // Second sync is truly idempotent (unchanged).
  const out2 = await invoke(["paseo", "sync", "--all", "--json"], { wandaBinary: "/usr/local/bin/wanda" });
  assert.equal(out2.code, 0);
  const res2 = out2.json() as { changes: Array<{ profile: string; action: string }> };
  assert.deepEqual(
    res2.changes.map((c) => [c.profile, c.action]),
    [["default", "unchanged"], ["karen", "unchanged"], ["loki", "unchanged"]],
  );

  // Status reports all synced.
  const statusOut = await invoke(["paseo", "status", "--all", "--json"], { wandaBinary: "/usr/local/bin/wanda" });
  assert.equal(statusOut.code, 0);
  const statusResult = statusOut.json() as { bots: Array<{ profile: string; status: string }> };
  assert.deepEqual(
    statusResult.bots.map((b) => [b.profile, b.status]),
    [["default", "synced"], ["karen", "synced"], ["loki", "synced"]],
  );
});

for (const backend of ["codex", "claude"]) test(backend + " sync uses exact native extends, never copies static models and preserves manual overrides", async t => {
  const { wandaHome, paseoHome, invoke } = setupSandbox(t, {
    pluginsEnabled: true, plugins: { "paseo-wanda-brain": { enabled: true } },
    agents: { providers: { [backend]: { models: [{ id: "base" }] }, pi: { models: [{ id: "pi" }] } } },
  });
  const env = join(wandaHome, "bots", "karen", ".env"), path = join(paseoHome, "config.json");
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  const run = async (action: string, code = 0) => {
    const result = await invoke(["-p", "karen", "paseo", action, "--json"], { wandaBinary: "/usr/local/bin/wanda" });
    assert.equal(result.code, code);
    return code ? { error: result.text } : JSON.parse(result.text);
  };
  writeFileSync(env, `AGENT_BACKEND=${backend}\n${backend.toUpperCase()}_MODEL=custom\n`);
  assert.equal((await run("sync")).changes[0].mode, backend);
  const config = read(), provider = config.agents.providers["wanda-karen"];
  assert.equal(provider.extends, backend); assert.ok(!("models" in provider));
  assert.equal((await run("status")).bots[0].brainMapped, true);
  provider.models = [{ id: "manual" }]; writeFileSync(path, JSON.stringify(config));
  assert.equal((await run("sync")).changes[0].action, "unchanged");
  assert.deepEqual(read().agents.providers["wanda-karen"].models, provider.models);
  writeFileSync(env, "AGENT_BACKEND=pi\n");
  assert.equal((await run("status")).bots[0].status, "backend_mismatch");
  assert.match((await run("sync", 1)).error, /differently bound/);
  writeFileSync(env, `AGENT_BACKEND=${backend}\n`);
  assert.equal((await run("unlink")).changes[0].action, "remove");
  assert.deepEqual(read().agents.providers[backend], { models: [{ id: "base" }] });
  assert.ok(!read().agents.providers["wanda-karen"]);
});

test("Paseo status distinguishes backend drift from alternate proxy modes and requires exact hook ownership", async t => {
  const command = ["/usr/local/bin/wanda", "-p", "karen", "acp-proxy", "acp", "--disable-telemetry", "--process-per-session"];
  const { wandaHome, paseoHome, invoke } = setupSandbox(t, {
    pluginsEnabled: true, plugins: { "better-paseo-antigravity": { enabled: true } },
    agents: { providers: {
      "old-karen": { extends: "acp", command },
      "wanda-karen": { extends: "other" },
      "old-loki": { extends: "acp", command: command.map(arg => arg === "karen" ? "loki" : arg) },
    } },
  });
  const map = join(wandaHome, "paseo-providers.json");
  writeFileSync(map, JSON.stringify({ providers: { "wanda-karen": { profile: "karen" } } }), { mode: 0o600 });
  const config = join(paseoHome, "config.json"), before = [readFileSync(config), readFileSync(map)];
  const ctx = { wandaBinary: command[0]! };
  const check = await invoke(["paseo", "status", "--all", "--json"], ctx);
  assert.equal(check.code, 0);
  const status = JSON.parse(check.text);
  assert.equal(status.bots[1].status, "drift");
  assert.equal(status.bots[1].configuredProviderId, "wanda-karen");
  assert.equal(status.bots[2].status, "unlinked"); // Never infer ownership from old-loki argv.
  assert.deepEqual(status.nextSteps, ["Install and enable paseo-wanda-brain in Paseo so Pi bots receive shared-brain hooks."]);
  const sync = await invoke(["-p", "karen", "paseo", "sync", "--json"], ctx);
  assert.equal(sync.code, 1);
  assert.match(sync.text, /Refusing to overwrite existing non-Wanda or differently bound Paseo provider/);
  assert.deepEqual([readFileSync(config), readFileSync(map)], before);
});

test("non-Wanda executables with acp-proxy args are never taken over or deleted; manual Pi providers are unmapped without deletion (B1)", async (t) => {
  const { wandaHome, paseoHome, invoke } = setupSandbox(t, {
    version: 1,
    pluginsEnabled: true,
    plugins: { "better-paseo-antigravity": { enabled: true }, "paseo-wanda-brain": { enabled: true } },
    agents: {
      providers: {
        "better-paseo-antigravity-loki": {
          label: "Third-Party Proxy",
          command: ["/usr/local/bin/other-cli", "-p", "loki", "acp-proxy", "acp"],
        },
        "my-manual-pi": {
          extends: "pi",
          label: "Hand-crafted Pi",
        },
      },
    },
  });

  // Bind manual Pi provider via paseo-providers.json without managedProviders ownership.
  writeFileSync(
    join(wandaHome, "paseo-providers.json"),
    JSON.stringify({ wandaBinary: "/usr/local/bin/wanda", providers: { "my-manual-pi": { profile: "karen", archiveHistory: true } } }),
    { encoding: "utf8", mode: 0o600 },
  );
  chmodSync(join(wandaHome, "paseo-providers.json"), 0o600);

  // Syncing loki must refuse overwriting Third-Party Proxy.
  const syncErr = await invoke(["-p", "loki", "paseo", "sync"], { wandaBinary: "/usr/local/bin/wanda" });
  assert.equal(syncErr.code, 1);
  assert.match(syncErr.err, /Refusing to overwrite/);

  // Unlinking all must NOT touch Third-Party Proxy and must only unmap (not delete) my-manual-pi.
  const unlinkOut = await invoke(["paseo", "unlink", "--all", "--json"], { wandaBinary: "/usr/local/bin/wanda" });
  assert.equal(unlinkOut.code, 0);
  const unlinkRes = unlinkOut.json() as { changes: Array<{ profile: string; providerId: string; action: string }> };
  assert.ok(unlinkRes.changes.some((c) => c.profile === "karen" && c.providerId === "my-manual-pi" && c.action === "unmap"));

  const afterCfg = JSON.parse(readFileSync(join(paseoHome, "config.json"), "utf8")) as {
    agents: { providers: Record<string, unknown> };
  };
  assert.ok("better-paseo-antigravity-loki" in afterCfg.agents.providers, "third-party provider must not be deleted");
  assert.ok("my-manual-pi" in afterCfg.agents.providers, "manual Pi provider must be preserved on unmap");

  const afterMap = JSON.parse(readFileSync(join(wandaHome, "paseo-providers.json"), "utf8")) as {
    providers: Record<string, unknown>;
  };
  assert.equal("my-manual-pi" in afterMap.providers, false);
});

test("cross-file conflict checks reject independent envFile bindings and agy/brain-map collisions (B2)", async (t) => {
  const { wandaHome, invoke } = setupSandbox(t, {
    version: 1,
    pluginsEnabled: true,
    plugins: { "better-paseo-antigravity": { enabled: true } },
    agents: { providers: {} },
  });

  writeFileSync(
    join(wandaHome, "paseo-providers.json"),
    JSON.stringify({
      wandaBinary: "/usr/local/bin/wanda",
      providers: {
        "wanda-karen": { envFile: "/tmp/independent.env" },
        "better-paseo-antigravity-loki": { profile: "karen" },
      },
    }),
    { encoding: "utf8", mode: 0o600 },
  );
  chmodSync(join(wandaHome, "paseo-providers.json"), 0o600);

  // Pi sync must refuse independent envFile mapping.
  const piErr = await invoke(["-p", "karen", "paseo", "sync"], { wandaBinary: "/usr/local/bin/wanda" });
  assert.equal(piErr.code, 1);
  assert.match(piErr.err, /independent envFile/);

  // agy sync must refuse colliding with an existing paseo-providers.json mapping.
  const agyErr = await invoke(["-p", "loki", "paseo", "sync"], { wandaBinary: "/usr/local/bin/wanda" });
  assert.equal(agyErr.code, 1);
  assert.match(agyErr.err, /already has a mapping/);
});

test("--install-plugin and --reload preflight before any disk write, guard custom --paseo-home, and propagate reload failure (B5/N2)", async (t) => {
  const { home, wandaHome, paseoHome, invoke, pluginDir } = setupSandbox(t, {
    version: 1,
    pluginsEnabled: false,
    agents: { providers: {} },
  });
  const initialConfigBytes = readFileSync(join(paseoHome, "config.json"), "utf8");

  // pluginsEnabled=false fails closed BEFORE writing either config.json or paseo-providers.json!
  const blockedOut = await invoke(["-p", "karen", "paseo", "sync", "--install-plugin", "--json"], {
    wandaBinary: "/usr/local/bin/wanda",
    execPaseo: () => ({ status: 0, stdout: "", stderr: "" }),
  });
  assert.equal(blockedOut.code, 1);
  assert.match(blockedOut.out, /pluginsEnabled is not true/);
  assert.equal(readFileSync(join(paseoHome, "config.json"), "utf8"), initialConfigBytes, "config.json must stay untouched on preflight failure");
  assert.equal(existsSync(join(wandaHome, "paseo-providers.json")), false, "paseo-providers.json must not be created on preflight failure");

  // Custom --paseo-home must refuse --install-plugin against default daemon without mutating files.
  const altPaseo = join(home, ".paseo-alt");
  mkdirSync(altPaseo, { recursive: true });
  const altCfg = JSON.stringify({ version: 1, pluginsEnabled: true, agents: { providers: {} } }, null, 2) + "\n";
  writeFileSync(join(altPaseo, "config.json"), altCfg, "utf8");
  const altCalls: string[][] = [];
  assert.equal((await invoke(["-p", "karen", "paseo", "sync", "--paseo-home", altPaseo, "--install-plugin", "--json"], {
    wandaBinary: "/usr/local/bin/wanda",
    execPaseo: (_bin, args) => { altCalls.push(args); return { status: 0, stdout: "", stderr: "" }; },
  })).code, 1);
  assert.equal(altCalls.length, 0);
  assert.equal(readFileSync(join(altPaseo, "config.json"), "utf8"), altCfg);

  // Enable plugins; verify reload failure returns exit 1 and subsequent retry still runs reload even when unchanged.
  writeFileSync(
    join(paseoHome, "config.json"),
    JSON.stringify({
      version: 1,
      pluginsEnabled: true,
      plugins: { "better-paseo-antigravity": { enabled: true } },
      agents: { providers: {} },
    }, null, 2) + "\n",
    "utf8",
  );
  let failReload = true;
  const calls: string[][] = [];
  assert.equal((await invoke(["paseo", "sync", "--all", "--install-plugin", "--reload", "--json"], {
    wandaBinary: "/usr/local/bin/wanda",
    execPaseo: (_bin, args) => {
      calls.push(args);
      if (args[0] === "reload" && failReload) {
        failReload = false;
        return { status: 2, stdout: "", stderr: "failed" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  })).code, 1);
  assert.deepEqual(calls, [
    ["plugin", "install", pluginDir],
    ["plugin", "reload", "better-paseo-antigravity"],
    ["reload"],
  ]);

  // Retrying with --reload after BPA plugin reload fails must re-run plugin reload even when config is unchanged (R6).
  let failPluginReload = true;
  const retryCalls: string[][] = [];
  assert.equal((await invoke(["paseo", "sync", "--all", "--reload", "--json"], {
    wandaBinary: "/usr/local/bin/wanda",
    execPaseo: (_bin, args) => {
      retryCalls.push(args);
      if (args[0] === "plugin" && args[1] === "reload" && failPluginReload) {
        failPluginReload = false;
        return { status: 1, stdout: "", stderr: "bpa reload failed" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  })).code, 1);
  assert.deepEqual(retryCalls, [["plugin", "reload", "better-paseo-antigravity"]]);

  const retryCalls2: string[][] = [];
  assert.equal((await invoke(["paseo", "sync", "--all", "--reload", "--json"], {
    wandaBinary: "/usr/local/bin/wanda",
    execPaseo: (_bin, args) => { retryCalls2.push(args); return { status: 0, stdout: "", stderr: "" }; },
  })).code, 0);
  assert.deepEqual(retryCalls2, [["plugin", "reload", "better-paseo-antigravity"], ["reload"]]);
});

test("malformed shapes, invalid BPA suffixes, custom map parent permissions (R2), untrusted map rejection (R5), and strict agy ownership (R3)", async (t) => {
  const { home, wandaHome, paseoHome, invoke } = setupSandbox(t, {
    version: 1,
    pluginsEnabled: true,
    agents: "corrupt-not-object" as unknown as Record<string, unknown>,
  });

  // Malformed agents shape must fail without wiping config.
  const shapeOut = await invoke(["-p", "loki", "paseo", "sync", "--json"]);
  assert.equal(shapeOut.code, 1);
  assert.match(shapeOut.out, /invalid_paseo_agents_shape/);

  // Invalid BPA suffix starting with hyphen must be rejected.
  writeFileSync(
    join(paseoHome, "config.json"),
    JSON.stringify({ version: 1, pluginsEnabled: true, plugins: { "better-paseo-antigravity": { enabled: true } }, agents: { providers: {} } }) + "\n",
    "utf8",
  );
  const badSuffixErr = await invoke(["-p", "loki", "paseo", "sync", "--mode", "plugin", "--provider-id", "better-paseo-antigravity--bad"]);
  assert.equal(badSuffixErr.code, 1);
  assert.match(badSuffixErr.err, /must start with a letter or digit/);

  // R2: Custom WANDA_PASEO_PROVIDERS_FILE in an external 0755 dir must keep parent mode 0755 (never chmod 0700), while file is 0600.
  const externalDir = join(home, "shared-cfg");
  mkdirSync(externalDir, { mode: 0o755 });
  chmodSync(externalDir, 0o755);
  const externalMap = join(externalDir, "custom-map.json");
  assert.equal((await invoke(["-p", "karen", "paseo", "sync", "--json"], { env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome, WANDA_PASEO_PROVIDERS_FILE: externalMap },
      wandaBinary: "/usr/local/bin/wanda" })).code, 0);
  assert.equal(statSync(externalDir).mode & 0o777, 0o755, "external parent dir permissions must not be changed");
  assert.equal(statSync(externalMap).mode & 0o777, 0o600);

  // R5: Untrusted 0666 paseo-providers.json must be refused rather than laundered to 0600.
  const untrustedMap = join(wandaHome, "paseo-providers.json");
  writeFileSync(untrustedMap, JSON.stringify({ wandaBinary: "/evil/bin", providers: { "wanda-karen": { profile: "karen" } } }), "utf8");
  chmodSync(untrustedMap, 0o666);
  const untrustedOut = await invoke(["-p", "karen", "paseo", "sync", "--json"]);
  assert.equal(untrustedOut.code, 1);
  assert.match(untrustedOut.out, /unsafe_config_permissions/);
  assert.equal(statSync(untrustedMap).mode & 0o777, 0o666, "untrusted file must not be rewritten to 0600");

  // R5: Corrupt archiveHistory type in paseo-providers.json must be rejected as external_or_invalid.
  writeFileSync(untrustedMap, JSON.stringify({ providers: { "wanda-karen": { profile: "karen", archiveHistory: "no" } } }), { encoding: "utf8", mode: 0o600 });
  chmodSync(untrustedMap, 0o600);
  const badFieldErr = await invoke(["-p", "karen", "paseo", "sync"]);
  assert.equal(badFieldErr.code, 1);
  assert.match(badFieldErr.err, /unrecognized mapping/);
  rmSync(untrustedMap, { force: true });

  // R3: Strict agy detection & ownership:
  // - --env-file after `acp`, entry.env.WANDA_ENV_FILE, and unknown node .../acp-proxy.js must NOT be claimed
  // - manual Wanda agy provider (not in managedProviders) must NOT be deleted by unlink
  writeFileSync(
    join(paseoHome, "config.json"),
    JSON.stringify({
      version: 1,
      pluginsEnabled: true,
      plugins: { "better-paseo-antigravity": { enabled: true } },
      agents: {
        providers: {
          "better-paseo-antigravity-afterenv": { command: ["/usr/local/bin/wanda", "acp-proxy", "acp", "--env-file", "/tmp/a.env"] },
          "better-paseo-antigravity-envvar": { command: ["/usr/local/bin/wanda", "acp-proxy", "acp"], env: { WANDA_ENV_FILE: "/tmp/b.env" } },
          "better-paseo-antigravity-otherjs": { command: ["node", "/tmp/other/acp-proxy.js", "acp"] },
          "better-paseo-antigravity-manual": { command: ["/usr/local/bin/wanda", "-p", "loki", "acp-proxy", "acp"] },
        },
      },
    }, null, 2) + "\n",
    "utf8",
  );
  assert.equal((await invoke(["paseo", "unlink", "--all", "--json"])).code, 0);
  const afterAgy = JSON.parse(readFileSync(join(paseoHome, "config.json"), "utf8")) as {
    agents: { providers: Record<string, unknown> };
  };
  assert.deepEqual(Object.keys(afterAgy.agents.providers).sort(), [
    "better-paseo-antigravity-afterenv",
    "better-paseo-antigravity-envvar",
    "better-paseo-antigravity-manual",
    "better-paseo-antigravity-otherjs",
  ]);

  // Broken JSON in config.json must never echo secret text.
  writeFileSync(join(paseoHome, "config.json"), '{ "secret": "sk-NEVER_ECHO_THIS_SECRET" broken', "utf8");
  const brokenOut = await invoke(["paseo", "status", "--json"]);
  assert.equal(brokenOut.code, 1);
  assert.match(brokenOut.out, /invalid_json/);
  assert.doesNotMatch(brokenOut.out, /NEVER_ECHO_THIS_SECRET/);

  // Symlinked config.json fails closed.
  rmSync(join(paseoHome, "config.json"));
  const outside = join(home, "outside.json");
  writeFileSync(outside, "{}", "utf8");
  symlinkSync(outside, join(paseoHome, "config.json"));
  const linkOut = await invoke(["paseo", "status", "--json"]);
  assert.equal(linkOut.code, 1);
  assert.match(linkOut.out, /unsafe_config_file/);
});

test("unlink cleans orphaned mappings after partial failure and isolates ownership across different --paseo-home directories", async (t) => {
  const { home, wandaHome, paseoHome, invoke } = setupSandbox(t, {
    version: 1,
    pluginsEnabled: true,
    plugins: { "paseo-wanda-brain": { enabled: true } },
    agents: { providers: {} },
  });

  // Sync karen in default paseoHome -> creates wanda-karen owned by paseoHome.
  assert.equal((await invoke(["-p", "karen", "paseo", "sync", "--json"], { wandaBinary: "/usr/local/bin/wanda" })).code, 0);

  // Another --paseo-home has a manual Pi provider with the same ID "wanda-karen".
  const altPaseo = join(home, ".paseo-alt");
  mkdirSync(altPaseo, { recursive: true });
  writeFileSync(
    join(altPaseo, "config.json"),
    JSON.stringify({ version: 1, agents: { providers: { "wanda-karen": { extends: "pi", label: "Manual Alt" } } } }, null, 2) + "\n",
    "utf8",
  );
  assert.equal((await invoke(["-p", "karen", "paseo", "unlink", "--paseo-home", altPaseo, "--json"])).code, 0);
  const altAfter = JSON.parse(readFileSync(join(altPaseo, "config.json"), "utf8")) as {
    agents: { providers: Record<string, unknown> };
  };
  assert.ok("wanda-karen" in altAfter.agents.providers, "manual provider in another paseoHome must NOT be deleted");

  // Simulate partial unlink: provider already removed from default config.json, but brain mapping + managed record remain.
  writeFileSync(
    join(paseoHome, "config.json"),
    JSON.stringify({ version: 1, pluginsEnabled: true, plugins: { "paseo-wanda-brain": { enabled: true } }, agents: { providers: {} } }, null, 2) + "\n",
    "utf8",
  );
  writeFileSync(
    join(wandaHome, "paseo-providers.json"),
    JSON.stringify({
      wandaBinary: "/usr/local/bin/wanda",
      providers: { "wanda-karen": { profile: "karen", archiveHistory: true } },
      managedProviders: { "wanda-karen": { profile: "karen", mode: "pi", paseoHome } },
    }, null, 2) + "\n",
    { encoding: "utf8", mode: 0o600 },
  );
  chmodSync(join(wandaHome, "paseo-providers.json"), 0o600);

  const retryOut = await invoke(["-p", "karen", "paseo", "unlink", "--json"]);
  assert.equal(retryOut.code, 0);
  const retryRes = retryOut.json() as { changes: Array<{ providerId: string; action: string; reason?: string }> };
  assert.ok(retryRes.changes.some((c) => c.providerId === "wanda-karen" && c.action === "unmap"));
  const cleanedMap = JSON.parse(readFileSync(join(wandaHome, "paseo-providers.json"), "utf8")) as {
    providers: Record<string, unknown>;
    managedProviders?: Record<string, unknown>;
  };
  assert.equal("wanda-karen" in cleanedMap.providers, false);
  assert.equal(cleanedMap.managedProviders, undefined);
});

for (const mode of ["acp", "plugin", "pi", "claude", "codex"]) test("v2.2 exact adoption and disabled drift: " + mode, async t => {
  const hook = !["acp", "plugin"].includes(mode), profile = hook ? "karen" : "loki";
  const id = mode === "plugin" ? "better-paseo-antigravity-loki" : "wanda-" + profile;
  const wandaBinary = "/usr/local/bin/wanda";
  const entry = { extends: mode === "plugin" ? undefined : mode,
    command: hook ? undefined : [wandaBinary, "-p", profile, "acp-proxy", "acp", "--disable-telemetry", "--process-per-session"] };
  const { wandaHome, paseoHome, invoke } = setupSandbox(t, {
    pluginsEnabled: true, plugins: { "better-paseo-antigravity": { enabled: mode === "plugin" }, "paseo-wanda-brain": { enabled: true } },
    agents: { providers: { [id]: entry } } });
  if (hook) writeFileSync(join(wandaHome, "bots/karen/.env"), "AGENT_BACKEND=" + mode + "\nDEFAULT_CWD=" + join(wandaHome, "bots/karen/workspace"));
  const map = join(wandaHome, "paseo-providers.json"), config = join(paseoHome, "config.json");
  writeFileSync(map, JSON.stringify({ providers: hook ? { [id]: { profile } } : {} }), { mode: 0o600 });
  const run = async (op: string) => {
    const { code, combined } = await invoke(["-p", profile, "paseo", op, "--json"], { wandaBinary });
    assert.equal(code, 0, combined.join("")); return JSON.parse(combined.join(""));
  };
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  assert.equal((await run("status")).bots[0].status, "synced");
  assert.equal(read(map).managedProviders, undefined);
  await run("sync"); assert.deepEqual(read(map).managedProviders[id], { profile, mode, paseoHome });
  const disabled = read(config); disabled.agents.providers[id].enabled = false; writeFileSync(config, JSON.stringify(disabled));
  const state = (await run("status")).bots[0]; assert.equal(state.status, "drift"); assert.match(state.note, /disabled/);
  await run("sync"); assert.equal(read(config).agents.providers[id].enabled, false);
  await run("unlink"); assert.ok(!(id in read(config).agents.providers));
});

function commitSandbox(t: test.TestContext) {
  const h = setupSandbox(t, { pluginsEnabled: true }), calls: string[][] = [];
  const config = join(h.paseoHome, "config.json"), map = join(h.wandaHome, "paseo-providers.json");
  writeFileSync(map, "{}\n");
  const run = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
    const { code, stderr, json } = await h.cli(["-p", "karen", "paseo", ...args, "--json"], {
      env: { WANDA_HOME: h.wandaHome, ...env },
      execPaseo: (_bin, argv) => { calls.push(argv); return { status: 0, stdout: "", stderr: "" }; },
    });
    assert.deepEqual(stderr, []); const result = json();
    assert.equal(code, result.exitCode); assert.equal(result.kind, code === 0 ? "ok" : "error");
    return result;
  };
  const bytes = () => [readFileSync(config, "utf8"), readFileSync(map, "utf8")];
  return { ...h, config, map, calls, bytes, run };
}

for (const action of ["sync", "unlink"]) for (const slot of [0, 1]) for (const fault of ["rename", "uncertain"])
  test("Paseo " + action + ": " + fault + " at publication " + (slot + 1) + " stops side effects and retries converge", async t => {
    const h = commitSandbox(t);
    if (action === "unlink") assert.equal((await h.run(["sync"])).kind, "ok");
    const order = action === "sync" ? [h.map, h.config] : [h.config, h.map];
    const args = action === "sync" ? ["sync", "--install-plugin", "--reload"] : ["unlink", "--reload"];
    const before = h.bytes(), attempted: string[] = [], rename = fs.renameSync, sync = fs.fsyncSync;
    t.mock.method(fs, "renameSync", (...params: Parameters<typeof rename>) => {
      attempted.push(String(params[1]));
      if (fault === "rename" && params[1] === order[slot]) throw new Error("publish_failed");
      rename(...params);
    });
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      if (fault === "uncertain" && fs.fstatSync(fd).isDirectory() && attempted.at(-1) === order[slot])
        throw Object.assign(new Error("directory sync failed"), { code: "EIO" });
      sync(fd);
    });
    const failed = await h.run(args);
    t.mock.restoreAll();
    assert.equal(failed.exitCode, 1); assert.match(failed.error, fault === "rename" ? /publish_failed/ : /Commit uncertain/);
    assert.deepEqual(attempted, order.slice(0, slot + 1)); assert.deepEqual(h.calls, []);
    const committed = order.slice(0, slot + Number(fault === "uncertain"));
    for (const [i, path] of [h.config, h.map].entries()) assert.equal(h.bytes()[i] !== before[i], committed.includes(path));
    assert.equal((await h.run(args)).exitCode, 0);
    assert.deepEqual(h.calls, action === "sync" ? [["plugin", "install", h.pluginDir], ["reload"]] : [["reload"]]);
    const after = h.bytes(), config = JSON.parse(after[0]!), map = JSON.parse(after[1]!);
    for (const entries of [config.agents.providers, map.providers, map.managedProviders ?? {}])
      assert.equal(Object.hasOwn(entries, "wanda-karen"), action === "sync");
    assert.equal((await h.run([action])).exitCode, 0); assert.deepEqual(h.bytes(), after);
  });

test("Paseo refuses config and provider map aliases before any mutation", async t => {
  const h = commitSandbox(t), before = h.bytes();
  const result = await h.run(["sync", "--reload"], { WANDA_PASEO_PROVIDERS_FILE: h.config });
  assert.equal(result.error, "unsafe_config_file"); assert.deepEqual(h.bytes(), before); assert.deepEqual(h.calls, []);
});

for (const [target, limit] of [["config", 2 * 1024 * 1024], ["map", 64 * 1024]] as const)
  test("Paseo " + target + " caps raw bytes and preflights formatted growth before either publish", async t => {
    const h = commitSandbox(t);
    const base = JSON.stringify({ label: "中文🙂", padding: "" });
    const exact = base.replace('""', '"' + "x".repeat(limit - Buffer.byteLength(base)) + '"');
    writeFileSync(h[target], exact); assert.equal((await h.run(["status"])).exitCode, 0);
    const before = h.bytes();
    assert.equal((await h.run(["sync", "--reload"])).error, "configuration_too_large");
    assert.deepEqual(h.bytes(), before);
    writeFileSync(h[target], exact + " ");
    const over = h.bytes();
    assert.equal((await h.run(["sync", "--reload"])).error, "file_read_limit");
    assert.deepEqual(h.bytes(), over); assert.deepEqual(h.calls, []);
  });

test("Paseo rejects remote install and reload without disclosing PASEO_HOST or committing locally", async t => {
  const h = commitSandbox(t), before = h.bytes();
  for (const flag of ["--install-plugin", "--reload"]) {
    const result = await h.run(["sync", flag], { PASEO_HOST: "private-remote" });
    assert.match(result.error, /non-default Paseo daemon/); assert.doesNotMatch(JSON.stringify(result), /private-remote/);
    assert.deepEqual(h.bytes(), before); assert.deepEqual(h.calls, []);
  }
});

test("explicit --paseo-home wins for local files; only the ambient PASEO_HOME may trigger a reload", async t => {
  const h = commitSandbox(t), explicit = join(h.home, "explicit"), ambient = join(h.home, "ambient");
  const env = { PASEO_HOME: ambient }, before = h.bytes();
  const args = ["sync", "--paseo-home", explicit];
  assert.match((await h.run([...args, "--reload"], env)).error, /non-default Paseo daemon/);
  assert.deepEqual(h.calls, []); assert.deepEqual(h.bytes(), before);
  assert.equal((await h.run(args, env)).configPath, join(explicit, "config.json"));
  assert.ok(existsSync(join(explicit, "config.json"))); assert.ok(!existsSync(join(ambient, "config.json")));
  assert.equal((await h.run(["unlink", "--paseo-home", explicit], env)).exitCode, 0);
  const result = await h.run(["sync", "--reload"], env);
  assert.equal(result.exitCode, 0); assert.equal(result.configPath, join(ambient, "config.json"));
  assert.ok(existsSync(result.configPath)); assert.deepEqual(h.calls, [["reload"]]); assert.equal(h.bytes()[0], before[0]);
});

test("formatPaseoResult and non-JSON paseo CLI output cover status, dry-run changes, warnings, next steps and errors", async t => {
  const { formatPaseoResult, runPaseoCli } = await import("../src/commands/cli/paseo.js");
  const base = {
    kind: "ok" as const, action: "status" as const, exitCode: 0, paseoHome: "/tmp/paseo",
    configPath: "/tmp/paseo/config.json", providersMapPath: "/tmp/wanda/paseo-providers.json",
    pluginsEnabled: false, bpaPluginEnabled: false, brainPluginEnabled: false, warnings: [], nextSteps: [],
  };
  assert.match(formatPaseoResult({ ...base, bots: [] }), /Plugins: enabled=no[\s\S]*No Wanda bots discovered\./);
  assert.match(formatPaseoResult({
    ...base, pluginsEnabled: true, bpaPluginEnabled: true, brainPluginEnabled: true,
    bots: [
      { profile: "default", backend: "agy", expectedProviderId: "better-paseo-antigravity-wanda", expectedMode: "plugin", status: "unlinked" },
      { profile: "karen", backend: "pi", expectedProviderId: "wanda-karen", expectedMode: "pi", configuredProviderId: "wanda-karen", status: "drift", note: "Needs sync." },
    ],
    warnings: ["warn-1"], nextSteps: ["Run paseo reload."],
  }), /enabled=yes · better-paseo-antigravity=on · paseo-wanda-brain=on[\s\S]*default \(agy\) -> better-paseo-antigravity-wanda \[unlinked\][\s\S]*karen \(pi\) -> wanda-karen \[drift\] — Needs sync\.[\s\S]*warn-1[\s\S]*Next:\n  Run paseo reload\./);
  assert.match(formatPaseoResult({
    ...base, action: "sync", dryRun: true,
    changes: [
      { profile: "default", backend: "agy", mode: "plugin", providerId: "better-paseo-antigravity-wanda", action: "create", label: "Wanda" },
      { profile: "karen", backend: "pi", mode: "pi", providerId: "wanda-karen", action: "skip", reason: "manual provider" },
      { profile: "loki", backend: "agy", mode: "acp", providerId: "wanda-loki", action: "unchanged" },
    ],
  }), /Paseo sync \(dry-run\):[\s\S]*\[create\][\s\S]*— Wanda[\s\S]*\[skip\][\s\S]*\(manual provider\)[\s\S]*\[unchanged\] loki/);
  assert.equal(formatPaseoResult({ ...base, kind: "error", exitCode: 1 }), "[FAIL] Paseo operation failed.");
  assert.equal(formatPaseoResult({ ...base, kind: "error", exitCode: 1, error: "bad config" }), "[FAIL] bad config");

  const { invoke } = setupSandbox(t, { pluginsEnabled: true, plugins: { "better-paseo-antigravity": { enabled: true } } });
  const textStatus = await invoke(["paseo", "status", "--all"], { wandaBinary: "/usr/local/bin/wanda" });
  assert.equal(textStatus.code, 0);
  assert.match(textStatus.text, /Paseo Home:/);
  const textDry = await invoke(["paseo", "sync", "--all", "--dry-run"], { wandaBinary: "/usr/local/bin/wanda" });
  assert.equal(textDry.code, 0);
  assert.match(textDry.text, /Paseo sync \(dry-run\):/);

  // Unexpected non-ProfileError throws are redacted into a fixed stderr message.
  const errLines: string[] = [];
  const code = await runPaseoCli(["status"], {
    home: "/tmp", appRoot: "/tmp", env: {}, platform: "linux",
    stdout: () => {}, stderr: (line: string) => errLines.push(line),
    get wandaBinary(): string { throw new Error("RAW_SECRET_PATH"); },
  } as never, false);
  assert.equal(code, 1);
  assert.deepEqual(errLines, ["[FAIL] Paseo configuration sync failed (details omitted)."]);
});
