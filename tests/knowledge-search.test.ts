import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { accessSync, chmodSync, constants, linkSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { rgExecutable } from "../src/bridge/knowledge/fs.js";
import { knowledgeSearch, KNOWLEDGE_RG_PATHS, KNOWLEDGE_SEARCH_LIMITS, type KnowledgeSearchOptions, type KnowledgeSearchResult } from "../src/bridge/knowledge/search.js";
import { McpSession, KNOWLEDGE_SEARCH_TOOL, type McpOptions } from "../src/mcp/server.js";
import { knowledgeFixture, writeNote } from "./fixture-helpers.js";

function fixture(t: TestContext) {
  const h = knowledgeFixture(t);
  const options: KnowledgeSearchOptions = { ...h.options, rgBinary: null };
  const put = (path: string, text: string | Buffer = "needle", mtimeSec = 1_700_000_000) =>
    writeNote(h.knowledgeRoot, path, text, mtimeSec);
  return { ...h, options, put, search: (input: unknown) => knowledgeSearch(options, input) };
}
function ok(result: KnowledgeSearchResult) {
  assert.equal(result.kind, "ok"); if (result.kind !== "ok") throw new Error("expected search result"); return result;
}
const paths = (result: KnowledgeSearchResult) => ok(result).results.map(r => r.path);
function rgPath() { return KNOWLEDGE_RG_PATHS.find(path => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } }); }
function fakeRg(root: string, script: string) {
  const path = resolve(root, "rg-fixture.cjs"); writeFileSync(path, `#!${process.execPath}\n${script}\n`, { mode: 0o700 }); return path;
}
test("rg discovery uses absolute RG_BINARY, but explicit injection or disablement always wins", t => {
  const h = fixture(t), custom = fakeRg(h.root, "process.exit(2)"), standard = rgPath();
  const previous = process.env.RG_BINARY;
  t.after(() => {
    if (previous === undefined) delete process.env.RG_BINARY;
    else process.env.RG_BINARY = previous;
  });
  process.env.RG_BINARY = " " + custom + " ";
  assert.equal(rgExecutable(undefined), custom);
  assert.equal(rgExecutable(null), undefined);
  assert.equal(rgExecutable("rg"), undefined);
  assert.equal(rgExecutable(process.execPath), process.execPath);
  assert.equal(rgExecutable(resolve(h.root, "missing")), undefined);
  process.env.RG_BINARY = relative(process.cwd(), custom);
  assert.equal(rgExecutable(undefined), standard);
  process.env.RG_BINARY = h.root;
  assert.equal(rgExecutable(undefined), standard);
  chmodSync(custom, 0o600);
  process.env.RG_BINARY = custom;
  assert.equal(rgExecutable(undefined), standard);
  assert.equal(rgExecutable(custom), undefined);
});

