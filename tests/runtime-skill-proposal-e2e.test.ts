import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { SkillProposalService } from "../src/bridge/skills/proposals.js";
import { resolveProfileLayout } from "../src/profiles.js";
import { temp } from "./helpers.js";

test("old --env-file daemon → Claude → nested CLI → Telegram approval → one Skills Delta, independent of shell cwd", t => {
  const home = temp(t), root = resolve(home, ".wanda"), trace = resolve(home, "trace");
  mkdirSync(resolve(home, "external"));
  const binary = resolve(home, "claude");
  writeFileSync(binary, `#!/bin/sh
if [ "$1" = --version ]; then echo 2.1.346; exit 0; fi
exec "${process.execPath}" "${resolve("tests/fixture-claude.mjs")}" "${trace}" runtime "$@"
`, { mode: 0o700 });
  function configure(name: string) {
    const p = resolveProfileLayout(root, name);
    mkdirSync(p.workspace, { recursive: true }); mkdirSync(dirname(p.stateFile));
    writeFileSync(p.envFile, `DEFAULT_CWD=${p.workspace}
STATE_FILE=${p.stateFile}
AGENT_BACKEND=claude
CLAUDE_BINARY=${binary}
TELEGRAM_BOT_TOKEN=42:offline-only
TELEGRAM_ALLOWED_USER_IDS=9988776655
AUTO_SEED_SKILL_MANAGER=false
MESSAGE_BATCH_MS=0
BOT_LOCALE=en
CRON_ENABLED=false
`, { mode: 0o600 });
    return { ...p, proposals: resolve(dirname(p.stateFile), "skill-proposals.json") };
  }
  const primary = configure("default"), stark = configure("stark"), pepper = configure("pepper");
  const foreign = new SkillProposalService({ defaultCwd: primary.workspace, stateFile: primary.stateFile, allowedRoots: [home] })
    .propose({ action: "create", name: "foreign", rationale: "other bot", content: "---\nname: foreign\ndescription: Other bot\n---\nHello.\n" });
  assert.equal(foreign.kind, "ok");
  const original = readFileSync(primary.proposals);
  const run = spawnSync(process.execPath, ["--env-file=" + stark.envFile, "--import", "tsx", "--import", "./tests/fixture-runtime-telegram.mjs", "src/index.ts"], {
    env: { HOME: home, PATH: process.env.PATH, FOREIGN_ID: foreign.proposal!.proposalId }, timeout: 45000, encoding: "utf8",
  });
  const stages = resolve(home, "stages");
  assert.equal(run.status, 0, existsSync(stages) ? readFileSync(stages, "utf8") : "daemon failed before polling");
  assert.equal(readFileSync(resolve(home, "completed"), "utf8"), "ok");
  const proposals = JSON.parse(readFileSync(stark.proposals, "utf8")).proposals;
  assert.deepEqual(proposals.map((p: {name: string; status: string}) => `${p.name}:${p.status}`).sort(), ["inside:approved", "outside:pending"]);
  assert.match(readFileSync(resolve(stark.workspace, ".agents/skills/inside/SKILL.md"), "utf8"), /Check the route/);
  assert.ok(!existsSync(resolve(stark.workspace, ".agents/skills/outside")));
  assert.deepEqual(readFileSync(primary.proposals), original);
  assert.deepEqual(readdirSync(dirname(primary.stateFile)), ["skill-proposals.json"]);
  assert.deepEqual(readdirSync(dirname(pepper.stateFile)), []);
  for (const dir of [primary.workspace, pepper.workspace, resolve(home, "external")]) assert.deepEqual(readdirSync(dir), []);
  const prompts = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(f => f.type === "user").map(f => f.message.content);
  assert.match(prompts[0], /Session Instructions/);
  assert.match(prompts[2], /Bot Skills Delta[\s\S]*added: inside/);
  assert.equal(prompts[3], "again");
  assert.equal(prompts.filter(p => p.includes("Bot Skills Delta")).length, 1);
});
