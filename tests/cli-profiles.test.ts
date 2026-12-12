import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import { parseEnv } from "node:util";
import { spawnSync } from "node:child_process";
import { loadBrainConfig } from "../src/config.js";
import { resolveRuntimeBotRouting, encodeRuntimeRouting } from "../src/runtime-routing.js";
import { ReviewService } from "../src/bridge/review/review.js";
import { runCli, type CliContext } from "../src/cli.js";
import { parseProxyArgs } from "../src/backend/agy/proxy.js";
import { resolveProfileLayout } from "../src/profiles.js";
import { temp } from "./helpers.js";
import { log, setLogStream } from "../src/logger.js";
import { RestartGuard, restartGuardPath } from "../src/ops/restart-guard.js";
import { appendHistory } from "../src/bridge/memory/history.js";

const token = "123456:PROFILE_TEST_SECRET", ids = "876543219,765432198", apiKey = "PROFILE_TEST_OTHER_API_KEY";
function fixture(t: TestContext, platform = "linux") {
  const root = temp(t), home = resolve(root, "home"), wandaHome = resolve(home, ".wanda"), app = resolve(wandaHome, "app");
  fs.mkdirSync(resolve(app, "dist"), { recursive: true });
  fs.writeFileSync(resolve(app, "dist/index.js"), "//fixture");
  fs.writeFileSync(resolve(app, "package.json"), '{"version":"0.5.0"}');
  fs.writeFileSync(resolve(app, "install.sh"), "# never executed by these tests");
  const node = resolve(home, "persistent/node"), rg = resolve(home, "persistent/rg");
  fs.mkdirSync(dirname(node)); fs.writeFileSync(node, "fixture"); fs.writeFileSync(rg, "fixture rg", { mode: 0o755 });
  const output: string[] = [], calls: string[][] = [], timeline: string[] = [];
  const running = new Set<string>(), failRestart = new Set<string>();
  const ctx: CliContext = {
    appRoot: app, home, cwd: root, env: {}, isTTY: false,
    stdout: text => output.push(text), stderr: text => output.push(text),
    serviceDependencies: { platform, execPath: node, uid: 501, commandPaths: [dirname(node)], rgStandardPaths: [rg], run: (binary, args, env) => {
      calls.push([binary, ...args]);
      for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS", "OTHER_API_KEY"]) assert.equal(env[key], undefined);
      if (binary === node) return { code: 0, stdout: "v24.18.0" };
      if (binary === "agy") return { code: 0, stdout: "agy 1.5.15" };
      if (!["systemctl", "launchctl", "journalctl"].includes(binary)) assert.fail("Unexpected executable; no real subprocesses allowed");
      const status = args.includes("status") || args[0] === "list";
      const id = platform === "darwin" ? args.at(-1)! : args.find(arg => arg.endsWith(".service")) ?? "";
      const restart = args.includes("restart") || args[0] === "kickstart" && args.includes("-k");
      timeline.push(`${status ? "status" : restart ? "restart" : "service"}:${id}`);
      if (status) return { code: running.has(id) ? 0 : 3, stdout: `Active: active (running)\n"PID" = 123;\n${token} ${ids} ${apiKey}` };
      if (restart && failRestart.has(id)) return { code: 1, stdout: `${token} ${apiKey}` };
      return { code: 0, stdout: token };
    } },
  };
  const layout = (name: string) => resolveProfileLayout(wandaHome, name, platform, home);
  const install = (name: string, active = false) => {
    const p = layout(name); fs.mkdirSync(dirname(p.serviceFile), { recursive: true });
    const body = platform === "darwin"
      ? `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>ProgramArguments</key><array><string>${node}</string><string>--env-file=${p.envFile}</string><string>${resolve(app, "dist/index.js")}</string></array></dict></plist>\n`
      : `[Service]\nExecStart="${node}" "--env-file=${p.envFile}" "${resolve(app, "dist/index.js")}"\n`;
    fs.writeFileSync(p.serviceFile, body);
    if (active) running.add(platform === "darwin" ? p.label : p.unit);
  };
  const configure = (name: string, extra = "") => {
    const p = layout(name);
    fs.mkdirSync(p.workspace, { recursive: true }); fs.mkdirSync(dirname(p.stateFile), { recursive: true });
    fs.writeFileSync(p.envFile, `TELEGRAM_BOT_TOKEN=${name}-${token}\nTELEGRAM_ALLOWED_USER_IDS=${ids}\nOTHER_API_KEY=${apiKey}\nDEFAULT_CWD=${p.workspace}\nSTATE_FILE=${p.stateFile}\nAUTO_SEED_SKILL_MANAGER=false\n${extra}`, { mode: 0o600 });
    return p;
  };
  const cli = async (args: string[], override: Partial<CliContext> = {}) => {
    output.length = 0;
    const code = await runCli(args, { ...ctx, ...override });
    const text = output.join("\n");
    for (const value of [token, ids, ...ids.split(","), apiKey]) assert.ok(!text.includes(value), "CLI leaked a fixture credential");
    return { code, text };
  };
  return { root, home, wandaHome, app, node, ctx, calls, timeline, running, failRestart, layout, configure, install, cli };
}

