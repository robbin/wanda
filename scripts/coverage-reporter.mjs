import { readdirSync, readFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { Readable } from "node:stream";
import { spec } from "node:test/reporters";
import ts from "typescript";

export const TYPE_ONLY_FILES = new Set([
  "src/notice-code.ts",
  "src/bridge/instruction-options.ts",
]);

function hasRuntimeCode(source) {
  const emitted = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const cleaned = emitted
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")
    .replace(/\bexport\s*\{\s*\}\s*;?/g, "")
    .trim();
  return cleaned.length > 0;
}

export function productionFiles(root) {
  const files = [];
  const typeOnlyErrors = [];
  for (const entry of readdirSync(join(root, "src"), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const full = join(entry.parentPath, entry.name);
    const rel = posix.relative(root.replaceAll("\\", "/"), full.replaceAll("\\", "/"));
    if (TYPE_ONLY_FILES.has(rel)) {
      if (hasRuntimeCode(readFileSync(full, "utf8"))) {
        typeOnlyErrors.push(`type-only exclusion contains runtime code: ${rel}`);
      }
      continue;
    }
    files.push(full);
  }
  return { files, typeOnlyErrors };
}

function mergeLineStats(entries) {
  if (entries.length === 1) {
    return { covered: entries[0].coveredLineCount, total: entries[0].totalLineCount };
  }
  if (!entries.every(entry => Array.isArray(entry.lines) && entry.lines.length > 0)) {
    return undefined;
  }
  const byLine = new Map();
  for (const entry of entries) {
    for (const row of entry.lines) {
      if (!Number.isSafeInteger(row?.line) || !Number.isSafeInteger(row?.count) || row.count < 0) return undefined;
      byLine.set(row.line, (byLine.get(row.line) ?? 0) + row.count);
    }
  }
  let covered = 0;
  for (const count of byLine.values()) if (count > 0) covered++;
  return { covered, total: byLine.size };
}

// Use counts, not the rounded percentages printed by the native reporter.
export function evaluateCoverageSummary(summary, expected, platform, minLinePercent = 80) {
  const errors = [];
  let lowest;
  if (!summary) return { errors: ["missing test:coverage event"] };
  if (!summary.files?.length) return { errors: ["empty coverage file list"] };

  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const root = summary.workingDirectory;
  function key(file) {
    const name = path.relative(root, path.resolve(root, file));
    return windows ? name.replaceAll("\\", "/").toLowerCase() : name;
  }
  const remaining = new Set(expected.map(key));
  const grouped = new Map();
  for (const file of summary.files) {
    const name = key(file.path);
    const list = grouped.get(name);
    if (list) list.push(file);
    else grouped.set(name, [file]);
  }
  for (const [name, entries] of grouped) {
    if (!remaining.delete(name)) errors.push(`unexpected coverage: ${name}`);
    const stats = mergeLineStats(entries);
    if (!stats) {
      errors.push(`duplicate coverage: ${name}`);
      continue;
    }
    const { covered, total } = stats;
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(covered) || total <= 0 || covered < 0 || covered > total) {
      errors.push(`invalid line counts: ${name} (${covered}/${total})`);
      continue;
    }
    if (covered * 100 < minLinePercent * total) {
      errors.push(`${name}: ${covered}/${total} lines below ${minLinePercent}%`);
    }
    if (!lowest || covered * lowest.total < lowest.covered * total) {
      lowest = { name, covered, total };
    }
  }
  for (const name of remaining) errors.push(`missing coverage: ${name}`);
  return { errors, lowest };
}

export default async function* coverageReporter(source) {
  let summary;
  async function* observe() {
    for await (const event of source) {
      if (event.type === "test:coverage") summary = event.data.summary;
      yield event;
    }
  }
  // Stream events through spec unchanged, including failures and Node's coverage table.
  yield* Readable.from(observe()).compose(new spec());
  const { files: expected, typeOnlyErrors } = summary
    ? productionFiles(summary.workingDirectory)
    : { files: [], typeOnlyErrors: [] };
  const { errors, lowest } = evaluateCoverageSummary(summary, expected, process.platform);
  const allErrors = [...typeOnlyErrors, ...errors];
  if (allErrors.length) {
    process.exitCode = 1;
    for (const error of allErrors) yield `[coverage] ${error}\n`;
  } else {
    const percent = (lowest.covered * 100 / lowest.total).toFixed(2);
    yield `[coverage] ${expected.length} files passed; lowest: ${lowest.name} (${percent}% lines)\n`;
  }
}
