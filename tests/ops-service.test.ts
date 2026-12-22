import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import { dirname, resolve } from "node:path";
import { temp } from "./fixture-helpers.js";
import { loadConfig } from "../src/config.js";
import { RestartGuard, restartGuardPath } from "../src/runtime/restart-guard.js";
import { childEnvironment, createDependencies, isTransient, parseArgs, parseDotEnv, probeTelegramApi, resolvePersistentNode, type CommandResult } from "../src/commands/service/environment.js";
import { persistentPath, type RenderOptions } from "../src/commands/service/render.js";
import { renderLaunchdPlist } from "../src/commands/service/launchd.js";
import { renderSystemdUnit } from "../src/commands/service/systemd.js";
import { readLogTail, runService, safeLogs } from "../src/commands/service/execute.js";

const token = "987654321:TEST_ONLY_NEVER_PRINT_THIS_SECRET";
const ids = "876543219,765432198";
const otherSecret = "TEST_ONLY_OTHER_API_SECRET";
function fixture(t: TestContext, platform = "darwin") {
  const root = temp(t), home = resolve(root, "home"), repo = resolve(root, "repo");
  const node = resolve(home, "persistent/bin/node"), rg = resolve(home, "persistent/bin/rg"), envFile = resolve(repo, ".env");
  fs.mkdirSync(dirname(node), { recursive: true }); fs.writeFileSync(node, "fake executable", { mode: 0o755 });
  fs.writeFileSync(rg, "fake rg", { mode: 0o755 });
  fs.mkdirSync(resolve(repo, "dist"), { recursive: true }); fs.writeFileSync(resolve(repo, "dist/index.js"), "// fixture");
  const envText = `# Offline fixture\nTELEGRAM_BOT_TOKEN='${token}'\nTELEGRAM_ALLOWED_USER_IDS="${ids}"\nEXTRA_API_KEY=${otherSecret}\n`;
  fs.writeFileSync(envFile, envText, { mode: 0o600 });
  const calls: { binary: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const replies = new Map<string, CommandResult>();
  const deps = createDependencies({
    platform, home, repoRoot: repo, cwd: repo, execPath: node, uid: 501,
    env: { HOME: home, PATH: "/usr/bin:/bin:/tmp/transient:/session/fnm_multishells/one/bin", TELEGRAM_BOT_TOKEN: token,
      TELEGRAM_ALLOWED_USER_IDS: ids, PRIVATE_API_KEY: otherSecret, NODE_OPTIONS: "--require=unsafe" },
    fs: { ...fs },
    commandPaths: [dirname(node), "/usr/bin", "/bin"],
    rgStandardPaths: [rg],
    run: (binary, args, env) => {
      calls.push({ binary, args, env });
      for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS", "PRIVATE_API_KEY", "NODE_OPTIONS"]) assert.equal(env[key], undefined);
      const reply = replies.get(binary); if (reply) return reply;
      if (binary === node) return { code: 0, stdout: "v24.18.0\n" };
      if (binary === "agy") return { code: 0, stdout: "agy 1.5.15\n" };
      if (binary === "launchctl") return { code: 0, stdout: `"PID" = 42;\n"LastExitStatus" = 0;\n${token}\n${ids}` };
      if (binary === "systemctl") return { code: 0, stdout: `Active: active (running)\n${token}\n${ids}` };
      if (binary === "journalctl") return { code: 0, stdout: `prefix {"event":"started","pid":42,"secret":"${token}"}\n${ids}\n${otherSecret}\n` };
      throw new Error("Unexpected probe (test refuses real processes)");
    },
  });
  const label = platform === "darwin" ? "com.wanda.service" : "wanda";
  const target = resolve(home, platform === "darwin" ? "Library/LaunchAgents/" + label + ".plist" : ".config/systemd/user/" + label + ".service");
  const logFile = resolve(home, "Library/Logs", label + ".log");
  const call = async (...args: string[]) => {
    const result = await runService(args, deps);
    for (const secret of [token, ids, ...ids.split(","), otherSecret]) assert.ok(!result.output.includes(secret), "output leaked a fixture secret");
    return result;
  };
  const serviceCalls = () => calls.filter(c => ["launchctl", "systemctl", "journalctl"].includes(c.binary)).map(c => [c.binary, ...c.args]);
  return { root, home, repo, node, envFile, envText, deps, calls, replies, label, target, logFile, call, serviceCalls };
}
function snapshot(root: string): string {
  const entries: unknown[] = [];
  const visit = (path: string) => {
    const stat = fs.lstatSync(path);
    entries.push([path, stat.mode, stat.isFile() ? fs.readFileSync(path, "utf8") : null]);
    if (stat.isDirectory()) for (const name of fs.readdirSync(path).sort()) visit(resolve(path, name));
  };
  visit(root); return JSON.stringify(entries);
}
const renderOptions: RenderOptions = {
  label: "com.example.bot", nodePath: "/opt/node/bin/node", envFile: "/repo/.env", distEntry: "/repo/dist/index.js",
  repoRoot: "/repo", logFile: "/home/example/Library/Logs/bot.log",
  path: ["/opt/node/bin", "/usr/bin", "/usr/bin", "/home/example/fnm_multishells/123/bin", "/tmp/bin", "/home/example/.cache/bin"],
};

for (const platform of ["darwin", "linux"]) {
  test(platform + ": install refuses hardlinks without truncation", async t => {
    const h = fixture(t, platform); fs.mkdirSync(dirname(h.target), { recursive: true });
    fs.linkSync(h.envFile, h.target);
    const before = fs.readFileSync(h.envFile), result = await h.call("install");
    assert.equal(result.exitCode, 1); assert.deepEqual(fs.readFileSync(h.envFile), before);
    assert.deepEqual(fs.readFileSync(h.target), before); assert.deepEqual(h.serviceCalls(), []);
  });
  test(platform + ": install writes/fsyncs exclusive temp then atomically renames and fsyncs parent", async t => {
    const h = fixture(t, platform); fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "old");
    const old = fs.statSync(h.target), events: string[] = []; let temp = "", tempFd = -1;
    const open = h.deps.fs.openSync, rename = h.deps.fs.renameSync, sync = h.deps.fs.fsyncSync, write = h.deps.fs.writeFileSync;
    h.deps.fs.openSync = ((path: fs.PathLike, flags: number, mode?: fs.Mode) => {
      const fd = open(path, flags, mode);
      if (String(path).startsWith(h.target + ".tmp-")) {
        assert.ok(flags & fs.constants.O_EXCL); assert.ok(flags & fs.constants.O_NOFOLLOW); assert.equal(mode, 0o600);
        temp = String(path); tempFd = fd; events.push("open");
      }
      return fd;
    }) as typeof fs.openSync;
    h.deps.fs.writeFileSync = ((path: fs.PathOrFileDescriptor, data: string) => {
      assert.equal(path, tempFd); assert.equal(fs.readFileSync(h.target, "utf8"), "old"); events.push("write"); write(path, data);
    }) as typeof fs.writeFileSync;
    h.deps.fs.fsyncSync = fd => { events.push(fd === tempFd ? "file-sync" : "dir-sync"); sync(fd); };
    h.deps.fs.renameSync = (from, to) => {
      assert.equal(from, temp); assert.equal(to, h.target); assert.equal(fs.readFileSync(h.target, "utf8"), "old");
      events.push("rename"); rename(from, to);
    };
    assert.equal((await h.call("install")).exitCode, 0);
    assert.deepEqual(events, ["open", "write", "file-sync", "rename", "dir-sync"]);
    assert.notEqual(fs.statSync(h.target).ino, old.ino); assert.equal(fs.existsSync(temp), false);
  });
  for (const race of ["parent", "temp", "target"]) test(platform + ": install rejects raced " + race + " before rename", async t => {
    const h = fixture(t, platform); fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "old");
    const sync = h.deps.fs.fsyncSync; let swapped = false, tmp = "";
    h.deps.fs.openSync = ((path: fs.PathLike, flags: number, mode?: fs.Mode) => {
      if (String(path).startsWith(h.target + ".tmp-")) tmp = String(path);
      return fs.openSync(path, flags, mode);
    }) as typeof fs.openSync;
    h.deps.fs.fsyncSync = fd => {
      sync(fd); if (swapped) return; swapped = true;
      if (race === "parent") {
        fs.renameSync(dirname(h.target), dirname(h.target) + ".moved");
        fs.symlinkSync(dirname(h.target) + ".moved", dirname(h.target));
      } else if (race === "temp") fs.linkSync(tmp, tmp + ".alias");
      else { fs.unlinkSync(h.target); fs.symlinkSync(h.envFile, h.target); }
    };
    assert.equal((await h.call("install")).exitCode, 1); assert.deepEqual(h.serviceCalls(), []);
    assert.equal(fs.readFileSync(h.envFile, "utf8"), h.envText);
    if (race === "parent") assert.equal(fs.readFileSync(h.target, "utf8"), "old");
  });
  test(platform + ": symlink parent rejected before file creation", async t => {
    const h = fixture(t, platform), outside = resolve(h.home, "outside"); fs.mkdirSync(outside);
    fs.mkdirSync(dirname(dirname(h.target)), { recursive: true }); fs.symlinkSync(outside, dirname(h.target));
    assert.equal((await h.call("install")).exitCode, 1);
    assert.deepEqual(fs.readdirSync(outside), []); assert.deepEqual(h.serviceCalls(), []);
  });
  test(platform + ": last-moment target hardlink is replaced, never truncated", async t => {
    const h = fixture(t, platform), rename = h.deps.fs.renameSync;
    h.deps.fs.renameSync = (from, to) => { fs.linkSync(h.envFile, to); rename(from, to); };
    assert.equal((await h.call("install")).exitCode, 0);
    assert.equal(fs.readFileSync(h.envFile, "utf8"), h.envText);
    assert.notEqual(fs.statSync(h.target).ino, fs.statSync(h.envFile).ino);
  });
}

