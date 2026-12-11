import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { SkillProposalService, type SkillProposalResult } from "../src/bridge/skills/proposals.js";

export const epoch = new Date("2026-06-01T00:00:00.000Z");
export const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
export const body = (name = "demo", text = "Follow this verified reusable procedure and check the result.\n", description = "Offline verified workflow") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${text}`;
export function ok(r: SkillProposalResult) { assert.equal(r.kind, "ok", JSON.stringify(r)); if (r.kind !== "ok") throw new Error(); return r; }
export function error(r: SkillProposalResult, code?: string) { assert.equal(r.kind, "error", JSON.stringify(r)); if (r.kind !== "error") throw new Error(); if (code) assert.equal(r.error, code); return r; }
export function fixture(t: TestContext) {
  const root = mkdtempSync(resolve(fileURLToPath(new URL("../", import.meta.url)), ".skill-lifecycle-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = resolve(root, "brain"), state = resolve(root, "state");
  mkdirSync(cwd, { mode: 0o700 }); mkdirSync(state, { mode: 0o700 });
  const options = { defaultCwd: cwd, stateFile: resolve(state, "state.json"), allowedRoots: [cwd] };
  let clock = epoch.getTime();
  const service = new SkillProposalService(options, { now: () => new Date(clock) });
  const path = (relative = "SKILL.md", name = "demo") => resolve(cwd, ".agents/skills", name, relative);
  const put = (relative = "SKILL.md", content = body(), name = "demo", mode = 0o600) => {
    const target = path(relative, name); mkdirSync(dirname(target), { recursive: true, mode: 0o700 }); writeFileSync(target, content, { mode }); return target;
  };
  const approve = (input: unknown) => { const p = ok(service.propose(input)).proposal!; ok(service.approve(p.proposalId, p.digest)); clock++; return p; };
  return { root, cwd, state, options, service, path, put, approve, advance: (ms = 1) => { clock += ms; },
    read: (relative = "SKILL.md", name = "demo") => readFileSync(path(relative, name), "utf8") };
}
