import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { runCli, type CliContext } from "../src/cli.js";
import { resolveProfileLayout } from "../src/profiles.js";
import { temp } from "./helpers.js";

for (const dryRun of [false, true]) test("doctor --all selects each profile backend" + (dryRun ? " (dry-run)" : ""), async t => {
  const root = temp(t), home = resolve(root, "home"), wandaHome = resolve(home, ".wanda"), app = resolve(wandaHome, "app");
  mkdirSync(resolve(app, "dist"), { recursive: true }); writeFileSync(resolve(app, "dist/index.js"), "//offline");
  const node = resolve(home, "bin/node"); mkdirSync(dirname(node)); writeFileSync(node, "offline");
  for (const [name, backend, binary] of [["default", "agy", "mock-agy"], ["writing", "pi", "mock-pi"], ["coding", "codex", "mock-codex"], ["chat", "claude", "mock-claude"]]) {
    const p = resolveProfileLayout(wandaHome, name!, "linux", home);
    mkdirSync(p.workspace, { recursive: true }); mkdirSync(dirname(p.stateFile), { recursive: true });
    writeFileSync(p.envFile, `TELEGRAM_BOT_TOKEN=${name}-fixture\nTELEGRAM_ALLOWED_USER_IDS=876543219\nDEFAULT_CWD=${p.workspace}\nSTATE_FILE=${p.stateFile}\nAGENT_BACKEND=${backend}\nAGY_BINARY=${binary}\nPI_BINARY=${binary}\nCODEX_BINARY=${binary}\nCLAUDE_BINARY=${binary}\nAUTO_SEED_SKILL_MANAGER=false\n`, { mode: 0o600 });
  }
  const output: string[] = [], calls: string[] = [];
  let piVersion = "1.8.0";
  const ctx: CliContext = { appRoot: app, home, cwd: root, env: {}, isTTY: false, stdout: text => output.push(text), stderr: text => output.push(text),
    serviceDependencies: { platform: "linux", execPath: node, uid: 501, commandPaths: [dirname(node)], run: (binary, args) => {
      calls.push(binary);
      if (binary === node) return { code: 0, stdout: "v24.18.0" };
      if (binary === "mock-agy") { assert.deepEqual(args, ["--version"]); return { code: 0, stdout: "agy 1.5.15" }; }
      if (binary === "mock-claude") { assert.deepEqual(args, ["--version"]); return { code: 0, stdout: "2.1.346 (Claude Code)" }; }
      if (binary === "mock-codex") { assert.deepEqual(args, ["--version"]); return { code: 0, stdout: "codex-cli 0.177.3" }; }
      if (binary === "mock-pi") { assert.deepEqual(args, ["--version"]); return { code: 0, stdout: "pi " + piVersion }; }
      if (binary === "systemctl") return { code: 0, stdout: "Active: active (running)" };
      assert.fail("unexpected executable, no real process permitted");
    } },
  };
  assert.equal(await runCli(["doctor", "--all", ...(dryRun ? ["--dry-run"] : [])], ctx), 0, output.join("\n"));
  const text = output.join("\n");
  assert.match(text, /Gemini API fallback: not applicable on pi backend/);
  assert.match(text, /Gemini API fallback: not applicable on codex backend/);
  if (dryRun) {
    assert.ok(!calls.includes("mock-claude")); assert.match(text, /Check: claude --version \(>= 2\.1\.346/);
    assert.ok(!calls.includes("mock-codex")); assert.match(text, /Check: codex --version \(>= 0\.177\.3/);
    assert.ok(!calls.includes("mock-agy") && !calls.includes("mock-pi"));
    assert.match(text, /Check: pi --version \(>= 1.8.0/); assert.match(text, /Check: agy --version/);
  } else {
    assert.ok(calls.includes("mock-agy") && calls.includes("mock-pi") && calls.includes("mock-codex"));
    assert.ok(calls.includes("mock-claude")); assert.match(text, /claude executable\/version 2\.1\.346/);
    assert.match(text, /codex executable\/version 0\.177\.3 \(>= 0\.177\.3\)/);
    assert.match(text, /pi executable\/version 1\.8\.0 \(>= 1\.8\.0\)/); assert.match(text, /agy executable\/version 1\.5\.15 \(>= 1\.5\.15\)/);
    calls.length = 0; output.length = 0; piVersion = "1.7.99 secret=PRIVATE";
    assert.equal(await runCli(["-p", "writing", "doctor"], ctx), 1);
    assert.ok(calls.includes("mock-pi") && !calls.includes("mock-agy"));
    assert.match(output.join("\n"), /pi unavailable or version < 1\.8\.0 \(found 1\.7\.99\)/); assert.doesNotMatch(output.join("\n"), /PRIVATE/);
    const piLayout = resolveProfileLayout(wandaHome, "writing", "linux", home);
    writeFileSync(piLayout.envFile, `TELEGRAM_BOT_TOKEN=writing-fixture\nTELEGRAM_ALLOWED_USER_IDS=876543219\nDEFAULT_CWD=${piLayout.workspace}\nSTATE_FILE=${piLayout.stateFile}\nAGENT_BACKEND=pi\nPI_BINARY=mock-pi\nGEMINI_FALLBACK_API_KEY=ignored-test-key\nAUTO_SEED_SKILL_MANAGER=false\n`, { mode: 0o600 });
    piVersion = "1.8.0"; output.length = 0;
    assert.equal(await runCli(["-p", "writing", "doctor"], ctx), 0, output.join("\n"));
    assert.match(output.join("\n"), /Gemini API fallback: ignored on pi backend/);
    assert.doesNotMatch(output.join("\n"), /Gemini API fallback: configured/);
  }
});

test("doctor respects custom PI_BINARY even when config validation fails", async t => {
  const root = temp(t), home = resolve(root, "home"), wandaHome = resolve(home, ".wanda"), app = resolve(wandaHome, "app");
  mkdirSync(resolve(app, "dist"), { recursive: true }); writeFileSync(resolve(app, "dist/index.js"), "//offline");
  const node = resolve(home, "bin/node"); mkdirSync(dirname(node)); writeFileSync(node, "offline");
  const p = resolveProfileLayout(wandaHome, "writing", "linux", home);
  mkdirSync(p.workspace, { recursive: true }); mkdirSync(dirname(p.stateFile), { recursive: true });
  writeFileSync(p.envFile, `AGENT_BACKEND=pi\nPI_BINARY=mock-custom-pi\n`, { mode: 0o600 });
  const output: string[] = [], calls: string[] = [];
  const ctx: CliContext = { appRoot: app, home, cwd: root, env: {}, isTTY: false, stdout: text => output.push(text), stderr: text => output.push(text),
    serviceDependencies: { platform: "linux", execPath: node, uid: 501, commandPaths: [dirname(node)], run: (binary, args) => {
      calls.push(binary);
      if (binary === node) return { code: 0, stdout: "v24.18.0" };
      if (binary === "mock-custom-pi") { assert.deepEqual(args, ["--version"]); return { code: 0, stdout: "pi 1.8.0" }; }
      if (binary === "systemctl") return { code: 0, stdout: "Active: active (running)" };
      assert.fail(`unexpected executable: ${binary}`);
    } },
  };
  assert.equal(await runCli(["-p", "writing", "doctor"], ctx), 1, output.join("\n"));
  assert.ok(calls.includes("mock-custom-pi") && !calls.includes("pi"));
  const text = output.join("\n");
  assert.match(text, /Gemini API fallback: not applicable on pi backend/);
  assert.match(text, /pi executable\/version 1\.8\.0 \(>= 1\.8\.0\)/);
});
