import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { backendCli } from "../src/backend/registry.js";
import { runCli } from "../src/cli.js";
import { log } from "../src/logger.js";
import { createDependencies, runService, safeLogs } from "../src/ops/service.js";
import {
  extractSafeSemver, isValidVersionString, MIN_PASEO_VERSION, parseSemverAtLeast,
  parseVersionsManifest, readWandaVersion, readWandaVersionInfo,
} from "../src/version.js";
import { temp } from "./helpers.js";
import { mockTelegram } from "./telegram-helpers.js";

test("repository versions.json is valid and matches package.json and runtime requirements", () => {
  const manifest = parseVersionsManifest(fs.readFileSync(resolve("versions.json"), "utf8"));
  assert.ok(manifest, "versions.json should parse as a valid manifest");
  const pkg = JSON.parse(fs.readFileSync(resolve("package.json"), "utf8")) as { version: string; engines?: { node?: string } };
  assert.equal(manifest.current, pkg.version);
  assert.ok(manifest.versions.includes(manifest.current));
  assert.equal(readWandaVersion(), manifest.current);

  const paseoPlugin = JSON.parse(fs.readFileSync(resolve("plugins/paseo-wanda-brain/paseo-plugin.json"), "utf8")) as {
    requirements?: { paseo?: string };
  };
  assert.ok(manifest.requirements, "versions.json should include requirements");
  assert.equal(manifest.requirements.node, pkg.engines?.node);
  assert.equal(manifest.requirements.backends.agy, `>=${backendCli.agy.minimum}`);
  assert.equal(manifest.requirements.backends.claude, `>=${backendCli.claude.minimum}`);
  assert.equal(manifest.requirements.backends.codex, `>=${backendCli.codex.minimum}`);
  assert.equal(manifest.requirements.backends.pi, `>=${backendCli.pi.minimum}`);
  assert.equal(manifest.requirements.paseo, paseoPlugin.requirements?.paseo);
  assert.equal(manifest.requirements.paseo, `>=${MIN_PASEO_VERSION}`);
});

test("isValidVersionString accepts strict semver and rejects arbitrary/secret-shaped strings", () => {
  for (const good of ["1.3.0", "0.21.1", "2.0.0-rc.1", "1.4.0-beta.2", "1.0.0-alpha.0"]) {
    assert.equal(isValidVersionString(good), true, good);
  }
  for (const bad of ["PRIVATE_TOKEN", "DO_NOT_DISCLOSE", "abcdef1234567890", "1.8.5-PRIVATE_MARKER", "v1.3.0", "1.3", ""]) {
    assert.equal(isValidVersionString(bad), false, bad);
  }
});

test("parseSemverAtLeast and extractSafeSemver handle v-prefix, prereleases, and strip arbitrary suffixes", () => {
  assert.equal(parseSemverAtLeast("0.21.1\n", "0.20.2"), "0.21.1");
  assert.equal(parseSemverAtLeast("v0.21.1\n", "0.20.2"), "0.21.1");
  assert.equal(parseSemverAtLeast("paseo v0.20.2", "0.20.2"), "0.20.2");
  assert.equal(parseSemverAtLeast("paseo 0.21.1-SECRET_MARKER", "0.20.2"), "0.21.1");
  assert.equal(parseSemverAtLeast("0.20.2-rc.1", "0.20.2"), undefined);
  assert.equal(parseSemverAtLeast("0.20.1", "0.20.2"), undefined);
  assert.equal(parseSemverAtLeast("not a version", "0.20.2"), undefined);
  assert.equal(extractSafeSemver("pi 1.8.5-PRIVATE_MARKER"), "1.8.5");
  assert.equal(extractSafeSemver("v0.19.0"), "0.19.0");
});

test("readWandaVersionInfo prefers versions.json, falls back to package.json, and flags invalid manifests", t => {
  const dir = temp(t);
  fs.writeFileSync(resolve(dir, "package.json"), JSON.stringify({ name: "wanda", version: "1.0.0" }));
  assert.deepEqual(readWandaVersionInfo(dir), { version: "1.0.0", source: "package.json" });

  fs.writeFileSync(resolve(dir, "versions.json"), JSON.stringify({ current: "1.4.0", versions: ["1.3.0", "1.4.0"] }));
  assert.deepEqual(readWandaVersionInfo(dir), { version: "1.4.0", source: "versions.json" });

  fs.writeFileSync(resolve(dir, "versions.json"), JSON.stringify({ current: "1.5.0", versions: ["1.4.0"] }));
  assert.deepEqual(readWandaVersionInfo(dir), { version: "1.0.0", source: "package.json", manifestInvalid: true });

  fs.writeFileSync(resolve(dir, "versions.json"), JSON.stringify({ current: "PRIVATE_TOKEN", versions: ["PRIVATE_TOKEN"] }));
  assert.deepEqual(readWandaVersionInfo(dir), { version: "1.0.0", source: "package.json", manifestInvalid: true });
});