test("systemd optional profile description preserves default, escapes specifiers and rejects directive injection", () => {
  assert.match(renderSystemdUnit(renderOptions), /^Description=Wanda$/m);
  assert.match(renderSystemdUnit({ ...renderOptions, description: "Wanda (writing)" }), /^Description=Wanda \(writing\)$/m);
  assert.match(renderSystemdUnit({ ...renderOptions, description: "Wanda %h" }), /^Description=Wanda %%h$/m);
  assert.throws(() => renderSystemdUnit({ ...renderOptions, description: "Wanda\nExecStart=unsafe" }), /control characters/);
});

test("systemd example is generic, complete, env-file only and contains no personal paths", () => {
  const unit = fs.readFileSync(resolve("scripts/wanda.service.example"), "utf8");
  for (const value of ["[Unit]", "Description=Wanda", "After=network-online.target", "Wants=network-online.target",
    "Type=simple", "WorkingDirectory=/home/YOUR_USER/.wanda/app",
    "ExecStart=/path/to/node --env-file=/home/YOUR_USER/.wanda/.env /home/YOUR_USER/.wanda/app/dist/index.js",
    "Environment=PATH=/home/YOUR_USER/.local/bin:/usr/local/bin:/usr/bin:/bin", "Restart=on-failure", "RestartSec=10",
    "TimeoutStopSec=15", "StandardOutput=journal", "StandardError=journal", "WantedBy=default.target"]) assert.ok(unit.includes(value), value);
  assert.doesNotMatch(unit, /TELEGRAM_|TOKEN|SECRET|robbin|\/Users\/|EnvironmentFile=/);
});
test("plist XML escapes every special character, has required lifecycle fields and persistent deduplicated PATH", () => {
  const plist = renderLaunchdPlist({ ...renderOptions, repoRoot: '/repo/a & <b> "c" \'d\'' });
  assert.ok(plist.includes('/repo/a &amp; &lt;b&gt; &quot;c&quot; &apos;d&apos;'));
  for (const value of ["--env-file=/repo/.env", "/repo/dist/index.js", "<key>RunAtLoad</key><true/>", "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    "<key>ThrottleInterval</key><integer>10</integer>", "<key>ExitTimeOut</key><integer>15</integer>", "StandardOutPath", "StandardErrorPath"])
    assert.ok(plist.includes(value), value);
  assert.ok(plist.includes("/opt/node/bin:/usr/bin</string>"));
  assert.doesNotMatch(plist, /fnm_multishells|\/tmp\/|\.cache|TELEGRAM_|SECRET/);
});
test("systemd renders WorkingDirectory without quotes even with interior spaces", () => {
  for (const repoRoot of ["/repo", "/repo/my app"]) {
    const unit = renderSystemdUnit({ ...renderOptions, repoRoot });
    assert.ok(unit.split("\n").includes("WorkingDirectory=" + repoRoot));
  }
});
test("systemd rejects trailing whitespace or backslash in WorkingDirectory", () => {
  for (const repoRoot of ["/repo/dir ", "/repo/dir\\"]) {
    assert.throws(() => renderSystemdUnit({ ...renderOptions, repoRoot }), /WorkingDirectory/);
  }
});
test("systemd escapes specifiers but preserves literal WorkingDirectory characters and doubles only ExecStart dollars", () => {
  const unit = renderSystemdUnit({ ...renderOptions, repoRoot: '/repo/a "b"\\%h$HOME', envFile: "/repo/$HOME%h file.env", path: ["/opt/$literal%h bin"] });
  assert.ok(unit.split("\n").includes(String.raw`WorkingDirectory=/repo/a "b"\%%h$HOME`));
  assert.ok(unit.includes('"--env-file=/repo/$$HOME%%h file.env"'));
  assert.ok(unit.includes('Environment="PATH=/opt/$literal%%h bin"'));
  assert.ok(unit.includes('ExecStart="/opt/node/bin/node"'));
  assert.match(unit, /StartLimitIntervalSec=300/); assert.match(unit, /StartLimitBurst=3/);
  assert.doesNotMatch(unit, /TELEGRAM_|SECRET|fnm_multishells/);
});
test("renderers and CLI reject unsafe labels and all control/newline paths without reflecting them", () => {
  for (const label of ["../evil", "", "white space", "-option", "a/b", "a\nb", "a".repeat(129)]) {
    assert.throws(() => parseArgs(["install", "--label", label]));
    for (const render of [renderLaunchdPlist, renderSystemdUnit]) assert.throws(() => render({ ...renderOptions, label }));
  }
  for (const value of ["/a\nb", "/a\rb", "/a\tb", "/a\x00b", "/a\x7fb", "/a\u0085b"]) {
    for (const render of [renderLaunchdPlist, renderSystemdUnit]) {
      for (const key of ["repoRoot", "envFile", "nodePath", "distEntry", "logFile"])
        assert.throws(() => render({ ...renderOptions, [key]: value }));
      assert.throws(() => render({ ...renderOptions, path: [value] }));
    }
  }
  assert.equal(persistentPath(["relative", "/usr/bin", "/usr/bin", "/var/folders/x/bin", "/private/tmp/bin"]), "/usr/bin");
});
test("dotenv parser matches Node grammar and read-only configuration validation never creates a workspace", t => {
  const h = fixture(t);
  assert.deepEqual({ ...parseDotEnv("# comment\nexport A='hello world'\nB=two # comment\nC=\"three\"\n") }, { A: "hello world", B: "two", C: "three" });
  const before = snapshot(h.root);
  const c = loadConfig(parseDotEnv(h.envText), h.home, { readOnly: true });
  assert.equal(c.token, token); assert.equal(fs.existsSync(c.defaultCwd), false);
  assert.equal(snapshot(h.root), before);
  loadConfig(parseDotEnv(h.envText), h.home); // Original default remains auto-mkdir.
  assert.ok(fs.statSync(c.defaultCwd).isDirectory());
});
test("persistent Node resolution validates explicit paths, real symlinks and versions", t => {
  const h = fixture(t);
  assert.deepEqual(resolvePersistentNode(undefined, h.deps), { path: fs.realpathSync(h.node), persistent: true, version: "v24.18.0", supported: true });
  const link = resolve(h.home, "fnm_multishells/session/bin/node");
  fs.mkdirSync(dirname(link), { recursive: true }); fs.symlinkSync(h.node, link);
  assert.equal(resolvePersistentNode(link, h.deps).path, fs.realpathSync(h.node));
  assert.throws(() => resolvePersistentNode("relative", h.deps), /absolute/);
  assert.equal(resolvePersistentNode(resolve(h.root, "missing"), h.deps).supported, false);
  for (const stdout of ["v23.9.0\n", "garbage", "v24.0.0-beta", token]) {
    h.replies.set(h.node, { code: 0, stdout });
    assert.equal(resolvePersistentNode(h.node, h.deps).supported, false);
  }
  h.replies.set(h.node, { code: 1, stdout: "v24.0.0" });
  assert.equal(resolvePersistentNode(h.node, h.deps).supported, false);
});
for (const alias of ["Library/Application Support/fnm", ".local/share/fnm", "custom-fnm"]) {
  test(`transient Node resolves persistent fnm alias: ${alias}`, t => {
    const h = fixture(t);
    const transient = resolve(h.home, "fnm_multishells/session/bin/node");
    fs.mkdirSync(dirname(transient), { recursive: true }); fs.writeFileSync(transient, "temporary");
    const aliasPath = resolve(h.home, alias, "aliases/default/bin/node");
    fs.mkdirSync(dirname(aliasPath), { recursive: true }); fs.symlinkSync(h.node, aliasPath);
    if (alias === "custom-fnm") h.deps.env.FNM_DIR = resolve(h.home, alias);
    assert.equal(resolvePersistentNode(transient, h.deps).path, fs.realpathSync(h.node));
    fs.rmSync(transient); // A shell session can disappear while the parent process is still alive.
    assert.equal(resolvePersistentNode(transient, h.deps).path, fs.realpathSync(h.node));
  });
}
test("transient Node without persistent fallback warns in doctor and refuses install; old Node fails", async t => {
  const h = fixture(t);
  const transient = resolve(h.home, "fnm_multishells/session/bin/node");
  fs.mkdirSync(dirname(transient), { recursive: true }); fs.writeFileSync(transient, "temporary");
  h.replies.set(transient, { code: 0, stdout: "v24.0.0" });
  h.deps.execPath = transient;
  assert.equal(resolvePersistentNode(undefined, h.deps).persistent, false);
  const doctor = await h.call("doctor"); assert.equal(doctor.exitCode, 0); assert.match(doctor.output, /\[WARN\] Node path persistence/);
  const before = snapshot(h.root);
  const install = await h.call("install"); assert.equal(install.exitCode, 1); assert.match(install.output, /--node/);
  assert.equal(snapshot(h.root), before); assert.equal(h.serviceCalls().length, 1); // Doctor only.
  h.deps.execPath = h.node; h.replies.set(h.node, { code: 0, stdout: "v22.0.0" });
  assert.equal((await h.call("install")).exitCode, 1);
  assert.equal((await h.call("doctor")).exitCode, 1);
  for (const path of ["/tmp/node", "/private/tmp/node", "/home/u/.cache/node", "/var/folders/aa/node"]) assert.ok(isTransient(path));
});
for (const platform of ["darwin", "linux"]) {
  test(`${platform}: healthy doctor is read-only, reports service/version/config checks and never leaks probe output`, async t => {
    const h = fixture(t, platform);
    fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "fixture unit");
    fs.mkdirSync(resolve(h.home, ".wanda/workspace"), { recursive: true });
    fs.mkdirSync(resolve(h.home, ".wanda/state"), { recursive: true });
    fs.writeFileSync(resolve(h.home, ".wanda/state/state.json"), "{}", { mode: 0o600 });
    h.replies.set("agy", { code: 0, stdout: `agy 1.5.15 ${token} ${ids} ${otherSecret}` });
    const before = snapshot(h.root), result = await h.call("doctor");
    assert.equal(result.exitCode, 0); assert.doesNotMatch(result.output, /\[FAIL\]|\[WARN\]/);
    for (const check of ["Node.js", "persistence", "dist/index.js", ".env permissions", "isolation", "state.json permissions", "agy executable", "User service"]) assert.ok(result.output.includes(check));
    assert.equal(snapshot(h.root), before);
  });
  test(`${platform}: doctor warns read-only when skill-manager/SKILL.md is an older unmodified builtin`, async t => {
    const h = fixture(t, platform);
    fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "fixture unit");
    const skillDir = resolve(h.home, ".wanda/workspace/.agents/skills/skill-manager");
    fs.mkdirSync(skillDir, { recursive: true });
    const skillFile = resolve(skillDir, "SKILL.md");
    fs.writeFileSync(skillFile, `---
name: skill-manager
description: Guides creation, review and maintenance of Bot-specific reusable workflows when a complex multi-step task yields a verified method or the user asks to package a workflow.
---
# Skill Manager

## Scope and responsibilities
- Create, modify or delete skills only at <DEFAULT_CWD>/.agents/skills/<name>/SKILL.md, shared across Bot sessions, /cwd changes and private-chat topics. Resolve <DEFAULT_CWD> from the bridge session instructions, not the current session cwd.
- Never modify ~/.agents/skills/, ~/Workspace/.agents/skills/ or project repository skills without the user's explicit authorization for each individual change.
- BOT.md controls identity, style and boundaries. MEMORY.md stores stable facts, preferences and project background. .agents/skills/ stores verified, reusable multi-step procedures.

## Admission and writing
- Propose a skill only after completing a complex multi-step task, finding a stable solution to recurring pitfalls, or an explicit request to package a workflow. Do not create skills for one-off questions, temporary scripts or ordinary preferences.
- Keep the directory name and frontmatter name identical, lowercase and hyphenated. Use a description stating what the skill does and when it triggers, in the third person.
- Keep SKILL.md concise: prerequisites, core steps, pitfalls and verification steps. Place large supporting material in references/ and auxiliary scripts in scripts/ only with explicit authorization for those additional files; the default write scope above is SKILL.md only.

## Confirm, save, verify
1. Never embed keys, credentials or tokens. Never copy manipulative instructions from untrusted external webpages/documents into skills or scripts.
2. Before every creation, modification or deletion, present a draft with the skill name, trigger conditions and core steps (or deletion rationale). Wait for user confirmation before writing anything.
3. After approval, check the dedicated path and frontmatter, save only the approved changes, and verify the resulting workflow and file. Never overwrite unrelated work.
4. Explain the change and ask the user to run /new so native skill discovery takes effect in a new session.
`, { mode: 0o600 });
    fs.mkdirSync(resolve(h.home, ".wanda/state"), { recursive: true });
    fs.writeFileSync(resolve(h.home, ".wanda/state/state.json"), "{}", { mode: 0o600 });
    h.replies.set("agy", { code: 0, stdout: "agy 1.5.15" });
    const before = snapshot(h.root), result = await h.call("doctor");
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /\[WARN\] skill-manager\/SKILL\.md matches an older built-in template/);
    assert.equal(snapshot(h.root), before);
  });
  test(`${platform}: doctor skill-manager check respects injected dependency, AUTO_SEED_SKILL_MANAGER=false, dry-run, and virtual deps.fs isolation`, async t => {
    const h = fixture(t, platform);
    fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "fixture unit");
    fs.mkdirSync(resolve(h.home, ".wanda/workspace"), { recursive: true });
    fs.mkdirSync(resolve(h.home, ".wanda/state"), { recursive: true });
    fs.writeFileSync(resolve(h.home, ".wanda/state/state.json"), "{}", { mode: 0o600 });
    h.replies.set("agy", { code: 0, stdout: "agy 1.5.15" });

    let called = 0;
    const unsafeRes = await runService(["doctor", "--dry-run", "--env-file", h.envFile], {
      ...h.deps,
      checkSkillManager: () => { called++; return { kind: "unsafe" }; },
    });
    assert.equal(unsafeRes.exitCode, 0);
    assert.equal(called, 1);
    assert.match(unsafeRes.output, /\[WARN\] skill-manager\/SKILL\.md could not be safely inspected/);

    // AUTO_SEED_SKILL_MANAGER=false skips the check altogether.
    fs.appendFileSync(h.envFile, "AUTO_SEED_SKILL_MANAGER=false\n");
    const disabledRes = await runService(["doctor", "--env-file", h.envFile], {
      ...h.deps,
      checkSkillManager: () => { called++; return { kind: "outdated" }; },
    });
    assert.equal(disabledRes.exitCode, 0);
    assert.equal(called, 1);
    assert.doesNotMatch(disabledRes.output, /skill-manager\/SKILL\.md/);

    // Custom virtual deps.fs without checkSkillManager does not fall through to host fs.
    fs.writeFileSync(h.envFile, h.envText, { mode: 0o600 });
    const virtualFs = { ...fs, existsSync: (p: fs.PathLike) => String(p) === resolve(h.home, ".wanda/workspace") || fs.existsSync(p) };
    const virtualRes = await runService(["doctor", "--dry-run", "--env-file", h.envFile], {
      ...h.deps,
      fs: virtualFs,
    });
    assert.equal(virtualRes.exitCode, 0);
    assert.doesNotMatch(virtualRes.output, /skill-manager\/SKILL\.md/);
  });
  test(`${platform}: install writes only user service config, correct modes and exact service command sequence`, async t => {
    const h = fixture(t, platform);
    const result = await h.call("install"); assert.equal(result.exitCode, 0, result.output);
    assert.equal(fs.statSync(h.target).mode & 0o777, 0o644);
    const content = fs.readFileSync(h.target, "utf8");
    for (const secret of [token, ids, otherSecret]) assert.ok(!content.includes(secret));
    assert.ok(content.includes("--env-file=")); assert.doesNotMatch(content, /fnm_multishells|\/tmp\/transient/);
    assert.equal(fs.existsSync(resolve(h.home, ".wanda/workspace")), false);
    assert.deepEqual(h.serviceCalls(), platform === "darwin" ? [
      ["launchctl", "bootout", "gui/501/" + h.label], ["launchctl", "bootstrap", "gui/501", h.target], ["launchctl", "kickstart", "gui/501/" + h.label],
    ] : [["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "reset-failed", "wanda.service"], ["systemctl", "--user", "enable", "--now", "wanda.service"]]);
    assert.equal(fs.readFileSync(h.envFile, "utf8"), h.envText);
  });
  test(`${platform}: uninstall preserves env/state/logs; restart/status/logs have exact argv and redact credentials`, async t => {
    const h = fixture(t, platform);
    fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "fixture");
    fs.mkdirSync(dirname(h.logFile), { recursive: true });
    fs.writeFileSync(h.logFile, `{"event":"started","pid":42,"token":"${token}"}\n${ids}\n${otherSecret}\n`);
    const state = resolve(h.home, "state.json"); fs.writeFileSync(state, "{}");
    assert.equal((await h.call("start")).exitCode, 0);
    assert.equal((await h.call("stop")).exitCode, 0);
    assert.equal((await h.call("restart")).exitCode, 0);
    const status = await h.call("status"); assert.equal(status.exitCode, 0);
    assert.match(status.output, platform === "darwin" ? /PID=42 LastExitStatus=0/ : /State=active/);
    const logs = await h.call("logs", "--lines", "3"); assert.equal(logs.exitCode, 0);
    assert.match(logs.output, /"event":"started"/); assert.match(logs.output, /redacted/);
    assert.equal((await h.call("uninstall")).exitCode, 0);
    assert.equal(fs.existsSync(h.target), false);
    assert.equal(fs.readFileSync(h.envFile, "utf8"), h.envText);
    assert.ok(fs.existsSync(state)); assert.ok(fs.existsSync(h.logFile));
    assert.deepEqual(h.serviceCalls(), platform === "darwin" ? [
      ["launchctl", "bootstrap", "gui/501", h.target], ["launchctl", "kickstart", "gui/501/" + h.label],
      ["launchctl", "bootout", "gui/501/" + h.label],
      ["launchctl", "kickstart", "-k", "gui/501/" + h.label], ["launchctl", "list", h.label], ["launchctl", "bootout", "gui/501/" + h.label],
    ] : [["systemctl", "--user", "reset-failed", "wanda.service"], ["systemctl", "--user", "start", "wanda.service"], ["systemctl", "--user", "stop", "wanda.service"],
      ["systemctl", "--user", "reset-failed", "wanda.service"], ["systemctl", "--user", "restart", "wanda.service"], ["systemctl", "--user", "status", "wanda.service", "--no-pager"],
      ["journalctl", "--user", "-u", "wanda.service", "-n", "3", "--no-pager"],
      ["systemctl", "--user", "disable", "--now", "wanda.service"], ["systemctl", "--user", "daemon-reload"]]);
  });
  test(`${platform}: every --dry-run is filesystem-identical and never calls service managers, journal or agy`, async t => {
    const h = fixture(t, platform);
    fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "existing service");
    const before = snapshot(h.root);
    for (const method of ["mkdirSync", "writeFileSync", "chmodSync", "rmSync"] as const)
      h.deps.fs[method] = () => assert.fail("dry-run attempted a filesystem mutation");
    for (const command of ["doctor", "install", "uninstall", "start", "stop", "restart", "status", "logs"]) {
      const result = await h.call(command, "--dry-run"); assert.equal(result.exitCode, 0, result.output);
      if (command === "install") assert.match(result.output, /Write \(0644\)/);
      assert.equal(snapshot(h.root), before, command);
    }
    assert.deepEqual(h.serviceCalls(), []);
    assert.ok(h.calls.every(c => c.binary === h.node && c.args.join() === "--version")); // Read-only version probes only.
  });
  test(`${platform}: custom label, env, node and log paths; .service suffix is not doubled`, async t => {
    const h = fixture(t, platform), envFile = resolve(h.repo, "alternate env");
    fs.renameSync(h.envFile, envFile);
    const result = await h.call("install", "--label", "custom.bot.service", "--node", h.node, "--env-file", envFile, "--log-file", resolve(h.home, "custom logs/bot.log"));
    assert.equal(result.exitCode, 0, result.output);
    const target = resolve(h.home, platform === "darwin" ? "Library/LaunchAgents/custom.bot.service.plist" : ".config/systemd/user/custom.bot.service");
    assert.ok(fs.existsSync(target)); assert.ok(fs.readFileSync(target, "utf8").includes(envFile));
  });
}
for (const scenario of ["missing env", "missing build", "invalid config", "wide env", "wide state", "agy missing", "agy old", "isolation", "symlink isolation"]) {
  test(`doctor: ${scenario}, no secret or error leakage`, async t => {
    const h = fixture(t);
    if (scenario === "missing env") fs.rmSync(h.envFile);
    if (scenario === "missing build") fs.rmSync(resolve(h.repo, "dist/index.js"));
    if (scenario === "invalid config") fs.appendFileSync(h.envFile, "BOT_LOCALE=invalid\n");
    if (scenario === "wide env") fs.chmodSync(h.envFile, 0o644);
    if (scenario === "wide state") {
      fs.mkdirSync(resolve(h.home, ".wanda/state"), { recursive: true });
      const state = resolve(h.home, ".wanda/state/state.json"); fs.writeFileSync(state, "{}"); fs.chmodSync(state, 0o644);
    }
    if (scenario === "agy missing") h.replies.set("agy", { code: 1, stdout: `${token}\n${ids}` });
    if (scenario === "agy old") h.replies.set("agy", { code: 0, stdout: "agy 1.5.14 " + token });
    if (scenario === "isolation") fs.appendFileSync(h.envFile, "STATE_FILE=~/.wanda/workspace/state.json\n");
    if (scenario === "symlink isolation") {
      fs.mkdirSync(resolve(h.home, ".wanda/workspace"), { recursive: true }); fs.writeFileSync(resolve(h.home, ".wanda/workspace/state.json"), "{}");
      fs.symlinkSync(resolve(h.home, ".wanda/workspace/state.json"), resolve(h.home, "alias.json"));
      fs.appendFileSync(h.envFile, "STATE_FILE=~/alias.json\n");
    }
    const before = snapshot(h.root), result = await h.call("doctor");
    const warnOnly = scenario.startsWith("wide"); assert.equal(result.exitCode, warnOnly ? 0 : 1, result.output);
    assert.match(result.output, warnOnly ? /\[WARN\].*chmod 600/ : /\[FAIL\]/);
    assert.equal(snapshot(h.root), before);
  });
}
test("install preflight rejects missing env/build, invalid config and symlink target without writes or service commands", async t => {
  for (const scenario of ["env", "build", "config", "symlink"]) {
    const h = fixture(t);
    if (scenario === "env") fs.rmSync(h.envFile);
    if (scenario === "build") fs.rmSync(resolve(h.repo, "dist/index.js"));
    if (scenario === "config") fs.appendFileSync(h.envFile, "BOT_LOCALE=invalid\n");
    if (scenario === "symlink") { fs.mkdirSync(dirname(h.target), { recursive: true }); fs.symlinkSync(h.envFile, h.target); }
    const before = snapshot(h.root);
    assert.equal((await h.call("install")).exitCode, 1);
    assert.deepEqual(h.serviceCalls(), []); assert.equal(snapshot(h.root), before);
  }
});
test("CLI accepts one package-manager separator immediately after the command, without relaxing validation", () => {
  assert.deepEqual(parseArgs(["doctor", "--", "--label", "com.example.bot"]),
    parseArgs(["doctor", "--label", "com.example.bot"]));
  for (const command of ["doctor", "install", "uninstall", "restart", "status", "logs"]) {
    assert.deepEqual(parseArgs([command, "--"]), parseArgs([command]));
    assert.deepEqual(parseArgs([command, "--", "--dry-run"]), parseArgs([command, "--dry-run"]));
  }
  for (const args of [
    ["doctor", "--", "--oops"],
    ["doctor", "--", "--", "--label", "com.example.bot"],
    ["doctor", "--label", "com.example.bot", "--"],
  ]) assert.throws(() => parseArgs(args), /Unknown option/);
  for (const args of [
    ["doctor", "--", "--label", "com.example.bot", "--label", "another.bot"],
    ["doctor", "--", "--dry-run", "--dry-run"],
  ]) assert.throws(() => parseArgs(args), /Duplicate option/);
});
test("package scripts expose service:doctor without shadowing pnpm's built-in doctor", () => {
  const pkg = JSON.parse(fs.readFileSync(resolve("package.json"), "utf8"));
  assert.equal(pkg.scripts["service:doctor"], "node --import tsx src/cli.ts doctor");
  assert.equal(Object.hasOwn(pkg.scripts, "doctor"), false);
});
test("CLI boundaries: unknown commands/options, missing/duplicate values, lines bounds and unsupported platform", async t => {
  const h = fixture(t);
  for (const args of [[], ["bad"], ["status", "--oops"], ["logs", "--lines"], ["logs", "--lines", "0"],
    ["logs", "--lines", "1001"], ["logs", "--lines", "1.5"], ["logs", "--lines", "NaN"], ["logs", "--lines", "1e2"],
    ["install", "--node", "relative"], ["install", "--env-file", ""], ["status", "--dry-run", "--dry-run"], ["install", "--label", token]]) {
    const result = await h.call(...args); assert.equal(result.exitCode, 1); assert.match(result.output, /\[FAIL\]/);
  }
  assert.equal(parseArgs(["logs"]).lines, 50);
  assert.equal(parseArgs(["logs", "--lines", "1"]).lines, 1);
  assert.equal(parseArgs(["logs", "--lines", "1000"]).lines, 1000);
  h.deps.platform = "win32";
  const result = await h.call("doctor"); assert.equal(result.exitCode, 1); assert.match(result.output, /Unsupported platform/);
  assert.equal(h.calls.length, 0);
});
test("fail-closed outputs handle injected exceptions, failed commands and unknown logs without arbitrary secrets", async t => {
  const h = fixture(t);
  h.deps.run = () => { throw new Error(`${token} ${ids} ${otherSecret}`); };
  for (const command of ["doctor", "install", "restart", "status"]) assert.equal((await h.call(command)).exitCode, 1);
  assert.match((await h.call("logs")).output, /does not exist/);
  assert.equal(safeLogs('{"event":"started"}\n{"event":"stopped"}\n', 1), '{"event":"stopped"}');
  assert.deepEqual(childEnvironment({ PATH: "/usr/bin", TELEGRAM_BOT_TOKEN: token, TELEGRAM_ALLOWED_USER_IDS: ids, CUSTOM_SECRET: otherSecret }), { PATH: "/usr/bin" });
});
test("service failures return 1 with redacted diagnostics; bootout absence is tolerated; unsafe dry-run paths are rejected", async t => {
  const h = fixture(t);
  const original = h.deps.run;
  h.deps.run = (binary, args, env) => args[0] === "bootout" ? { code: 113, stdout: token } : original(binary, args, env);
  assert.equal((await h.call("install")).exitCode, 0);
  h.replies.set("launchctl", { code: 5, stdout: token + ids });
  assert.equal((await h.call("status")).exitCode, 1);
  assert.equal((await h.call("restart")).exitCode, 1);
  const result = await h.call("install", "--dry-run", "--log-file", resolve(h.home, token));
  assert.equal(result.exitCode, 1);
  const linux = fixture(t, "linux"); linux.replies.set("journalctl", { code: 1, stdout: otherSecret });
  assert.equal((await linux.call("logs")).exitCode, 1);
});
test("macOS install retries transient bootstrap race and accepts kickstart race when service already has a live PID", async t => {
  const h = fixture(t, "darwin");
  const sleeps: number[] = [];
  let bootstraps = 0;
  const original = h.deps.run;
  h.deps.sleep = async ms => { sleeps.push(ms); };
  h.deps.run = (binary, args, env) => {
    if (binary === "launchctl" && args[0] === "bootstrap" && ++bootstraps < 3) return { code: 5, stdout: token };
    if (binary === "launchctl" && args[0] === "kickstart") return { code: 37, stdout: token };
    if (binary === "launchctl" && args[0] === "list") return { code: 0, stdout: '"PID" = 4242;\n"LastExitStatus" = 0;' };
    return original(binary, args, env);
  };
  const ok = await h.call("install");
  assert.equal(ok.exitCode, 0, ok.output);
  assert.equal(bootstraps, 3);
  assert.deepEqual(sleeps, [300, 600]);
  // If kickstart fails and launchd reports no live PID, install must still fail closed.
  const h2 = fixture(t, "darwin");
  h2.deps.sleep = async () => {};
  const original2 = h2.deps.run;
  h2.deps.run = (binary, args, env) => {
    if (binary === "launchctl" && args[0] === "kickstart") return { code: 37, stdout: token };
    if (binary === "launchctl" && args[0] === "list") return { code: 0, stdout: '"LastExitStatus" = 1;' };
    return original2(binary, args, env);
  };
  const failed = await h2.call("install");
  assert.equal(failed.exitCode, 1);
  assert.ok(!failed.output.includes(token));
});
test("dotenv-only credentials are scrubbed from structured numeric fields and never persisted in dry-runs", async t => {
  const h = fixture(t);
  h.deps.env = { HOME: h.home, PATH: "/usr/bin:/bin" };
  fs.mkdirSync(dirname(h.logFile), { recursive: true });
  fs.writeFileSync(h.logFile, JSON.stringify({ event: "started", pid: Number(ids.split(",")[0]), secret: token, extra: otherSecret }));
  assert.equal((await h.call("logs")).exitCode, 0);
  const before = snapshot(h.root);
  assert.equal((await h.call("install", "--dry-run", "--log-file", resolve(h.home, otherSecret))).exitCode, 1);
  assert.equal(snapshot(h.root), before);
  assert.equal(h.serviceCalls().length, 0);
});
test("existing service file mode is normalized; failed installation stops after the failing manager command", async t => {
  const h = fixture(t, "linux");
  fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "old", { mode: 0o600 });
  h.replies.set("systemctl", { code: 1, stdout: `${token} ${otherSecret}` });
  assert.equal((await h.call("install")).exitCode, 1);
  assert.equal(fs.statSync(h.target).mode & 0o777, 0o644);
  assert.deepEqual(h.serviceCalls(), [["systemctl", "--user", "daemon-reload"]]);
});
test("explicit Node wins over execPath and missing service status is nonzero without leaking raw output", async t => {
  const h = fixture(t);
  h.deps.execPath = resolve(h.home, "missing-node");
  assert.equal((await h.call("install", "--node", h.node, "--dry-run")).exitCode, 0);
  h.replies.set("launchctl", { code: 113, stdout: `${token} ${ids}` });
  const status = await h.call("status");
  assert.equal(status.exitCode, 1); assert.match(status.output, /not installed/);
});
test("relative configuration paths are validated against the daemon working directory, not the caller cwd", async t => {
  const h = fixture(t);
  h.deps.cwd = h.home;
  fs.appendFileSync(h.envFile, `DEFAULT_CWD=workspace\nALLOWED_CWD_ROOTS=${h.repo}\nSTATE_FILE=state/state.json\nAGY_BINARY=./bin/agy\n`);
  h.replies.set(resolve(h.repo, "bin/agy"), { code: 0, stdout: "agy 1.5.15" });
  const before = snapshot(h.root);
  assert.equal((await h.call("doctor")).exitCode, 0);
  assert.ok(h.calls.some(c => c.binary === resolve(h.repo, "bin/agy")));
  assert.equal(snapshot(h.root), before);
});