function mcp(options?: McpOptions) {
  const session = new McpSession(options);
  const call = (method: string, params: object = {}) => session.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })) as Record<string, any>;
  call("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "offline", version: "1" } });
  session.handle(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  return call;
}

test("knowledge tool is conditional, read-only, strict, unavailable without binding or MCP", t => {
  const h = fixture(t); h.put("note.md");
  for (const options of [undefined, { ...h.options, defaultCwd: h.defaultCwd, knowledgeRoot: undefined },
    { ...h.options, defaultCwd: h.defaultCwd, mcpEnabled: false }]) {
    const call = mcp(options);
    assert.equal(call("tools/list").result.tools.some((tool: { name: string }) => tool.name === "knowledge_search"), false);
    const response = call("tools/call", { name: "knowledge_search", arguments: { query: "needle" } }).result;
    assert.equal(response.isError, true); assert.equal(JSON.parse(response.content[0].text).error, "unavailable");
  }
  const call = mcp({ ...h.options, defaultCwd: h.defaultCwd, historyArchiveEnabled: false });
  assert.ok(call("tools/list").result.tools.some((tool: { name: string }) => tool.name === "knowledge_search"));
  assert.equal(JSON.parse(call("tools/call", { name: "knowledge_search", arguments: { query: "needle" } }).result.content[0].text).results.length, 1);
  assert.equal(KNOWLEDGE_SEARCH_TOOL.inputSchema.additionalProperties, false);
  assert.deepEqual(KNOWLEDGE_SEARCH_TOOL.inputSchema.required, ["query"]);
  assert.deepEqual(KNOWLEDGE_SEARCH_TOOL.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
});

test("strict argument whitelist, bounded query/terms/scope/limit and sanitized errors", t => {
  const h = fixture(t);
  for (const input of [null, [], "needle", 1, {}, { query: "" }, { query: "  " }, { query: 3 }, { query: "x".repeat(257) },
    { query: "1 2 3 4 5 6 7 8 9" }, { query: "x\0" }, { query: "x", unknown: true },
    ...[0, 21, 1.5, "8", null].map(limit => ({ query: "x", limit })),
    ...[null, 1, "true"].map(includeArchive => ({ query: "x", includeArchive })),
    ...[null, 1, "newest", ""].map(sort => ({ query: "x", sort })),
    ...[null, 1, "x".repeat(257), "../outside", "a/../b", "/etc", "C:\\private", "a\\..\\b", "a\0b"].map(scope => ({ query: "x", scope }))]) {
    const result = h.search(input); assert.equal(result.kind, "error", JSON.stringify(input));
    if (result.kind === "error") assert.equal(result.error, "invalid_input");
    assert.doesNotMatch(JSON.stringify(result), /\/etc|private|outside/);
  }
  h.put("x.md", "1 2 3 4 5 6 7 8");
  assert.equal(ok(h.search({ query: "  1\t2 3 4 5 6 7 8 \n", limit: 20 })).totalMatched, 1);
  assert.equal(knowledgeSearch({ ...h.options, knowledgeRoot: undefined }, { query: "x" }).kind, "error");
});

test("scoped search accepts hardlinked notes but rejects symlinks and sensitive/protected roots and revalidates each call", t => {
  const h = fixture(t), target = h.put("project/note.md"), outside = resolve(h.root, "outside"); mkdirSync(outside);
  writeFileSync(resolve(outside, "secret.md"), "needle OUTSIDE_PRIVATE");
  symlinkSync(outside, resolve(h.knowledgeRoot, "escape")); symlinkSync(dirname(target), resolve(h.knowledgeRoot, "alias"));
  symlinkSync(target, resolve(h.knowledgeRoot, "linked.md")); linkSync(resolve(outside, "secret.md"), resolve(h.knowledgeRoot, "hard.md"));
  h.put(".env", "needle ENV_PRIVATE"); h.put(".ssh/key.md", "needle SSH_PRIVATE"); h.put("private.pem", "needle PEM_PRIVATE");
  assert.deepEqual(paths(h.search({ query: "needle" })).sort(), ["hard.md", "project/note.md"]);
  const scoped = ok(h.search({ query: "needle", scope: "project/." }));
  assert.equal(scoped.scope, "project"); assert.equal(scoped.results[0]!.path, "project/note.md");
  for (const scope of ["escape", "alias", "missing", "project/note.md", ".ssh"]) assert.equal(h.search({ query: "needle", scope }).kind, "error");
  for (const options of [{ ...h.options, allowedRoots: [h.defaultCwd] }, { ...h.options, stateFile: target },
    { ...h.options, stateFile: resolve(h.root, "state.json"), knowledgeRoot: resolve(h.root, "cache") },
    { ...h.options, knowledgeRoot: resolve(h.knowledgeRoot, ".ssh") }]) {
    const result = knowledgeSearch(options, { query: "needle" }); assert.equal(result.kind, "error"); assert.ok(!JSON.stringify(result).includes(h.root));
  }
  const stateAlias = resolve(h.root, "state-alias"); symlinkSync(target, stateAlias);
  assert.equal(knowledgeSearch({ ...h.options, stateFile: stateAlias }, { query: "needle" }).kind, "error");
  renameSync(h.knowledgeRoot, h.knowledgeRoot + "-old"); symlinkSync(outside, h.knowledgeRoot);
  assert.equal(h.search({ query: "needle" }).kind, "error");
});

test("default excludes apply at every depth, including explicit scopes; Archive is opt-in and case-insensitive", t => {
  const h = fixture(t); h.put("visible.md");
  for (const dir of [".git", ".obsidian", ".trash", ".stversions", "node_modules", ".telegram-uploads", "Archive", "mixed/aRcHiVe"]) {
    h.put(`${dir}/note.md`); h.put(`nested/${dir}/note.md`);
    assert.equal(h.search({ query: "needle", scope: dir }).kind, "error");
  }
  assert.deepEqual(paths(h.search({ query: "needle" })), ["visible.md"]);
  assert.deepEqual(paths(h.search({ query: "needle", includeArchive: true })), ["Archive/note.md", "mixed/aRcHiVe/note.md", "nested/Archive/note.md", "nested/mixed/aRcHiVe/note.md", "visible.md"]);
  assert.deepEqual(paths(h.search({ query: "needle", scope: "Archive", includeArchive: true })), ["Archive/note.md"]);
});

test("multiword AND covers paths and content; path/title rank first with stable ties and original line numbers", t => {
  const h = fixture(t);
  h.put("Alpha/project.md", "# Research\nBETA\nthird beta\nfourth beta\nfifth beta");
  h.put("body.md", "# Other\nalpha\nbeta beta"); h.put("title.md", "# Alpha\nbeta"); h.put("partial.md", "alpha only");
  h.put("Alpha/beta-empty.md", ""); h.put("z.md", "alpha beta"); h.put("a.md", "alpha beta");
  const result = ok(h.search({ query: " ALPHA\tBeTa " }));
  assert.deepEqual(result.results.map(r => r.path), ["Alpha/beta-empty.md", "Alpha/project.md", "title.md", "a.md", "body.md", "z.md"]);
  assert.deepEqual(result.results[0]!.matches, []); assert.equal(result.results[0]!.pathMatched, true);
  assert.equal(result.results[1]!.title, "Research"); assert.deepEqual(result.results[1]!.matches.map(m => m.line), [2, 3]);
  assert.equal(result.results[2]!.pathMatched, false);
  assert.deepEqual(paths(h.search({ query: "alpha absent" })), []);
  assert.deepEqual(paths(h.search({ query: "[regex]*" })), []);
});

// Exercise the same fixtures with the real prefilter whenever a trusted rg is available.
function both(h: ReturnType<typeof fixture>, input: { query: string; scope?: string; includeArchive?: boolean; sort?: string; limit?: number }) {
  const node = ok(h.search(input)), rgBinary = rgPath();
  if (rgBinary) assert.deepEqual(ok(knowledgeSearch({ ...h.options, rgBinary }, input)), { ...node, engine: "rg" }, input.query);
  return node;
}

const cjk = "深圳跨境物流";
const testLimits: Record<keyof typeof KNOWLEDGE_SEARCH_LIMITS, number> = KNOWLEDGE_SEARCH_LIMITS;

test("Node reads each file once and discards tentative CJK hits on a later strict hit", t => {
  const h = fixture(t);
  const files = [h.put("a.md", "深圳 物流"), h.put("b.md", cjk), h.put("c.md", "跨境 物流")];
  const opened: string[] = [], open = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (files.includes(String(args[0]))) opened.push(String(args[0]));
    return open(...args);
  });
  const result = ok(h.search({ query: cjk }));
  assert.deepEqual(opened, files);
  assert.deepEqual(paths(result), ["b.md"]);
  assert.equal("relaxed" in result, false);
  assert.equal(result.budgetReached, false);
});

for (const budget of ["files", "bytes", "deadline"]) test("Node never adopts tentative hits on an incomplete strict scan: " + budget, t => {
  const h = fixture(t), first = h.put("a.md", "深圳 物流");
  if (budget === "deadline") {
    // Expire during the last read, with no next iteration to set budgetReached.
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const open = fs.openSync;
    t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
      if (args[0] === first) now = testLimits.milliseconds;
      return open(...args);
    });
  } else {
    h.put("b.md", cjk);
    if (budget === "files") t.mock.property(testLimits, "files", 1);
    else t.mock.property(testLimits, "readBytes", Buffer.byteLength("深圳 物流") + 1);
  }
  const result = ok(h.search({ query: cjk }));
  assert.equal(result.budgetReached, true);
  assert.equal(result.totalMatched, 0);
  assert.equal("relaxed" in result, false);
});

