import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { resolve } from "node:path";
import { resolveEnvFile, runCli } from "../src/cli.js";
import { parseProxyArgs } from "../src/backend/agy/proxy.js";
import { temp } from "./helpers.js";

test("cli help and version report wanda metadata and resolved paths", async t => {
  const root = temp(t), home = resolve(root, "home"), app = resolve(home, ".wanda/app");
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(resolve(app, "package.json"), JSON.stringify({ name: "wanda", version: "0.2.0" }));
  const out: string[] = [];
  const code = await runCli(["--version"], { appRoot: app, home, cwd: root, env: {}, isTTY: false, stdout: s => out.push(s), stderr: s => out.push(s) });
  assert.equal(code, 0);
  assert.match(out.join("\n"), /wanda 0\.2\.0/);
  assert.ok(out.join("\n").includes(resolve(home, ".wanda/.env")));

  out.length = 0;
  assert.equal(await runCli(["help"], { appRoot: app, home, cwd: root, env: {}, isTTY: false, stdout: s => out.push(s), stderr: s => out.push(s) }), 0);
  assert.match(out.join("\n"), /wanda gateway <cmd>/);
});

test("cli init creates isolated workspace/state (0700) and .env (0600), preserves existing .env, and rejects symlinks", async t => {
  const root = temp(t), home = resolve(root, "home"), app = resolve(home, ".wanda/app");
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(resolve(app, "package.json"), JSON.stringify({ name: "wanda", version: "0.2.0" }));
  fs.writeFileSync(resolve(app, ".env.example"), "TELEGRAM_BOT_TOKEN=\nTELEGRAM_ALLOWED_USER_IDS=\nDEFAULT_CWD=~/.wanda/workspace\nSTATE_FILE=~/.wanda/state/state.json\n");

  const out: string[] = [], err: string[] = [];
  const answers = ["123456:fake-token", "42,99"];
  const code = await runCli(["init"], {
    appRoot: app, home, cwd: root, env: {}, isTTY: true,
    stdout: s => out.push(s), stderr: s => err.push(s),
    prompt: async () => answers.shift() ?? "",
  });
  assert.equal(code, 0, err.join("\n"));
  const wandaHome = resolve(home, ".wanda");
  const envFile = resolve(wandaHome, ".env");
  assert.equal(fs.statSync(resolve(wandaHome, "workspace")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(resolve(wandaHome, "state")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
  const saved = fs.readFileSync(envFile, "utf8");
  assert.ok(saved.includes("TELEGRAM_BOT_TOKEN=123456:fake-token"));
  assert.ok(saved.includes("TELEGRAM_ALLOWED_USER_IDS=42,99"));
  assert.ok(!out.join("\n").includes("123456:fake-token"));

  // Re-running init without --force preserves existing .env.
  fs.appendFileSync(envFile, "CUSTOM_KEEP=yes\n");
  assert.equal(await runCli(["init", "--non-interactive"], { appRoot: app, home, cwd: root, env: {}, isTTY: false, stdout: () => {}, stderr: () => {} }), 0);
  assert.ok(fs.readFileSync(envFile, "utf8").includes("CUSTOM_KEEP=yes"));

  // Symlink .env target is refused even with --force.
  const outside = resolve(root, "outside.txt");
  fs.writeFileSync(outside, "untouched");
  const link = resolve(root, "link.env");
  fs.symlinkSync(outside, link);
  err.length = 0;
  assert.equal(await runCli(["init", "--force", "--non-interactive", "--env-file", link], {
    appRoot: app, home, cwd: root, env: {}, isTTY: false, stdout: () => {}, stderr: s => err.push(s),
  }), 1);
  assert.equal(fs.readFileSync(outside, "utf8"), "untouched");
});

test("resolveEnvFile prefers ~/.wanda/.env for installed app and repo .env for source checkouts", t => {
  const root = temp(t), home = resolve(root, "home");
  const installedApp = resolve(home, ".wanda/app");
  const sourceRepo = resolve(root, "repo");
  fs.mkdirSync(installedApp, { recursive: true });
  fs.mkdirSync(sourceRepo, { recursive: true });
  fs.writeFileSync(resolve(installedApp, ".env"), "IGNORED=1\n");
  assert.equal(resolveEnvFile(undefined, installedApp, {}, home, root), resolve(home, ".wanda/.env"));
  fs.writeFileSync(resolve(sourceRepo, ".env"), "LOCAL=1\n");
  assert.equal(resolveEnvFile(undefined, sourceRepo, {}, home, root), resolve(sourceRepo, ".env"));
});

test("gateway/service aliases and logs -n route cleanly in dry-run mode", async t => {
  const root = temp(t), home = resolve(root, "home"), app = resolve(home, ".wanda/app");
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(resolve(app, "package.json"), JSON.stringify({ name: "wanda", version: "0.2.0" }));
  const out: string[] = [];
  const code = await runCli(["gateway", "logs", "-n", "12", "--dry-run"], {
    appRoot: app, home, cwd: root, env: {}, isTTY: false, stdout: s => out.push(s), stderr: s => out.push(s),
  });
  assert.equal(code, 0, out.join("\n"));
  assert.match(out.join("\n"), /12/);
});

test("parseProxyArgs prefers WANDA_ENV_FILE and remains backward compatible with AGY_BOT_ENV_FILE", t => {
  const root = temp(t);
  const wandaEnv = resolve(root, "wanda.env");
  const legacyEnv = resolve(root, "legacy.env");
  fs.writeFileSync(wandaEnv, "ACP_PROXY_SOURCE=wanda-src\n");
  fs.writeFileSync(legacyEnv, "ACP_PROXY_SOURCE=legacy-src\n");
  assert.equal(parseProxyArgs([], { WANDA_ENV_FILE: wandaEnv, AGY_BOT_ENV_FILE: legacyEnv }).mergedEnv.ACP_PROXY_SOURCE, "wanda-src");
  assert.equal(parseProxyArgs([], { AGY_BOT_ENV_FILE: legacyEnv }).mergedEnv.ACP_PROXY_SOURCE, "legacy-src");
});