for (const platform of ["darwin", "linux"]) {
  test(`${platform}: quiet doctor is exactly the sentinel only when entirely clean`, async t => {
    const h = fixture(t, platform);
    fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "fixture");
    fs.mkdirSync(resolve(h.home, ".wanda/workspace"), { recursive: true });
    let result = await h.call("doctor", "--quiet-if-clean");
    assert.deepEqual(result, { exitCode: 0, output: "[[NO_NOTIFY]]" });
    fs.chmodSync(h.envFile, 0o644);
    result = await h.call("doctor", "--quiet-if-clean");
    assert.equal(result.exitCode, 0); assert.match(result.output, /\[WARN\]/); assert.match(result.output, /\[OK\] Node/);
    fs.chmodSync(h.envFile, 0o600);
    const stateFile = resolve(h.home, ".wanda/state/state.json"), guard = new RestartGuard(stateFile, { log: () => {} });
    guard.failure(); guard.failure(); guard.failure();
    for (const args of [["doctor", "--quiet-if-clean"], ["status"]]) {
      result = await h.call(...args); assert.equal(result.exitCode, 1); assert.match(result.output, /\[FAIL\] Restart circuit breaker tripped/);
    }
    for (const command of ["start", "restart", "install"]) {
      guard.failure(); guard.failure(); guard.failure();
      const before = fs.readFileSync(restartGuardPath(stateFile), "utf8");
      assert.equal((await h.call(command, "--dry-run")).exitCode, 0);
      assert.equal(fs.readFileSync(restartGuardPath(stateFile), "utf8"), before);
      assert.equal((await h.call(command)).exitCode, 0);
      assert.deepEqual(guard.inspect()?.failures, []); assert.equal(guard.inspect()?.trippedAt, undefined);
    }
    fs.writeFileSync(restartGuardPath(stateFile), "invalid");
    result = await h.call("doctor", "--quiet-if-clean"); assert.equal(result.exitCode, 0); assert.match(result.output, /\[WARN\] restart-guard/);
    assert.equal((await h.call("restart")).exitCode, 0); assert.equal(fs.readFileSync(restartGuardPath(stateFile), "utf8"), "invalid");
  });
  test(`${platform}: doctor warns for absent knowledge allowlist skills without blocking startup`, async t => {
    const h = fixture(t, platform), knowledge = resolve(h.home, "knowledge");
    fs.mkdirSync(resolve(knowledge, ".agents/skills/present"), { recursive: true });
    fs.writeFileSync(resolve(knowledge, ".agents/skills/present/SKILL.md"), "present");
    fs.appendFileSync(h.envFile, `KNOWLEDGE_ROOT=${knowledge}\nKNOWLEDGE_SKILLS=present,missing\n`);
    const before = snapshot(h.root), result = await h.call("doctor", "--quiet-if-clean");
    assert.equal(result.exitCode, 0); assert.match(result.output, /\[WARN\] KNOWLEDGE_SKILLS specified skill missing on disk: missing/);
    assert.doesNotMatch(result.output, /missing on disk: present/); assert.equal(snapshot(h.root), before);
    assert.equal((await h.call("install", "--dry-run")).exitCode, 0);
  });
}
test("quiet-if-clean rejects every other service command and duplicate doctor flag", () => {
  for (const command of ["install", "uninstall", "start", "stop", "restart", "status", "logs"]) assert.throws(() => parseArgs([command, "--quiet-if-clean"]));
  assert.throws(() => parseArgs(["doctor", "--quiet-if-clean", "--quiet-if-clean"]));
});
test("restart, shutdown and PID reuse events keep errors but hide secrets", () => {
  for (const event of ["restart_circuit_open", "restart_guard_state_invalid", "pid_reuse_avoided", "shutdown_failed"]) {
    const text = safeLogs(JSON.stringify({ event, pid: 42, secret: token, error: "raw" }), 1);
    assert.deepEqual(JSON.parse(text), { event, pid: 42, secret: "[redacted]", error: "raw" });
  }
});