test("cli version and doctor read Wanda version from versions.json", async t => {
  const root = temp(t), home = resolve(root, "home"), app = resolve(home, ".wanda/app"), bin = resolve(root, "bin");
  fs.mkdirSync(app, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(resolve(app, "package.json"), JSON.stringify({ name: "wanda", version: "1.3.0" }));
  fs.writeFileSync(resolve(app, "versions.json"), JSON.stringify({ current: "1.3.1", versions: ["1.3.0", "1.3.1"] }));

  const out: string[] = [];
  const code = await runCli(["version"], {
    appRoot: app, home, cwd: root, env: {}, isTTY: false,
    stdout: s => out.push(s), stderr: s => out.push(s),
  });
  assert.equal(code, 0);
  assert.match(out.join("\n"), /^wanda 1\.3\.1/m);

  const deps = {
    ...createDependencies(),
    repoRoot: app,
    home,
    cwd: root,
    env: {},
    commandPaths: [bin],
    run: () => ({ code: 1, stdout: "", stderr: "" }),
  };
  const doctor = await runService(["doctor"], deps);
  assert.match(doctor.output, /\[OK\] Wanda version: 1\.3\.1/);
  assert.doesNotMatch(doctor.output, /versions\.json is invalid/);

  fs.writeFileSync(resolve(app, "versions.json"), "{broken");
  const doctorBroken = await runService(["doctor"], deps);
  assert.match(doctorBroken.output, /\[OK\] Wanda version: 1\.3\.0/);
  assert.match(doctorBroken.output, /\[WARN\] versions\.json is invalid/);
});

test("doctor checks only selected backend without leaking suffixes, and checks paseo only when installed", async t => {
  const root = temp(t), home = resolve(root, "home"), app = resolve(home, ".wanda/app"), bin = resolve(root, "bin");
  fs.mkdirSync(resolve(app, "dist"), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(resolve(app, "dist/index.js"), "// ok\n");
  fs.writeFileSync(resolve(app, "versions.json"), JSON.stringify({ current: "1.3.0", versions: ["1.3.0"] }));
  const envFile = resolve(home, ".wanda/.env");
  fs.mkdirSync(resolve(home, ".wanda"), { recursive: true });
  fs.writeFileSync(envFile, [
    "TELEGRAM_BOT_TOKEN=123456:fake-token-for-test",
    "TELEGRAM_ALLOWED_USER_IDS=876543219",
    "AGENT_BACKEND=pi",
    "DEFAULT_CWD=~/.wanda/workspace",
    "STATE_FILE=~/.wanda/state/state.json",
  ].join("\n") + "\n", { mode: 0o600 });

  const probed: string[] = [];
  let piOut = "pi 1.8.5-PRIVATE_MARKER\n";
  let paseoOut = "v0.21.1-SECRET_SUFFIX\n";
  const makeDeps = () => ({
    ...createDependencies(),
    repoRoot: app,
    home,
    cwd: root,
    env: { PATH: bin },
    commandPaths: [bin],
    execPath: process.execPath,
    checkTelegramReachable: async () => "reachable" as const,
    run: (binary: string, args: string[]) => {
      if (binary === process.execPath && args[0] === "--version") return { code: 0, stdout: "v24.1.0\n", stderr: "" };
      probed.push(binary);
      if (binary === "pi") return { code: 0, stdout: piOut, stderr: "" };
      if (binary.endsWith("/paseo")) return { code: 0, stdout: paseoOut, stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    },
  });

  // Without paseo installed: only pi is probed, arbitrary suffix is stripped, paseo is silently skipped.
  const withoutPaseo = await runService(["doctor", "--env-file", envFile], makeDeps());
  assert.equal(withoutPaseo.exitCode, 0, withoutPaseo.output);
  assert.match(withoutPaseo.output, /\[OK\] Node\.js v24\.1\.0 \(>= 24\)/);
  assert.match(withoutPaseo.output, /\[OK\] pi executable\/version 1\.8\.5 \(>= 1\.8\.0\)/);
  assert.doesNotMatch(withoutPaseo.output, /PRIVATE_MARKER/);
  assert.doesNotMatch(withoutPaseo.output, /paseo/i);
  assert.ok(!probed.includes("agy") && !probed.includes("codex"));

  // With paseo installed and supported (v-prefix and suffix sanitized).
  const paseoBin = resolve(bin, "paseo");
  fs.writeFileSync(paseoBin, "#!/bin/sh\n", { mode: 0o755 });
  const withGoodPaseo = await runService(["doctor", "--env-file", envFile], makeDeps());
  assert.equal(withGoodPaseo.exitCode, 0, withGoodPaseo.output);
  assert.match(withGoodPaseo.output, /\[OK\] paseo executable\/version 0\.21\.1 \(>= 0\.20\.2, optional\)/);
  assert.doesNotMatch(withGoodPaseo.output, /SECRET_SUFFIX/);

  // With paseo installed but outdated: shows safe detected version and WARN only (exitCode stays 0).
  paseoOut = "paseo 0.19.0-SECRET_OLD\n";
  const withOldPaseo = await runService(["doctor", "--env-file", envFile], makeDeps());
  assert.equal(withOldPaseo.exitCode, 0, withOldPaseo.output);
  assert.match(withOldPaseo.output, /\[WARN\] paseo version 0\.19\.0 < 0\.20\.2 \(optional/);
  assert.doesNotMatch(withOldPaseo.output, /SECRET_OLD/);

  // With pi outdated: shows detected numeric version and never leaks suffix.
  piOut = "pi 1.7.9-SECRET_PI\n";
  const withOldPi = await runService(["doctor", "--env-file", envFile], makeDeps());
  assert.equal(withOldPi.exitCode, 1, withOldPi.output);
  assert.match(withOldPi.output, /\[FAIL\] pi unavailable or version < 1\.8\.0 \(found 1\.7\.9\)/);
  assert.doesNotMatch(withOldPi.output, /SECRET_PI/);
});

for (const locale of ["en", "zh"] as const) test(`telegram /status includes Wanda version (${locale})`, async t => {
  const expected = readWandaVersion();
  const h = mockTelegram(t, {}, "phase2", { locale });
  await h.message("/status");
  const status = String(h.calls.findLast(c => c.method === "sendMessage")!.payload.text);
  assert.match(status, new RegExp(`^Wanda${locale === "en" ? ": " : "："}${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`));
});

test("logger and safeLogs allow strict semver version only on started event", () => {
  const good = safeLogs(JSON.stringify({ time: "2026-12-12T12:00:00.000Z", event: "started", pid: 42, version: "1.3.0" }), 10);
  assert.deepEqual(JSON.parse(good), { event: "started", time: "2026-12-12T12:00:00.000Z", pid: 42, version: "1.3.0" });

  // Non-started events must never carry version.
  const otherEvent = safeLogs(JSON.stringify({ time: "2026-12-12T12:00:00.000Z", event: "stopped", version: "1.3.0" }), 10);
  assert.deepEqual(JSON.parse(otherEvent), { event: "stopped", time: "2026-12-12T12:00:00.000Z" });

  // Non-semver / secret-shaped strings must be stripped even on started.
  for (const badVersion of ["PRIVATE_TOKEN", "DO_NOT_DISCLOSE", "abcdef1234567890", "1.3.0 bad\nvalue"]) {
    const filtered = safeLogs(JSON.stringify({ time: "2026-12-12T12:00:00.000Z", event: "started", version: badVersion }), 10);
    assert.deepEqual(JSON.parse(filtered), { event: "started", time: "2026-12-12T12:00:00.000Z" });
  }

  // Verify logger itself enforces the same closed rule.
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (line?: unknown) => { lines.push(String(line)); };
  try {
    log("started", { pid: 1, version: "1.3.0" });
    log("started", { pid: 1, version: "PRIVATE_TOKEN" });
    log("stopped", { version: "1.3.0" });
  } finally {
    console.log = origLog;
  }
  assert.equal(JSON.parse(lines[0]!).version, "1.3.0");
  assert.equal(JSON.parse(lines[1]!).version, undefined);
  assert.equal(JSON.parse(lines[2]!).version, undefined);
});

test("package-release validates tag strictly and stages versions.json directly", t => {
  const stageDir = resolve(temp(t), "stage");
  const mismatch = spawnSync(process.execPath, [resolve("scripts/package-release.mjs"), "--stage", stageDir, "--tag", "v9.9.9"], {
    encoding: "utf8",
  });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /Version mismatch/);

  const emptyTag = spawnSync(process.execPath, [resolve("scripts/package-release.mjs"), "--stage", stageDir, "--tag", ""], {
    encoding: "utf8",
  });
  assert.notEqual(emptyTag.status, 0);
  assert.match(emptyTag.stderr, /Missing value for --tag/);

  if (fs.existsSync(resolve("dist/index.js"))) {
    const ok = spawnSync(process.execPath, [resolve("scripts/package-release.mjs"), "--stage", stageDir], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(fs.existsSync(resolve(stageDir, "versions.json")), true);
    assert.deepEqual(readWandaVersionInfo(stageDir), { version: readWandaVersion(), source: "versions.json" });
  }
});