test("create: private permissions, default-home paths, no secret echo and no overwrite", async t => {
  const h = fixture(t), answers = [token, ids];
  let result = await h.cli(["profile", "create", "writing"], { isTTY: true, prompt: async () => answers.shift()! });
  assert.equal(result.code, 0, result.text); assert.match(result.text, /wanda -p writing doctor/); assert.match(result.text, /wanda -p writing install/);
  const p = h.layout("writing");
  for (const directory of [resolve(h.wandaHome, "bots"), p.profileDir, p.workspace, dirname(p.stateFile), resolve(h.wandaHome, "shared"), resolve(h.wandaHome, "shared/skills")]) assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(p.envFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(resolve(p.workspace, "BOT.md")).mode & 0o777, 0o600);
  assert.equal(fs.statSync(resolve(h.wandaHome, "shared/USER.md")).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(resolve(p.workspace, "BOT.md"), "utf8"), /Explicit Anti-Jobs/);
  const content = fs.readFileSync(p.envFile, "utf8"), env = parseEnv(content);
  assert.equal(env.TELEGRAM_BOT_TOKEN, token); assert.equal(env.TELEGRAM_ALLOWED_USER_IDS, ids);
  assert.equal(env.DEFAULT_CWD, "~/.wanda/bots/writing/workspace"); assert.equal(env.STATE_FILE, "~/.wanda/bots/writing/state/state.json");
  result = await h.cli(["profile", "create", "writing", "-y"]); assert.equal(result.code, 1); assert.match(result.text, /already exists/);
  assert.equal(fs.readFileSync(p.envFile, "utf8"), content);
});
test("create custom WANDA_HOME uses absolute safely quoted paths and -y/--non-interactive skip prompts", async t => {
  const h = fixture(t), custom = resolve(h.home, "custom # home $&");
  for (const [name, flag] of [["alpha", "-y"], ["beta", "--non-interactive"]]) {
    const result = await h.cli(["profile", "create", name!, flag!], { env: { WANDA_HOME: custom }, isTTY: true, prompt: async () => assert.fail("must not prompt") });
    assert.equal(result.code, 0, result.text);
    const p = resolveProfileLayout(custom, name!, "linux", h.home), env = parseEnv(fs.readFileSync(p.envFile, "utf8"));
    assert.equal(env.DEFAULT_CWD, p.workspace); assert.equal(env.STATE_FILE, p.stateFile); assert.equal(env.TELEGRAM_BOT_TOKEN, "");
  }
});
test("create rejects reserved/invalid names and all symlink ancestors or occupied leaves", async t => {
  const h = fixture(t);
  for (const name of ["default", "all", "app", "bin", "state", "workspace", "profiles", "bots", "shared", "A", "../outside", "a/b", "", "a".repeat(33)]) {
    assert.equal((await h.cli(["profile", "create", name, "-y"])).code, 1);
  }
  const outside = resolve(h.home, "outside"); fs.mkdirSync(outside);
  fs.symlinkSync(outside, resolve(h.wandaHome, "bots"));
  assert.equal((await h.cli(["profile", "create", "writing", "-y"])).code, 1); assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(resolve(h.wandaHome, "bots")); fs.mkdirSync(resolve(h.wandaHome, "bots"));
  fs.symlinkSync(outside, h.layout("writing").profileDir);
  assert.equal((await h.cli(["profile", "create", "writing", "-y"])).code, 1);
  assert.equal((await h.cli(["-p", "writing", "version"])).code, 1);
  assert.equal((await h.cli(["profile", "remove", "writing", "-y", "--force"])).code, 1);
  assert.deepEqual(fs.readdirSync(outside), []);
});
test("create detects profiles parent replaced during interactive prompt", async t => {
  const h = fixture(t), outside = resolve(h.home, "outside"); fs.mkdirSync(outside);
  let swapped = false;
  const result = await h.cli(["profile", "create", "writing"], { isTTY: true, prompt: async () => {
    if (!swapped) {
      swapped = true; fs.renameSync(resolve(h.wandaHome, "bots"), resolve(h.wandaHome, "old-bots"));
      fs.symlinkSync(outside, resolve(h.wandaHome, "bots"));
    }
    return "";
  } });
  assert.equal(result.code, 1); assert.deepEqual(fs.readdirSync(outside), []);
});
for (const platform of ["darwin", "linux"]) test(platform + ": list text/json has sorted profiles, env/service states, warnings and no credentials", async t => {
  const h = fixture(t, platform);
  h.configure("writing"); h.configure("default"); const missing = h.configure("wealth"); fs.unlinkSync(missing.envFile);
  h.install("default", true); h.install("writing");
  fs.symlinkSync(h.layout("writing").profileDir, resolve(h.wandaHome, "bots/alias"));
  fs.writeFileSync(resolve(h.layout("writing").workspace, "BOT.md"), "---\nsummary: Long-form writing specialist\n---\n# writing\n");
  let result = await h.cli(["bot", "list", "--json"]);
  assert.equal(result.code, 0); const data = JSON.parse(result.text);
  assert.deepEqual(data.profiles.map((p: { name: string }) => p.name), ["default", "wealth", "writing"]);
  assert.deepEqual(data.profiles.map((p: { status: string }) => p.status), ["running", "not installed", "stopped"]);
  assert.equal(data.profiles[2].summary, "Long-form writing specialist");
  assert.equal(data.profiles[1].envStatus, "missing"); assert.equal(data.warnings.length, 1);
  result = await h.cli(["profile", "list"]); assert.equal(result.code, 0); assert.match(result.text, /\[WARN\].*symlink/);
  assert.match(result.text, /writing\t.*\.env.*stopped\tLong-form writing specialist/);
});
test("list redacts profile names/paths matching a credential while retaining valid JSON", async t => {
  const h = fixture(t); h.configure("writing", "EXTRA_API_KEY=writing\n");
  const result = await h.cli(["profile", "list", "--json"]);
  assert.equal(result.code, 0); assert.ok(!result.text.includes("writing")); assert.equal(JSON.parse(result.text).profiles[0].name, "[redacted]");
});
for (const platform of ["darwin", "linux"]) test(platform + ": remove confirms, gates installed service, force uninstalls and never deletes external knowledge/symlink targets", async t => {
  const h = fixture(t, platform), knowledge = resolve(h.home, "knowledge"); fs.mkdirSync(knowledge); fs.writeFileSync(resolve(knowledge, "keep"), "safe");
  const p = h.configure("writing", `KNOWLEDGE_ROOT=${knowledge}\n`); fs.symlinkSync(knowledge, resolve(p.workspace, "knowledge"));
  assert.equal((await h.cli(["profile", "remove", "default", "-y", "--force"])).code, 1);
  assert.equal((await h.cli(["profile", "remove", "writing"])).code, 1); assert.ok(fs.existsSync(p.profileDir));
  assert.equal((await h.cli(["profile", "remove", "writing"], { isTTY: true, prompt: async () => "no" })).code, 1);
  h.install("writing", true);
  let result = await h.cli(["profile", "remove", "writing", "--yes"]);
  assert.equal(result.code, 1); assert.match(result.text, /uninstall.*--force/);
  assert.equal((await h.cli(["profile", "remove", "writing", "--force"])).code, 1); assert.equal(h.calls.length, 0);
  result = await h.cli(["profile", "remove", "writing", "--force", "--yes"]);
  assert.equal(result.code, 0, result.text); assert.ok(!fs.existsSync(p.profileDir)); assert.ok(!fs.existsSync(p.serviceFile));
  assert.equal(fs.readFileSync(resolve(knowledge, "keep"), "utf8"), "safe");
  assert.ok(h.calls.some(call => call.includes(platform === "darwin" ? "bootout" : "disable")));
});
test("remove detects directory swap during confirmation and aborts on uninstall failure", async t => {
  const h = fixture(t), p = h.configure("writing"), outside = resolve(h.home, "outside"); fs.mkdirSync(outside);
  let result = await h.cli(["profile", "remove", "writing"], { isTTY: true, prompt: async () => {
    fs.renameSync(p.profileDir, p.profileDir + ".old"); fs.symlinkSync(outside, p.profileDir); return "writing";
  } });
  assert.equal(result.code, 1); assert.ok(fs.existsSync(outside));
  fs.unlinkSync(p.profileDir); fs.renameSync(p.profileDir + ".old", p.profileDir); h.install("writing");
  result = await h.cli(["profile", "remove", "writing", "--force", "-y"], {
    serviceDependencies: { ...h.ctx.serviceDependencies, run: () => ({ code: 1, stdout: token }) },
  });
  assert.equal(result.code, 1); assert.ok(fs.existsSync(p.profileDir));
  // Non-installed interactive removal succeeds only with the exact name.
  fs.unlinkSync(p.serviceFile);
  assert.equal((await h.cli(["profile", "remove", "writing"], { isTTY: true, prompt: async () => "writing" })).code, 0);
});
for (const platform of ["darwin", "linux"]) test(platform + ": -p routes service install/status/logs and named descriptions without changing default", async t => {
  const h = fixture(t, platform), p = h.configure("writing"); h.configure("default");
  let result = await h.cli(["-p", "writing", "install", "--dry-run"]);
  assert.equal(result.code, 0, result.text); assert.ok(result.text.includes(p.envFile)); assert.ok(result.text.includes(p.serviceFile));
  assert.ok(result.text.includes(platform === "darwin" ? p.label : "Description=Wanda (writing)"));
  result = await h.cli(["-p", "default", "install", "--dry-run"]);
  assert.equal(result.code, 0, result.text); assert.ok(result.text.includes(h.layout("default").serviceFile));
  assert.ok(!result.text.includes("Wanda (default)"));
  for (const alias of [[], ["gateway"], ["service"]]) {
    result = await h.cli(["--profile", "writing", ...alias, "status", "--dry-run"]);
    assert.equal(result.code, 0, result.text); assert.ok(result.text.includes(platform === "darwin" ? p.label : p.unit));
  }
  result = await h.cli(["-p", "writing", "logs", "-n", "100", "--dry-run"]);
  assert.equal(result.code, 0); assert.ok(result.text.includes(platform === "darwin" ? p.logFile : p.unit)); assert.match(result.text, /100/);
});
test("global selector priority, version, missing profile guidance and fail-closed conflicts", async t => {
  const h = fixture(t); h.configure("writing"); h.configure("wealth");
  const env = { WANDA_PROFILE: "wealth", WANDA_ENV_FILE: resolve(h.home, "wrong.env") };
  let result = await h.cli(["-p", "writing", "version"], { env });
  assert.equal(result.code, 0); assert.match(result.text, /profile: writing/); assert.ok(result.text.includes(h.layout("writing").envFile));
  result = await h.cli(["version"], { env }); assert.equal(result.code, 0); assert.match(result.text, /profile: wealth/);
  assert.equal(env.WANDA_ENV_FILE, resolve(h.home, "wrong.env"));
  result = await h.cli(["-p", "missing", "status"]); assert.equal(result.code, 1); assert.match(result.text, /wanda bot create missing/);
  result = await h.cli(["-b", "writing", "version"], { env }); assert.equal(result.code, 0); assert.match(result.text, /profile: writing/);
  for (const args of [["-p"], ["-p", "../escape", "status"], ["-p", "writing", "--profile", "wealth", "status"],
    ["-p", "writing", "status", "--all"], ["-p", "writing", "run", "--env-file", "other"],
    ["-p", "writing", "acp-proxy", "--env-file=other"], ["-p", "writing", "mcp"]]) assert.equal((await h.cli(args)).code, 1);
  for (const args of [["status", "--all"], ["run", "--env-file", "other"]]) assert.equal((await h.cli(args, { env })).code, 1);
  assert.equal(h.calls.length, 0);
});
test("mcp ignores even invalid WANDA_PROFILE and never loads .env or discovers profiles", async t => {
  const h = fixture(t); h.configure("default");
  const result = await h.cli(["mcp"], { env: { WANDA_PROFILE: "../invalid", DEFAULT_CWD: "/explicit/brain" }, startMcp: async env => {
    assert.equal(env.DEFAULT_CWD, "/explicit/brain"); assert.equal(env.TELEGRAM_BOT_TOKEN, undefined); assert.equal(env.WANDA_ENV_FILE, undefined);
  } });
  assert.equal(result.code, 0, result.text); assert.equal(result.text, "");
});
test("run/acp-proxy route selected dotenv and never forward global -p to agy", async t => {
  const h = fixture(t), p = h.configure("writing");
  let foreground = false, proxy = false;
  let result = await h.cli(["-p", "writing", "run"], { runForeground: async env => {
    foreground = true; assert.equal(env.DEFAULT_CWD, p.workspace); assert.equal(env.STATE_FILE, p.stateFile); assert.equal(env.TELEGRAM_BOT_TOKEN, `writing-${token}`);
  } });
  assert.equal(result.code, 0, result.text); assert.ok(foreground);
  result = await h.cli(["-p", "writing", "acp-proxy", "acp", "--model", "test"], { runProxy: async (args, env) => {
    proxy = true; assert.equal(env.WANDA_ENV_FILE, p.envFile); assert.deepEqual(args, ["acp", "--model", "test"]);
    const parsed = parseProxyArgs(args, env); assert.equal(parsed.mergedEnv.DEFAULT_CWD, p.workspace); assert.deepEqual(parsed.forwardArgs, args);
    return { code: 0, signal: null };
  } });
  assert.equal(result.code, 0); assert.ok(proxy);
  fs.unlinkSync(p.envFile);
  assert.equal((await h.cli(["-p", "writing", "run"], { runForeground: async () => assert.fail("missing profile config must not start default bot") })).code, 1);
});
test("profile init and brain CLI commands use selected workspace/state, not the repository dotenv", async t => {
  const h = fixture(t), p = h.configure("writing");
  fs.writeFileSync(resolve(h.app, ".env"), "DEFAULT_CWD=/wrong\nSTATE_FILE=/wrong/state.json\n");
  fs.writeFileSync(resolve(p.workspace, "MEMORY.md"), "profile-specific memory\n");
  let result = await h.cli(["-p", "writing", "memory", "read", "--json"]);
  assert.equal(result.code, 0, result.text); assert.match(result.text, /profile-specific memory/);
  for (const args of [["history", "sessions", "--json"], ["review", "list", "--json"], ["skills", "audit", "--json"]]) {
    result = await h.cli(["-p", "writing", ...args]); assert.equal(result.code, 0, result.text); assert.doesNotMatch(result.text, /wrong/);
  }
  result = await h.cli(["-p", "writing", "init", "--force", "-y"]); assert.equal(result.code, 0, result.text);
  const env = parseEnv(fs.readFileSync(p.envFile, "utf8")); assert.equal(env.DEFAULT_CWD, p.workspace); assert.equal(env.STATE_FILE, p.stateFile);
  assert.ok(!fs.existsSync(h.layout("default").envFile));
});
for (const alias of [[], ["gateway"], ["service"]]) test(`--all ${alias.join()}: ordered execution, skip uninstalled and continue after failure`, async t => {
  const h = fixture(t); h.configure("writing"); h.configure("default"); h.configure("wealth");
  h.install("default", true); h.install("writing", true); h.failRestart.add("wanda.service");
  const result = await h.cli([...alias, "restart", "--all"]);
  assert.equal(result.code, 1); assert.match(result.text, /\[SKIP\] User service not installed/);
  assert.ok(result.text.indexOf("profile: default") < result.text.indexOf("profile: wealth"));
  assert.ok(result.text.indexOf("profile: wealth") < result.text.indexOf("profile: writing"));
  assert.deepEqual(h.timeline, ["service:wanda.service", "restart:wanda.service", "service:wanda-writing.service", "restart:wanda-writing.service"]);
  assert.match(result.text, /3 profiles, 1 failed, 1 skipped/);
});
test("--all start/stop skip missing services; status failure does not abort; unsupported commands and override ambiguity reject", async t => {
  const h = fixture(t); h.configure("alpha"); h.configure("beta"); h.install("beta", true);
  for (const command of ["start", "stop"]) {
    const result = await h.cli([command, "--all"]); assert.equal(result.code, 0); assert.match(result.text, /1 skipped/);
  }
  const status = await h.cli(["status", "--all"]); assert.equal(status.code, 1); assert.match(status.text, /profile: beta/);
  for (const args of [["install", "--all"], ["uninstall", "--all"], ["logs", "--all"], ["doctor", "--all", "--env-file", "x"],
    ["restart", "--all", "--label", "x"], ["restart", "--all", "--all"], ["start", "--all", "--typo"]]) assert.equal((await h.cli(args)).code, 1);
});
test("empty --all friendly output; doctor fails; cross-profile checks include conflicts and anomalous entry warnings", async t => {
  const h = fixture(t);
  assert.equal((await h.cli(["doctor", "--all"])).code, 1);
  for (const command of ["status", "start", "stop", "restart"]) assert.equal((await h.cli([command, "--all"])).code, 0);
  const a = h.configure("alpha", `TELEGRAM_BOT_TOKEN=${token}\nKNOWLEDGE_ROOT=\n`);
  h.configure("beta", `TELEGRAM_BOT_TOKEN=${token}\nDEFAULT_CWD=${a.workspace}\nSTATE_FILE=${a.stateFile}\n`);
  fs.symlinkSync(a.profileDir, resolve(h.wandaHome, "bots/link"));
  const result = await h.cli(["doctor", "--all", "--dry-run"]);
  assert.equal(result.code, 1); assert.match(result.text, /=== cross-profile checks ===/);
  for (const text of ["Duplicate TELEGRAM_BOT_TOKEN", "Overlapping STATE_FILE", "Overlapping DEFAULT_CWD", "symlink"]) assert.ok(result.text.includes(text));
});
test("doctor --all allows shared knowledge root and redacts secrets belonging to later profiles from earlier output", async t => {
  const h = fixture(t), knowledge = resolve(h.home, "knowledge"); fs.mkdirSync(knowledge);
  h.configure("alpha", `KNOWLEDGE_ROOT=${knowledge}\n`); h.configure("beta", `KNOWLEDGE_ROOT=${knowledge}\nEXTRA_API_KEY=alpha\n`);
  const result = await h.cli(["doctor", "--all", "--dry-run"]);
  assert.equal(result.code, 0, result.text); assert.match(result.text, /No cross-profile conflicts/); assert.ok(!result.text.includes("alpha"));
});
for (const noRestart of [false, true]) test("update snapshots running profiles before installer; preserves stopped/uninstalled: noRestart=" + noRestart, async t => {
  const h = fixture(t);
  for (const name of ["default", "alpha", "beta", "gamma", "zeta"]) h.configure(name);
  h.install("default", true); h.install("alpha"); h.install("beta", true); h.install("zeta", true);
  h.failRestart.add("wanda.service");
  const result = await h.cli(["update", "--version", "v-test", ...(noRestart ? ["--no-restart"] : [])], { executeInstaller: (installer, args, env) => {
    assert.equal(installer, resolve(h.app, "install.sh")); assert.deepEqual(args, ["--update", "--version", "v-test"]); assert.equal(env.WANDA_HOME, h.wandaHome);
    h.timeline.push("installer"); h.running.clear(); h.running.add("wanda-alpha.service"); return 0;
  } });
  assert.equal(result.code, noRestart ? 0 : 1, result.text);
  assert.deepEqual(h.timeline, ["status:wanda.service", "status:wanda-alpha.service", "status:wanda-beta.service", "status:wanda-zeta.service", "installer",
    ...(noRestart ? [] : ["service:wanda.service", "restart:wanda.service", "service:wanda-beta.service", "restart:wanda-beta.service", "service:wanda-zeta.service", "restart:wanda-zeta.service"])]);
  if (!noRestart) assert.match(result.text, /Rolling restart failed: default/);
});
test("-p default init initializes a previously absent custom home", async t => {
  const h = fixture(t), wandaHome = resolve(h.home, "new-wanda-home");
  const result = await h.cli(["-p", "default", "init", "-y"], { env: { WANDA_HOME: wandaHome } });
  assert.equal(result.code, 0, result.text);
  const envFile = resolve(wandaHome, ".env"), env = parseEnv(fs.readFileSync(envFile, "utf8"));
  assert.equal(env.DEFAULT_CWD, resolve(wandaHome, "workspace")); assert.equal(env.STATE_FILE, resolve(wandaHome, "state/state.json"));
  assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
});
test("unselected source checkout keeps repository dotenv priority even when named profiles exist", async t => {
  const h = fixture(t); h.configure("writing"); h.configure("default");
  const appRoot = resolve(h.root, "checkout"); fs.mkdirSync(appRoot); fs.writeFileSync(resolve(appRoot, ".env"), "SOURCE_CHECKOUT=yes\n");
  let result = await h.cli(["version"], { appRoot });
  assert.equal(result.code, 0); assert.ok(result.text.includes(resolve(appRoot, ".env"))); assert.doesNotMatch(result.text, /profile:/);
  result = await h.cli(["-p", "default", "version"], { appRoot });
  assert.equal(result.code, 0); assert.ok(result.text.includes(h.layout("default").envFile)); assert.match(result.text, /profile: default/);
});
test("selected proxy rechecks dotenv at read time and refuses a raced symlink", async t => {
  const h = fixture(t), p = h.configure("writing"), other = h.configure("other");
  const result = await h.cli(["-p", "writing", "acp-proxy", "acp"], { runProxy: async (args, env) => {
    fs.unlinkSync(p.envFile); fs.symlinkSync(other.envFile, p.envFile);
    assert.throws(() => parseProxyArgs(args, env), /Unsafe/);
    return { code: 1, signal: null };
  } });
  assert.equal(result.code, 1);
});
test("all orchestration reports an unsafe dotenv without reading its referent or aborting later profiles", async t => {
  const h = fixture(t), a = h.configure("alpha"), b = h.configure("beta"); h.install("alpha"); h.install("beta", true);
  fs.unlinkSync(a.envFile); fs.symlinkSync(b.envFile, a.envFile);
  const result = await h.cli(["status", "--all"]);
  assert.equal(result.code, 1); assert.match(result.text, /Unsafe or unreadable profile/); assert.match(result.text, /profile: beta/);
  assert.deepEqual(h.timeline, ["status:wanda-beta.service"]);
});
test("macOS update probes before installer and only kickstarts previously running labels", async t => {
  const h = fixture(t, "darwin");
  for (const name of ["default", "alpha", "beta"]) h.configure(name);
  h.install("default", true); h.install("alpha"); h.install("beta", true);
  const result = await h.cli(["update"], { executeInstaller: () => { h.timeline.push("installer"); return 0; } });
  assert.equal(result.code, 0, result.text);
  assert.deepEqual(h.timeline, ["status:com.wanda.service", "status:com.wanda.service.alpha", "status:com.wanda.service.beta", "installer",
    "restart:gui/501/com.wanda.service", "restart:gui/501/com.wanda.service.beta"]);
});

