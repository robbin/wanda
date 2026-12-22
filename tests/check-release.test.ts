import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

type CheckReleaseModule = {
  evaluateRelease(files: Record<string, string>, options?: { tag?: string }): { errors: string[]; version?: string };
  checkRelease(root: string, options?: { tag?: string }): { errors: string[]; version?: string };
};

const scriptPath = resolve("scripts/check-release.mjs");
const mod = (await import(pathToFileURL(scriptPath).href)) as CheckReleaseModule;

function validFiles(version = "3.2.0", minor = "3.2.0") {
  const html = `<article id="v${minor}"><a href="https://github.com/robbin/wanda/releases/tag/v${version}">GitHub</a></article>`;
  return {
    "package.json": JSON.stringify({ version, license: "MIT", packageManager: "pnpm@10.33.2" }),
    "versions.json": JSON.stringify({ current: version, versions: ["3.1.0", version] }),
    LICENSE: "MIT",
    "README.md": "# Wanda",
    "README.zh-CN.md": "# Wanda",
    "AGENTS.md": "# AGENTS",
    "pnpm-lock.yaml": "lockfileVersion: '9.0'",
    "docs/DONE.md": `- [x] Shipped (v${version})`,
    "docs/DONE.zh-CN.md": `- [x] 已发布（v${version}）`,
    "site/changelog/index.html": html,
    "site/zh-CN/changelog/index.html": html,
    "site/zh-TW/changelog/index.html": html,
  };
}

test("evaluateRelease accepts stable, patch-consolidated and prerelease versions", () => {
  assert.deepEqual(mod.evaluateRelease(validFiles("3.2.0", "3.2.0"), { tag: "v3.2.0" }).errors, []);
  assert.deepEqual(mod.evaluateRelease(validFiles("3.2.1", "3.2.0"), { tag: "v3.2.1" }).errors, []);
  assert.deepEqual(mod.evaluateRelease(validFiles("3.3.0-rc.1", "3.3.0"), { tag: "v3.3.0-rc.1" }).errors, []);
});

test("evaluateRelease reports missing files, tag drift and stale changelogs", () => {
  const files = validFiles("3.2.0");
  files["versions.json"] = JSON.stringify({ current: "3.1.1", versions: ["3.1.1"] });
  files["docs/DONE.md"] = "- [x] Old (v3.1.1)";
  files["site/zh-TW/changelog/index.html"] = '<article id="v3.1.0"></article>';
  delete (files as Record<string, string | undefined>)["LICENSE"];

  const { errors } = mod.evaluateRelease(files, { tag: "v3.2.1" });
  assert.ok(errors.some(e => e.includes("LICENSE")));
  assert.ok(errors.some(e => e.includes("--tag v3.2.1")));
  assert.ok(errors.some(e => e.includes("versions.json: current")));
  assert.ok(errors.some(e => e.includes("docs/DONE.md")));
  assert.ok(errors.some(e => e.includes("site/zh-TW/changelog/index.html")));
});

test("check-release CLI passes on the repository root and rejects invalid flags", () => {
  const ok = spawnSync(process.execPath, [scriptPath], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /metadata, DONE logs and trilingual changelogs OK/);

  const bad = spawnSync(process.execPath, [scriptPath, "--bad"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Usage:/);
});
