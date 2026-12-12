import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isSensitivePath } from "../src/sensitive-paths.js";
import { isSensitiveReadPath, isSensitiveWritePath } from "../src/backend/permission-policy.js";
import { prepareOutboundFile, isSensitivePath as compatibleExport, OutboundFileError } from "../src/bridge/outbound-files.js";
import { knowledgeSearch, KNOWLEDGE_RG_PATHS } from "../src/bridge/knowledge/search.js";
import { isProtectedStatePath, protectedStatePaths } from "../src/bridge/file-safety.js";
import { temp } from "./helpers.js";

const sensitive = [".claude.json", ".claude.json.backup", ".claude/settings.json", ".claude/.credentials.json",
  ".claude/projects/private/session.jsonl", ".credentials.json", "auth.json", "mcp-auth.json", "credentials", "credentials.toml", ".env", ".env.production",
  ".ssh/config", ".aws/config", ".gnupg/pubring", ".kube/config", ".docker/config.json", "key.pem", "key.key", "key.p12", "key.pfx",
  "key.jks", "key.kdbx", "key.ppk", "cert.crt", "cert.cer", "cert.der", ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".pgpass",
  "authorized_keys", "known_hosts", "oauth_creds.json", "application_default_credentials.json", "credentials.json", "token.json",
  "secrets.json", "secrets.yml", "secrets.yaml", "my-service-account-key.json", "service_account.json", "serviceaccount.json",
  "id_rsa", "id_rsa_backup", "id_ed25519", "id_ecdsa", "id_dsa.key", ".config/gh/hosts.yml", ".config/gcloud/key",
  ".config/wanda/config", ".config/agy-telegram-bot/config", ".git/config", ".gemini/config/key", ".gemini/oauth.json",
  ".gemini/auth/cache", ".wanda/state/data.json", ".wanda/profiles/other/state/data.txt"];
test("one pure policy covers merged credential rules and named-profile state", () => {
  assert.equal(compatibleExport, isSensitivePath);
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
for (const engine of ["node", "rg"] as const) test(`${engine}: search skips auth/mcp-auth and cross-profile state`, t => {
  const rgBinary = engine === "node" ? null : KNOWLEDGE_RG_PATHS.find(path => fs.existsSync(path));
  if (rgBinary === undefined) { t.skip("rg unavailable"); return; }
  const root = temp(t), knowledgeRoot = resolve(root, "knowledge"); fs.mkdirSync(knowledgeRoot);
  for (const name of ["ordinary.txt", "auth.json", "mcp-auth.json", ".wanda/profiles/other/state/secret.txt", ".env.example", "id_rsa.pub"]) {
    const path = resolve(knowledgeRoot, name); fs.mkdirSync(dirname(path), { recursive: true }); fs.writeFileSync(path, "needle");
  }
  fs.symlinkSync(resolve(knowledgeRoot, "auth.json"), resolve(knowledgeRoot, "harmless.txt"));
  const result = knowledgeSearch({ knowledgeRoot, allowedRoots: [root], stateFile: resolve(root, "own/state.json"), rgBinary }, { query: "needle" });
  assert.equal(result.kind, "ok"); if (result.kind !== "ok") return;
  assert.equal(result.engine, engine);
  assert.deepEqual(result.results.map(hit => hit.path).sort(), [".env.example", "id_rsa.pub", "ordinary.txt"]);
});
test("Pi extension's complete local import graph has zero external or Node dependencies", () => {
  const visited = new Set<string>();
  const visit = (path: string) => {
    if (visited.has(path)) return; visited.add(path);
    const source = fs.readFileSync(path, "utf8");
    assert.doesNotMatch(source, /\b(?:require|import)\s*\(/);
    for (const match of source.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
      assert.ok(match[1]!.startsWith("."), match[1]);
      visit(resolve(dirname(path), match[1]!.replace(/\.js$/, ".ts")));
    }
  };
  visit(fileURLToPath(new URL("../src/backend/pi/extension.ts", import.meta.url)));
  assert.equal(visited.size, 4);
});