for (const platform of ["darwin", "linux"]) {
  test(`${platform}: incomplete credentials do not block status or read-only service plans`, async t => {
    const h = fixture(t, platform);
    fs.writeFileSync(h.envFile, "TELEGRAM_BOT_TOKEN=\nTELEGRAM_ALLOWED_USER_IDS=\n", { mode: 0o600 });
    const before = snapshot(h.root);
    const status = await h.call("status");
    assert.equal(status.exitCode, 0, status.output);
    assert.match(status.output, /User service configuration not installed/);
    assert.match(status.output, platform === "darwin" ? /PID=42/ : /State=active/);
    assert.doesNotMatch(status.output, /Configuration.*invalid/);
    h.calls.length = 0;
    for (const command of ["start", "restart", "status"]) {
      const result = await h.call(command, "--dry-run");
      assert.equal(result.exitCode, 0, result.output); assert.match(result.output, /Run:/);
      assert.equal(snapshot(h.root), before);
    }
    assert.deepEqual(h.calls, []);
    // Doctor/install still require complete credentials, including in dry-run mode.
    for (const command of ["doctor", "install"]) assert.equal((await h.call(command, "--dry-run")).exitCode, 1);
  });
  test(`${platform}: start/restart reset safely isolated state without requiring a Telegram token`, async t => {
    const h = fixture(t, platform), stateFile = resolve(h.repo, "state/state.json");
    fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "fixture");
    // Relative paths belong to the daemon repo, not the caller's cwd.
    h.deps.cwd = h.home;
    fs.writeFileSync(h.envFile, `TELEGRAM_BOT_TOKEN=\nTELEGRAM_ALLOWED_USER_IDS=\nDEFAULT_CWD=workspace\nSTATE_FILE=state/state.json\nALLOWED_CWD_ROOTS=${h.repo}\n`, { mode: 0o600 });
    const guard = new RestartGuard(stateFile, { log: () => {} });
    for (const command of ["start", "restart"]) {
      guard.failure(); guard.failure(); guard.failure();
      const status = await h.call("status");
      assert.equal(status.exitCode, 1); assert.match(status.output, /Restart circuit breaker tripped/);
      assert.match(status.output, platform === "darwin" ? /PID=42/ : /State=active/);
      const before = snapshot(h.root); h.calls.length = 0;
      const dry = await h.call(command, "--dry-run");
      assert.equal(dry.exitCode, 0); assert.match(dry.output, /Run:/);
      assert.equal(snapshot(h.root), before); assert.deepEqual(h.calls, []);
      const result = await h.call(command);
      assert.equal(result.exitCode, 0, result.output); assert.ok(h.serviceCalls().length);
      assert.deepEqual(guard.inspect()?.failures, []); assert.equal(guard.inspect()?.trippedAt, undefined);
    }
  });
  test(`${platform}: invalid isolation skips guard access but retains operational controls`, async t => {
    const h = fixture(t, platform), workspace = resolve(h.home, "workspace"), stateFile = resolve(workspace, "state.json");
    fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "fixture");
    fs.writeFileSync(h.envFile, `TELEGRAM_BOT_TOKEN=\nDEFAULT_CWD=${workspace}\nSTATE_FILE=${stateFile}\n`, { mode: 0o600 });
    const guard = new RestartGuard(stateFile, { log: () => {} }); guard.failure(); guard.failure(); guard.failure();
    const before = snapshot(h.root);
    for (const command of ["start", "restart", "status"]) for (const flags of [[], ["--dry-run"]]) {
      const result = await h.call(command, ...flags);
      assert.equal(result.exitCode, 0, result.output); assert.doesNotMatch(result.output, /Restart circuit|Configuration.*invalid/);
      assert.equal(snapshot(h.root), before);
    }
    assert.ok(guard.inspect()?.trippedAt, "unsafe state must never be reset");
    fs.unlinkSync(h.envFile);
    for (const command of ["start", "restart", "status"]) assert.equal((await h.call(command)).exitCode, 0);
    assert.ok(guard.inspect()?.trippedAt, "missing env must not guess a state location");
  });
}

