import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.js";

function setupSandbox(t: test.TestContext, paseoConfig?: Record<string, unknown>) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "wanda-paseo-cli-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const wandaHome = join(home, ".wanda");
  const paseoHome = join(home, ".paseo");
  const appRoot = join(wandaHome, "app");
  const pluginDir = join(appRoot, "plugins", "paseo-wanda-brain");
  const defaultWs = join(wandaHome, "workspace");
  const lokiDir = join(wandaHome, "bots", "loki");
  const lokiWs = join(lokiDir, "workspace");
  const karenDir = join(wandaHome, "bots", "karen");
  const karenWs = join(karenDir, "workspace");

  mkdirSync(defaultWs, { recursive: true });
  mkdirSync(lokiWs, { recursive: true });
  mkdirSync(karenWs, { recursive: true });
  mkdirSync(paseoHome, { recursive: true });
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, "paseo-plugin.json"), JSON.stringify({ id: "paseo-wanda-brain" }), "utf8");

  writeFileSync(
    join(wandaHome, ".env"),
    `TELEGRAM_BOT_TOKEN=111111:SECRET_DEFAULT\nDEFAULT_CWD=${defaultWs}\n`,
    "utf8",
  );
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

  if (paseoConfig !== undefined) {
    writeFileSync(join(paseoHome, "config.json"), JSON.stringify(paseoConfig, null, 2) + "\n", "utf8");
  }

  return { home, wandaHome, paseoHome, appRoot, pluginDir };
}