test("CJK matches count only distinct visible terms, not masked values or generated placeholders", t => {
  const h = fixture(t);
  h.put("inline.md", "深圳 password=物流_PRIVATE");
  h.put("reuse.md", "深圳\npassword=物流_PRIVATE\n物流_PRIVATE");
  h.put("key.md", "深圳\n-----BEGIN PRIVATE KEY-----\n物流_PRIVATE\n-----END PRIVATE KEY-----");
  h.put("mask.md", "微信 token=hidden_PRIVATE");
  h.put("other-line.md", "微信 token=PRIVATE_VALUE\npassword=hidden");
  for (const query of [cjk, "微信hidden"]) {
    const result = both(h, { query });
    assert.equal(result.totalMatched, 0);
    assert.equal("relaxed" in result, false);
  }
  h.put("safe.md", [
    "---", "title: PRIVATE_REUSED", "tags: [public, PRIVATE_REUSED]", "---",
    "password=PRIVATE_REUSED", "深圳 PRIVATE_REUSED", "-----BEGIN PRIVATE KEY-----",
    "物流 PRIVATE_KEY_BODY", "-----END PRIVATE KEY-----", 'authorization="start', "深圳 PRIVATE_BODY", 'end"',
    "深圳 visible", "深圳 duplicate", "物流 password=PRIVATE_VALUE", "跨境 last",
  ].join("\r\n"));
  const result = both(h, { query: cjk }), hit = result.results[0]!;
  assert.equal(result.relaxed, true);
  assert.deepEqual(paths(result), ["safe.md"]);
  assert.equal(hit.title, undefined);
  assert.deepEqual(hit.tags, ["public"]);
  assert.deepEqual(hit.matches, [{ line: 13, snippet: "深圳 visible" }, { line: 15, snippet: "物流 password=[sensitive field hidden]" }]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test("CJK coverage precedes both sorts; path, title and repeated lines count once", t => {
  const h = fixture(t);
  h.put("深圳.md", "# 深圳\n深圳\n深圳", 500);
  h.put("深圳/new.md", "# 深圳\n深圳\n物流\n物流", 400);
  h.put("深圳/物流.md", "", 100);
  h.put("body.md", "深圳\n深圳\n跨境\n物流", 10);
  h.put("跨境/path.md", "物流\n物流\n物流", 200);
  const rel = both(h, { query: cjk });
  assert.equal(rel.relaxed, true);
  assert.deepEqual(paths(rel), ["body.md", "深圳/new.md", "深圳/物流.md", "跨境/path.md"]);
  assert.deepEqual(rel.results[0]!.matches.map(m => m.line), [1, 3]);
  assert.deepEqual(rel.results[2]!.matches, []);
  assert.equal(rel.results[3]!.pathMatched, true);
  assert.deepEqual(rel.results[3]!.matches.map(m => m.line), [1, 2]);
  const recent = both(h, { query: cjk, sort: "recent" });
  assert.deepEqual(paths(recent), ["body.md", "深圳/new.md", "跨境/path.md", "深圳/物流.md"]);
});

test("CJK snippet diversity uses the clipped first snippet and centers the next new term", t => {
  const h = fixture(t), prefix = "深圳" + "文".repeat(160);
  h.put("note.md", [prefix + "物流", "深圳", prefix + "物流", "跨境"].join("\n"));
  const hit = both(h, { query: cjk }).results[0]!;
  assert.deepEqual(hit.matches.map(m => m.line), [1, 3]);
  assert.doesNotMatch(hit.matches[0]!.snippet, /物流/);
  assert.match(hit.matches[1]!.snippet, /物流/);
});

test("CJK expansion covers mixed scripts, NFKC queries only, hyphens, dotted I and Han bigrams", t => {
  const h = fixture(t);
  h.put("ascii.md", "微信 iLink");
  h.put("wide.md", "微信 ｉＬｉｎｋ");
  h.put("dotted.md", "微信 İSTANBUL");
  h.put("word.md", "一心 一意");
  h.put("singles.md", "𠀀𠀁 𠀁𠀂");
  for (const [query, path] of [["微信iLink过期", "ascii.md"], ["微信ｉＬｉｎｋ", "ascii.md"],
    ["微信-iLink", "ascii.md"], ["微信İstanbul", "dotted.md"], ["一心一意", "word.md"], ["𠀀𠀁𠀂", "singles.md"]] as const) {
    const result = both(h, { query });
    assert.equal(result.relaxed, true, query);
    assert.deepEqual(paths(result), [path], query);
  }
  const strict = both(h, { query: "微信 ｉＬｉｎｋ" });
  assert.deepEqual(paths(strict), ["wide.md"]);
  assert.equal("relaxed" in strict, false);
});

test("spaced AND, repeated terms, paths, identifiers and extensions stay literal before and after NFKC", t => {
  const h = fixture(t);
  h.put("note.md", "alpha 深圳 跨境 物流 腾讯云 部署 方案");
  for (const query of ["alpha absent", cjk + " absent", cjk + "  " + cjk, "深圳\t跨境物流", "深圳　跨境物流",
    ...["/", "\\", "_", "／", "＼", "＿", "¨"].map(gap => "深圳" + gap + "跨境物流"),
    "腾讯云部署方案.md", "腾讯云部署方案．ＭＤ", "腾讯云部署方案.X1234567"]) {
    const result = both(h, { query });
    assert.equal(result.totalMatched, 0, query);
    assert.equal("relaxed" in result, false, query);
  }
  assert.deepEqual(paths(both(h, { query: "腾讯云部署方案" })), ["note.md"]);
});

test("CJK thresholds round up over at most twelve unique terms", t => {
  const h = fixture(t), words = Array.from({ length: 15 }, (_, i) => "v" + (10 + i));
  h.put("six.md", words.slice(0, 6).join(" "));
  h.put("five.md", [...words.slice(0, 5), ...words.slice(11)].join(" "));
  h.put("three.md", "深圳 v10 v11");
  h.put("two.md", "深圳 v10");
  const query = "深圳，深圳，" + words.join("，");
  assert.deepEqual(paths(both(h, { query })), ["six.md"]);
  assert.deepEqual(paths(both(h, { query: "深圳，v10，v11，v12，v13" })).sort(), ["five.md", "six.md", "three.md"]);
});

test("CJK filters respect scope, archives, public exceptions and sensitive paths", t => {
  const h = fixture(t);
  for (const path of [".env.example", "id_ed25519.pub", "Archive/old.md", ".env", "id_ed25519", ".ssh/note.md"])
    h.put("docs/" + path, "深圳 物流");
  h.put("outside.md", cjk);
  const input = { query: cjk, scope: "docs" };
  const scoped = both(h, input);
  assert.equal(scoped.relaxed, true);
  assert.deepEqual(paths(scoped), ["docs/.env.example", "docs/id_ed25519.pub"]);
  assert.deepEqual(paths(both(h, { ...input, includeArchive: true })), ["docs/.env.example", "docs/Archive/old.md", "docs/id_ed25519.pub"]);
  const strict = both(h, { query: cjk });
  assert.deepEqual(paths(strict), ["outside.md"]);
  assert.equal("relaxed" in strict, false);
});

test("relaxed totals and flags survive limit, 7 KiB clipping and removal of the last result", t => {
  const h = fixture(t);
  for (let i = 0; i < 12; i++) h.put(i + ".md", ("深圳 物流 " + "文".repeat(160) + "\n").repeat(2));
  for (const limit of [1, 20]) {
    const result = both(h, { query: cjk, limit });
    assert.equal(result.totalMatched, 12);
    assert.equal(result.relaxed, true);
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 7 * 1024);
    if (limit === 1) assert.equal(result.results.length, 1);
    else assert.ok(result.results.length > 1 && result.results.length < 12);
  }
  t.mock.property(testLimits, "responseBytes", 256);
  const empty = both(h, { query: cjk });
  assert.deepEqual(empty.results, []);
  assert.equal(empty.totalMatched, 12);
  assert.equal(empty.truncated, true);
  assert.equal(empty.relaxed, true);
});

for (const budget of ["files", "readBytes"] as const) test("rg shares " + budget + " across strict exceptions and relaxed candidates", t => {
  const h = fixture(t), rgBinary = rgPath();
  if (!rgBinary) return t.skip("No trusted absolute rg installed.");
  const exception = "x".repeat(20), body = "深圳 物流";
  h.put(".env.example", exception);
  h.put("a.md", body);
  h.put("b.md", body);
  const search = () => ok(knowledgeSearch({ ...h.options, rgBinary }, { query: cjk }));
  // The exception consumes one read in each pass. Only a.md still fits.
  const limit = t.mock.property(testLimits, budget, budget === "files" ? 3 : 2 * exception.length + Buffer.byteLength(body));
  const result = search();
  assert.equal(result.engine, "rg");
  assert.equal(result.budgetReached, true);
  assert.equal(result.relaxed, true);
  assert.deepEqual(paths(result), ["a.md"]);
  limit.mock.restore();
  t.mock.property(testLimits, budget, budget === "files" ? 1 : exception.length);
  const exhausted = search();
  assert.equal(exhausted.engine, "rg");
  assert.equal(exhausted.budgetReached, true);
  assert.equal(exhausted.totalMatched, 0);
  assert.equal("relaxed" in exhausted, false);
});

function secondPassRg(root: string, script: string, query = cjk) {
  return fakeRg(root, `if (process.argv.includes("--files")) process.stdout.write("note.md\\0");
else if (process.argv.includes(${JSON.stringify(query.toLowerCase())})) process.exit(1);
else { ${script} }`);
}

test("rg expands each fallback term with distinct -e arguments and a single dotted I", t => {
  const h = fixture(t), query = "微信-İstanbul-iLink";
  h.put("note.md", "微信 İSTANBUL");
  const rgBinary = secondPassRg(h.root, `const terms = process.argv.flatMap((arg, i) => arg === "-e" ? [process.argv[i+1]] : []);
if (terms.length !== 4 || !["微信", "i\\u0307stanbul", "ilink", "İ"].every(t => terms.includes(t))) process.exit(2);
process.stdout.write("note.md\\0");`, query);
  const result = ok(knowledgeSearch({ ...h.options, rgBinary }, { query }));
  assert.equal(result.engine, "rg");
  assert.equal(result.budgetReached, false);
  assert.equal(result.relaxed, true);
  assert.deepEqual(paths(result), ["note.md"]);
});

for (const mode of ["exit 1", "failure", "overflow", "timeout"]) test("second rg filter handles " + mode, t => {
  const h = fixture(t);
  h.put("note.md", "深圳 物流");
  const script = mode === "exit 1" ? "process.exit(1)" : mode === "failure" ? "process.exit(2)" :
    mode === "overflow" ? `process.stdout.write("x".repeat(${testLimits.rgBytes * 2}))` :
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000)";
  const rgBinary = secondPassRg(h.root, script);
  const result = ok(knowledgeSearch({ ...h.options, rgBinary }, { query: cjk }));
  assert.equal(result.engine, mode === "exit 1" ? "rg" : "node");
  assert.equal(result.budgetReached, mode !== "exit 1");
  if (mode === "failure" || mode === "overflow") {
    assert.deepEqual(paths(result), ["note.md"]);
    assert.equal(result.relaxed, true);
  } else {
    assert.equal(result.totalMatched, 0);
    assert.equal("relaxed" in result, false);
  }
});

test("the second rg filter inherits the request deadline instead of resetting it", t => {
  const h = fixture(t), marker = resolve(h.root, "second");
  h.put("note.md", "深圳 物流");
  const rgBinary = secondPassRg(h.root, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");
process.stdout.write("note.md\\0");`);
  // The first pass spends half the budget; the second filter uses the rest.
  let start = true;
  t.mock.method(performance, "now", () => {
    if (start) { start = false; return 0; }
    return fs.existsSync(marker) ? testLimits.milliseconds : testLimits.milliseconds / 2;
  });
  const result = ok(knowledgeSearch({ ...h.options, rgBinary }, { query: cjk }));
  assert.ok(fs.existsSync(marker));
  assert.equal(result.engine, "rg");
  assert.equal(result.budgetReached, true);
  assert.equal(result.totalMatched, 0);
  assert.equal("relaxed" in result, false);
});

test("rg cannot start relaxed matching after an incomplete strict filter", t => {
  const h = fixture(t);
  h.put("note.md", "深圳 物流");
  const rgBinary = fakeRg(h.root, "process.exit(2)");
  const result = ok(knowledgeSearch({ ...h.options, rgBinary }, { query: cjk }));
  assert.equal(result.engine, "node");
  assert.equal(result.budgetReached, true);
  assert.equal(result.totalMatched, 0);
  assert.equal("relaxed" in result, false);
});

test("scope replacement during the second rg pass fails closed", t => {
  const h = fixture(t), scope = dirname(h.put("project/note.md", "深圳 物流"));
  const outside = resolve(h.root, "outside");
  mkdirSync(outside);
  writeFileSync(resolve(outside, "note.md"), "深圳 物流 OUTSIDE_PRIVATE");
  const rgBinary = secondPassRg(h.root, `const fs = require("node:fs"), scope = process.cwd();
fs.renameSync(scope, scope + "-saved");
fs.symlinkSync(${JSON.stringify(outside)}, scope);
process.stdout.write("note.md\\0");`);
  const result = knowledgeSearch({ ...h.options, rgBinary }, { query: cjk, scope: "project" });
  assert.equal(result.kind, "error");
  assert.equal(result.error, "unavailable");
  assert.doesNotMatch(JSON.stringify(result), /OUTSIDE_PRIVATE|outside|project/);
  assert.ok(fs.lstatSync(scope).isSymbolicLink());
});

test("frontmatter title/tags, heading fallback, credentials and reused values are redacted before clipping", t => {
  const h = fixture(t);
  h.put("inline.md", '---\ntitle: "needle password=DO_NOT_RETAIN_TITLE"\ntags: [one, "two", token=DO_NOT_RETAIN_TAG]\n---\n# Ignored\nneedle password=DO_NOT_RETAIN_BODY\nneedle DO_NOT_RETAIN_BODY\nneedle /Users/private/secret.md\n' + "x".repeat(230) + " needle Bearer DO_NOT_RETAIN_END");
  h.put("block.md", "---\ntags:\n  - first\n  - second\n---\n# needle Heading\n-----BEGIN PRIVATE KEY-----\nneedle PRIVATE_KEY_BODY\n-----END PRIVATE KEY-----\nneedle after key");
  h.put("reused.md", "---\ntitle: DO_NOT_RETAIN_REUSED\ntags: [DO_NOT_RETAIN_REUSED]\n---\nneedle password=DO_NOT_RETAIN_REUSED");
  h.put("password=DO_NOT_RETAIN_FILENAME.md", "needle");
  const result = ok(h.search({ query: "needle" })), inline = result.results.find(r => r.path === "inline.md")!, block = result.results.find(r => r.path === "block.md")!;
  assert.match(inline.title!, /^needle password=\[sensitive field hidden\]/); assert.deepEqual(inline.tags, ["one", "two", "token=[sensitive field hidden]"]);
  assert.equal(block.title, "needle Heading"); assert.deepEqual(block.tags, ["first", "second"]);
  assert.ok(block.matches.some(m => m.line === 10 && m.snippet === "needle after key"));
  assert.doesNotMatch(JSON.stringify(result), /DO_NOT_RETAIN|PRIVATE_KEY_BODY/);
  const secretQuery = ok(h.search({ query: "password=DO_NOT_RETAIN_BODY" })); assert.doesNotMatch(JSON.stringify(secretQuery), /DO_NOT_RETAIN/);
  const long = h.put("long.md", `---\ntitle: needle ${"长".repeat(200)}\ntags: [${Array.from({ length: 12 }, () => "标".repeat(100)).join(",")} ]\n---\nneedle ${"文".repeat(500)}`);
  assert.ok(long); const hit = ok(h.search({ query: "long" })).results[0]!;
  assert.equal(hit.title!.length, 120); assert.equal(hit.tags!.length, 8); assert.ok(hit.tags!.every(s => s.length <= 64));
  assert.ok(ok(h.search({ query: "needle" })).results.every(r => r.matches.every(m => m.snippet.length <= KNOWLEDGE_SEARCH_LIMITS.snippetChars)));
});

test("document masking preserves CRLF source lines and hides multiline and reused YAML values in both engines", t => {
  const h = fixture(t);
  h.put("masked.md", [
    "---", 'title: "REUSED_PRIVATE_VALUE"', "tags:", "  - safe", "  - REUSED_PRIVATE_VALUE", "  - token=TAG_PRIVATE_VALUE", "---",
    "password=", "REUSED_PRIVATE_VALUE", "needle REUSED_PRIVATE_VALUE",
    "-----BEGIN RSA PRIVATE KEY-----", "needle PRIVATE_KEY_BODY", "-----END RSA PRIVATE KEY-----",
    'authorization="start', "needle PRIVATE_BODY", 'end"', "needle visible", "needle password=INLINE_PRIVATE_VALUE",
  ].join("\r\n"));
  const input = { query: "Needle" }, node = ok(h.search(input));
  const hit = node.results[0]!;
  assert.equal(hit.title, undefined);
  assert.deepEqual(hit.tags, ["safe", "token=[sensitive field hidden]"]);
  assert.deepEqual(hit.matches, [{ line: 17, snippet: "needle visible" }, { line: 18, snippet: "needle password=[sensitive field hidden]" }]);
  assert.doesNotMatch(JSON.stringify(node), /PRIVATE/);
  const rgBinary = rgPath();
  if (rgBinary) assert.deepEqual(ok(knowledgeSearch({ ...h.options, rgBinary }, input)), { ...node, engine: "rg" });
});

test("long single lines keep late matches and bounded, control-free Unicode titles, tags and snippets", t => {
  const h = fixture(t), emoji = "😀", prefix = "文".repeat(90_000);
  h.put("long.md", [
    "---", "title: " + "a".repeat(119) + "\u200B" + emoji + "end",
    "tags: [" + "b".repeat(63) + "\u0001" + emoji + "end]", "---",
    prefix + "NeEdLe " + emoji.repeat(100), "needle\u200b again",
  ].join("\n"));
  const input = { query: "needle" }, node = ok(h.search(input)), hit = node.results[0]!;
  assert.equal(hit.title, "a".repeat(119) + emoji);
  assert.deepEqual(hit.tags, ["b".repeat(63) + emoji]);
  assert.equal(hit.matches[0]?.line, 5);
  assert.ok(hit.matches[0]?.snippet.startsWith("文".repeat(40) + "NeEdLe "));
  assert.equal(hit.matches[1]?.snippet, "needle again");
  assert.ok(hit.matches.every(m => m.snippet.isWellFormed() && m.snippet.length <= KNOWLEDGE_SEARCH_LIMITS.snippetChars));
  const rgBinary = rgPath();
  if (rgBinary) assert.deepEqual(ok(knowledgeSearch({ ...h.options, rgBinary }, input)), { ...node, engine: "rg" });
});

test("binary, invalid UTF-8, oversized and unreadable files are skipped; missing rg falls back safely", t => {
  const h = fixture(t); h.put("good.md"); h.put("binary.md", Buffer.from("needle\0binary")); h.put("invalid.md", Buffer.from([0xff, 0xfe]));
  h.put("large.md", "needle" + "x".repeat(KNOWLEDGE_SEARCH_LIMITS.fileBytes));
  chmodSync(h.put("unreadable.md"), 0);
  assert.deepEqual(paths(h.search({ query: "needle" })), ["good.md"]);
  for (const rgBinary of [null, "rg", resolve(h.root, "missing-rg")]) {
    const result = ok(knowledgeSearch({ ...h.options, rgBinary }, { query: "needle" }));
    assert.equal(result.engine, "node"); assert.equal(result.budgetReached, false); assert.equal(result.totalMatched, 1);
  }
});

test("limit and compact JSON budget truncate without changing totalMatched", t => {
  const h = fixture(t);
  for (let i = 0; i < 22; i++) h.put(`note-${String(i).padStart(2, "0")}.md`, `---\ntitle: needle ${"题".repeat(110)}\ntags: [${Array.from({ length: 8 }, () => "标".repeat(64)).join(",")} ]\n---\n${(`needle ${"文".repeat(220)}\n`).repeat(3)}`);
  const limited = ok(h.search({ query: "needle", limit: 1 })); assert.equal(limited.totalMatched, 22); assert.equal(limited.results.length, 1); assert.equal(limited.truncated, true);
  const result = ok(h.search({ query: "needle", limit: 20 }));
  assert.equal(result.totalMatched, 22); assert.equal(result.truncated, true); assert.equal(result.budgetReached, false);
  assert.ok(result.results.length < 20); assert.ok(Buffer.byteLength(JSON.stringify(result)) <= KNOWLEDGE_SEARCH_LIMITS.responseBytes);
});

test("Node file-count, directory-depth and byte budgets stop with budgetReached", t => {
  const h = fixture(t);
  for (let i = 0; i < 2001; i++) h.put(`files/${String(i).padStart(4, "0")}.md`);
  const files = ok(h.search({ query: "needle", scope: "files" })); assert.equal(files.budgetReached, true); assert.ok(files.totalMatched <= 2000);
  h.put("deep/" + "dir/".repeat(13) + "note.md");
  assert.equal(ok(h.search({ query: "needle", scope: "deep" })).budgetReached, true);
  for (let i = 0; i < 17; i++) h.put(`bytes/${i}.md`, "needle" + "x".repeat(512 * 1024 - 6));
  const bytes = ok(h.search({ query: "needle", scope: "bytes" })); assert.equal(bytes.budgetReached, true); assert.ok(bytes.totalMatched <= 16);
});

test("real absolute rg and Node have identical semantics, exclusions, ranking and redaction without PATH", t => {
  const rgBinary = rgPath(); if (!rgBinary) return t.skip("No trusted absolute rg installed; Node fallback is covered.");
  const h = fixture(t); h.put("Alpha/note.md", "---\ntitle: Beta\ntags: [one, two]\n---\nneedle password=DO_NOT_RETAIN");
  h.put("alpha-beta.md", ""); h.put("other.md", "alpha beta"); h.put(".hidden.md", "alpha beta");
  for (const dir of [".git", ".obsidian", ".trash", ".stversions", "node_modules", ".telegram-uploads", "Archive", "nested/aRcHiVe"]) h.put(`${dir}/alpha.md`, "beta");
  symlinkSync(resolve(h.knowledgeRoot, "Alpha"), resolve(h.knowledgeRoot, "linked"));
  h.put(".env", "alpha beta"); h.put("binary.md", "alpha beta\0");
  for (const input of [{ query: "alpha beta" }, { query: "alpha beta", includeArchive: true }, { query: "alpha needle", scope: "Alpha" }]) {
    const node = ok(h.search(input)), rg = ok(knowledgeSearch({ ...h.options, rgBinary }, input));
    assert.equal(rg.engine, "rg"); assert.deepEqual({ ...rg, engine: "node" }, node);
    assert.ok(rg.results.every(r => !r.path.includes(".telegram-uploads")));
    assert.equal(ok(knowledgeSearch({ ...h.options, rgBinary: undefined }, input)).engine, "rg");
  }
});

test("rg receives only explicit arguments and an empty environment; hostile candidates cannot escape", t => {
  const h = fixture(t); h.put("note.md");
  const rgBinary = fakeRg(h.root, `if (Object.keys(process.env).some(k => k !== '__CF_USER_TEXT_ENCODING' && k !== 'NODE_V8_COVERAGE') || !process.argv.includes('--no-follow') || !process.argv.includes('--glob')) process.exit(2);
if (process.argv.includes('--files-with-matches') && (!process.argv.includes('--fixed-strings') || !process.argv.includes('--ignore-case') || !process.argv.includes('-e') || !process.argv.includes('!**/.env.*') || !process.argv.includes('!**/.ssh/**'))) process.exit(2);
process.stdout.write('note.md\\0../outside.md\\0/etc/passwd\\0');`);
  const result = ok(knowledgeSearch({ ...h.options, rgBinary }, { query: "needle" }));
  assert.equal(result.engine, "rg"); assert.equal(result.budgetReached, false); assert.deepEqual(result.results.map(r => r.path), ["note.md"]);
});

for (const phase of ["enumeration", "content"]) for (const mode of ["failure", "overflow", "timeout"] as const) test(`rg ${phase} ${mode} is bounded and never returns partial output as complete`, t => {
  const h = fixture(t); h.put("note.md");
  const script = mode === "failure" ? "process.exit(2)" : mode === "overflow" ? `process.stdout.write('x'.repeat(${KNOWLEDGE_SEARCH_LIMITS.rgBytes * 2}))` : "process.on('SIGTERM', () => {}); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000)";
  const rgBinary = fakeRg(h.root, phase === "content" ? `if (process.argv.includes('--files')) { process.stdout.write('note.md\\0'); } else { ${script} }` : script), start = performance.now();
  const result = ok(knowledgeSearch({ ...h.options, rgBinary }, { query: "needle" }));
  assert.equal(result.engine, "node"); assert.equal(result.budgetReached, true); assert.ok(performance.now() - start < 8000);
  if (mode !== "timeout") assert.equal(result.results[0]!.path, "note.md");
});

test("rg anchor prefilter finds late matches beyond 2100 distractors without consuming precision-read budgets", t => {
  const rgBinary = rgPath(); if (!rgBinary) return t.skip("No trusted absolute rg installed.");
  const h = fixture(t);
  for (let i = 0; i < 2105; i++) h.put(`aaa/${String(i).padStart(4, "0")}.md`, "unrelated material ".repeat(300));
  h.put("zzz/Writing/target.md", "# 范凯说AI\nverified needle");
  for (const query of ["范凯说AI", "范凯说AI needle"]) {
    const rg = ok(knowledgeSearch({ ...h.options, rgBinary }, { query }));
    assert.equal(rg.engine, "rg"); assert.deepEqual(rg.results.map(r => r.path), ["zzz/Writing/target.md"]);
    assert.equal(rg.totalMatched, 1); assert.equal(rg.budgetReached, false); assert.equal(rg.truncated, false);
  }
  const node = ok(h.search({ query: "范凯说AI needle" }));
  assert.equal(node.engine, "node"); assert.equal(node.budgetReached, true); assert.equal(node.totalMatched, 0);
});

test("rg safely handles dash anchors, scope path terms, path-only matches and normal exit 1", t => {
  const rgBinary = rgPath(); if (!rgBinary) return t.skip("No trusted absolute rg installed.");
  const h = fixture(t);
  h.put("Writing/target.md", "needle -flag --test"); h.put("Writing/only.md", "");
  h.put("scope-only/empty.md", ""); h.put("both/needle.md", "needle");
  for (const input of [{ query: "-flag" }, { query: "--test" }, { query: "writing needle", scope: "Writing" },
    { query: "scope-only", scope: "scope-only" }, { query: "needle", scope: "both" }, { query: "not-present" }]) {
    const rg = ok(knowledgeSearch({ ...h.options, rgBinary }, input));
    assert.equal(rg.engine, "rg"); assert.equal(rg.budgetReached, false);
    assert.deepEqual({ ...rg, engine: "node" }, ok(h.search(input)));
    assert.equal(rg.totalMatched, input.query === "not-present" ? 0 : 1);
  }
});

test("rg prefilter preserves JS lowercase expansion and allowed sensitive-glob exceptions", t => {
  const rgBinary = rgPath(); if (!rgBinary) return t.skip("No trusted absolute rg installed.");
  const h = fixture(t);
  h.put("dotted.md", "İSTANBUL"); h.put(".env.example", "needle template"); h.put("id_ed25519.pub", "needle public");
  h.put(".env", "needle PRIVATE_ENV"); h.put("id_ed25519", "needle PRIVATE_KEY");
  h.put(".env.sample/child.md", "needle"); h.put("id_rsa.pub/child.md", "needle");
  for (const query of ["i", "i\u0307stanbul", "needle"]) {
    const rg = ok(knowledgeSearch({ ...h.options, rgBinary }, { query }));
    assert.equal(rg.engine, "rg"); assert.equal(rg.budgetReached, false);
    assert.deepEqual({ ...rg, engine: "node" }, ok(h.search({ query })));
    assert.doesNotMatch(JSON.stringify(rg), /PRIVATE_ENV|PRIVATE_KEY/);
  }
});

test("rg and Node reject a swapped ancestor at open but keep safe hardlinked notes", t => {
  const h = fixture(t), other = resolve(h.root, "outside");
  mkdirSync(other);
  const source = resolve(other, "source.md");
  writeFileSync(source, "needle safe hardlink");
  linkSync(source, resolve(h.knowledgeRoot, "hard.md"));
  const file = h.put("docs/note.md", "needle original");
  writeFileSync(resolve(other, "note.md"), "needle OUTSIDE_PRIVATE");
  const open = fs.openSync, parent = dirname(file);
  let swaps = 0;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (args[0] === file) {
      swaps++;
      renameSync(parent, parent + "-saved");
      symlinkSync(other, parent);
    }
    return open(...args);
  });
  const engines = [null, ...(rgPath() ? [rgPath()!] : [])];
  let baseline: KnowledgeSearchResult | undefined;
  for (const rgBinary of engines) {
    const result = ok(knowledgeSearch({ ...h.options, rgBinary }, { query: "needle" }));
    assert.equal(result.engine, rgBinary ? "rg" : "node");
    assert.equal(result.budgetReached, false);
    assert.deepEqual(paths(result), ["hard.md"]);
    assert.doesNotMatch(JSON.stringify(result), /OUTSIDE_PRIVATE/);
    if (baseline) assert.deepEqual({ ...result, engine: "node" }, baseline);
    baseline = result;
    fs.unlinkSync(parent); renameSync(parent + "-saved", parent);
  }
  assert.equal(swaps, engines.length);
});

test("early binary detection leaves Node read budget for late text results", t => {
  const h = fixture(t), binary = Buffer.alloc(KNOWLEDGE_SEARCH_LIMITS.fileBytes, 120); binary[0] = 0;
  for (let i = 0; i < 24; i++) h.put(`aaa/${i}.bin`, binary);
  h.put("zzz/target.md", "needle");
  const result = ok(h.search({ query: "needle" }));
  assert.equal(result.engine, "node"); assert.equal(result.budgetReached, false);
  assert.deepEqual(result.results.map(r => r.path), ["zzz/target.md"]);
});

test("personal notes preserve slash commands, API routes and local filesystem paths", t => {
  const h = fixture(t);
  h.put("commands.md", `---\ntitle: /new and /api/v1/chat\ntags: [/new, /api/v1/chat]\n---\nUse /new /cwd /skills and /api/v1/chat.\nneedle /Users/private/secret.md ~/secret C:\\private ${h.knowledgeRoot}/private.md\nneedle /etc/passwd /tmp/private /usr/bin/private\nKeep /new /api/v1/chat /etcetera and /rooted.`);
  for (const rgBinary of [null, ...(rgPath() ? [rgPath()!] : [])]) {
    for (const query of ["/new", "needle"]) {
      const result = ok(knowledgeSearch({ ...h.options, rgBinary }, { query }));
      assert.equal(result.totalMatched, 1); assert.equal(result.query, query);
      const hit = result.results[0]!;
      assert.equal(hit.title, "/new and /api/v1/chat"); assert.deepEqual(hit.tags, ["/new", "/api/v1/chat"]);
      if (query === "/new") assert.ok(hit.matches.some(m => m.snippet.includes("/new") && m.snippet.includes("/api/v1/chat")));
      else {
        assert.ok(hit.matches.some(m => m.snippet.includes("/Users/private/secret.md") && m.snippet.includes("~/secret")));
        assert.ok(hit.matches.some(m => m.snippet.includes("/etc/passwd") && m.snippet.includes("/usr/bin/private")));
      }
    }
    const kept = ok(knowledgeSearch({ ...h.options, rgBinary }, { query: "/etcetera" }));
    assert.ok(kept.results[0]!.matches.some(m => m.snippet.includes("/rooted")));
  }
});

test("rg cannot race a scope into an external symlink", t => {
  const h = fixture(t); h.put("project/note.md");
  const outside = resolve(h.root, "outside"); mkdirSync(outside); writeFileSync(resolve(outside, "note.md"), "needle OUTSIDE_PRIVATE");
  const scope = resolve(h.knowledgeRoot, "project");
  const rgBinary = fakeRg(h.root, `const fs = require('node:fs'); fs.renameSync(${JSON.stringify(scope)}, ${JSON.stringify(scope + "-old")}); fs.symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(scope)}); process.stdout.write('note.md\\0');`);
  const result = knowledgeSearch({ ...h.options, rgBinary }, { query: "needle", scope: "project" });
  assert.equal(result.kind, "error"); assert.doesNotMatch(JSON.stringify(result), /OUTSIDE_PRIVATE|outside|project/);
  rmSync(scope); // Own fixture only; restore no shared state.
});

test("updatedAt is returned and sort=recent/relevance tie-breaking work identically across rg and Node", t => {
  const h = fixture(t);
  const tOld = Date.UTC(2026, 2, 1, 10, 0, 0) / 1000;
  const tMid = Date.UTC(2026, 10, 15, 12, 30, 0) / 1000;
  const tNew = Date.UTC(2026, 11, 8, 8, 15, 0) / 1000;
  h.put("2026-03/substack-title.md", "# Substack\nsubstack substack", tOld);
  h.put("2026-11/note-b.md", "substack", tMid);
  h.put("2026-11/note-a.md", "substack", tMid);
  h.put("2026-12/latest.md", "substack", tNew);
  const engines: Array<string | null> = [null, ...(rgPath() ? [rgPath()!] : [])];
  for (const rgBinary of engines) {
    const rel = ok(knowledgeSearch({ ...h.options, rgBinary }, { query: "substack" }));
    // Higher relevance wins first; equal relevance breaks ties by newer updatedAt, then path.
    assert.deepEqual(rel.results.map(r => r.path), ["2026-03/substack-title.md", "2026-12/latest.md", "2026-11/note-a.md", "2026-11/note-b.md"]);
    assert.equal(rel.results[0]!.updatedAt, "2026-03-01T10:00:00Z");
    assert.equal(rel.results[1]!.updatedAt, "2026-12-08T08:15:00Z");
    const recent = ok(knowledgeSearch({ ...h.options, rgBinary }, { query: "substack", sort: "recent" }));
    assert.deepEqual(recent.results.map(r => r.path), ["2026-12/latest.md", "2026-11/note-a.md", "2026-11/note-b.md", "2026-03/substack-title.md"]);
  }
});

test("equal mtime falls back to path/frontmatter date descending without overriding newer mtime", t => {
  const h = fixture(t);
  const synced = Date.UTC(2026, 11, 3, 12, 32, 15) / 1000;
  const editedToday = Date.UTC(2026, 11, 9, 8, 0, 0) / 1000;
  h.put("2026-09-old.md", "substack", synced);
  h.put("2026-11-17-latest-article.md", "substack", synced);
  h.put("frontmatter-only.md", "---\ndate: 2026-11-18\n---\nsubstack", synced);
  h.put("2026-11-monthly.md", "substack", synced);
  h.put("2026-10-01-edited-today.md", "substack", editedToday);
  const recent = ok(h.search({ query: "substack", sort: "recent" }));
  assert.deepEqual(recent.results.map(r => r.path), [
    "2026-10-01-edited-today.md",
    "frontmatter-only.md",
    "2026-11-17-latest-article.md",
    "2026-11-monthly.md",
    "2026-09-old.md",
  ]);
});