test("update rejects symlinked installation roots before invoking installer", async t => {
  const h = fixture(t), alias = resolve(h.home, "alias"); fs.symlinkSync(h.wandaHome, alias);
  const result = await h.cli(["update"], { env: { WANDA_HOME: alias }, executeInstaller: () => assert.fail("unsafe root must never reach installer") });
  assert.equal(result.code, 1); assert.match(result.text, /symlink/); assert.deepEqual(h.calls, []);
});
test("create permits whitespace-separated allowed IDs but rejects dotenv/control injection without echo", async t => {
  const h = fixture(t), answers = [token, "876543219, 765432198"];
  let result = await h.cli(["profile", "create", "writing"], { isTTY: true, prompt: async () => answers.shift()! });
  assert.equal(result.code, 0, result.text);
  assert.equal(parseEnv(fs.readFileSync(h.layout("writing").envFile, "utf8")).TELEGRAM_ALLOWED_USER_IDS, "876543219, 765432198");
  result = await h.cli(["profile", "create", "unsafe"], { isTTY: true, prompt: async () => token + "\nOTHER_API_KEY=injected" });
  assert.equal(result.code, 1); assert.ok(!result.text.includes("injected")); assert.ok(!fs.existsSync(h.layout("unsafe").profileDir));
});

for (const selector of ["short", "equals", "environment"]) test(`profile option boundaries preserve brain CLI and proxy arguments: ${selector}`, async t => {
  const h = fixture(t), p = h.configure("writing");
  const prefix = selector === "short" ? ["-p", "writing"] : selector === "equals" ? ["--profile=writing"] : [];
  const env = selector === "environment" ? { WANDA_PROFILE: "writing" } : {};
  for (const args of [["skills", "proposals", "--all", "--json"], ["review", "list", "--all", "--json"],
    ...["--all", "--env-file", "--env-file=literal"].map(term => ["history", "search", "--json", "--", term])]) {
    const result = await h.cli([...prefix, ...args], { env });
    assert.equal(result.code, 0, result.text); assert.doesNotThrow(() => JSON.parse(result.text));
  }
  for (const args of [["acp", "--all", "--model", "offline"], ["acp", "--", "--all", "--env-file", "/must-not-read", "--env-file=literal"]]) {
    let forwarded: ReturnType<typeof parseProxyArgs> | undefined;
    const result = await h.cli([...prefix, "acp-proxy", ...args], { env, runProxy: async (actual, proxyEnv) => {
      forwarded = parseProxyArgs(actual, proxyEnv);
      return { code: 0, signal: null };
    } });
    assert.equal(result.code, 0, result.text);
    assert.deepEqual(forwarded?.forwardArgs, args);
    assert.equal(forwarded?.mergedEnv.WANDA_ENV_FILE, p.envFile);
    assert.equal(forwarded?.mergedEnv.DEFAULT_CWD, p.workspace);
  }
  // Service --all still conflicts, including both aliases; real env-file options still fail closed.
  for (const alias of [[], ["gateway"], ["service"]]) for (const command of ["doctor", "status", "start", "stop", "restart", "install", "uninstall", "logs"]) {
    const result = await h.cli([...prefix, ...alias, command, "--all"], { env });
    assert.equal(result.code, 1); assert.match(result.text, /Profile selection.*service --all/);
  }
  let proxyCalled = false;
  for (const command of [["skills", "proposals"], ["review", "list"], ["history", "search"], ["acp-proxy", "acp"], ["gateway", "status"]]) {
    for (const flag of [["--env-file", "/must-not-read"], ["--env-file=/must-not-read"]]) {
      const result = await h.cli([...prefix, ...command, ...flag], { env, runProxy: async () => { proxyCalled = true; return { code: 0, signal: null }; } });
      assert.equal(result.code, 1); assert.match(result.text, /Profile selection.*--env-file/);
    }
  }
  assert.equal(proxyCalled, false); assert.deepEqual(h.calls, []);
});

