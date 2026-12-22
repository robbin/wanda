import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-(?:alpha|beta|rc)\.\d+)?$/;
const CHANGELOG_FILES = [
  "site/changelog/index.html",
  "site/zh-CN/changelog/index.html",
  "site/zh-TW/changelog/index.html",
];
const DONE_FILES = ["docs/DONE.md", "docs/DONE.zh-CN.md"];
const REQUIRED_FILES = [
  "package.json", "versions.json", "LICENSE", "README.md", "README.zh-CN.md",
  "AGENTS.md", "pnpm-lock.yaml", ...DONE_FILES, ...CHANGELOG_FILES,
];

function parseJson(files, name, errors) {
  if (!files[name]?.trim()) return undefined;
  try {
    const data = JSON.parse(files[name]);
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {
    // Report all independent release metadata failures together.
  }
  errors.push(`${name}: expected a JSON object`);
  return undefined;
}

export function evaluateRelease(files, { tag } = {}) {
  const errors = [];
  for (const name of REQUIRED_FILES) {
    if (!files[name]?.trim()) errors.push(`${name}: missing, unreadable or empty`);
  }
  const pkg = parseJson(files, "package.json", errors);
  const manifest = parseJson(files, "versions.json", errors);
  const match = typeof pkg?.version === "string" ? SEMVER_RE.exec(pkg.version) : null;

  if (pkg) {
    if (!match) errors.push("package.json: expected a valid X.Y.Z (or prerelease) version");
    if (pkg.license !== "MIT") errors.push("package.json: license must be MIT");
    if (typeof pkg.packageManager !== "string" || !pkg.packageManager.trim()) {
      errors.push("package.json: packageManager is required");
    }
  }
  if (tag !== undefined) {
    if (typeof tag !== "string" || !tag.startsWith("v") || !SEMVER_RE.test(tag.slice(1))) {
      errors.push("--tag must have the form vX.Y.Z");
    } else if (pkg && tag.slice(1) !== pkg.version) {
      errors.push(`--tag ${tag} does not match package.json version ${pkg.version}`);
    }
  }
  if (manifest && pkg && match) {
    if (manifest.current !== pkg.version) {
      errors.push(`versions.json: current (${manifest.current}) must match package.json (${pkg.version})`);
    }
    if (!Array.isArray(manifest.versions) || manifest.versions.at(-1) !== pkg.version) {
      errors.push(`versions.json: versions must end with ${pkg.version}`);
    }
  }
  if (pkg && match) {
    const version = pkg.version;
    const minorAnchor = `id="v${match[1]}.${match[2]}.0"`;
    const releaseHref = `releases/tag/v${version}`;
    for (const file of DONE_FILES) {
      if (files[file]?.trim() && !files[file].includes(`v${version}`)) {
        errors.push(`${file}: missing entry for v${version}`);
      }
    }
    for (const file of CHANGELOG_FILES) {
      const html = files[file];
      if (!html?.trim()) continue;
      if (!html.includes(minorAnchor)) errors.push(`${file}: missing minor-series entry ${minorAnchor}`);
      if (!html.includes(releaseHref)) errors.push(`${file}: missing release link ${releaseHref}`);
    }
  }
  return { errors, version: pkg?.version };
}

export function checkRelease(root, options) {
  const files = {};
  for (const name of REQUIRED_FILES) {
    try { files[name] = readFileSync(join(root, name), "utf8"); }
    catch { /* Missing files are reported by evaluateRelease. */ }
  }
  return evaluateRelease(files, options);
}

function main(args) {
  if (args.length && (args.length !== 2 || args[0] !== "--tag")) {
    console.error("Usage: node scripts/check-release.mjs [--tag vX.Y.Z]");
    return 1;
  }
  const { errors, version } = checkRelease(join(import.meta.dirname, ".."), { tag: args[1] });
  if (errors.length) {
    for (const error of errors) console.error(`[release] ${error}`);
    return 1;
  }
  console.log(`[release] v${version}: metadata, DONE logs and trilingual changelogs OK`);
  return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