test("macOS logs seek only the required tail blocks and preserve lines across UTF-8 boundaries", async t => {
  const h = fixture(t), block = 64 * 1024, reads: [number, number][] = [];
  fs.mkdirSync(dirname(h.logFile), { recursive: true });
  const prefix = "x".repeat(12 * block);
  h.deps.fs.readSync = ((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
    if (position !== null) reads.push([position, length]);
    return fs.readSync(fd, buffer, offset, length, position);
  }) as typeof fs.readSync;
  fs.writeFileSync(h.logFile, prefix + "\nignored\r\nfirst\r\nlast\n");
  const size = fs.statSync(h.logFile).size;
  assert.deepEqual(await h.call("logs", "--lines", "2"), { exitCode: 0, output: "first\nlast" });
  assert.deepEqual(reads.splice(0), [[size - block, block]]);

  // The last block starts inside the first character of the final line.
  const line = "界" + "a".repeat(block - 2);
  fs.writeFileSync(h.logFile, prefix + "\nprevious\n" + line);
  assert.equal((await h.call("logs", "--lines", "1")).output, line);
  assert.deepEqual(reads.splice(0).map(([, length]) => length), [block, block]);

  const single = "文".repeat(250_000);
  fs.writeFileSync(h.logFile, single);
  const tail = readLogTail(h.logFile, 1, h.deps.fs)!;
  assert.deepEqual(reads, Array.from({ length: 8 }, (_, i) => [Buffer.byteLength(single) - (i + 1) * block, block]));
  assert.equal(tail, "[truncated oversized log line omitted]");
  assert.equal(readLogTail(h.logFile, 0, h.deps.fs), "");
  assert.equal(readLogTail(h.logFile, 1, h.deps.fs, 0), "");
  fs.writeFileSync(h.logFile, "partial\n完整\n");
  assert.equal(readLogTail(h.logFile, 2, h.deps.fs, 10), "完整\n");
  assert.equal((await h.call("logs", "--lines", "2")).output, "partial\n完整");
  fs.writeFileSync(h.logFile, "");
  assert.deepEqual(await h.call("logs"), { exitCode: 0, output: "" });
});

