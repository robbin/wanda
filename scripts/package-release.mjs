#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const STRICT_SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;

function isValidVersion(value) {
  return typeof value === "string" && value.trim().length <= 32 && STRICT_SEMVER_PATTERN.test(value.trim());
}

function parseArgs(argv) {
  const options = { stageOnly: undefined, outDir: resolve(repoRoot, "release"), tag: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--stage") {
      const value = argv[++i];
      if (!value || !value.trim()) throw new Error("Missing value for --stage");
      options.stageOnly = resolve(value);
    } else if (arg === "--out-dir") {
      const value = argv[++i];
      if (!value || !value.trim()) throw new Error("Missing value for --out-dir");
      options.outDir = resolve(value);
    } else if (arg === "--tag") {
      const value = argv[++i];
      if (!value || !value.trim()) throw new Error("Missing value for --tag");
      options.tag = value.trim();
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function resolveDep(fromDir, name) {
  let dir = fromDir;
  while (true) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(candidate)) return realpathSync(candidate);
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`Missing production dependency "${name}" (searched from ${fromDir})`);
    dir = parent;
  }
}

function copyProdDependencies(sourceRoot, targetRoot) {
  const rootPkg = JSON.parse(readFileSync(join(sourceRoot, "package.json"), "utf8"));
  const topVersions = new Map();
  const visited = new Set();

  function installDep(fromDir, name, parentDest) {
    const realDir = resolveDep(fromDir, name);
    const pkg = JSON.parse(readFileSync(join(realDir, "package.json"), "utf8"));
    const existingTop = topVersions.get(name);
    let dest;
    if (!existingTop) {
      topVersions.set(name, pkg.version);
      dest = join(targetRoot, "node_modules", name);
    } else if (existingTop === pkg.version) {
      dest = join(targetRoot, "node_modules", name);
    } else {
      dest = join(parentDest, "node_modules", name);
    }
    const visitKey = `${dest}:${pkg.version}`;
    if (visited.has(visitKey)) return;
    visited.add(visitKey);

    mkdirSync(dirname(dest), { recursive: true });
    cpSync(realDir, dest, {
      recursive: true,
      dereference: true,
      filter: src => {
        const base = src.slice(realDir.length);
        return !base.startsWith("/node_modules");
      },
    });

    for (const depName of Object.keys(pkg.dependencies ?? {})) {
      installDep(dirname(realDir), depName, dest);
    }
  }

  for (const depName of Object.keys(rootPkg.dependencies ?? {})) {
    installDep(sourceRoot, depName, targetRoot);
  }
}

function readValidatedVersion(tag) {
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const versionsPath = join(repoRoot, "versions.json");
  if (!existsSync(versionsPath)) {
    throw new Error("Missing versions.json.");
  }
  const manifest = JSON.parse(readFileSync(versionsPath, "utf8"));
  const current = isValidVersion(manifest?.current) ? manifest.current.trim() : "";
  const versions = Array.isArray(manifest?.versions) ? manifest.versions : [];
  if (!current || !versions.every(v => isValidVersion(v)) || !versions.map(v => v.trim()).includes(current)) {
    throw new Error("Invalid versions.json: current must be a valid semver listed in versions.");
  }
  if (!isValidVersion(pkg.version) || pkg.version.trim() !== current) {
    throw new Error(`Version mismatch: package.json (${pkg.version}) !== versions.json current (${current}).`);
  }
  if (tag !== undefined) {
    const normalizedTag = tag.replace(/^v/, "");
    if (!isValidVersion(normalizedTag) || normalizedTag !== current) {
      throw new Error(`Version mismatch: tag (${tag}) !== versions.json current (${current}).`);
    }
  }
  return { pkg, current };
}