test("wanda paseo sync --all uses BPA plugin mode when enabled, wanda-<bot> for Pi, and is truly idempotent", async (t) => {
  const { home, wandaHome, paseoHome, appRoot } = setupSandbox(t, {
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

  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(["paseo", "sync", "--all", "--json"], {
    home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
    wandaBinary: "/usr/local/bin/wanda",
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });

  assert.equal(code, 0, err.join("\n"));
  const result = JSON.parse(out.join("\n")) as {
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
  const out2: string[] = [];
  assert.equal(
    await runCli(["paseo", "sync", "--all", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      wandaBinary: "/usr/local/bin/wanda",
      stdout: (line) => out2.push(line), stderr: () => {},
    }),
    0,
  );
  const res2 = JSON.parse(out2.join("\n")) as { changes: Array<{ profile: string; action: string }> };
  assert.deepEqual(
    res2.changes.map((c) => [c.profile, c.action]),
    [["default", "unchanged"], ["karen", "unchanged"], ["loki", "unchanged"]],
  );

  // Status reports all synced.
  const statusOut: string[] = [];
  assert.equal(
    await runCli(["paseo", "status", "--all", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      wandaBinary: "/usr/local/bin/wanda",
      stdout: (line) => statusOut.push(line), stderr: () => {},
    }),
    0,
  );
  const statusResult = JSON.parse(statusOut.join("\n")) as { bots: Array<{ profile: string; status: string }> };
  assert.deepEqual(
    statusResult.bots.map((b) => [b.profile, b.status]),
    [["default", "synced"], ["karen", "synced"], ["loki", "synced"]],
  );
});

for (const backend of ["codex", "claude"]) test(backend + " sync uses exact native extends, never copies static models and preserves manual overrides", async t => {
  const { home, wandaHome, paseoHome, appRoot } = setupSandbox(t, {
    pluginsEnabled: true, plugins: { "paseo-wanda-brain": { enabled: true } },
    agents: { providers: { [backend]: { models: [{ id: "base" }] }, pi: { models: [{ id: "pi" }] } } },
  });
  const env = join(wandaHome, "bots", "karen", ".env"), path = join(paseoHome, "config.json");
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  const run = async (action: string, code = 0) => {
    const out: string[] = [];
    assert.equal(await runCli(["-p", "karen", "paseo", action, "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome }, wandaBinary: "/usr/local/bin/wanda",
      stdout: line => out.push(line), stderr: line => out.push(line),
    }), code);
    return code ? { error: out.join("\n") } : JSON.parse(out.join("\n"));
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
  const { home, wandaHome, paseoHome, appRoot } = setupSandbox(t, {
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
  const output: string[] = [];
  const ctx = { home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
    wandaBinary: command[0]!, stdout: (line: string) => output.push(line), stderr: (line: string) => output.push(line) };
  assert.equal(await runCli(["paseo", "status", "--all", "--json"], ctx), 0);
  const status = JSON.parse(output.join("\n"));
  assert.deepEqual(status.bots[1], {
    profile: "karen", backend: "pi", expectedProviderId: "wanda-karen", expectedMode: "pi",
    configuredProviderId: "old-karen", configuredMode: "acp", status: "backend_mismatch",
    brainMapped: false, note: "Configured as acp, but bot backend is pi.",
  });
  assert.deepEqual(status.bots[2], {
    profile: "loki", backend: "agy", expectedProviderId: "old-loki", expectedMode: "acp",
    configuredProviderId: "old-loki", configuredMode: "acp", status: "synced",
  });
  assert.deepEqual(status.nextSteps, ["Install and enable paseo-wanda-brain in Paseo so Pi bots receive shared-brain hooks."]);
  output.length = 0;
  assert.equal(await runCli(["-p", "karen", "paseo", "sync", "--json"], ctx), 1);
  assert.match(output.join("\n"), /Refusing to overwrite existing non-Wanda or differently bound Paseo provider/);
  assert.deepEqual([readFileSync(config), readFileSync(map)], before);
});

test("non-Wanda executables with acp-proxy args are never taken over or deleted; manual Pi providers are unmapped without deletion (B1)", async (t) => {
  const { home, wandaHome, paseoHome, appRoot } = setupSandbox(t, {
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
  const syncErr: string[] = [];
  assert.equal(
    await runCli(["-p", "loki", "paseo", "sync"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      wandaBinary: "/usr/local/bin/wanda",
      stdout: () => {}, stderr: (line) => syncErr.push(line),
    }),
    1,
  );
  assert.match(syncErr.join("\n"), /Refusing to overwrite/);

  // Unlinking all must NOT touch Third-Party Proxy and must only unmap (not delete) my-manual-pi.
  const unlinkOut: string[] = [];
  assert.equal(
    await runCli(["paseo", "unlink", "--all", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      wandaBinary: "/usr/local/bin/wanda",
      stdout: (line) => unlinkOut.push(line), stderr: () => {},
    }),
    0,
  );
  const unlinkRes = JSON.parse(unlinkOut.join("\n")) as { changes: Array<{ profile: string; providerId: string; action: string }> };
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
  const { home, wandaHome, paseoHome, appRoot } = setupSandbox(t, {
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
  const piErr: string[] = [];
  assert.equal(
    await runCli(["-p", "karen", "paseo", "sync"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      wandaBinary: "/usr/local/bin/wanda",
      stdout: () => {}, stderr: (line) => piErr.push(line),
    }),
    1,
  );
  assert.match(piErr.join("\n"), /independent envFile/);

  // agy sync must refuse colliding with an existing paseo-providers.json mapping.
  const agyErr: string[] = [];
  assert.equal(
    await runCli(["-p", "loki", "paseo", "sync"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      wandaBinary: "/usr/local/bin/wanda",
      stdout: () => {}, stderr: (line) => agyErr.push(line),
    }),
    1,
  );
  assert.match(agyErr.join("\n"), /already has a mapping/);
});

test("--install-plugin and --reload preflight before any disk write, guard custom --paseo-home, and propagate reload failure (B5/N2)", async (t) => {
  const { home, wandaHome, paseoHome, appRoot, pluginDir } = setupSandbox(t, {
    version: 1,
    pluginsEnabled: false,
    agents: { providers: {} },
  });
  const initialConfigBytes = readFileSync(join(paseoHome, "config.json"), "utf8");

  // pluginsEnabled=false fails closed BEFORE writing either config.json or paseo-providers.json!
  const blockedOut: string[] = [];
  assert.equal(
    await runCli(["-p", "karen", "paseo", "sync", "--install-plugin", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      wandaBinary: "/usr/local/bin/wanda",
      execPaseo: () => ({ status: 0, stdout: "", stderr: "" }),
      stdout: (line) => blockedOut.push(line), stderr: () => {},
    }),
    1,
  );
  assert.match(blockedOut.join("\n"), /pluginsEnabled is not true/);
  assert.equal(readFileSync(join(paseoHome, "config.json"), "utf8"), initialConfigBytes, "config.json must stay untouched on preflight failure");
  assert.equal(existsSync(join(wandaHome, "paseo-providers.json")), false, "paseo-providers.json must not be created on preflight failure");

  // Custom --paseo-home must refuse --install-plugin against default daemon without mutating files.
  const altPaseo = join(home, ".paseo-alt");
  mkdirSync(altPaseo, { recursive: true });
  const altCfg = JSON.stringify({ version: 1, pluginsEnabled: true, agents: { providers: {} } }, null, 2) + "\n";
  writeFileSync(join(altPaseo, "config.json"), altCfg, "utf8");
  const altCalls: string[][] = [];
  assert.equal(
    await runCli(["-p", "karen", "paseo", "sync", "--paseo-home", altPaseo, "--install-plugin", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      wandaBinary: "/usr/local/bin/wanda",
      execPaseo: (_bin, args) => { altCalls.push(args); return { status: 0, stdout: "", stderr: "" }; },
      stdout: () => {}, stderr: () => {},
    }),
    1,
  );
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
  assert.equal(
    await runCli(["paseo", "sync", "--all", "--install-plugin", "--reload", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      wandaBinary: "/usr/local/bin/wanda",
      execPaseo: (_bin, args) => {
        calls.push(args);
        if (args[0] === "reload" && failReload) {
          failReload = false;
          return { status: 2, stdout: "", stderr: "failed" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      stdout: () => {}, stderr: () => {},
    }),
    1,
  );
  assert.deepEqual(calls, [
    ["plugin", "install", pluginDir],
    ["plugin", "reload", "better-paseo-antigravity"],
    ["reload"],
  ]);

  // Retrying with --reload after BPA plugin reload fails must re-run plugin reload even when config is unchanged (R6).
  let failPluginReload = true;
  const retryCalls: string[][] = [];
  assert.equal(
    await runCli(["paseo", "sync", "--all", "--reload", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      wandaBinary: "/usr/local/bin/wanda",
      execPaseo: (_bin, args) => {
        retryCalls.push(args);
        if (args[0] === "plugin" && args[1] === "reload" && failPluginReload) {
          failPluginReload = false;
          return { status: 1, stdout: "", stderr: "bpa reload failed" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      stdout: () => {}, stderr: () => {},
    }),
    1,
  );
  assert.deepEqual(retryCalls, [["plugin", "reload", "better-paseo-antigravity"]]);

  const retryCalls2: string[][] = [];
  assert.equal(
    await runCli(["paseo", "sync", "--all", "--reload", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      wandaBinary: "/usr/local/bin/wanda",
      execPaseo: (_bin, args) => { retryCalls2.push(args); return { status: 0, stdout: "", stderr: "" }; },
      stdout: () => {}, stderr: () => {},
    }),
    0,
  );
  assert.deepEqual(retryCalls2, [["plugin", "reload", "better-paseo-antigravity"], ["reload"]]);
});

test("malformed shapes, invalid BPA suffixes, custom map parent permissions (R2), untrusted map rejection (R5), and strict agy ownership (R3)", async (t) => {
  const { home, wandaHome, paseoHome, appRoot } = setupSandbox(t, {
    version: 1,
    pluginsEnabled: true,
    agents: "corrupt-not-object" as unknown as Record<string, unknown>,
  });

  // Malformed agents shape must fail without wiping config.
  const shapeOut: string[] = [];
  assert.equal(
    await runCli(["-p", "loki", "paseo", "sync", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      stdout: (line) => shapeOut.push(line), stderr: () => {},
    }),
    1,
  );
  assert.match(shapeOut.join("\n"), /invalid_paseo_agents_shape/);

  // Invalid BPA suffix starting with hyphen must be rejected.
  writeFileSync(
    join(paseoHome, "config.json"),
    JSON.stringify({ version: 1, pluginsEnabled: true, plugins: { "better-paseo-antigravity": { enabled: true } }, agents: { providers: {} } }) + "\n",
    "utf8",
  );
  const badSuffixErr: string[] = [];
  assert.equal(
    await runCli(["-p", "loki", "paseo", "sync", "--mode", "plugin", "--provider-id", "better-paseo-antigravity--bad"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      stdout: () => {}, stderr: (line) => badSuffixErr.push(line),
    }),
    1,
  );
  assert.match(badSuffixErr.join("\n"), /must start with a letter or digit/);

  // R2: Custom WANDA_PASEO_PROVIDERS_FILE in an external 0755 dir must keep parent mode 0755 (never chmod 0700), while file is 0600.
  const externalDir = join(home, "shared-cfg");
  mkdirSync(externalDir, { mode: 0o755 });
  chmodSync(externalDir, 0o755);
  const externalMap = join(externalDir, "custom-map.json");
  assert.equal(
    await runCli(["-p", "karen", "paseo", "sync", "--json"], {
      home, appRoot, cwd: home,
      env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome, WANDA_PASEO_PROVIDERS_FILE: externalMap },
      wandaBinary: "/usr/local/bin/wanda",
      stdout: () => {}, stderr: () => {},
    }),
    0,
  );
  assert.equal(statSync(externalDir).mode & 0o777, 0o755, "external parent dir permissions must not be changed");
  assert.equal(statSync(externalMap).mode & 0o777, 0o600);

  // R5: Untrusted 0666 paseo-providers.json must be refused rather than laundered to 0600.
  const untrustedMap = join(wandaHome, "paseo-providers.json");
  writeFileSync(untrustedMap, JSON.stringify({ wandaBinary: "/evil/bin", providers: { "wanda-karen": { profile: "karen" } } }), "utf8");
  chmodSync(untrustedMap, 0o666);
  const untrustedOut: string[] = [];
  assert.equal(
    await runCli(["-p", "karen", "paseo", "sync", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      stdout: (line) => untrustedOut.push(line), stderr: () => {},
    }),
    1,
  );
  assert.match(untrustedOut.join("\n"), /unsafe_config_permissions/);
  assert.equal(statSync(untrustedMap).mode & 0o777, 0o666, "untrusted file must not be rewritten to 0600");

  // R5: Corrupt archiveHistory type in paseo-providers.json must be rejected as external_or_invalid.
  writeFileSync(untrustedMap, JSON.stringify({ providers: { "wanda-karen": { profile: "karen", archiveHistory: "no" } } }), { encoding: "utf8", mode: 0o600 });
  chmodSync(untrustedMap, 0o600);
  const badFieldErr: string[] = [];
  assert.equal(
    await runCli(["-p", "karen", "paseo", "sync"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      stdout: () => {}, stderr: (line) => badFieldErr.push(line),
    }),
    1,
  );
  assert.match(badFieldErr.join("\n"), /unrecognized mapping/);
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
  const unlinkOut: string[] = [];
  assert.equal(
    await runCli(["paseo", "unlink", "--all", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      stdout: (line) => unlinkOut.push(line), stderr: () => {},
    }),
    0,
  );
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
  const brokenOut: string[] = [];
  assert.equal(
    await runCli(["paseo", "status", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      stdout: (line) => brokenOut.push(line), stderr: () => {},
    }),
    1,
  );
  assert.match(brokenOut.join("\n"), /invalid_json/);
  assert.doesNotMatch(brokenOut.join("\n"), /NEVER_ECHO_THIS_SECRET/);

  // Symlinked config.json fails closed.
  rmSync(join(paseoHome, "config.json"));
  const outside = join(home, "outside.json");
  writeFileSync(outside, "{}", "utf8");
  symlinkSync(outside, join(paseoHome, "config.json"));
  const linkOut: string[] = [];
  assert.equal(
    await runCli(["paseo", "status", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      stdout: (line) => linkOut.push(line), stderr: () => {},
    }),
    1,
  );
  assert.match(linkOut.join("\n"), /unsafe_config_file/);
});

test("unlink cleans orphaned mappings after partial failure and isolates ownership across different --paseo-home directories", async (t) => {
  const { home, wandaHome, paseoHome, appRoot } = setupSandbox(t, {
    version: 1,
    pluginsEnabled: true,
    plugins: { "paseo-wanda-brain": { enabled: true } },
    agents: { providers: {} },
  });

  // Sync karen in default paseoHome -> creates wanda-karen owned by paseoHome.
  assert.equal(
    await runCli(["-p", "karen", "paseo", "sync", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      wandaBinary: "/usr/local/bin/wanda",
      stdout: () => {}, stderr: () => {},
    }),
    0,
  );

  // Another --paseo-home has a manual Pi provider with the same ID "wanda-karen".
  const altPaseo = join(home, ".paseo-alt");
  mkdirSync(altPaseo, { recursive: true });
  writeFileSync(
    join(altPaseo, "config.json"),
    JSON.stringify({ version: 1, agents: { providers: { "wanda-karen": { extends: "pi", label: "Manual Alt" } } } }, null, 2) + "\n",
    "utf8",
  );
  assert.equal(
    await runCli(["-p", "karen", "paseo", "unlink", "--paseo-home", altPaseo, "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      stdout: () => {}, stderr: () => {},
    }),
    0,
  );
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

  const retryOut: string[] = [];
  assert.equal(
    await runCli(["-p", "karen", "paseo", "unlink", "--json"], {
      home, appRoot, cwd: home, env: { WANDA_HOME: wandaHome, PASEO_HOME: paseoHome },
      stdout: (line) => retryOut.push(line), stderr: () => {},
    }),
    0,
  );
  const retryRes = JSON.parse(retryOut.join("\n")) as { changes: Array<{ providerId: string; action: string; reason?: string }> };
  assert.ok(retryRes.changes.some((c) => c.providerId === "wanda-karen" && c.action === "unmap" && c.reason === "orphan_mapping_cleaned"));
  const cleanedMap = JSON.parse(readFileSync(join(wandaHome, "paseo-providers.json"), "utf8")) as {
    providers: Record<string, unknown>;
    managedProviders?: Record<string, unknown>;
  };
  assert.equal("wanda-karen" in cleanedMap.providers, false);
  assert.equal(cleanedMap.managedProviders, undefined);
});