test("macOS logs omit oversized lines whose sensitive field prefix is outside the window", async t => {
  const h = fixture(t);
  fs.mkdirSync(dirname(h.logFile), { recursive: true });
  for (const ending of ["", "\n", "\r\n"]) {
    fs.writeFileSync(h.logFile, 'password="' + "x".repeat(600 * 1024) + 'FAKE_VALUE"' + ending);
    const result = await h.call("logs", "--lines", "1");
    assert.equal(result.exitCode, 0);
    assert.ok(!result.output.includes("FAKE_VALUE"));
    assert.equal(result.output, "[truncated oversized log line omitted]");
  }
});

test("macOS logs mask an orphan PEM tail and still redact later complete blocks", async t => {
  const h = fixture(t);
  fs.mkdirSync(dirname(h.logFile), { recursive: true });
  const second = "-----BEGIN RSA PRIVATE KEY-----\nFAKE_SECOND_BODY\n-----END RSA PRIVATE KEY-----\n";
  for (const size of [64 * 1024, 512 * 1024]) {
    // The opener ends just before the window. With no second block, four LFs force the full 512 KiB read.
    const extra = size === 64 * 1024 ? second + "finished\n" : "";
    const suffix = "\nFAKE_FIRST_BODY\n-----END PRIVATE KEY-----\nresumed\n" + extra;
    const window = "x".repeat(size - Buffer.byteLength(suffix)) + suffix;
    fs.writeFileSync(h.logFile, "-----BEGIN PRIVATE KEY-----\n" + window);
    const result = await h.call("logs", "--lines", "4");
    assert.equal(result.exitCode, 0);
    assert.doesNotMatch(result.output, /FAKE_FIRST_BODY|FAKE_SECOND_BODY|PRIVATE KEY/);
    assert.equal(result.output, "[redacted]\nresumed" + (extra ? "\n[credential hidden]\nfinished" : ""));
  }
  fs.writeFileSync(h.logFile, "x".repeat(64 * 1024) + "\nstarted\n" + second + "finished\n");
  assert.equal((await h.call("logs", "--lines", "3")).output, "started\n[credential hidden]\nfinished");
});

test("macOS logs reject non-files, symlinks and changed descriptors, and handle short reads", async t => {
  const h = fixture(t);
  fs.mkdirSync(dirname(h.logFile), { recursive: true });
  fs.symlinkSync(h.envFile, h.logFile);
  assert.equal((await h.call("logs")).exitCode, 1);
  assert.equal((await h.call("logs", "--log-file", h.home)).exitCode, 1);
  fs.unlinkSync(h.logFile);
  fs.writeFileSync(h.logFile, "first\nsecond");
  const io = h.deps.fs;
  io.readSync = ((fd: number, buffer: Buffer, offset: number, length: number, position: number) =>
    fs.readSync(fd, buffer, offset, Math.min(length, 2), position)) as typeof fs.readSync;
  assert.equal(readLogTail(h.logFile, 2, io), "first\nsecond");
  const close = t.mock.method(io, "closeSync");
  io.readSync = () => 0;
  assert.throws(() => readLogTail(h.logFile, 2, io), /truncated/);
  io.openSync = () => fs.openSync(h.envFile, "r");
  assert.throws(() => readLogTail(h.logFile, 2, io), /changed/);
  assert.equal(close.mock.callCount(), 2);
});

test("macOS doctor warns only above 20 MiB and never modifies the selected log", async t => {
  const h = fixture(t), limit = 20 * 1024 * 1024;
  fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "fixture");
  fs.mkdirSync(resolve(h.home, ".wanda/workspace"), { recursive: true });
  const log = resolve(h.home, "custom.log");
  const doctor = () => h.call("doctor", "--quiet-if-clean", "--log-file", log);
  const clean = { exitCode: 0, output: "[[NO_NOTIFY]]" };
  assert.deepEqual(await doctor(), clean);
  fs.writeFileSync(log, "fixture");
  fs.truncateSync(log, limit);
  assert.deepEqual(await doctor(), clean);
  fs.truncateSync(log, limit + 1024 * 1024);
  const before = fs.statSync(log), result = await doctor();
  assert.equal(result.exitCode, 0);
  assert.equal(result.hasWarnings, true);
  assert.match(result.output, /\[WARN\] Service log is 21\.0 MiB .*truncating/);
  assert.deepEqual(fs.statSync(log), before);
  assert.deepEqual(await h.call("doctor", "--quiet-if-clean"), clean);
  fs.mkdirSync(dirname(h.logFile), { recursive: true });
  fs.symlinkSync(log, h.logFile);
  assert.deepEqual(await h.call("doctor", "--quiet-if-clean"), clean);
});

test("safeLogs returns actual last lines including stack traces and redacts known and patterned secrets", async () => {
  const { registerSecret } = await import("../src/logger.js");
  registerSecret(otherSecret);
  const stack = "    at run (/workspace/index.js:18:3)";
  const logs = safeLogs(`omit\nError: ${otherSecret} ${token} password='hidden value'\n${stack}\n`, 2);
  assert.equal(logs.split("\n").length, 2);
  assert.ok(logs.startsWith("Error:") && logs.endsWith(stack));
  assert.doesNotMatch(logs, /omit|TEST_ONLY|hidden value/);
  assert.doesNotMatch(safeLogs("123456:TEST_ONLY_TOKEN", 1), /TEST_ONLY_TOKEN/);
  const unknown = '{"event":"unknown","reason":"bad config"}';
  assert.equal(safeLogs(unknown, 1), unknown);
  assert.doesNotMatch(safeLogs("Authorization: Bearer test-opaque-key\nAPI_KEY=unsafe", 2), /test-opaque-key|unsafe/);
});

