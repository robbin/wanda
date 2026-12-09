import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { accessSync, chmodSync, constants, linkSync, mkdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { knowledgeSearch, KNOWLEDGE_RG_PATHS, KNOWLEDGE_SEARCH_LIMITS, type KnowledgeSearchOptions, type KnowledgeSearchResult } from "../src/bridge/knowledge-search.js";
import { McpSession, KNOWLEDGE_SEARCH_TOOL, type McpOptions } from "../src/mcp/server.js";
import { temp } from "./helpers.js";

function fixture(t: TestContext) {
  const root = temp(t), knowledgeRoot = resolve(root, "knowledge"), defaultCwd = resolve(root, "brain");
  mkdirSync(knowledgeRoot); mkdirSync(defaultCwd);
  const options: KnowledgeSearchOptions = { knowledgeRoot, allowedRoots: [root], stateFile: resolve(root, "state/state.json"), rgBinary: null };
  const put = (path: string, text: string | Buffer = "needle", mtimeSec = 1_700_000_000) => {
    const file = resolve(knowledgeRoot, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text);
    utimesSync(file, mtimeSec, mtimeSec); return file;
  };
  return { root, knowledgeRoot, defaultCwd, options, put, search: (input: unknown) => knowledgeSearch(options, input) };
}
function ok(result: KnowledgeSearchResult) {
  assert.equal(result.kind, "ok"); if (result.kind !== "ok") throw new Error("expected search result"); return result;
}
const paths = (result: KnowledgeSearchResult) => ok(result).results.map(r => r.path);
function rgPath() { return KNOWLEDGE_RG_PATHS.find(path => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } }); }
function fakeRg(root: string, script: string) {
  const path = resolve(root, "rg-fixture.cjs"); writeFileSync(path, `#!${process.execPath}\n${script}\n`, { mode: 0o700 }); return path;
}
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

