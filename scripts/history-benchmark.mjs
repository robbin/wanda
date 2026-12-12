// node --import tsx scripts/history-benchmark.mjs [rows=20000] [repetitions=5]
// Fresh process = cold JS/SQLite, not a forced OS page-cache flush. All inputs are synthetic.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scanHistory } from "../src/bridge/memory/history.ts";
import { syncHistoryIndex } from "../src/bridge/memory/history-index.ts";
import { queryHistory } from "../src/bridge/memory/history-query.ts";

const keyword = { query: "Wanda 历史" }, miss = { query: "/never_seen_314159/" };
const rare = { query: "wanda 独家稀缺针眼" };
const options = root => ({ defaultCwd: resolve(root, "brain"), stateFile: resolve(root, "state.json"), allowedRoots: [root] });
function measure(run, n = 1) {
  const samples = [];
  for (let i = 0; i < n; i++) {
    const start = performance.now();
    run();
    samples.push(performance.now() - start);
  }
  return +samples.sort((a, b) => a - b)[Math.floor(n / 2)].toFixed(2);
}
function search(root, input) {
  const r = queryHistory(options(root), input);
  assert.ok(r.kind === "ok" && !r.unavailable && !r.budgetReached);
  if (input.query) assert.equal(r.messages.length > 0, input !== miss);
  return r;
}
if (process.argv[2] === "--cold") {
  console.log(measure(() => search(process.argv[3], keyword)));
} else {
  const count = Number(process.argv[2] ?? 20000), n = Number(process.argv[3] ?? 5);
  assert.ok(Number.isSafeInteger(count) && count >= 100 && Number.isSafeInteger(n) && n > 0);
  const root = fs.realpathSync(fs.mkdtempSync(resolve(tmpdir(), "wanda-bench-")));
  try {
    const o = options(root), dir = resolve(o.defaultCwd, "history"), file = resolve(dir, "2026-05.jsonl");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const record = i => JSON.stringify({ v: 2, id: `event-${i}`, kind: "message", chatKey: "benchmark", sessionId: `session-${i % 100}`,
      role: i % 2 ? "assistant" : "user", origin: i % 11 ? "interactive" : "scheduled", ts: new Date(Date.UTC(2026, 4, 1) + i * 1000).toISOString(),
      text: `Wanda ${i}: ${i % 20 ? "Notes on design and memory" : "历史"}${i === 0 ? " 独家稀缺针眼" : ""}. 中文对话记录，索引与缓存。東京の駅を探す。한국어 검색. Straße café 🚀 OpenAI a.b. Review the project and verify the next steps.`,
    }) + "\n";
    const fd = fs.openSync(file, "wx", 0o600);
    try { for (let i = 0; i < count; i++) fs.writeSync(fd, record(i)); } finally { fs.closeSync(fd); }
    const cold = () => Number(execFileSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), "--cold", root], { encoding: "utf8" }));
    const run = input => measure(() => search(root, input), n);
    const report = { node: process.version, icu: process.versions.icu, rows: count, repetitions: n, jsonlBytes: fs.statSync(file).size };
    report.scanColdMs = cold();
    report.scanOnlyMs = measure(() => assert.equal(scanHistory(o).rows.length, count), n);
    const expected = search(root, keyword);
    report.scanKeywordMs = run(keyword);
    const expectedRare = search(root, rare);
    assert.deepEqual(expectedRare.messages.map(m => m.anchor), ["event-0"]);
    report.scanMultiTermRareMs = run(rare);
    report.scanRegexMissMs = run(miss);
    report.buildMs = measure(() => assert.ok(syncHistoryIndex(o)));
    const cache = resolve(root, "cache/history");
    report.dbBytes = fs.statSync(resolve(cache, fs.readdirSync(cache)[0], "index.sqlite")).size;
    report.indexColdMs = cold();
    assert.deepEqual(search(root, keyword), expected);
    report.indexKeywordMs = run(keyword);
    report.indexRelevanceMs = run({ ...keyword, sort: "relevance" });
    assert.deepEqual(search(root, rare), expectedRare);
    report.indexMultiTermRareMs = run(rare);
    report.indexMultiTermRareRelevanceMs = run({ ...rare, sort: "relevance" });
    report.indexRegexMissMs = run(miss);
    report.indexSessionsMs = run({});
    report.indexScrollMs = run({ sessionId: "session-0", anchor: "event-0" });
    fs.appendFileSync(file, record(Math.ceil(count / 20) * 20));
    report.oneRowMergeMs = run(keyword);
    assert.equal(search(root, keyword).messages.some(r => r.anchor === `event-${Math.ceil(count / 20) * 20}`), true);
    report.incrementalSyncMs = measure(() => assert.ok(syncHistoryIndex(o)));
    console.log(JSON.stringify(report, null, 2));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