test("update rejects every explicit profile selector before discovery or installation", async t => {
  const h = fixture(t); h.configure("writing"); h.install("writing", true);
  let installerCalled = false;
  for (const name of ["writing", "default", "missing"]) for (const prefix of [["-p", name], ["--profile", name], [`--profile=${name}`]]) {
    const result = await h.cli([...prefix, "update"], { executeInstaller: () => { installerCalled = true; return 0; } });
    assert.equal(result.code, 1); assert.match(result.text, /shared runtime.*all previously running profiles.*cannot accept -p\/--profile/);
  }
  assert.equal(installerCalled, false); assert.deepEqual(h.calls, []);
});
for (const selected of ["writing", "missing", "../invalid"]) test(`ambient WANDA_PROFILE does not scope or block shared update: ${selected}`, async t => {
  const h = fixture(t); h.configure("default"); h.configure("writing"); h.install("default", true); h.install("writing", true);
  let installerEnv: NodeJS.ProcessEnv | undefined;
  const env = { WANDA_PROFILE: selected };
  const result = await h.cli(["update"], { env, executeInstaller: (_installer, _args, actual) => {
    installerEnv = actual; h.timeline.push("installer"); return 0;
  } });
  assert.equal(result.code, 0, result.text);
  assert.ok(installerEnv); assert.equal(installerEnv.WANDA_PROFILE, undefined); assert.equal(installerEnv.WANDA_ENV_FILE, undefined);
  assert.equal(installerEnv.TELEGRAM_BOT_TOKEN, undefined); assert.equal(env.WANDA_PROFILE, selected);
  assert.deepEqual(h.timeline, ["status:wanda.service", "status:wanda-writing.service", "installer", "service:wanda.service", "restart:wanda.service", "service:wanda-writing.service", "restart:wanda-writing.service"]);
});

for (const prefix of [["-p", "missing"], ["--profile", "missing"], ["--profile=missing"]]) for (const command of ["mcp", "acp-proxy"]) {
  test(`protocol logging switches to stderr before selection errors: ${prefix.join(" ")} ${command}`, async t => {
    const h = fixture(t), out: string[] = [], err: string[] = [];
    setLogStream("stdout"); t.after(() => setLogStream("stdout"));
    t.mock.method(console, "log", (...args: unknown[]) => { out.push(args.join(" ")); });
    t.mock.method(process.stderr, "write", (chunk: unknown) => { err.push(String(chunk)); return true; });
    // Emit a logger event in the early error sink, before executeCli can set the protocol stream again.
    const code = await runCli([...prefix, command], { ...h.ctx, stderr: () => log("startup_failed") });
    assert.equal(code, 1); assert.deepEqual(out, []); assert.equal(err.length, 1);
    assert.equal(JSON.parse(err[0]!).event, "startup_failed"); assert.deepEqual(h.calls, []);
  });
}

test("profile list distinguishes dangling dotenv symlinks from missing entries in text and JSON", async t => {
  const h = fixture(t), dangling = h.configure("dangling"), missing = h.configure("missing"); h.configure("readable");
  const referent = resolve(h.home, "absent-secret.env");
  fs.unlinkSync(dangling.envFile); fs.symlinkSync(referent, dangling.envFile); fs.unlinkSync(missing.envFile);
  const json = await h.cli(["profile", "list", "--json"]);
  assert.equal(json.code, 0);
  assert.deepEqual(JSON.parse(json.text).profiles.map((p: { name: string; envStatus: string }) => [p.name, p.envStatus]),
    [["dangling", "unreadable"], ["missing", "missing"], ["readable", "readable"]]);
  const text = await h.cli(["profile", "list"]);
  assert.equal(text.code, 0); assert.match(text.text, /dangling\t.*\.env: unreadable/); assert.match(text.text, /missing\t.*\.env: missing/);
  assert.ok(fs.lstatSync(dangling.envFile).isSymbolicLink()); assert.equal(fs.existsSync(referent), false); assert.deepEqual(h.calls, []);
});

for (const force of [false, true]) test(`profile init quotes custom-home paths and gives scoped next steps: force=${force}`, async t => {
  const h = fixture(t), env = { WANDA_HOME: resolve(h.home, "custom # home $&") };
  const p = resolveProfileLayout(env.WANDA_HOME, "writing", "linux", h.home);
  assert.equal((await h.cli(["profile", "create", "writing", "-y"], { env })).code, 0);
  if (!force) fs.unlinkSync(p.envFile);
  const result = await h.cli(["--profile=writing", "init", "-y", ...(force ? ["--force"] : [])], { env });
  assert.equal(result.code, 0, result.text);
  const parsed = parseEnv(fs.readFileSync(p.envFile, "utf8"));
  assert.equal(parsed.DEFAULT_CWD, p.workspace); assert.equal(parsed.STATE_FILE, p.stateFile);
  assert.equal(fs.statSync(p.envFile).mode & 0o777, 0o600);
  assert.match(result.text, /wanda -p writing doctor/); assert.match(result.text, /wanda -p writing install/);
  assert.doesNotMatch(result.text, /Run: wanda (doctor|install)/);
  // Updating missing credentials must preserve those paths and the scoped guidance too.
  const answers = [token, ids];
  const updated = await h.cli(["-p", "writing", "init"], { env, isTTY: true, prompt: async () => answers.shift()! });
  assert.equal(updated.code, 0, updated.text);
  assert.match(updated.text, /wanda -p writing doctor/); assert.match(updated.text, /wanda -p writing install/);
  const saved = parseEnv(fs.readFileSync(p.envFile, "utf8"));
  assert.equal(saved.DEFAULT_CWD, p.workspace); assert.equal(saved.STATE_FILE, p.stateFile);
  assert.equal(saved.TELEGRAM_BOT_TOKEN, token); assert.equal(saved.TELEGRAM_ALLOWED_USER_IDS, ids);
});
for (const prefix of [[], ["-p", "default"]]) test(`default init keeps unscoped next steps: ${prefix.join(" ") || "implicit"}`, async t => {
  const h = fixture(t), env = { WANDA_HOME: resolve(h.home, "default # home") };
  const result = await h.cli([...prefix, "init", "-y"], { env });
  assert.equal(result.code, 0, result.text); assert.match(result.text, /Run: wanda doctor/); assert.match(result.text, /Run: wanda install/);
  assert.doesNotMatch(result.text, /wanda -p/);
  const parsed = parseEnv(fs.readFileSync(resolve(env.WANDA_HOME, ".env"), "utf8"));
  assert.equal(parsed.DEFAULT_CWD, resolve(env.WANDA_HOME, "workspace")); assert.equal(parsed.STATE_FILE, resolve(env.WANDA_HOME, "state/state.json"));
});

test("--profile=name overrides the environment and rejects empty or duplicate mixed selectors", async t => {
  const h = fixture(t); h.configure("writing"); h.configure("wealth");
  const env = { WANDA_PROFILE: "wealth" };
  const result = await h.cli(["--profile=writing", "version"], { env });
  assert.equal(result.code, 0); assert.match(result.text, /profile: writing/); assert.ok(result.text.includes(h.layout("writing").envFile));
  assert.equal(env.WANDA_PROFILE, "wealth");
  for (const flags of [["--profile="], ["--profile=writing", "--profile=wealth"], ["-p", "writing", "--profile=wealth"],
    ["--profile=writing", "-p", "wealth"], ["--profile", "writing", "--profile=wealth"], ["--profile=writing", "--profile", "wealth"]]) {
    const rejected = await h.cli([...flags, "version"], { env });
    assert.equal(rejected.code, 1); assert.match(rejected.text, flags.length === 1 ? /Missing profile name/ : /Duplicate profile selector/);
  }
  const invalid = await h.cli(["--profile=../invalid", "version"], { env });
  assert.equal(invalid.code, 1); assert.match(invalid.text, /Invalid or reserved profile name/); assert.deepEqual(h.calls, []);
});

test("init and profile create write concise core .env templates instead of copying verbose .env.example", async t => {
  const h = fixture(t);
  fs.writeFileSync(resolve(h.app, ".env.example"), "# verbose\nTELEGRAM_BOT_TOKEN=\nALBUM_DEBOUNCE_MS=800\nSTALL_RECOVERY_ENABLED=false\n");
  assert.equal((await h.cli(["init", "-y"])).code, 0);
  assert.equal((await h.cli(["profile", "create", "writing", "-y"])).code, 0);
  for (const file of [h.layout("default").envFile, h.layout("writing").envFile]) {
    const content = fs.readFileSync(file, "utf8");
    assert.ok(content.includes("TELEGRAM_BOT_TOKEN="));
    assert.ok(content.includes("DEFAULT_CWD="));
    assert.ok(content.includes("STATE_FILE="));
    assert.ok(!content.includes("ALBUM_DEBOUNCE_MS"));
    assert.ok(!content.includes("STALL_RECOVERY_ENABLED"));
  }
});

test("failed update never restarts any profile", async t => {
  const h = fixture(t); h.configure("writing"); h.install("writing", true);
  const result = await h.cli(["update"], { executeInstaller: () => 23 });
  assert.equal(result.code, 23); assert.deepEqual(h.timeline, ["status:wanda-writing.service"]);
});

