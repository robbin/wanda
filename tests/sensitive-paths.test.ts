import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import { isSensitivePath, SENSITIVE_PATH_GLOBS } from "../src/policy/sensitive-paths.js";
import { isSensitiveReadPath, isSensitiveWritePath } from "../src/policy/permission-policy.js";
import { prepareOutboundFile, isSensitivePath as compatibleExport, OutboundFileError } from "../src/bridge/outbound-files.js";
import { KNOWLEDGE_BASE_EXCLUDED, KNOWLEDGE_SENSITIVE_GLOBS, openKnowledgeContext, walkVault } from "../src/bridge/knowledge/fs.js";
import { knowledgeSearch, KNOWLEDGE_RG_PATHS, KNOWLEDGE_SEARCH_LIMITS } from "../src/bridge/knowledge/search.js";
import { isProtectedStatePath, protectedStatePaths } from "../src/policy/state-paths.js";
import { temp } from "./fixture-helpers.js";

const sensitive = [".claude.json", ".claude.json.backup", ".claude.json-old", ".claude/settings.json", ".claude/.credentials.json",
  ".claude/projects/private/session.jsonl", ".credentials.json", ".credentials.json.backup", ".credentials.json-old", "auth.json", "mcp-auth.json", "credentials", "credentials.toml", ".env", ".env.production",
  ".ssh/config", ".aws/config", ".gnupg/pubring", ".kube/config", ".docker/config.json", "key.pem", "key.key", "key.p12", "key.pfx",
  "key.jks", "key.kdbx", "key.ppk", "cert.crt", "cert.cer", "cert.der", ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".pgpass",
  "authorized_keys", "known_hosts", "oauth_creds.json", "application_default_credentials.json", "credentials.json", "token.json",
  "secrets.json", "secrets.yml", "secrets.yaml", "my-service-account-key.json", "service_account.json", "serviceaccount.json",
  "id_rsa", "id_rsa_backup", "id_ed25519", "id_ecdsa", "id_dsa.key", ".config/gh/hosts.yml", ".config/gcloud/key",
  ".config/wanda/config", ".config/agy-telegram-bot/config", ".git/config", ".gemini/config/key", ".gemini/oauth.json",
  ".gemini/auth/cache", ".wanda/state/data.json", ".wanda/bots/other/state/data.txt", ".wanda/profiles/other/state/data.txt"];
test("proc environment files are sensitive across processes, threads and path spellings", () => {
  for (const path of ["/proc/self/environ", "/proc/./self/environ", "/proc/././1234/./environ", "/proc/1234/environ", "/proc/thread-self/environ", "/proc/*/env*",
    "/proc/123/task/456/environ", "/proc/1/root/proc/self/environ", "/repo/proc/src/proc/self/environ",
    "/proc/1?/environ", "/proc/[0-9]*/env",
    "/PROC//self///ENVIRON", "\\proc\\123\\task\\456\\environ", "/proc/42/task/43/env"]) {
    assert.equal(isSensitiveReadPath(path), true, path);
    assert.equal(isSensitiveWritePath(path), true, path);
  }
  for (const path of ["/proc/self/status", "/proc/1/task/2/stat", "/project/environment.ts",
    "/repo/proc/src/environment.ts", "src/proc/utils/envelope.ts"])
    assert.equal(isSensitiveReadPath(path), false, path);
});

