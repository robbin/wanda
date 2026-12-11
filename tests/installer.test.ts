import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, lstatSync, readdirSync, readlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { temp } from "./helpers.js";

const installer = resolve("install.sh");
const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
function fixture(t: TestContext, manager: "pnpm" | "corepack" | "npm" = "pnpm") {
  const root = temp(t), bin = resolve(root, "bin"), home = resolve(root, "home"), app = resolve(home, ".wanda/app");
  const checkout = resolve(root, "checkout"), trace = resolve(root, "trace"), archive = resolve(root, "release.tar.gz"), sums = resolve(root, "sums");
  mkdirSync(bin); mkdirSync(app, { recursive: true }); writeFileSync(resolve(app, "old-runtime"), "preserve me");
  writeFileSync(trace, "");
  // An explicit PATH prevents tests from invoking the real curl/git/package managers.
  for (const name of ["bash", "uname", "mktemp", "rm", "mkdir", "chmod", "mv", "ln", "basename", "awk", "cat", "cp", "tar", "gzip", "shasum"])
    symlinkSync(execFileSync("which", [name], { encoding: "utf8" }).trim(), resolve(bin, name));
  const script = (name: string, body: string) => writeFileSync(resolve(bin, name), "#!/bin/sh\nset -eu\n" + body + "\n", { mode: 0o755 });
  const realTar = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
  // Replace only our symlink; never the actual utility.
  execFileSync("rm", [resolve(bin, "tar")]);
  script("tar", `echo "tar $*" >> "$TRACE"\nexec ${quote(realTar)} "$@"`);
  script("curl", `out=''; url=''
while [ "$#" -gt 0 ]; do
  case "$1" in -o) out="$2"; shift 2;; https:*) url="$1"; shift;; *) shift;; esac
done
echo "curl $url" >> "$TRACE"
case "$url" in
  */releases/latest) printf 'https://github.com/offline/wanda/releases/tag/v-test';;
  *.tar.gz) [ "\${NO_ARCHIVE:-0}" = 0 ] || exit 22; cp "$ARCHIVE" "$out";;
  */SHA256SUMS) [ "\${NO_SUMS:-0}" = 0 ] || exit 22; cp "$SUMS" "$out";;
  *) exit 22;;
esac`);
  script("git", `echo "git $*" >> "$TRACE"\nfor destination do :; done\ncp -R "$CHECKOUT" "$destination"`);
  script(manager, `echo "${manager} $*" >> "$TRACE"
[ "${manager}" != corepack ] || shift
case "$1" in
  install|ci) [ "\${FAIL_STEP:-}" != install ] || exit 23;;
  build) [ "\${FAIL_STEP:-}" != build ] || exit 24; printf '// fresh build\\n' > dist/cli.js;;
  *) exit 25;;
esac`);
  // npm is a tripwire when pnpm/corepack are available, and the only manager in the npm case.
  if (manager !== "npm") script("npm", 'echo "UNEXPECTED npm" >> "$TRACE"; exit 88');
  for (const dir of ["dist", "scripts", "node_modules/grammy"]) mkdirSync(resolve(checkout, dir), { recursive: true });
  writeFileSync(resolve(checkout, "dist/cli.js"), "// stale build\n");
  writeFileSync(resolve(checkout, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  writeFileSync(resolve(checkout, "scripts/package-release.mjs"), `import { appendFileSync, cpSync, mkdirSync } from 'node:fs';
appendFileSync(process.env.TRACE, 'stage\\n');
if (process.env.FAIL_STEP === 'stage') process.exit(26);
const out = process.argv[3]; mkdirSync(out, {recursive:true});
cpSync(new URL('../dist', import.meta.url), out + '/dist', {recursive:true});\n`);
  const env = { PATH: bin, HOME: home, TMPDIR: root, WANDA_HOME: dirname(app), WANDA_BIN_DIR: resolve(home, "bin"),
    WANDA_NODE: process.execPath, TRACE: trace, ARCHIVE: archive, SUMS: sums, CHECKOUT: checkout };
  const logs = () => readFileSync(trace, "utf8");
  const run = (args: string[], extra: Record<string, string> = {}) => spawnSync("/bin/bash", [installer, ...args], {
    env: { ...env, ...extra }, encoding: "utf8", timeout: 15_000,
  });
  const pack = (missing?: string) => {
    const payload = resolve(root, "payload"); mkdirSync(payload);
    for (const path of ["dist/cli.js", "dist/index.js", "dist/acp-proxy.js", "dist/mcp/entry.js", "dist/ops/service.js", "package.json"]) {
      if (path === missing) continue;
      mkdirSync(dirname(resolve(payload, path)), { recursive: true });
      writeFileSync(resolve(payload, path), path === "package.json" ? '{"type":"module"}' : path === "dist/cli.js"
        ? 'import {appendFileSync} from "node:fs"; appendFileSync(process.env.TRACE, "init " + process.argv.slice(2).join(" ") + "\\n");\n' : "// fixture\n");
    }
    execFileSync(realTar, ["-czf", archive, "-C", payload, "."]);
    checksum();
  };
  const checksum = () => writeFileSync(sums, createHash("sha256").update(readFileSync(archive)).digest("hex") + "  wanda-v-test.tar.gz\n");
  const intact = () => assert.equal(readFileSync(resolve(app, "old-runtime"), "utf8"), "preserve me");
  return { root, bin, app, checkout, archive, sums, trace, logs, run, pack, checksum, intact };
}

for (const failure of ["mismatch", "empty", "malformed", "wrong-name", "missing-sums", "corrupt-tar", "missing-entry", "hash-command"]) {
  test("installer fails closed and preserves installed runtime: " + failure, t => {
    const h = fixture(t); h.pack(failure === "missing-entry" ? "dist/mcp/entry.js" : undefined);
    if (failure === "mismatch") writeFileSync(h.sums, "0".repeat(64) + "  wanda-v-test.tar.gz\n");
    if (failure === "empty") writeFileSync(h.sums, "");
    if (failure === "malformed") writeFileSync(h.sums, "bad  wanda-v-test.tar.gz\n");
    if (failure === "wrong-name") writeFileSync(h.sums, readFileSync(h.sums, "utf8").replace("wanda-v-test", "other"));
    if (failure === "corrupt-tar") { writeFileSync(h.archive, "not a tar archive"); h.checksum(); }
    if (failure === "hash-command") {
      execFileSync("rm", [resolve(h.bin, "shasum")]);
      writeFileSync(resolve(h.bin, "shasum"), '#!/bin/sh\nexit 27\n', { mode: 0o755 });
    }
    const result = h.run(["--update", "--version", "v-test"], failure === "missing-sums" ? { NO_SUMS: "1" } : {});
    assert.notEqual(result.status, 0, result.stdout + result.stderr); h.intact();
    assert.doesNotMatch(h.logs(), /^git |^pnpm |^stage$/m);
    if (!["corrupt-tar", "missing-entry"].includes(failure)) assert.doesNotMatch(h.logs(), /^tar /m);
  });
}
for (const update of [true, false]) test("installer accepts verified release with named multiline uppercase checksum: update=" + update, t => {
  const h = fixture(t); h.pack();
  const sum = readFileSync(h.sums, "utf8");
  writeFileSync(h.sums, "0".repeat(64) + "  unrelated.tar.gz\n" + sum.slice(0, 64).toUpperCase() + sum.slice(64));
  const result = h.run([...(update ? ["--update"] : []), "--version", "v-test"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(resolve(h.app, "old-runtime")), false);
  assert.ok(existsSync(resolve(h.app, "dist/mcp/entry.js")));
  assert.doesNotMatch(h.logs(), /^git |^pnpm /m);
  if (update) assert.doesNotMatch(h.logs(), /^init /m);
  else assert.match(h.logs(), /^init init --non-interactive$/m);
});
test("unavailable release archive still falls back to a locked source build", t => {
  const h = fixture(t);
  const result = h.run(["--update", "--version", "v-test"], { NO_ARCHIVE: "1" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(h.logs(), /^git clone .*--branch v-test /m);
  assert.match(h.logs(), /^pnpm install --frozen-lockfile\npnpm build\nstage$/m);
  assert.match(readFileSync(resolve(h.app, "dist/cli.js"), "utf8"), /fresh build/);
});
for (const manager of ["pnpm", "corepack"] as const) test("local install rebuilds existing dist with " + manager, t => {
  const h = fixture(t, manager), result = h.run(["--update", "--local", h.checkout]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(h.logs(), manager === "pnpm" ? /^pnpm install --frozen-lockfile\npnpm build\nstage$/m
    : /^corepack pnpm install --frozen-lockfile\ncorepack pnpm build\nstage$/m);
  assert.match(readFileSync(resolve(h.app, "dist/cli.js"), "utf8"), /fresh build/);
});
for (const step of ["install", "build", "stage"]) test("local install preserves old runtime on " + step + " failure", t => {
  const h = fixture(t), result = h.run(["--update", "--local", h.checkout], { FAIL_STEP: step });
  assert.notEqual(result.status, 0, result.stdout + result.stderr); h.intact();
  if (step !== "stage") assert.doesNotMatch(h.logs(), /^stage$/m);
  if (step === "install") assert.doesNotMatch(h.logs(), /^pnpm build$/m);
});
for (const source of [false, true]) test("update preserves bots, shared and legacy profiles trees byte-for-byte, permissions and symlinks: source=" + source, t => {
  const h = fixture(t), wandaHome = dirname(h.app);
  const trees = [resolve(wandaHome, "profiles"), resolve(wandaHome, "bots")];
  for (const root of trees) {
    for (const name of ["writing", "wealth"]) {
      for (const path of ["workspace/.agents/skills/custom", "state/gemini-api-profile", "auxiliary"])
        mkdirSync(resolve(root, name, path), { recursive: true, mode: 0o700 });
      for (const path of [".env", "workspace/BOT.md", "workspace/MEMORY.md", "workspace/.agents/skills/custom/SKILL.md", "state/state.json", "state/gemini-api-profile/preferences.json", "auxiliary/unknown.dat"])
        writeFileSync(resolve(root, name, path), name + ":" + path, { mode: 0o600 });
    }
    symlinkSync("../wealth/workspace", resolve(root, "writing/link"));
  }
  const shared = resolve(wandaHome, "shared");
  mkdirSync(resolve(shared, "skills/common"), { recursive: true, mode: 0o700 });
  writeFileSync(resolve(shared, "USER.md"), "## About Me\n- Timezone: Asia/Shanghai\n", { mode: 0o600 });
  writeFileSync(resolve(shared, "skills/common/SKILL.md"), "---\nname: common\ndescription: Shared skill\n---\nBody\n", { mode: 0o600 });
  const snapshot = () => {
    const result: unknown[] = [];
    const visit = (path: string) => {
      const stat = lstatSync(path);
      result.push([path, stat.mode, stat.ino, stat.isSymbolicLink() ? readlinkSync(path) : stat.isFile() ? readFileSync(path).toString("hex") : null]);
      if (stat.isDirectory()) for (const child of readdirSync(path).sort()) visit(resolve(path, child));
    };
    for (const root of [...trees, shared]) visit(root);
    return result;
  };
  const before = snapshot();
  if (!source) h.pack();
  const result = h.run(["--update", ...(source ? ["--local", h.checkout] : ["--version", "v-test"])]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(snapshot(), before);
  assert.doesNotMatch(h.logs(), /^init /m);
});

test("pnpm-locked source refuses an unlocked npm fallback", t => {
  const h = fixture(t, "npm"), result = h.run(["--update", "--local", h.checkout]);
  assert.notEqual(result.status, 0, result.stdout + result.stderr); h.intact();
  assert.doesNotMatch(h.logs(), /^npm |^stage$/m);
  assert.equal(existsSync(resolve(h.checkout, "package-lock.json")), false);
});