for (const prefix of [[], ["gateway"], ["service"]]) {
  test(`quiet doctor ${prefix.join(" ")} supports named/default/all profiles and reports cross-profile warnings`, async t => {
    const h = fixture(t); const a = h.configure("default"), b = h.configure("writing");
    h.install("default", true); h.install("writing", true);
    for (const args of [[...prefix, "doctor", "--quiet-if-clean"], ["-p", "writing", ...prefix, "doctor", "--quiet-if-clean"], [...prefix, "doctor", "--all", "--quiet-if-clean"]]) {
      assert.deepEqual(await h.cli(args), { code: 0, text: "[[NO_NOTIFY]]" });
    }
    fs.chmodSync(b.envFile, 0o644);
    let result = await h.cli([...prefix, "doctor", "--all", "--quiet-if-clean"]);
    assert.equal(result.code, 0); assert.match(result.text, /\[WARN\]/); assert.match(result.text, /profile: default/); assert.match(result.text, /cross-profile checks/);
    fs.chmodSync(b.envFile, 0o600);
    fs.mkdirSync(resolve(h.wandaHome, "bots", "INVALID"));
    result = await h.cli([...prefix, "doctor", "--all", "--quiet-if-clean"]);
    assert.equal(result.code, 0); assert.match(result.text, /\[WARN\]/); assert.notEqual(result.text, "[[NO_NOTIFY]]");
    fs.rmdirSync(resolve(h.wandaHome, "bots", "INVALID"));
    fs.appendFileSync(b.envFile, `TELEGRAM_BOT_TOKEN=default-${token}\n`);
    result = await h.cli([...prefix, "doctor", "--all", "--quiet-if-clean"]);
    assert.equal(result.code, 1); assert.match(result.text, /\[FAIL\]/); assert.match(result.text, /cross-profile checks/);
    assert.ok(fs.existsSync(a.envFile));
    for (const command of ["start", "stop", "restart", "status", "install", "uninstall", "logs"]) {
      h.calls.length = 0;
      assert.equal((await h.cli([...prefix, command, "--quiet-if-clean"])).code, 1);
      assert.deepEqual(h.calls, []);
    }
  });
}
for (const [owner, peer, file] of [["default", "writing", "state.json"], ["writing", "default", "nested/state.json"]] as const) {
  test(`quiet doctor --all flags ${owner}'s STATE_FILE inside ${peer}'s DEFAULT_CWD`, async t => {
    const h = fixture(t), a = h.configure(owner), b = h.configure(peer);
    h.install(owner, true); h.install(peer, true);
    const stateFile = resolve(b.workspace, file);
    fs.appendFileSync(a.envFile, `STATE_FILE=${stateFile}\n`);
    const result = await h.cli(["doctor", "--all", "--quiet-if-clean"]);
    assert.equal(result.code, 1, result.text);
    assert.ok(result.text.includes(`[FAIL] STATE_FILE for ${owner} is inside DEFAULT_CWD for ${peer}`), result.text);
    assert.match(result.text, /2 profiles, 0 failed, 0 skipped; cross-profile failures: 1/);
    assert.ok(!fs.existsSync(stateFile));
  });
}
test("quiet doctor --all distinguishes a peer's DEFAULT_CWD from a sibling with the same prefix", async t => {
  const h = fixture(t), a = h.configure("default"), b = h.configure("writing");
  h.install("default", true); h.install("writing", true);
  fs.appendFileSync(a.envFile, `STATE_FILE=${b.workspace}-other/state.json\n`);
  assert.deepEqual(await h.cli(["doctor", "--all", "--quiet-if-clean"]), { code: 0, text: "[[NO_NOTIFY]]" });
});
test("quiet doctor --all reports missing skills and restart circuit failures, never partial sentinels", async t => {
  const h = fixture(t), a = h.configure("default"), knowledge = resolve(h.home, "knowledge"); fs.mkdirSync(knowledge);
  h.configure("writing", `KNOWLEDGE_ROOT=${knowledge}\nKNOWLEDGE_SKILLS=absent\n`);
  h.install("default", true); h.install("writing", true);
  let result = await h.cli(["doctor", "--all", "--quiet-if-clean"]);
  assert.equal(result.code, 0); assert.match(result.text, /missing on disk: absent/); assert.doesNotMatch(result.text, /\[\[NO_NOTIFY\]\]/);
  const guard = new RestartGuard(a.stateFile, { log: () => {} }); guard.failure(); guard.failure(); guard.failure();
  result = await h.cli(["doctor", "--all", "--quiet-if-clean"]);
  assert.equal(result.code, 1); assert.match(result.text, /Restart circuit breaker tripped/); assert.match(result.text, /profile: writing/);
});
test("foreground run explicitly resets the selected profile circuit without calling a service manager", async t => {
  const h = fixture(t), p = h.configure("writing"), guard = new RestartGuard(p.stateFile, { log: () => {} });
  guard.failure(); guard.failure(); guard.failure(); let ran = false;
  const result = await h.cli(["-p", "writing", "run"], { runForeground: async () => {
    ran = true; assert.deepEqual(guard.inspect()?.failures, []); assert.equal(guard.inspect()?.trippedAt, undefined);
  } });
  assert.equal(result.code, 0); assert.equal(ran, true); assert.deepEqual(h.calls, []);
});
test("non-forwarding commands reject quiet-if-clean before the option terminator", async t => {
  const h = fixture(t);
  for (const args of [["help"], ["version"], ["run"], ["history", "search"], ["memory", "read"], ["skills", "history"], ["mcp"], ["init"], ["update"], ["profile", "list"]]) {
    assert.equal((await h.cli([...args, "--quiet-if-clean"])).code, 1);
  }
  assert.deepEqual(h.calls, []);
});
test("quiet doctor --all retains warning severity when redaction removes the WARN marker", async t => {
  const h = fixture(t), p = h.configure("writing", "OTHER_API_KEY=WARN\n"); h.install("writing", true);
  fs.chmodSync(p.envFile, 0o644);
  for (const args of [["doctor", "--all", "--quiet-if-clean"], ["-p", "writing", "doctor", "--quiet-if-clean"]]) {
    const result = await h.cli(args);
    assert.equal(result.code, 0); assert.notEqual(result.text, "[[NO_NOTIFY]]");
    assert.doesNotMatch(result.text, /WARN/); assert.match(result.text, /chmod 600/);
  }
});
test("clean doctor sentinel remains byte-exact even when a secret overlaps the fixed marker", async t => {
  const h = fixture(t); h.configure("writing", "OTHER_API_KEY=NO_NOTIFY\n"); h.install("writing", true);
  for (const args of [["doctor", "--all", "--quiet-if-clean"], ["-p", "writing", "doctor", "--quiet-if-clean"]]) {
    assert.deepEqual(await h.cli(args), { code: 0, text: "[[NO_NOTIFY]]" });
  }
});

for (const platform of ["darwin", "linux"]) test(`${platform}: new unconfigured profiles retain status, all-status and dry-run plans`, async t => {
  const h = fixture(t, platform);
  assert.equal((await h.cli(["profile", "create", "demo", "-y"])).code, 0);
  const p = h.layout("demo"), envBefore = fs.readFileSync(p.envFile, "utf8");
  assert.equal(parseEnv(envBefore).TELEGRAM_BOT_TOKEN, "");
  let result = await h.cli(["-p", "demo", "status"]);
  assert.equal(result.code, 1); assert.match(result.text, /User service configuration not installed/);
  assert.match(result.text, platform === "darwin" ? /PID=123/ : /State=active/);
  assert.doesNotMatch(result.text, /Configuration.*invalid/);
  result = await h.cli(["status", "--all"]);
  assert.equal(result.code, 1); assert.match(result.text, /profile: demo/); assert.match(result.text, /User service configuration not installed/);
  for (const prefix of [[], ["gateway"], ["service"]]) for (const command of ["start", "restart", "status"]) {
    h.calls.length = 0;
    result = await h.cli(["-p", "demo", ...prefix, command, "--dry-run"]);
    assert.equal(result.code, 0, result.text); assert.match(result.text, /Run:/); assert.deepEqual(h.calls, []);
    assert.equal(fs.readFileSync(p.envFile, "utf8"), envBefore);
    assert.deepEqual(fs.readdirSync(dirname(p.stateFile)), []);
  }
  h.install("demo", true);
  assert.equal((await h.cli(["status", "--all"])).code, 0);
  const guard = new RestartGuard(p.stateFile, { log: () => {} });
  for (const command of ["start", "restart"]) {
    guard.failure(); guard.failure(); guard.failure();
    const before = fs.readFileSync(restartGuardPath(p.stateFile), "utf8");
    result = await h.cli(["-p", "demo", command, "--dry-run"]);
    assert.equal(result.code, 0); assert.equal(fs.readFileSync(restartGuardPath(p.stateFile), "utf8"), before);
    assert.equal((await h.cli(["-p", "demo", command])).code, 0);
    assert.deepEqual(guard.inspect()?.failures, []); assert.equal(guard.inspect()?.trippedAt, undefined);
  }
});
test("history search treats quiet-if-clean after -- as literal query text", async t => {
  const h = fixture(t);
  for (const name of ["default", "writing"]) {
    const p = h.configure(name);
    appendHistory({ defaultCwd: p.workspace, stateFile: p.stateFile, allowedRoots: [h.home] },
      { role: "user", chatKey: "offline", sessionId: "literal", kind: "message", origin: "interactive", text: "Find the literal --quiet-if-clean option." });
    const prefix = name === "default" ? [] : ["-p", name];
    const plain = await h.cli([...prefix, "history", "search", "--", "--quiet-if-clean"]);
    assert.equal(plain.code, 0, plain.text); assert.match(plain.text, /Find the literal --quiet-if-clean option/);
    const json = await h.cli([...prefix, "history", "search", "--json", "--", "--quiet-if-clean"]);
    assert.equal(json.code, 0, json.text); assert.equal(JSON.parse(json.text).messages.length, 1);
    const rejected = await h.cli([...prefix, "history", "search", "--quiet-if-clean", "--", "anything"]);
    assert.equal(rejected.code, 1); assert.match(rejected.text, /only supported for doctor or skills audit/);
  }
  assert.deepEqual(h.calls, []);
});
test("ACP proxy forwards quiet-if-clean unchanged before and after --", async t => {
  const h = fixture(t); h.configure("writing");
  for (const prefix of [[], ["-p", "writing"]]) for (const args of [["--quiet-if-clean"], ["acp", "--quiet-if-clean"], ["acp", "--", "--quiet-if-clean"]]) {
    let called = false;
    const result = await h.cli([...prefix, "acp-proxy", ...args], { runProxy: async (forwarded, env) => {
      called = true; assert.deepEqual(forwarded, args);
      assert.deepEqual(parseProxyArgs(forwarded, env).forwardArgs, args);
      return { code: 0, signal: null };
    } });
    assert.equal(result.code, 0, result.text); assert.equal(called, true);
  }
  assert.deepEqual(h.calls, []);
});

