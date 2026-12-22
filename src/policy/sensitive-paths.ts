// Pure shared path policy: safe to load directly from Pi without Node or package dependencies.
const trees = [
  ".ssh", ".gnupg", ".aws", ".kube", ".docker", ".claude",
  ".config/gh", ".config/gcloud", ".config/wanda", ".config/agy-telegram-bot",
  ".wanda/state", ".wanda/bots/*/state", ".wanda/profiles/*/state", ".git/config", ".gemini/config",
];
// Index by first component so ordinary paths never scan the entire rule table.
const treeRules = new Map<string, string[][]>();
for (const tree of trees) {
  const [root, ...rest] = tree.split("/");
  const rules = treeRules.get(root!) ?? [];
  rules.push(rest);
  treeRules.set(root!, rules);
}
const exactFiles = new Set([
  ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".pgpass", "authorized_keys", "known_hosts",
  "auth.json", "mcp-auth.json", "oauth_creds.json", "application_default_credentials.json", "token.json",
  "secrets.json", "secrets.yml", "secrets.yaml",
]);
const dottedFiles = [".env", "credentials"];
const backupFiles = [".claude.json", ".credentials.json"];
const keyPrefixes = ["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"];
const extensions = new Set(["pem", "key", "p12", "pfx", "jks", "kdbx", "ppk", "crt", "cer", "der"]);
const serviceAccounts = ["service-account", "service_account", "serviceaccount"];
const geminiAuth = ["oauth", "auth"];
const procAliases = ["self", "thread-self"];

// rg exclusions are conservative. The final reader checks the path again, including
// the .env example and public key exceptions that cannot be expressed as negative globs.
const treeGlobs = [
  ...trees, ...geminiAuth.map(prefix => `.gemini/**/${prefix}*`),
  `proc/{${procAliases.join(",")},[0-9]*}/**/env*`,
];
const fileGlobs = [
  ...exactFiles, ...dottedFiles.flatMap(name => [name, name + ".*"]),
  ...backupFiles.flatMap(name => [name, name + "[.-]*"]),
  ...keyPrefixes.map(prefix => prefix + "*"), `*.{${[...extensions].join(",")}}`,
  ...serviceAccounts.map(name => `*${name}*.json`),
];
export const SENSITIVE_PATH_GLOBS = Object.freeze([
  ...treeGlobs.flatMap(path => [`!**/${path}`, `!**/${path}/**`]),
  ...fileGlobs.map(name => `!**/${name}`),
]);

export function isSensitivePath(path: string): boolean {
  const parts = path.replace(/[\\/]+/g, "/").toLowerCase().split("/").filter(part => part !== ".");
  const name = parts.at(-1) ?? "";
  // The first valid procfs target covers all later descendants, including nested mounts.
  const proc = parts.findIndex((part, i) => part === "proc" &&
    (procAliases.includes(parts[i + 1] ?? "") || /^\d+$|[*?[\]]/.test(parts[i + 1] ?? "")));
  if (proc >= 0 && parts.slice(proc + 2).some(part => part.startsWith("env"))) return true;
  if (parts.some((part, i) => treeRules.get(part)?.some(rule =>
    rule.every((segment, j) => segment === "*" ? !!parts[i + j + 1] : parts[i + j + 1] === segment)))) return true;
  const gemini = parts.indexOf(".gemini");
  if (gemini >= 0 && parts.slice(gemini + 1).some(part => geminiAuth.some(prefix => part.startsWith(prefix)))) return true;
  if (exactFiles.has(name)) return true;
  if (dottedFiles.some(file => name === file || name.startsWith(file + ".")))
    return !name.startsWith(".env.") || !/\.(example|sample|template)$/.test(name);
  if (backupFiles.some(file => name === file || name.startsWith(file + ".") || name.startsWith(file + "-"))) return true;
  if (!name.endsWith(".pub") && keyPrefixes.some(prefix => name.startsWith(prefix))) return true;
  const dot = name.lastIndexOf(".");
  return (dot >= 0 && extensions.has(name.slice(dot + 1))) ||
    (name.endsWith(".json") && serviceAccounts.some(part => name.includes(part)));
}