test("one pure policy covers merged credential rules and named-profile state", () => {
  assert.equal(compatibleExport, isSensitivePath);
  assert.equal(KNOWLEDGE_SENSITIVE_GLOBS, SENSITIVE_PATH_GLOBS);
  for (const name of [".claude", ".claude/**", ".claude.json", ".claude.json[.-]*", ".credentials.json", ".credentials.json[.-]*"])
    assert.ok(SENSITIVE_PATH_GLOBS.includes("!**/" + name), name);
  for (const name of sensitive) for (const path of [name, "/home/user/" + name, "C:\\Users\\user\\" + name.replaceAll("/", "\\")]) {
    assert.equal(isSensitivePath(path), true, path);
    assert.equal(isSensitiveReadPath(path), true, path);
    assert.equal(isSensitiveWritePath(path), true, path);
  }
  for (const path of ["note.md", ".env.example", ".env.local.sample", ".env.template", "id_rsa.pub", "id_dsa_backup.pub", ".wanda/profiles/other/workspace/report.md"]) {
    assert.equal(isSensitivePath(path), false, path); assert.equal(isSensitiveReadPath(path), false, path);
  }
  assert.equal(isSensitiveWritePath("custom/wanda.lock"), true);
  assert.equal(isProtectedStatePath("/custom/wanda.lock.reclaim.abc", protectedStatePaths("/custom/state.json")), true);
});
test("shared reaction lock aliases are protected independently of the state directory", () => {
  const states = protectedStatePaths("/other/profile/state.json");
  const base = "/workspace/history/reactions.jsonl";
  for (const suffix of ["", ".tmp-uuid", ".reclaim", ".reclaim-id/marker", "-backup", "/child"])
    assert.ok(isProtectedStatePath(base + ".lock" + suffix, states), suffix);
  for (const suffix of ["", ".locked", ".locksmith"]) assert.equal(isProtectedStatePath(base + suffix, states), false);
});

test("ordinary attachments pass; credentials, credential symlinks and other profiles never leave", t => {
  const root = temp(t), options = { baseCwd: root, allowedRoots: [root], stateFile: resolve(root, "own/state.json") };
  const put = (name: string) => { const path = resolve(root, name); fs.mkdirSync(dirname(path), { recursive: true }); fs.writeFileSync(path, "needle"); return path; };
  assert.equal(prepareOutboundFile(put("ordinary.txt"), options).data.toString(), "needle");
  for (const name of sensitive) {
    const path = put(name);
    assert.throws(() => prepareOutboundFile(path, options), (error: unknown) => error instanceof OutboundFileError && error.code === "blocked", name);
  }
  fs.symlinkSync(resolve(root, "auth.json"), resolve(root, "harmless.txt"));
  assert.throws(() => prepareOutboundFile("harmless.txt", options), (error: unknown) => error instanceof OutboundFileError && error.code === "blocked");
});
for (const engine of ["node", "rg"] as const) test(`${engine}: search skips sensitive trees, credentials, backups and cross-profile state`, t => {
  const rgBinary = engine === "node" ? null : KNOWLEDGE_RG_PATHS.find(path => fs.existsSync(path));
  if (rgBinary === undefined) { t.skip("rg unavailable"); return; }
  const root = temp(t), knowledgeRoot = resolve(root, "knowledge"); fs.mkdirSync(knowledgeRoot);
  const visible = [".claude.jsonl", ".credentials.jsonl", ".env.example", "id_rsa.pub", "ordinary.txt"];
  for (const name of [...visible, ...sensitive, "sub/.CLAUDE.JSON.old", "proc/self/environ", "proc/123/task/456/environ"]) {
    const path = resolve(knowledgeRoot, name); fs.mkdirSync(dirname(path), { recursive: true }); fs.writeFileSync(path, "needle");
  }
  fs.symlinkSync(resolve(knowledgeRoot, "auth.json"), resolve(knowledgeRoot, "harmless.txt"));
  const options = { knowledgeRoot, allowedRoots: [root], stateFile: resolve(root, "own/state.json"), rgBinary };
  if (engine === "rg") {
    // Inspect the content pass before the final reader can hide a missed exclusion.
    const ctx = openKnowledgeContext(options, KNOWLEDGE_BASE_EXCLUDED);
    const walk = walkVault(ctx, knowledgeRoot, KNOWLEDGE_SEARCH_LIMITS, { anyOf: ["needle"] });
    assert.deepEqual([...walk.matching!].sort(), visible);
  }
  const result = knowledgeSearch(options, { query: "needle" });
  assert.equal(result.kind, "ok"); if (result.kind !== "ok") return;
  assert.equal(result.engine, engine);
  assert.deepEqual(result.results.map(hit => hit.path).sort(), visible);
});