test("foreground lock blocks run/reset and forced profile removal, preserving all profile data", async t => {
  const { acquireInstanceLock, inspectInstanceLock } = await import("../src/ops/instance-lock.js");
  const h = fixture(t), p = h.configure("writing"), guard = new RestartGuard(p.stateFile);
  guard.failure(); const before = fs.readFileSync(restartGuardPath(p.stateFile));
  const lock = acquireInstanceLock(p.stateFile); t.after(() => lock.release());
  assert.equal((await h.cli(["-p", "writing", "run"], { runForeground: async () => assert.fail("second runtime") })).code, 1);
  assert.deepEqual(fs.readFileSync(restartGuardPath(p.stateFile)), before);
  assert.equal((await h.cli(["profile", "remove", "writing", "--force", "--yes"])).code, 1);
  assert.equal(fs.existsSync(p.envFile), true); assert.deepEqual(fs.readFileSync(restartGuardPath(p.stateFile)), before);
  lock.verify(); lock.release();
  assert.equal(inspectInstanceLock(p.stateFile), "missing");
  assert.equal((await h.cli(["profile", "remove", "writing", "--force", "--yes"])).code, 0);
  assert.equal(fs.existsSync(p.profileDir), false);
});
test("unknown instance lock blocks forced profile removal without repairing data", async t => {
  const h = fixture(t), p = h.configure("writing"), lock = resolve(dirname(p.stateFile), "wanda.lock");
  fs.writeFileSync(lock, "{broken");
  assert.equal((await h.cli(["profile", "remove", "writing", "--force", "--yes"])).code, 1);
  assert.equal(fs.readFileSync(lock, "utf8"), "{broken"); assert.equal(fs.existsSync(p.envFile), true);
});
for (const scenario of ["running", "unknown", "absent"]) test(`profile removal macOS bootout failure: ${scenario}`, async t => {
  const h = fixture(t, "darwin"), p = h.configure("writing"); h.install("writing");
  h.ctx.serviceDependencies!.run = (_binary, args) => {
    if (args[0] === "bootout") return { code: 1, stdout: "" };
    if (args[0] === "list" && args.length === 2) return scenario === "running" ? { code: 0, stdout: '"PID" = 42;' } : { code: 3, stdout: "" };
    if (args[0] === "list") return scenario === "absent" ? { code: 0, stdout: "PID\tStatus\tLabel\n" } : { code: 1, stdout: "" };
    assert.fail("unexpected call");
  };
  const result = await h.cli(["profile", "remove", "writing", "--force", "--yes"]);
  assert.equal(result.code, scenario === "absent" ? 0 : 1);
  assert.equal(fs.existsSync(p.profileDir), scenario !== "absent");
  assert.equal(fs.existsSync(p.serviceFile), scenario !== "absent");
});
test("foreground instance appearing during service uninstall prevents profile deletion", async t => {
  const { acquireInstanceLock } = await import("../src/ops/instance-lock.js");
  const h = fixture(t), p = h.configure("writing"); h.install("writing");
  let lock: ReturnType<typeof acquireInstanceLock> | undefined;
  t.after(() => lock?.release());
  h.ctx.serviceDependencies!.run = (_binary, args) => {
    if (args.includes("disable")) lock = acquireInstanceLock(p.stateFile);
    return { code: 0, stdout: "" };
  };
  assert.equal((await h.cli(["profile", "remove", "writing", "--force", "--yes"])).code, 1);
  assert.equal(fs.existsSync(p.envFile), true); lock!.verify();
});


for (const form of ["absolute", "tilde", "relative"] as const) test(`profile remove probes custom ${form} STATE_FILE without acquiring it`, async t => {
  const { acquireInstanceLock } = await import("../src/ops/instance-lock.js");
  const h = fixture(t), external = resolve(form === "tilde" ? h.home : h.root, "external/state.json");
  const value = form === "absolute" ? external : form === "tilde" ? "~/external/state.json" : "external/state.json";
  const p = h.configure("writing", "STATE_FILE=" + value + "\n"), original = fs.readFileSync(p.envFile);
  const lock = acquireInstanceLock(external); t.after(() => lock.release());
  assert.equal((await h.cli(["profile", "remove", "writing", "--force", "--yes"])).code, 1);
  assert.deepEqual(fs.readFileSync(p.envFile), original); lock.verify(); lock.release();
  assert.equal((await h.cli(["profile", "remove", "writing", "--force", "--yes"])).code, 0);
  assert.equal(fs.existsSync(dirname(external)), true);
});
test("custom state probe refuses unknown locks and never creates an absent external directory", async t => {
  const h = fixture(t), external = resolve(h.root, "external/state.json"), p = h.configure("writing", "STATE_FILE=" + external + "\n");
  fs.mkdirSync(dirname(external)); const lock = resolve(dirname(external), "wanda.lock"); fs.writeFileSync(lock, "{broken");
  assert.equal((await h.cli(["profile", "remove", "writing", "--force", "--yes"])).code, 1);
  assert.equal(fs.existsSync(p.envFile), true); assert.equal(fs.readFileSync(lock, "utf8"), "{broken");
  fs.rmSync(dirname(external), { recursive: true });
  assert.equal((await h.cli(["profile", "remove", "writing", "--force", "--yes"])).code, 0);
  assert.equal(fs.existsSync(dirname(external)), false);
});


const brainCommands = [
  { args: ["history", "sessions"], error: "History configuration/read failed (details omitted)." },
  { args: ["memory", "read"], error: "Memory configuration/read/write failed (details omitted)." },
  { args: ["review", "list"], error: "Review configuration/read/write failed (details omitted)." },
  { args: ["skills", "proposals"], error: "Skills configuration/read/write failed (details omitted)." },
  { args: ["skills", "audit"], error: "Skills configuration/read/write failed (details omitted)." },
];
for (const command of brainCommands) test(`shared brain config routing remains read-only: ${command.args.join(" ")}`, async t => {
  const h = fixture(t), defaultProfile = h.configure("default"), named = h.configure("writing");
  fs.writeFileSync(resolve(h.app, ".env"), "DEFAULT_CWD=/wrong\nSTATE_FILE=/wrong/state.json\n");
  const env: NodeJS.ProcessEnv = Object.freeze({ UNRELATED_OPTION: "preserved" });
  for (const prefix of [[], ["-p", "default"], ["-p", "writing"]]) {
    const result = await h.cli([...prefix, ...command.args, "--json"], { env });
    assert.equal(result.code, 0, result.text); assert.doesNotThrow(() => JSON.parse(result.text));
  }
  assert.deepEqual(env, { UNRELATED_OPTION: "preserved" });
  for (const profile of [defaultProfile, named]) assert.deepEqual(fs.readdirSync(dirname(profile.stateFile)), []);
  const explicit = resolve(h.root, "selected.env"), wrong = resolve(h.root, "wrong.env");
  fs.writeFileSync(explicit, `DEFAULT_CWD=${named.workspace}\nSTATE_FILE=${named.stateFile}\nAUTO_SEED_SKILL_MANAGER=false\n`);
  fs.writeFileSync(wrong, "DEFAULT_CWD=/wrong\nSTATE_FILE=/wrong/state.json\n");
  const selectedEnv: NodeJS.ProcessEnv = Object.freeze({ WANDA_ENV_FILE: wrong });
  assert.equal((await h.cli([...command.args, "--json"], { env: selectedEnv })).code, 1);
  const selected = await h.cli([...command.args, "--json", "--env-file", explicit], { env: selectedEnv });
  assert.equal(selected.code, 0, selected.text); assert.deepEqual(selectedEnv, { WANDA_ENV_FILE: wrong });
  const missing = await h.cli([...command.args, "--json", "--env-file", resolve(h.root, "missing.env")]);
  assert.equal(missing.code, 1); assert.equal(missing.text, command.error);
  // Existing environment values still win over dotenv entries; neither caller nor file is mutated.
  const overrides: NodeJS.ProcessEnv = Object.freeze({ DEFAULT_CWD: named.workspace, STATE_FILE: named.stateFile,
    ALLOWED_CWD_ROOTS: h.home, AUTO_SEED_SKILL_MANAGER: "false" });
  const before = { ...overrides };
  const overridden = await h.cli([...command.args, "--json", "--env-file", wrong], { env: overrides });
  assert.equal(overridden.code, 0, overridden.text); assert.deepEqual(overrides, before);
  for (const profile of [defaultProfile, named]) assert.deepEqual(fs.readdirSync(dirname(profile.stateFile)), []);
});