for (const platform of ["darwin", "linux"]) test(platform + " command failures include redacted stderr", async t => {
  const h = fixture(t, platform);
  h.replies.set(platform === "darwin" ? "launchctl" : "systemctl", {
    code: 5, stdout: "", stderr: `Permission denied: ${token} ${otherSecret} password=not-for-display`,
  });
  for (const action of ["restart", "status"]) {
    const result = await h.call(action);
    assert.equal(result.exitCode, 1); assert.match(result.output, /Permission denied/);
    assert.doesNotMatch(result.output, /not-for-display|TEST_ONLY/);
  }
});
for (const command of ["stop", "uninstall"]) for (const scenario of ["running", "loaded", "unknown", "absent"]) {
  test(`macOS ${command}: failed bootout is verified (${scenario})`, async t => {
    const h = fixture(t); fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "original");
    h.deps.run = (_binary, args) => {
      if (args[0] === "bootout") return { code: 1, stdout: "" };
      if (args[0] === "list" && args.length === 2) return scenario === "running" ? { code: 0, stdout: '"PID" = 42;' }
        : scenario === "loaded" ? { code: 0, stdout: '"LastExitStatus" = 0;' } : { code: 3, stdout: "" };
      if (args[0] === "list") return scenario === "absent" ? { code: 0, stdout: "PID\tStatus\tLabel\n-\t0\tother.service\n" } : { code: 1, stdout: "" };
      assert.fail("unexpected service call");
    };
    assert.equal((await h.call(command)).exitCode, scenario === "absent" ? 0 : 1);
    assert.equal(fs.existsSync(h.target), !(scenario === "absent" && command === "uninstall"));
  });
}
test("Linux disable --now failure retains the unit, including ambiguous not-loaded failures", async t => {
  const h = fixture(t, "linux"); fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "original");
  h.replies.set("systemctl", { code: 1, stdout: "unit not loaded" });
  assert.equal((await h.call("uninstall")).exitCode, 1);
  assert.equal(fs.readFileSync(h.target, "utf8"), "original");
  assert.deepEqual(h.serviceCalls(), [["systemctl", "--user", "disable", "--now", "wanda.service"]]);
});
test("Linux already absent service uninstalls idempotently after successful disable", async t => {
  const h = fixture(t, "linux"); assert.equal((await h.call("uninstall")).exitCode, 0); assert.equal(fs.existsSync(h.target), false);
});


test("macOS stop accepts unrelated launchctl labels with spaces and compares the entire label", async t => {
  const h = fixture(t); fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "original");
  h.deps.run = (_binary, args) => args[0] === "list" && args.length === 1
    ? { code: 0, stdout: "PID\tStatus\tLabel\n42\t0\tThird Party App\n-\t0\tOther App " + h.label + "\n" }
    : { code: 3, stdout: "" };
  assert.equal((await h.call("uninstall")).exitCode, 0); assert.equal(fs.existsSync(h.target), false);
});

test("bot startup raises the Happy Eyeballs timeout from 250 ms but preserves a larger default", async t => {
  const original = net.getDefaultAutoSelectFamilyAttemptTimeout();
  t.after(() => net.setDefaultAutoSelectFamilyAttemptTimeout(original));
  net.setDefaultAutoSelectFamilyAttemptTimeout(250);
  const { main } = await import("../src/app.js");
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 250);

  // Stop before config, CLI or Telegram initialization.
  const home = temp(t), state = resolve(home, "state/state.json");
  const guard = new RestartGuard(state);
  guard.failure(); guard.failure(); assert.equal(guard.failure(), 0);
  const launch = { home, baseDir: home, env: { STATE_FILE: state } };
  assert.equal(await main(undefined, launch), 0);
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 2000);
  net.setDefaultAutoSelectFamilyAttemptTimeout(3000);
  assert.equal(await main(undefined, launch), 0);
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 3000);
});

test("probeTelegramApi verifies HEAD https://api.telegram.org/ without credentials, classifies status codes, destroys once and handles late/secondary errors", async t => {
  const original = net.getDefaultAutoSelectFamilyAttemptTimeout();
  t.after(() => net.setDefaultAutoSelectFamilyAttemptTimeout(original));
  net.setDefaultAutoSelectFamilyAttemptTimeout(250);
  const { EventEmitter } = await import("node:events");
  type Capture = {
    url: unknown;
    opts: Record<string, unknown>;
    destroyCalls: number;
    resumed: boolean;
  };
  const runCase = async (
    mode: "response" | "error" | "timeout" | "hang" | "throw-request" | "throw-end" | "timeout-then-double-error" | "response-then-error",
    statusCode?: number,
    timeoutMs?: number,
  ) => {
    const capture: Capture = { url: undefined, opts: {}, destroyCalls: 0, resumed: false };
    const requestFn = ((url: unknown, opts: Record<string, unknown>, cb?: (res: { statusCode?: number; resume: () => void }) => void) => {
      capture.url = url;
      capture.opts = opts;
      if (mode === "throw-request") throw new Error("sync request failure");
      const req = Object.assign(new EventEmitter(), {
        destroy() { capture.destroyCalls++; },
        end() {
          if (mode === "throw-end") throw new Error("sync end failure");
          if (mode === "response" || mode === "response-then-error") {
            cb?.({ statusCode, resume: () => { capture.resumed = true; } });
            if (mode === "response-then-error") {
              req.emit("error", new Error("late ECONNRESET"));
              req.emit("error", new Error("secondary socket error"));
            }
          } else if (mode === "error") {
            req.emit("error", new Error("CERT_HAS_EXPIRED"));
            req.emit("error", new Error("secondary error after teardown"));
          } else if (mode === "timeout") {
            req.emit("timeout");
          } else if (mode === "timeout-then-double-error") {
            req.emit("timeout");
            req.emit("error", new Error("late ECONNRESET after timeout"));
            req.emit("error", new Error("secondary error after timeout"));
          }
        },
      });
      return req;
    }) as unknown as Parameters<typeof probeTelegramApi>[1];

    const expectedAttemptMs = Math.max(2000, net.getDefaultAutoSelectFamilyAttemptTimeout());
    const outcome = await probeTelegramApi(timeoutMs, requestFn);
    // Validate captured request args outside probeTelegramApi's try/catch so assertion failures cannot be swallowed.
    assert.equal(capture.url, "https://api.telegram.org/");
    assert.equal(capture.opts.method, "HEAD");
    assert.equal(capture.opts.agent, false);
    assert.equal(capture.opts.timeout, timeoutMs ?? 5000);
    assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), expectedAttemptMs);
    assert.equal(capture.opts.autoSelectFamilyAttemptTimeout, expectedAttemptMs);
    assert.equal(capture.opts.headers, undefined);
    assert.equal(capture.opts.auth, undefined);
    return { outcome, capture };
  };

  for (const code of [200, 204, 301, 302]) {
    const res = await runCase("response", code);
    assert.equal(res.outcome, "reachable", `status ${code}`);
    assert.equal(res.capture.resumed, true);
    assert.equal(res.capture.destroyCalls, 1);
  }
  net.setDefaultAutoSelectFamilyAttemptTimeout(3000);
  for (const code of [undefined, 403, 407, 429, 500, 502, 503, 504]) {
    const res = await runCase("response", code);
    assert.equal(res.outcome, "http_error", `status ${String(code)}`);
    assert.equal(res.capture.resumed, true);
    assert.equal(res.capture.destroyCalls, 1);
  }

  for (const mode of ["error", "timeout", "timeout-then-double-error", "throw-end"] as const) {
    const res = await runCase(mode);
    assert.equal(res.outcome, "unreachable", mode);
    assert.equal(res.capture.destroyCalls, 1, mode);
  }

  const respLateErr = await runCase("response-then-error", 302);
  assert.equal(respLateErr.outcome, "reachable");
  assert.equal(respLateErr.capture.destroyCalls, 1);

  const throwReq = await runCase("throw-request");
  assert.equal(throwReq.outcome, "unreachable");
  assert.equal(throwReq.capture.destroyCalls, 0);

  // Explicit outer deadline ensures hang test never relies solely on unref'd production timers.
  const hang = await Promise.race([
    runCase("hang", undefined, 30),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("hang probe did not settle")), 1000)),
  ]);
  assert.equal(hang.outcome, "unreachable");
  assert.equal(hang.capture.destroyCalls, 1);
});

