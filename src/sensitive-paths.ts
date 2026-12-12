// Pure shared path policy: safe to load directly from Pi without Node or package dependencies.
export function isSensitivePath(path: string): boolean {
  const parts = path.replace(/\\/g, "/").toLowerCase().split("/"), name = parts.at(-1)!;
  if (parts.some(p => [".ssh", ".gnupg", ".aws", ".kube", ".docker", ".claude"].includes(p))) return true;
  if (parts.some((p, i) => (p === ".config" && ["gh", "gcloud", "wanda", "agy-telegram-bot"].includes(parts[i + 1] ?? "")) ||
    (p === ".wanda" && (parts[i + 1] === "state" ||
      (parts[i + 1] === "bots" || parts[i + 1] === "profiles") && !!parts[i + 2] && parts[i + 3] === "state")) ||
    ([".git", ".gemini"].includes(p) && parts[i + 1] === "config"))) return true;
  if (/^\.env(?:\.|$)/.test(name) && !/\.(example|sample|template)$/.test(name)) return true;
  if ([".npmrc", ".pypirc", ".netrc", ".git-credentials", ".pgpass", "authorized_keys", "known_hosts",
    "auth.json", "mcp-auth.json", "oauth_creds.json", "application_default_credentials.json", "credentials.json", "token.json", "secrets.json", "secrets.yml", "secrets.yaml"].includes(name)) return true;
  if (/^\.(?:claude|credentials)\.json(?:[.-]|$)/.test(name)) return true;
  if (/^credentials(?:\.|$)/.test(name)) return true;
  if (/^id_(rsa|ed25519|ecdsa|dsa)/.test(name) && !name.endsWith(".pub")) return true;
  return /\.(pem|key|p12|pfx|jks|kdbx|ppk|crt|cer|der)$/.test(name) || /service[-_]?account.*\.json$/.test(name) ||
    parts.some((p, i) => p === ".gemini" && parts.slice(i + 1).some(part => /^(oauth|auth)/.test(part)));
}