function stageRuntime(stageDir, tag) {
  const { pkg } = readValidatedVersion(tag);
  const required = [
    "versions.json",
    "dist/index.js",
    "dist/cli.js",
    "dist/acp-proxy.js",
    "dist/mcp/entry.js",
    "dist/ops/service.js",
    "dist/ops/paseo.js",
    "templates/paseo/paseo-providers.json.example",
    "templates/paseo/paseo.config.providers.example.json",
    "plugins/paseo-wanda-brain/paseo-plugin.json",
    "plugins/paseo-wanda-brain/package.json",
    "plugins/paseo-wanda-brain/tsconfig.json",
    "plugins/paseo-wanda-brain/README.md",
    "plugins/paseo-wanda-brain/README.zh-CN.md",
    "plugins/paseo-wanda-brain/OVERVIEW.md",
    "plugins/paseo-wanda-brain/OVERVIEW.zh-CN.md",
    "plugins/paseo-wanda-brain/index.server.ts",
    "plugins/paseo-wanda-brain/server/config.ts",
    "plugins/paseo-wanda-brain/server/wanda-cli.ts",
  ];
  for (const rel of required) {
    if (!existsSync(join(repoRoot, rel))) {
      throw new Error(`Missing build artifact ${rel}. Run "pnpm build" first.`);
    }
  }
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  const runtimePkg = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    license: pkg.license,
    private: true,
    type: pkg.type,
    bin: pkg.bin,
    engines: pkg.engines,
    dependencies: pkg.dependencies,
  };
  writeFileSync(join(stageDir, "package.json"), JSON.stringify(runtimePkg, null, 2) + "\n", "utf8");
  cpSync(join(repoRoot, "dist"), join(stageDir, "dist"), { recursive: true });
  chmodSync(join(stageDir, "dist/cli.js"), 0o755);

  for (const file of [".env.example", "install.sh", "LICENSE", "README.md", "README.zh-CN.md", "versions.json"]) {
    const src = join(repoRoot, file);
    if (existsSync(src)) cpSync(src, join(stageDir, file));
  }
  const templatesSkillsDir = join(repoRoot, "templates", "skills");
  if (existsSync(templatesSkillsDir)) {
    cpSync(templatesSkillsDir, join(stageDir, "templates", "skills"), { recursive: true });
  }
  for (const rel of ["paseo-providers.json.example", "paseo.config.providers.example.json"]) {
    const src = join(repoRoot, "templates", "paseo", rel);
    const dest = join(stageDir, "templates", "paseo", rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest);
  }
  const paseoPluginFiles = [
    "paseo-plugin.json",
    "package.json",
    "tsconfig.json",
    "README.md",
    "README.zh-CN.md",
    "OVERVIEW.md",
    "OVERVIEW.zh-CN.md",
    "index.server.ts",
    "server/config.ts",
    "server/wanda-cli.ts",
  ];
  for (const rel of paseoPluginFiles) {
    const src = join(repoRoot, "plugins", "paseo-wanda-brain", rel);
    const dest = join(stageDir, "plugins", "paseo-wanda-brain", rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest);
  }
  if (existsSync(join(stageDir, "install.sh"))) chmodSync(join(stageDir, "install.sh"), 0o755);

  copyProdDependencies(repoRoot, stageDir);
  return pkg.version;
}

const options = parseArgs(process.argv.slice(2));
if (options.stageOnly) {
  stageRuntime(options.stageOnly, options.tag);
  console.log(`[OK] Staged Wanda runtime at ${options.stageOnly}`);
} else {
  const { current } = readValidatedVersion(options.tag);
  const tag = options.tag ?? `v${current}`;
  const archiveName = `wanda-${tag}.tar.gz`;
  const stageParent = join(options.outDir, ".stage");
  const stageDir = join(stageParent, "app");
  mkdirSync(options.outDir, { recursive: true });
  try {
    stageRuntime(stageDir, options.tag);
    const archivePath = join(options.outDir, archiveName);
    rmSync(archivePath, { force: true });
    execFileSync("tar", ["-czf", archivePath, "-C", stageDir, "."], { stdio: "inherit" });
    const sha = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
    const checksumPath = join(options.outDir, "SHA256SUMS");
    writeFileSync(checksumPath, `${sha}  ${archiveName}\n`, "utf8");
    console.log(`[OK] Created ${archivePath}`);
    console.log(`[OK] SHA256: ${sha}`);
  } finally {
    rmSync(stageParent, { recursive: true, force: true });
  }
}
