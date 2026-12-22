import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

type CoverageFile = {
  path: string;
  coveredLineCount: number;
  totalLineCount: number;
  lines?: Array<{ line: number; count: number }>;
};
type CoverageReporterModule = {
  TYPE_ONLY_FILES: Set<string>;
  productionFiles(root: string): { files: string[]; typeOnlyErrors: string[] };
  evaluateCoverageSummary(
    summary: { workingDirectory: string; files?: CoverageFile[] } | undefined,
    expected: string[],
    platform: string,
    minLinePercent?: number,
  ): { errors: string[]; lowest?: { name: string; covered: number; total: number } };
};

const reporterPath = resolve("scripts/coverage-reporter.mjs");
const mod = (await import(pathToFileURL(reporterPath).href)) as CoverageReporterModule;

test("evaluateCoverageSummary enforces completeness, exact integer floors, and catches malformed summaries", () => {
  assert.deepEqual(mod.evaluateCoverageSummary(undefined, [], "darwin").errors, ["missing test:coverage event"]);
  assert.deepEqual(mod.evaluateCoverageSummary({ workingDirectory: "/repo", files: [] }, [], "darwin").errors, ["empty coverage file list"]);

  const ok = mod.evaluateCoverageSummary({
    workingDirectory: "/repo",
    files: [
      { path: "/repo/src/a.ts", coveredLineCount: 4, totalLineCount: 5 },
      { path: "/repo/src/b.ts", coveredLineCount: 9, totalLineCount: 10 },
    ],
  }, ["/repo/src/a.ts", "/repo/src/b.ts"], "linux");
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.lowest, { name: "src/a.ts", covered: 4, total: 5 });

  // Cache-busted dynamic imports emit multiple V8 entries with per-line tables; merge them accurately.
  const merged = mod.evaluateCoverageSummary({
    workingDirectory: "/repo",
    files: [
      { path: "/repo/src/a.ts", coveredLineCount: 3, totalLineCount: 5, lines: [
        { line: 1, count: 1 }, { line: 2, count: 1 }, { line: 3, count: 1 }, { line: 4, count: 0 }, { line: 5, count: 0 },
      ] },
      { path: "/repo/src/a.ts", coveredLineCount: 2, totalLineCount: 5, lines: [
        { line: 1, count: 1 }, { line: 2, count: 0 }, { line: 3, count: 0 }, { line: 4, count: 1 }, { line: 5, count: 0 },
      ] },
    ],
  }, ["/repo/src/a.ts"], "darwin");
  assert.deepEqual(merged.errors, []);
  assert.deepEqual(merged.lowest, { name: "src/a.ts", covered: 4, total: 5 });

  // Exact integer comparison and duplicate entries without line tables fail closed.
  const low = mod.evaluateCoverageSummary({
    workingDirectory: "/repo",
    files: [
      { path: "/repo/src/a.ts", coveredLineCount: 799, totalLineCount: 1000 },
      { path: "/repo/src/dup.ts", coveredLineCount: 10, totalLineCount: 10 },
      { path: "/repo/src/dup.ts", coveredLineCount: 10, totalLineCount: 10 },
      { path: "/repo/src/extra.ts", coveredLineCount: 0, totalLineCount: 0 },
    ],
  }, ["/repo/src/a.ts", "/repo/src/dup.ts", "/repo/src/missing.ts"], "darwin");
  assert.deepEqual(low.errors, [
    "src/a.ts: 799/1000 lines below 80%",
    "duplicate coverage: src/dup.ts",
    "unexpected coverage: src/extra.ts",
    "invalid line counts: src/extra.ts (0/0)",
    "missing coverage: src/missing.ts",
  ]);

  // Windows paths normalize backslashes and casing.
  const win = mod.evaluateCoverageSummary({
    workingDirectory: "C:\\Repo",
    files: [{ path: "C:\\Repo\\SRC\\App.ts", coveredLineCount: 8, totalLineCount: 10 }],
  }, ["C:\\Repo\\src\\app.ts"], "win32");
  assert.deepEqual(win.errors, []);
});

test("productionFiles verifies type-only exclusions contain zero runtime code", t => {
  const dir = mkdtempSync(join(tmpdir(), "wanda-cov-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src", "bridge"), { recursive: true });
  writeFileSync(join(dir, "src", "app.ts"), "export const x = 1;\n");
  writeFileSync(join(dir, "src", "notice-code.ts"), "export type NoticeCode = 'a';\n");
  writeFileSync(join(dir, "src", "bridge", "instruction-options.ts"), "export const leak = 1;\n");
  const { files, typeOnlyErrors } = mod.productionFiles(dir);
  assert.equal(files.length, 1);
  assert.deepEqual(typeOnlyErrors, ["type-only exclusion contains runtime code: src/bridge/instruction-options.ts"]);
});

test("Node's reporter hook fails a passing suite when coverage is missing or a file falls below 80%", t => {
  const cwd = mkdtempSync(join(tmpdir(), "wanda-cov-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  writeFileSync(join(cwd, "src", "math.ts"), `export function add(x: number) {
  let total = x;
  total += 1;
  total += 1;
  total += 1;
  if (total > 0) {
    total += 1;
    total += 1;
  }
  return total;
}
`);
  writeFileSync(join(cwd, "fixture.test.mjs"), `
    import test from "node:test";
    import assert from "node:assert/strict";
    import { add } from "./src/math.ts";
    test("fixture passes", () => {
      if (process.env.CALL_ADD) assert.equal(add(1), 6);
    });
  `);

  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  const reporterUrl = pathToFileURL(reporterPath).href;

  const missing = spawnSync(process.execPath, [
    "--import", import.meta.resolve("tsx"), "--test", `--test-reporter=${reporterUrl}`, "fixture.test.mjs",
  ], { cwd, env, encoding: "utf8", timeout: 30_000 });
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /\[coverage\] missing test:coverage event/);

  for (const call of [true, false]) {
    const child = spawnSync(process.execPath, [
      "--import", import.meta.resolve("tsx"), "--test", "--experimental-test-coverage",
      `--test-reporter=${reporterUrl}`, "--test-coverage-include=src/**/*.ts", "fixture.test.mjs",
    ], { cwd, env: { ...env, CALL_ADD: call ? "1" : "" }, encoding: "utf8", timeout: 30_000 });
    assert.ifError(child.error);
    const output = child.stdout + child.stderr;
    assert.equal(child.status, call ? 0 : 1, output);
    assert.match(output, call ? /\[coverage\] 1 files passed/ : /\[coverage\] src\/math\.ts: \d+\/\d+ lines below 80%/);
  }
});