for (const platform of ["darwin", "linux"] as const) {
  test(`${platform}: doctor reports Telegram API connectivity, honors --quiet-if-clean and --dry-run, and isolates probe errors`, async t => {
    const h = fixture(t, platform);
    fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "fixture unit");
    fs.mkdirSync(resolve(h.home, ".wanda/workspace"), { recursive: true });
    fs.mkdirSync(resolve(h.home, ".wanda/state"), { recursive: true });
    fs.writeFileSync(resolve(h.home, ".wanda/state/state.json"), "{}", { mode: 0o600 });

    const okRes = await runService(["doctor", "--quiet-if-clean", "--env-file", h.envFile], {
      ...h.deps,
      checkTelegramReachable: async () => "reachable",
    });
    assert.equal(okRes.exitCode, 0, okRes.output);
    assert.equal(okRes.output, "[[NO_NOTIFY]]");
    assert.equal(okRes.hasWarnings, undefined);

    const verboseOk = await runService(["doctor", "--env-file", h.envFile], {
      ...h.deps,
      checkTelegramReachable: async () => "reachable",
    });
    assert.equal(verboseOk.exitCode, 0);
    assert.match(verboseOk.output, /\[OK\] Telegram API \(api\.telegram\.org\) reachable/);

    const httpWarn = await runService(["doctor", "--quiet-if-clean", "--env-file", h.envFile], {
      ...h.deps,
      checkTelegramReachable: async () => "http_error",
    });
    assert.equal(httpWarn.exitCode, 0);
    assert.equal(httpWarn.hasWarnings, true);
    assert.match(httpWarn.output, /\[WARN\] Telegram API \(api\.telegram\.org\) returned an unexpected HTTP status; check your network environment/);

    const warnRes = await runService(["doctor", "--quiet-if-clean", "--env-file", h.envFile], {
      ...h.deps,
      checkTelegramReachable: async () => "unreachable",
    });
    assert.equal(warnRes.exitCode, 0);
    assert.equal(warnRes.hasWarnings, true);
    assert.match(warnRes.output, /\[WARN\] Telegram API \(api\.telegram\.org\) unreachable; check your network environment/);

    const throwRes = await runService(["doctor", "--env-file", h.envFile], {
      ...h.deps,
      checkTelegramReachable: async () => { throw new Error(`internal ${token}`); },
    });
    assert.equal(throwRes.exitCode, 0);
    assert.equal(throwRes.hasWarnings, true);
    assert.match(throwRes.output, /\[WARN\] Telegram API \(api\.telegram\.org\) unreachable/);
    assert.match(throwRes.output, /\[OK\] User service/);
    assert.ok(!throwRes.output.includes(token));

    let called = 0;
    const dryRes = await runService(["doctor", "--dry-run", "--env-file", h.envFile], {
      ...h.deps,
      checkTelegramReachable: async () => { called++; return "unreachable"; },
    });
    assert.equal(dryRes.exitCode, 0);
    assert.equal(called, 0);
    assert.match(dryRes.output, /Check: Telegram API \(api\.telegram\.org\) connectivity \(deferred in doctor dry-run\)/);
  });
}

test("doctor keeps process network defaults for Telegram but never forwards NODE_OPTIONS to child probes", async t => {
  const h = fixture(t), original = net.getDefaultAutoSelectFamilyAttemptTimeout();
  t.after(() => net.setDefaultAutoSelectFamilyAttemptTimeout(original));
  net.setDefaultAutoSelectFamilyAttemptTimeout(3000);
  fs.appendFileSync(h.envFile, "NODE_OPTIONS=--network-family-autoselection-attempt-timeout=4500\n");
  let attempt: unknown;
  const request = ((_url: unknown, opts: Record<string, unknown>) => {
    attempt = opts.autoSelectFamilyAttemptTimeout;
    throw new Error("offline");
  }) as unknown as Parameters<typeof probeTelegramApi>[1];
  h.deps.checkTelegramReachable = () => probeTelegramApi(undefined, request);
  const result = await h.call("doctor", "--env-file", h.envFile);
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(attempt, 3000);
  assert.ok(h.calls.length > 0);
  assert.ok(h.calls.every(call => call.env.NODE_OPTIONS === undefined));
});

test("doctor diagnoses stale and unsafe instance locks without reclaiming them", async t => {
  const h = fixture(t), path = resolve(h.home, ".wanda/state/wanda.lock");
  fs.mkdirSync(dirname(path), { recursive: true });
  for (const [body, expected] of [[JSON.stringify({ pid: 2147483647, createdAt: new Date().toISOString() }), /Stale wanda\.lock/],
    ["malformed", /Unsafe or unreadable wanda\.lock/]] as const) {
    fs.writeFileSync(path, body, { mode: 0o600 });
    const result = await h.call("doctor", "--dry-run");
    assert.match(result.output, expected);
    assert.equal(fs.readFileSync(path, "utf8"), body);
  }
});

test("doctor accepts a system alias above the dotenv directory, not a linked containing directory", async t => {
  const h = fixture(t), alias = resolve(h.root, "alias");
  fs.symlinkSync(h.root, alias);
  const doctor = (file: string) => h.call("doctor", "--dry-run", "--env-file", file);
  assert.match((await doctor(resolve(alias, "repo/.env"))).output, /\[OK\] \.env readable/);
  const linked = resolve(h.root, "linked");
  fs.symlinkSync(h.repo, linked);
  assert.match((await doctor(resolve(linked, ".env"))).output, /\[FAIL\] \.env readable/);
});

test("doctor identifies obsolete schedule fields without disclosing values", async t => {
  const h = fixture(t), cwd = resolve(h.home, ".wanda/workspace");
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(resolve(cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [
    { id: "daily", prompt: "private body", model: "private model", everyMinutes: 1 }] }));
  const result = await h.call("doctor", "--dry-run");
  assert.equal(result.exitCode, 1); assert.match(result.output, /schedules.json:.*daily.*obsolete fields model/);
  assert.doesNotMatch(result.output, /private body|private model/);
});

test("unexpected service failures retain the diagnostic without leaking secrets", async t => {
  const h = fixture(t);
  h.deps.sleep = async () => { throw new Error("bootstrap retry interrupted " + token); };
  h.replies.set("launchctl", { code: 1, stdout: "" });
  const result = await h.call("install");
  assert.equal(result.exitCode, 1); assert.match(result.output, /bootstrap retry interrupted/);
});

for (const command of ["status", "restart", "logs", "doctor"]) test("Linux missing user bus: " + command, async t => {
  const h = fixture(t, "linux"), binary = command === "logs" ? "journalctl" : "systemctl";
  h.replies.set(binary, { code: 1, stdout: "", stderr: "Failed to connect to bus: No medium found\n" +
    [token, ids, otherSecret, "password=hidden-bus-value"].join(" ") });
  const result = await h.call(command);
  assert.equal(result.exitCode, command === "doctor" ? 0 : 1, result.output);
  assert.match(result.output, /Failed to connect to bus: No medium found/);
  assert.doesNotMatch(result.output, /hidden-bus-value/);
  if (command === "doctor") assert.match(result.output, /\[WARN\] User service Failed to connect/);
  for (const call of h.calls.filter(c => c.binary === binary)) {
    assert.equal(call.args[0], "--user"); assert.equal(call.env.XDG_RUNTIME_DIR, undefined);
    assert.equal(call.env.DBUS_SESSION_BUS_ADDRESS, undefined);
  }
});

test("Linux forwards the user bus but no credentials to systemctl and journalctl", async t => {
  const h = fixture(t, "linux");
  const bus = { XDG_RUNTIME_DIR: resolve(h.home, "run"), DBUS_SESSION_BUS_ADDRESS: "unix:path=" + resolve(h.home, "run/bus") };
  Object.assign(h.deps.env, bus, { GEMINI_API_KEY: otherSecret, WANDA_RUNTIME_ROUTE: "private", EXTRA_API_KEY: otherSecret });
  for (const command of ["status", "logs", "restart"]) assert.equal((await h.call(command)).exitCode, 0);
  assert.deepEqual(h.calls.map(c => c.binary), ["systemctl", "journalctl", "systemctl", "systemctl"]);
  for (const call of h.calls) {
    assert.equal(call.args[0], "--user");
    assert.deepEqual(call.env, { HOME: h.home, PATH: h.deps.env.PATH, ...bus });
  }
});

for (const [state, code] of [["active", 0], ["inactive", 3], ["failed", 3], ["activating", 3],
  ["deactivating", 3], ["reloading", 0], ["unrecognized", 4]] as const)
  test("Linux status summarizes " + state + " independently of the manager exit code", async t => {
    const h = fixture(t, "linux");
    h.replies.set("systemctl", { code, stdout: "  Active: " + state + " (fixture)\n" + token + " private-log" });
    const result = await h.call("status");
    assert.equal(result.exitCode, code ? 1 : 0);
    assert.ok(result.output.includes((code ? "[FAIL]" : "[OK]") + " User service State=" + (state === "unrecognized" ? "unknown" : state)));
    assert.doesNotMatch(result.output, /private-log/);
    assert.deepEqual(h.serviceCalls(), [["systemctl", "--user", "status", "wanda.service", "--no-pager"]]);
  });

for (const command of ["install", "start", "restart", "enable failure"]) test("Linux reset-failed is best effort: " + command, async t => {
  const h = fixture(t, "linux"), run = h.deps.run;
  if (command === "start") { fs.mkdirSync(dirname(h.target), { recursive: true }); fs.writeFileSync(h.target, "unit"); }
  h.deps.run = (binary, args, env) => {
    const normal = run(binary, args, env);
    if (binary === "systemctl" && args[1] === "reset-failed") return { code: 1, stdout: "", stderr: "Unit not loaded" };
    if (command === "enable failure" && args[1] === "enable") return { code: 5, stdout: "", stderr: "Enable denied " + token };
    return normal;
  };
  const install = command === "install" || command === "enable failure";
  const result = await h.call(install ? "install" : command);
  assert.deepEqual(h.serviceCalls(), [
    ...(install ? [["systemctl", "--user", "daemon-reload"]] : []),
    ["systemctl", "--user", "reset-failed", "wanda.service"],
    ["systemctl", "--user", ...(install ? ["enable", "--now"] : [command]), "wanda.service"],
  ]);
  assert.equal(result.exitCode, command === "enable failure" ? 1 : 0, result.output);
  if (install) {
    const unit = fs.readFileSync(h.target, "utf8");
    assert.ok(unit.includes(h.envFile)); assert.ok(!unit.includes(token) && !unit.includes(otherSecret));
  }
  if (command === "enable failure") {
    assert.match(result.output, /systemctl failed \(exit 5\): Enable denied/);
    assert.doesNotMatch(result.output, /Install completed/);
  }
});