test("scoped search rejects symlinks, hardlinks, sensitive/protected roots and revalidates each call", t => {
  const h = fixture(t), target = h.put("project/note.md"), outside = resolve(h.root, "outside"); mkdirSync(outside);
  writeFileSync(resolve(outside, "secret.md"), "needle OUTSIDE_PRIVATE");
  symlinkSync(outside, resolve(h.knowledgeRoot, "escape")); symlinkSync(dirname(target), resolve(h.knowledgeRoot, "alias"));
  symlinkSync(target, resolve(h.knowledgeRoot, "linked.md")); linkSync(resolve(outside, "secret.md"), resolve(h.knowledgeRoot, "hard.md"));
  h.put(".env", "needle ENV_PRIVATE"); h.put(".ssh/key.md", "needle SSH_PRIVATE"); h.put("private.pem", "needle PEM_PRIVATE");
  assert.deepEqual(paths(h.search({ query: "needle" })), ["project/note.md"]);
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
  for (const dir of [".git", ".obsidian", ".trash", ".stversions", "node_modules", "Archive", "mixed/aRcHiVe"]) {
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

test("frontmatter title/tags, heading fallback, credentials, reused values and absolute paths are redacted before clipping", t => {
  const h = fixture(t);
  h.put("inline.md", '---\ntitle: "needle password=DO_NOT_RETAIN_TITLE"\ntags: [one, "two", token=DO_NOT_RETAIN_TAG]\n---\n# Ignored\nneedle password=DO_NOT_RETAIN_BODY\nneedle DO_NOT_RETAIN_BODY\nneedle /Users/private/secret.md\n' + "x".repeat(230) + " needle Bearer DO_NOT_RETAIN_END");
  h.put("block.md", "---\ntags:\n  - first\n  - second\n---\n# needle Heading\n-----BEGIN PRIVATE KEY-----\nneedle PRIVATE_KEY_BODY\n-----END PRIVATE KEY-----\nneedle after key");
  h.put("reused.md", "---\ntitle: DO_NOT_RETAIN_REUSED\ntags: [DO_NOT_RETAIN_REUSED]\n---\nneedle password=DO_NOT_RETAIN_REUSED");
  h.put("password=DO_NOT_RETAIN_FILENAME.md", "needle");
  const result = ok(h.search({ query: "needle" })), inline = result.results.find(r => r.path === "inline.md")!, block = result.results.find(r => r.path === "block.md")!;
  assert.match(inline.title!, /^needle password=\[sensitive field hidden\]/); assert.deepEqual(inline.tags, ["one", "two", "token=[sensitive field hidden]"]);
  assert.equal(block.title, "needle Heading"); assert.deepEqual(block.tags, ["first", "second"]);
  assert.ok(block.matches.some(m => m.line === 10 && m.snippet === "needle after key"));
  assert.doesNotMatch(JSON.stringify(result), /DO_NOT_RETAIN|PRIVATE_KEY_BODY|\/Users\/private/);
  const secretQuery = ok(h.search({ query: "password=DO_NOT_RETAIN_BODY" })); assert.doesNotMatch(JSON.stringify(secretQuery), /DO_NOT_RETAIN/);
  const long = h.put("long.md", `---\ntitle: needle ${"长".repeat(200)}\ntags: [${Array.from({ length: 12 }, () => "标".repeat(100)).join(",")} ]\n---\nneedle ${"文".repeat(500)}`);
  assert.ok(long); const hit = ok(h.search({ query: "long" })).results[0]!;
  assert.equal(hit.title!.length, 120); assert.equal(hit.tags!.length, 8); assert.ok(hit.tags!.every(s => s.length <= 64));
  assert.ok(ok(h.search({ query: "needle" })).results.every(r => r.matches.every(m => m.snippet.length <= KNOWLEDGE_SEARCH_LIMITS.snippetChars)));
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
  for (const dir of [".git", ".obsidian", ".trash", ".stversions", "node_modules", "Archive", "nested/aRcHiVe"]) h.put(`${dir}/alpha.md`, "beta");
  symlinkSync(resolve(h.knowledgeRoot, "Alpha"), resolve(h.knowledgeRoot, "linked"));
  h.put(".env", "alpha beta"); h.put("binary.md", "alpha beta\0");
  for (const input of [{ query: "alpha beta" }, { query: "alpha beta", includeArchive: true }, { query: "alpha needle", scope: "Alpha" }]) {
    const node = ok(h.search(input)), rg = ok(knowledgeSearch({ ...h.options, rgBinary }, input));
    assert.equal(rg.engine, "rg"); assert.deepEqual({ ...rg, engine: "node" }, node);
    assert.equal(ok(knowledgeSearch({ ...h.options, rgBinary: undefined }, input)).engine, "rg");
  }
});

test("rg receives only explicit arguments and an empty environment; hostile candidates cannot escape", t => {
  const h = fixture(t); h.put("note.md");
  const rgBinary = fakeRg(h.root, `if (Object.keys(process.env).some(k => k !== '__CF_USER_TEXT_ENCODING') || !process.argv.includes('--no-follow') || !process.argv.includes('--glob')) process.exit(2);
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

test("early binary detection leaves Node read budget for late text results", t => {
  const h = fixture(t), binary = Buffer.alloc(KNOWLEDGE_SEARCH_LIMITS.fileBytes, 120); binary[0] = 0;
  for (let i = 0; i < 24; i++) h.put(`aaa/${i}.bin`, binary);
  h.put("zzz/target.md", "needle");
  const result = ok(h.search({ query: "needle" }));
  assert.equal(result.engine, "node"); assert.equal(result.budgetReached, false);
  assert.deepEqual(result.results.map(r => r.path), ["zzz/target.md"]);
});

test("path redaction preserves slash commands and API routes while hiding local filesystem paths", t => {
  const h = fixture(t);
  h.put("commands.md", `---\ntitle: /new and /api/v1/chat\ntags: [/new, /api/v1/chat]\n---\nUse /new /cwd /skills and /api/v1/chat.\nneedle /Users/private/secret.md ~/secret C:\\private ${h.knowledgeRoot}/private.md\nneedle /etc/passwd /tmp/private /usr/bin/private\nKeep /new /api/v1/chat /etcetera and /rooted.`);
  for (const rgBinary of [null, ...(rgPath() ? [rgPath()!] : [])]) {
    for (const query of ["/new", "needle"]) {
      const result = ok(knowledgeSearch({ ...h.options, rgBinary }, { query }));
      assert.equal(result.totalMatched, 1); assert.equal(result.query, query);
      const hit = result.results[0]!;
      assert.equal(hit.title, "/new and /api/v1/chat"); assert.deepEqual(hit.tags, ["/new", "/api/v1/chat"]);
      if (query === "/new") assert.ok(hit.matches.some(m => m.snippet.includes("/new") && m.snippet.includes("/api/v1/chat")));
      else assert.ok(hit.matches.some(m => m.snippet.includes("[path hidden]")));
      assert.doesNotMatch(JSON.stringify(result), /\/Users\/private|~\/secret|C:|\/etc\/passwd|\/tmp\/private|\/usr\/bin\/private/);
      assert.ok(!JSON.stringify(result).includes(h.knowledgeRoot));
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