test("legacy profiles/ conflict blocks create, refuses foreign service uninstall/overwrite, guides selection and warns on update", async t => {
  const h = fixture(t);
  const legacyDir = resolve(h.wandaHome, "profiles", "writing");
  const legacyEnv = resolve(legacyDir, ".env");
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(legacyEnv, "DEFAULT_CWD=~/.wanda/profiles/writing/workspace\n", { mode: 0o600 });

  // Selecting an unmigrated legacy bot emits targeted migration guidance.
  let res = await h.cli(["-p", "writing", "status"]);
  assert.equal(res.code, 1);
  assert.match(res.text, /Legacy bot found under profiles\/writing/);
  assert.match(res.text, /wanda -p writing install/);

  // Creating a same-named bot under bots/ is refused while legacy profiles/writing exists.
  res = await h.cli(["bot", "create", "writing", "-y"]);
  assert.equal(res.code, 1);
  assert.match(res.text, /Legacy bot exists under profiles\/writing/);
  assert.equal(fs.existsSync(h.layout("writing").profileDir), false);

  // If a bot already exists under bots/writing while a service file still points to legacy profiles/writing/.env,
  // neither install nor remove --force may overwrite or uninstall the legacy service.
  const p = h.configure("writing");
  fs.mkdirSync(dirname(p.serviceFile), { recursive: true });
  fs.writeFileSync(p.serviceFile, `[Service]\nExecStart="/usr/bin/node" "--env-file=${legacyEnv}" "/app/dist/index.js"\n`);
  res = await h.cli(["bot", "remove", "writing", "--force", "--yes"]);
  assert.equal(res.code, 1);
  assert.match(res.text, /does not clearly belong to bots\/writing/);
  assert.equal(fs.existsSync(p.serviceFile), true);

  res = await h.cli(["-p", "writing", "install"]);
  assert.equal(res.code, 1);
  assert.match(res.text, /does not clearly bind this bot's \.env/);

  // Direct uninstall is also guarded at the service layer against removing a foreign/legacy service.
  res = await h.cli(["-b", "writing", "uninstall"]);
  assert.equal(res.code, 1);
  assert.match(res.text, /does not clearly bind this bot's \.env/);
  assert.equal(fs.existsSync(p.serviceFile), true);

  // Comment spoofing (including cross-format plist XML embedded in systemd # comments) cannot forge a match.
  fs.writeFileSync(p.serviceFile, `# <key>ProgramArguments</key><array><string>--env-file=${p.envFile}</string></array>\n[Service]\nExecStart='/usr/bin/node' '--env-file=${legacyEnv}' '/app/dist/index.js'\n`);
  res = await h.cli(["-b", "writing", "uninstall"]);
  assert.equal(res.code, 1);
  assert.equal(fs.existsSync(p.serviceFile), true);

  // Dangling symlink service file cannot bypass direct uninstall ownership guard.
  fs.unlinkSync(p.serviceFile);
  fs.symlinkSync(resolve(h.home, "nonexistent-service-target"), p.serviceFile);
  res = await h.cli(["-b", "writing", "uninstall"]);
  assert.equal(res.code, 1);
  assert.equal(fs.lstatSync(p.serviceFile).isSymbolicLink(), true);
  fs.unlinkSync(p.serviceFile);

  // Unknown/unparseable service files fail closed on uninstall and remove --force.
  fs.writeFileSync(p.serviceFile, "unparseable-custom-service");
  res = await h.cli(["-b", "writing", "uninstall"]);
  assert.equal(res.code, 1);
  res = await h.cli(["bot", "remove", "writing", "--force", "--yes"]);
  assert.equal(res.code, 1);

  // wanda update surfaces legacy profiles/ warning with detected names.
  res = await h.cli(["update", "--no-restart"], { executeInstaller: () => 0 });
  assert.equal(res.code, 0);
  assert.match(res.text, /Legacy profiles\/ directory detected \(writing\)/);
});

test("bot create preflights unsafe shared paths before creating bot dir, allowing clean retry after fix", async t => {
  const h = fixture(t);
  fs.mkdirSync(resolve(h.wandaHome, "shared"), { recursive: true });
  fs.writeFileSync(resolve(h.wandaHome, "shared", "skills"), "not-a-directory");
  let res = await h.cli(["bot", "create", "news", "-y"]);
  assert.equal(res.code, 1);
  assert.match(res.text, /Unsafe shared directory/);
  assert.equal(fs.existsSync(h.layout("news").profileDir), false);

  fs.unlinkSync(resolve(h.wandaHome, "shared", "skills"));
  res = await h.cli(["bot", "create", "news", "-y"]);
  assert.equal(res.code, 0, res.text);
  assert.equal(fs.existsSync(resolve(h.layout("news").workspace, "BOT.md")), true);
});

test("blank WANDA_PROFILE does not shadow WANDA_BOT; bot list reads custom DEFAULT_CWD summary; doctor checks shared base", async t => {
  const h = fixture(t);
  const extWorkspace = resolve(h.home, "ext-writing");
  fs.mkdirSync(extWorkspace, { recursive: true });
  fs.writeFileSync(resolve(extWorkspace, "BOT.md"), "---\nsummary: Custom cwd writer\n---\n# writing\n");
  const p = h.configure("writing", `DEFAULT_CWD=${extWorkspace}\nALLOWED_CWD_ROOTS=${extWorkspace}\n`);

  let res = await h.cli(["version"], { env: { WANDA_PROFILE: "   ", WANDA_BOT: "writing" } });
  assert.equal(res.code, 0, res.text);
  assert.match(res.text, /profile: writing/);

  res = await h.cli(["bot", "list", "--json"]);
  assert.equal(res.code, 0, res.text);
  const parsed = JSON.parse(res.text) as { profiles: Array<{ name: string; summary?: string }> };
  assert.equal(parsed.profiles.find(row => row.name === "writing")?.summary, "Custom cwd writer");

  // Doctor flags shared/skills outside ALLOWED_CWD_ROOTS and oversized/symlinked shared/USER.md.
  fs.mkdirSync(resolve(h.wandaHome, "shared", "skills"), { recursive: true });
  fs.writeFileSync(resolve(h.wandaHome, "shared", "USER.md"), "x".repeat(9000), { mode: 0o600 });
  res = await h.cli(["-p", "writing", "doctor"]);
  assert.match(res.text, /shared\/skills exists but is outside ALLOWED_CWD_ROOTS/);
  assert.match(res.text, /shared\/USER\.md could not be safely loaded/);

  // Adding shared dir to ALLOWED_CWD_ROOTS allows loading USER.md and surfaces the 8 KiB truncation warning.
  fs.writeFileSync(p.envFile, fs.readFileSync(p.envFile, "utf8").replace(`ALLOWED_CWD_ROOTS=${extWorkspace}`, `ALLOWED_CWD_ROOTS=${extWorkspace},${resolve(h.wandaHome, "shared")}`), { mode: 0o600 });
  res = await h.cli(["-p", "writing", "doctor"]);
  assert.match(res.text, /shared\/USER\.md exceeds 8 KiB/);
  assert.doesNotMatch(res.text, /outside ALLOWED_CWD_ROOTS/);
});

test("doctor --all shares a single Telegram API probe across all profiles and preserves --quiet-if-clean aggregation", async t => {
  const h = fixture(t);
  for (const name of ["default", "writing", "research"]) {
    h.configure(name);
    h.install(name, true);
  }

  let probeCount = 0;
  const withProbe = (fn: () => Promise<"reachable" | "http_error" | "unreachable">) => ({
    serviceDependencies: {
      ...h.ctx.serviceDependencies,
      checkTelegramReachable: async () => { probeCount++; return fn(); },
    },
  });

  // Reachable: single probe across 3 profiles, clean sentinel returned.
  probeCount = 0;
  let res = await h.cli(["doctor", "--all", "--quiet-if-clean"], withProbe(async () => "reachable"));
  assert.deepEqual(res, { code: 0, text: "[[NO_NOTIFY]]" });
  assert.equal(probeCount, 1);

  // Unreachable: single probe shared, sentinel suppressed, every profile reports WARN.
  probeCount = 0;
  res = await h.cli(["doctor", "--all", "--quiet-if-clean"], withProbe(async () => "unreachable"));
  assert.equal(res.code, 0);
  assert.notEqual(res.text, "[[NO_NOTIFY]]");
  assert.equal(probeCount, 1);
  assert.equal((res.text.match(/\[WARN\] Telegram API \(api\.telegram\.org\) unreachable/g) ?? []).length, 3);

  // Unexpected HTTP status: single probe shared, distinct HTTP warning surfaced.
  probeCount = 0;
  res = await h.cli(["doctor", "--all", "--quiet-if-clean"], withProbe(async () => "http_error"));
  assert.equal(res.code, 0);
  assert.notEqual(res.text, "[[NO_NOTIFY]]");
  assert.equal(probeCount, 1);
  assert.equal((res.text.match(/\[WARN\] Telegram API \(api\.telegram\.org\) returned an unexpected HTTP status/g) ?? []).length, 3);

  // Probe throws: absorbed once, no secret leaked, shared unreachable WARN across all profiles.
  probeCount = 0;
  res = await h.cli(["doctor", "--all", "--quiet-if-clean"], withProbe(async () => { throw new Error(`boom ${token}`); }));
  assert.equal(res.code, 0);
  assert.notEqual(res.text, "[[NO_NOTIFY]]");
  assert.equal(probeCount, 1);
  assert.equal((res.text.match(/\[WARN\] Telegram API \(api\.telegram\.org\) unreachable/g) ?? []).length, 3);

  // --dry-run: never invokes probe.
  probeCount = 0;
  res = await h.cli(["doctor", "--all", "--dry-run"], withProbe(async () => "unreachable"));
  assert.equal(res.code, 0);
  assert.equal(probeCount, 0);
  assert.equal((res.text.match(/Check: Telegram API \(api\.telegram\.org\) connectivity \(deferred in doctor dry-run\)/g) ?? []).length, 3);
});

function routedFixture(t: TestContext) {
  const h = fixture(t), primary = h.configure("default"), stark = h.configure("stark"), pepper = h.configure("pepper");
  const runtime = (file = stark.envFile) => {
    const env = parseEnv(fs.readFileSync(file, "utf8"));
    const routing = resolveRuntimeBotRouting(loadBrainConfig(env, h.home, { readOnly: true }), {
      home: h.home, baseDir: h.root, env, execArgv: ["--env-file", file],
    });
    assert.notEqual(routing.kind, "unresolved");
    return { WANDA_RUNTIME_ROUTE: encodeRuntimeRouting(routing) };
  };
  return { ...h, primary, stark, pepper, runtime, env: runtime() };
}

test("runtime Stark: all Brain commands use the selected physical workspace and protected store", async t => {
  const h = routedFixture(t);
  for (const p of [h.primary, h.pepper, h.stark]) {
    const marker = "fixture-" + p.name;
    const prefix = p === h.stark ? [] : ["-p", p.name];
    for (const args of [
      ["memory", "write", JSON.stringify({ expectedVersion: "missing", op: "add", text: marker })],
      ["skills", "propose", JSON.stringify({ name: marker, action: "create", rationale: "test",
        content: `---\nname: ${marker}\ndescription: Example\n---\nBody.\n` })],
      ["history", "append", "--stdin"],
    ]) {
      const result = await h.cli([...prefix, ...args, "--json"], { env: h.env, stdinText: JSON.stringify({
        role: "user", text: marker + " --all --env-file", sessionId: marker, expectedDefaultCwd: p.workspace,
      }) });
      assert.equal(result.code, 0, result.text);
    }
    assert.ok(fs.readFileSync(resolve(p.workspace, "MEMORY.md"), "utf8").includes(marker));
    assert.ok(fs.readFileSync(resolve(dirname(p.stateFile), "skill-proposals.json"), "utf8").includes(marker));
    const service = new ReviewService({ defaultCwd: p.workspace, stateFile: p.stateFile, allowedRoots: [h.home], historyArchiveEnabled: true },
      { model: async input => ({ proposals: [{ operation: { op: "add", text: "Review " + marker },
        sourceAnchors: input.events.map(e => e.anchor), rationale: marker, uncertainty: "Check." }] }) });
    assert.equal((await service.run()).kind, "ok");
  }
  const cases: [string, string[], string[], NodeJS.ProcessEnv][] = [
    ["stark", [], [], {}], ["pepper", ["-p", "pepper"], [], {}], ["default", ["-p", "default"], [], {}],
    ["pepper", [], [], { WANDA_PROFILE: "pepper" }], ["pepper", [], [], { WANDA_BOT: "pepper" }],
    ["pepper", [], ["--env-file", h.pepper.envFile], {}], ["pepper", [], [], { WANDA_ENV_FILE: h.pepper.envFile }],
  ];
  for (const [name, prefix, suffix, extra] of cases) {
    const env = Object.freeze({ ...h.env, ...extra });
    for (const args of [["memory", "read"], ["history", "search", "fixture"], ["skills", "proposals", "--all"], ["review", "list", "--all"], ["brain-context"]]) {
      const out = await h.cli([...prefix, ...args, "--json", ...suffix], { env });
      assert.equal(out.code, 0, out.text);
      const data = JSON.parse(out.text);
      if (args[0] === "brain-context") assert.equal(data.defaultCwd, h.layout(name).workspace);
      else assert.ok(out.text.includes("fixture-" + name), args.join(" ") + ": " + out.text);
    }
  }
  for (const literal of ["--all", "--env-file"]) {
    const result = await h.cli(["history", "search", "--json", "--", literal], { env: h.env });
    assert.equal(result.code, 0); assert.match(result.text, /fixture-stark/);
  }
  assert.equal((await h.cli(["-p", "pepper", "skills", "proposals", "--env-file", h.stark.envFile], { env: h.env })).code, 1);
});

test("runtime does not scope all-bot commands, aliases, lifecycle, MCP, help, update or proxy passthrough", async t => {
  const h = routedFixture(t);
  for (const name of ["default", "stark", "pepper"]) h.install(name, true);
  for (const env of [h.env, { WANDA_RUNTIME_ROUTE: "broken" }]) {
    for (const prefix of [[], ["gateway"], ["service"]]) {
      const all = await h.cli([...prefix, "status", "--all"], { env });
      assert.equal(all.code, 0, all.text);
      for (const name of ["default", "stark", "pepper"]) assert.ok(all.text.includes(name));
    }
    const paseo = await h.cli(["paseo", "status", "--all", "--json"], { env });
    assert.equal(paseo.code, 0, paseo.text); assert.equal(JSON.parse(paseo.text).bots.length, 3);
    for (const args of [["help"], ["bot", "list"], ["profile", "list"]]) assert.equal((await h.cli(args, { env })).code, 0);
    assert.equal((await h.cli(["mcp"], { env, startMcp: async e => assert.deepEqual(e, {}) })).code, 0);
    assert.equal((await h.cli(["update"], { env, executeInstaller: (_, __, e) => { assert.ok(!e.WANDA_RUNTIME_ROUTE); return 0; } })).code, 0);
    assert.equal((await h.cli(["acp-proxy", "--version", "--", "acp"], { env, runProxy: async (_, e, launch) => {
      assert.equal(e.WANDA_RUNTIME_ROUTE, undefined); assert.equal(launch, undefined); return { code: 0, signal: null };
    } })).code, 0);
  }
  const version = await h.cli(["version"], { env: h.env });
  for (const value of ["profile: stark", h.stark.envFile, h.wandaHome]) assert.ok(version.text.includes(value));
  const single = await h.cli(["paseo", "status", "--json"], { env: h.env });
  assert.deepEqual(JSON.parse(single.text).bots.map((b: { profile: string }) => b.profile), ["stark"]);
  assert.equal((await h.cli(["service", "status"], { env: h.env })).code, 0);
  assert.equal(h.timeline.at(-1), "status:" + h.stark.unit);
});

test("subcommand help ignores unbound and drifted runtime routes, but not literal or proxy arguments", async t => {
  const h = routedFixture(t);
  const literal = await h.cli(["history", "search", "--json", "--", "--help"], { env: h.env });
  assert.equal(literal.code, 0); assert.ok(Array.isArray(JSON.parse(literal.text).messages));
  const proxy = await h.cli(["acp-proxy", "acp", "--help"], { env: h.env, runProxy: async (args, _, launch) => {
    assert.deepEqual(args, ["acp", "--help"]); assert.equal(launch?.env.STATE_FILE, h.stark.stateFile);
    return { code: 0, signal: null };
  } });
  assert.equal(proxy.code, 0);
  fs.appendFileSync(h.stark.envFile, "STATE_FILE=" + h.primary.stateFile + "\n");
  for (const env of [h.env, { WANDA_RUNTIME_ROUTE: '{"v":1,"kind":"unresolved"}' }]) {
    for (const args of [["skills"], ["memory"], ["history"], ["review"], ["brain-context"], ["paseo"], ["run"], ["init"],
      ["status"], ["gateway", "stop"], ["service", "uninstall"]]) {
      for (const flag of ["--help", "-h"]) {
        const result = await h.cli([...args, flag], { env });
        assert.equal(result.code, 0, result.text);
        assert.match(result.text, new RegExp(args.at(-1)!, "i"));
      }
    }
    for (const args of [["history", "search", "--", "--help"], ["acp-proxy", "acp", "-h"]]) {
      const result = await h.cli(args, { env, runProxy: async () => ({ code: 0, signal: null }) });
      assert.equal(result.code, 1); assert.match(result.text, /unbound|changed/);
    }
  }
  assert.deepEqual(h.calls, []);
});

test("init creates the selected WANDA_ENV_FILE, respecting explicit overrides without touching default", async t => {
  const h = fixture(t), selected = resolve(h.root, "configs/new.env");
  const env = Object.freeze({ WANDA_ENV_FILE: "configs/new.env", WANDA_RUNTIME_ROUTE: '{"v":1,"kind":"unresolved"}' });
  const created = await h.cli(["init", "-y"], { env });
  assert.equal(created.code, 0, created.text);
  assert.equal(fs.statSync(selected).mode & 0o777, 0o600);
  assert.ok(parseEnv(fs.readFileSync(selected, "utf8")).STATE_FILE);
  assert.equal(fs.existsSync(h.layout("default").envFile), false);
  fs.appendFileSync(selected, "KEEP=yes\n");
  assert.equal((await h.cli(["init", "-y", "--force", "--env-file", "explicit.env"], { env })).code, 0);
  assert.ok(fs.existsSync(resolve(h.root, "explicit.env")));
  assert.match(fs.readFileSync(selected, "utf8"), /KEEP=yes/);
  assert.equal(fs.existsSync(h.layout("default").envFile), false);
});

test("missing public env file still selects the target for inspection and service recovery", async t => {
  const h = routedFixture(t), missing = resolve(h.home, "gone.env");
  h.install("default", true);
  for (const route of [h.env, { WANDA_RUNTIME_ROUTE: "broken" }]) {
    const env = { ...route, WANDA_ENV_FILE: missing };
    const version = await h.cli(["version"], { env });
    assert.equal(version.code, 0); assert.ok(version.text.includes(missing));
    for (const args of [["stop"], ["uninstall"], ["status"], ["logs"], ["gateway", "stop"], ["service", "uninstall"]]) {
      const result = await h.cli([...args, "--dry-run"], { env });
      assert.equal(result.code, 0, result.text);
      assert.match(result.text, /wanda\.service/); assert.doesNotMatch(result.text, /wanda-stark/);
    }
  }
  assert.equal(fs.existsSync(missing), false);
  assert.deepEqual(h.calls, []);
});

test("unbound/corrupt routing, missing winning selector, unsafe file and target drift fail closed without blocking explicit recovery", async t => {
  const h = routedFixture(t);
  for (const WANDA_RUNTIME_ROUTE of ["broken-private-data", '{"v":9}', '{"v":1,"kind":"unresolved"}']) {
    const env = { WANDA_RUNTIME_ROUTE };
    const version = await h.cli(["version"], { env });
    assert.match(version.text, /unbound/); assert.doesNotMatch(version.text, /env:|profile:|private-data/);
    for (const args of [...brainCommands.map(c => c.args), ["brain-context"], ["skills", "proposals", "--all"], ["review", "list", "--all"],
      ["run"], ["acp-proxy", "acp", "--", "--env-file", "literal"], ["service", "start"], ["paseo", "sync"], ["init"]]) {
      const result = await h.cli(args, { env });
      assert.equal(result.code, 1); assert.match(result.text, /-p <name>/); assert.doesNotMatch(result.text, /private-data/);
    }
    for (const args of [["-p", "pepper", "brain-context", "--json"], ["brain-context", "--json", "--env-file", h.pepper.envFile]]) {
      const result = await h.cli(args, { env });
      assert.equal(result.code, 0); assert.equal(JSON.parse(result.text).defaultCwd, h.pepper.workspace);
    }
  }
  const env = { ...h.env, WANDA_ENV_FILE: resolve(h.home, "missing") };
  for (const args of [...brainCommands.map(c => c.args), ["brain-context"], ["run"], ["acp-proxy", "acp"]]) {
    const result = await h.cli(args, { env });
    assert.equal(result.code, 1); assert.match(result.text, /WANDA_ENV_FILE is missing/);
  }
  assert.equal((await h.cli(["-p", "pepper", "memory", "read"], { env })).code, 0);
  assert.equal((await h.cli(["memory", "read", "--env-file", h.pepper.envFile], { env })).code, 0);
  for (const file of [resolve(h.home, "custom.env"), h.stark.envFile]) {
    fs.writeFileSync(file, fs.readFileSync(h.stark.envFile));
    const selected = h.runtime(file);
    fs.appendFileSync(file, "STATE_FILE=" + h.primary.stateFile + "\n");
    assert.match((await h.cli(["skills", "proposals"], { env: selected })).text, /changed/);
    fs.unlinkSync(file); assert.equal((await h.cli(["run"], { env: selected })).code, 1);
    fs.symlinkSync(h.primary.envFile, file);
    assert.equal((await h.cli(["brain-context"], { env: selected })).code, 1);
  }
  assert.deepEqual(h.calls, []);
});

test("custom runtime env file drives run, ACP and version but cannot implicitly operate a default service", async t => {
  const h = routedFixture(t), file = resolve(h.home, "custom.env");
  fs.copyFileSync(h.stark.envFile, file);
  const env = h.runtime(file), version = await h.cli(["version"], { env });
  assert.ok(version.text.includes(file)); assert.doesNotMatch(version.text, /profile:/);
  for (const args of [["init"], ["paseo", "sync"], ...["status", "doctor", "logs", "install", "uninstall", "start", "stop", "restart"].map(cmd => [cmd])])
    assert.equal((await h.cli(args, { env })).code, 1);
  assert.deepEqual(h.calls, []);
  assert.equal((await h.cli(["run"], { env, runForeground: async e => { assert.equal(e.STATE_FILE, h.stark.stateFile); } })).code, 0);
  assert.equal((await h.cli(["acp-proxy", "acp", "--", "--env-file", "literal"], { env, runProxy: async (_, e, launch) => {
    assert.equal(e.WANDA_ENV_FILE, file); assert.equal(launch?.env.STATE_FILE, h.stark.stateFile);
    return { code: 0, signal: null };
  } })).code, 0);
});

test("real wanda run entry: one profile snapshot drives instance lock, RestartGuard, config and routing", t => {
  const h = fixture(t), p = h.configure("stark", "AGENT_BACKEND=claude\nCLAUDE_BINARY=./offline-claude\n");
  // Stop deliberately at the version gate (after routing, before Telegram or any backend I/O).
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { backendCli } from "./src/backend/registry.ts";
    import { inspectInstanceLock } from "./src/ops/instance-lock.ts";
    import { runCli } from "./src/cli.ts";
    const file = ${JSON.stringify(p.envFile)}, ino = fs.statSync(file).ino;
    const read = fs.readFileSync;
    let reads = 0, locked = false, binary;
    fs.readFileSync = function(path, ...rest) {
      const result = read(path, ...rest);
      if (path === file || typeof path === "number" && fs.fstatSync(path).ino === ino) {
        reads++;
        fs.writeFileSync(file, "AGENT_BACKEND=invalid\\n");
      }
      return result;
    };
    syncBuiltinESMExports();
    backendCli.claude.checkVersion = async value => {
      binary = value;
      locked = inspectInstanceLock(${JSON.stringify(p.stateFile)}) === "occupied";
      throw new Error("offline fixture");
    };
    const code = await runCli(["-p", "stark", "run"], { cwd: ${JSON.stringify(h.root)} });
    if (code === 1 && reads === 1 && locked && binary === ${JSON.stringify(resolve(h.root, "offline-claude"))}
      && !process.env.TELEGRAM_BOT_TOKEN) process.exitCode = 0;
    else process.exitCode = 2;
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    env: { HOME: h.home, PATH: process.env.PATH }, timeout: 15000,
  });
  assert.equal(result.status, 0);
  assert.ok(fs.existsSync(restartGuardPath(p.stateFile)));
  assert.ok(!fs.existsSync(restartGuardPath(h.layout("default").stateFile)));
});
