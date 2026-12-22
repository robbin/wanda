import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { accessSync, constants, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { loadBrainConfig, loadConfig, loadCoreRuntimeConfig } from "../src/config.js";
import { buildBrainMcp } from "../src/backend/brain-mcp.js";
import { McpSession, MCP_VERSIONS } from "../src/mcp/server.js";
import { extractMarkdownLinks, KNOWLEDGE_RG_PATHS } from "../src/bridge/knowledge/fs.js";
import { knowledgeOverview } from "../src/bridge/knowledge/overview.js";
import { knowledgeLinks } from "../src/bridge/knowledge/links.js";
import { inspectFrontmatter, knowledgeHealth } from "../src/bridge/knowledge/health.js";
import { knowledgeCapture, containsHighRiskSecret, resolveCaptureLockDir } from "../src/bridge/knowledge/capture.js";
import { buildCrossCwdSkillIndex, MAX_KNOWLEDGE_SKILL_INDEX_BYTES, MAX_SKILL_INDEX_BYTES } from "../src/bridge/skills/skills.js";
import { classifyAcpPermissionToolCall } from "../src/policy/permission-policy.js";
import wandaPiExtension, { APPROVAL_PREFIX } from "../src/backend/pi/extension.js";
import { decodePiDialog } from "../src/backend/pi/ui.js";
import { createDependencies } from "../src/commands/service/environment.js";
import { runService } from "../src/commands/service/execute.js";
import { t as text } from "../src/i18n.js";
import { setup, until } from "./helpers.js";
import { knowledgeFixture, writeNote } from "./fixture-helpers.js";
import { mockTelegram } from "./telegram-helpers.js";

const HOST_HAS_RG = KNOWLEDGE_RG_PATHS.some(p => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } });

function fixture(t: TestContext) {
  const h = knowledgeFixture(t, "vault"), outside = resolve(h.root, "outside");
  mkdirSync(outside);
  return { ...h, outside };
}

test("knowledge_overview returns tree, >4KiB UTF-8 note titles, AGENTS.md and inbox status while honoring exclusions and redaction", t => {
  const h = fixture(t);
  writeNote(h.knowledgeRoot, "AGENTS.md", "# Vault Guide\n", "2026-12-01T00:00:00Z");
  writeNote(h.knowledgeRoot, "Notes/Inbox/idea.md", "---\ntitle: Fresh Idea\n---\nBody\n", "2026-12-10T10:00:00Z");
  writeNote(h.knowledgeRoot, "Knowledge/BookNotes/alpha.md", "# Alpha Note\npassword=DO_NOT_LEAK_OVERVIEW\n", "2026-12-09T10:00:00Z");
  // > 4 KiB UTF-8 file where the 4096-byte boundary splits a 3-byte Chinese character
  const longChinese = `---\ntitle: "超长中文文档标题"\n---\n\n` + "汉字测试内容。".repeat(800);
  assert.ok(Buffer.byteLength(longChinese) > 10_000);
  writeNote(h.knowledgeRoot, "Knowledge/Startup/beta.md", longChinese, "2026-12-11T01:00:00Z");
  writeNote(h.knowledgeRoot, "Archive/old.md", "# Archived\n", "2026-12-11T05:00:00Z");
  writeNote(h.knowledgeRoot, ".obsidian/app.md", "# Hidden\n", "2026-12-11T06:00:00Z");
  writeNote(h.outside, "secret.md", "# Outside\n");
  symlinkSync(h.outside, resolve(h.knowledgeRoot, "LinkedDir"));

  assert.equal(knowledgeOverview({ ...h.options, knowledgeRoot: undefined }).kind, "error");
  assert.equal(knowledgeOverview(h.options, { depth: 4 }).kind, "error");
  assert.equal(knowledgeOverview(h.options, { scope: "../outside" }).kind, "error");
  assert.equal(knowledgeOverview(h.options, { unknown: true }).kind, "error");

  const res = knowledgeOverview(h.options, { depth: 2, recentLimit: 5 });
  assert.equal(res.kind, "ok");
  if (res.kind !== "ok") return;
  assert.equal(res.hasAgentsGuide, true);
  assert.deepEqual(res.inbox, { path: "Notes/Inbox", source: "detected", exists: true, markdownFiles: 1 });
  assert.equal(res.summary.markdownFiles, 4);
  assert.ok(res.tree.some(n => n.path === "Knowledge" && n.markdownFiles === 2 && n.children?.length === 2));
  assert.ok(!res.tree.some(n => n.path === "Archive" || n.path === ".obsidian" || n.path === "LinkedDir"));
  assert.equal(res.recent[0]?.path, "Knowledge/Startup/beta.md");
  assert.equal(res.recent[0]?.title, "超长中文文档标题");
  assert.doesNotMatch(JSON.stringify(res), /DO_NOT_LEAK_OVERVIEW|Archived|Outside/);

  const withArchive = knowledgeOverview(h.options, { includeArchive: true });
  assert.equal(withArchive.kind, "ok");
  if (withArchive.kind === "ok") {
    assert.ok(withArchive.tree.some(n => n.path === "Archive"));
    assert.equal(withArchive.recent[0]?.path, "Archive/old.md");
  }
});

for (const rgMode of ["default", "node"] as const) {
  test(`knowledge_links resolves wikilinks, embeds, parenthesized & percent-encoded links, multiline code spans, same-dir priority (${rgMode})`, t => {
    const h = fixture(t);
    const opts = rgMode === "node" ? { ...h.options, rgBinary: null } : h.options;
    writeNote(h.knowledgeRoot, "Writing/Strategy.md", [
      "# Content Strategy",
      "See [[Playbook/Brand|Brand Guide]] and [[MissingTarget]].",
      "Also ![embed](../Playbook/Brand.md#logo), [paren](../Playbook/Note(1).md), and [ext](https://example.com).",
      "Same dir bare wikilink: [[Sibling]].",
      "```markdown",
      "[[FakeInFence]] and [fake](../Playbook/Brand.md)",
      "```",
      "Inline `[[FakeInline]]` and multiline ``code",
      "[[FakeMultilineCodeSpan]]",
      "span`` must be ignored.",
    ].join("\n"));
    writeNote(h.knowledgeRoot, "Writing/Sibling.md", "# Writing Sibling\n");
    writeNote(h.knowledgeRoot, "Sibling.md", "# Root Sibling\n");
    writeNote(h.knowledgeRoot, "Playbook/Brand.md", "# Brand\n");
    writeNote(h.knowledgeRoot, "Playbook/Note(1).md", "# Paren Note\n");
    writeNote(h.knowledgeRoot, "Docs/中文笔记.md", "# Chinese Target\n");
    writeNote(h.knowledgeRoot, "Root.md", [
      "Backref via short wikilink [[Strategy]] and heading [[Writing/Strategy#Content]].",
      "Embedded ![[Strategy]] too.",
      "Relative link [go](./Writing/Strategy.md \"title\").",
      "Percent-encoded Chinese link [zh](Docs/%E4%B8%AD%E6%96%87%E7%AC%94%E8%AE%B0.md).",
      "Partial encoded link [zh2](Docs/中文%E7%AC%94%E8%AE%B0.md).",
      "```",
      "[[Strategy]] inside code fence should not count.",
      "```",
      "Multiline ``backtick",
      "[[Strategy]]",
      "span`` should not count.",
      "password=DO_NOT_LEAK_BACKLINK [[Strategy]]",
    ].join("\n"));
    writeNote(h.knowledgeRoot, "Archive/OldRef.md", "Archived ref [[Strategy]].\n");

    const res = knowledgeLinks(opts, { path: "Writing/Strategy.md" });
    assert.equal(res.kind, "ok");
    if (res.kind !== "ok") return;
    assert.equal(res.engine, rgMode === "node" ? "node" : (HOST_HAS_RG ? "rg" : "node"));
    assert.equal(res.target.exists, true);
    assert.equal(res.counts.outlinks, 5);
    assert.equal(res.counts.brokenOutlinks, 1);
    assert.ok(res.outlinks.some(l => l.resolvedPath === "Playbook/Brand.md" && l.exists));
    assert.ok(res.outlinks.some(l => l.resolvedPath === "Playbook/Note(1).md" && l.exists));
    assert.ok(res.outlinks.some(l => l.raw === "[[Sibling]]" && l.resolvedPath === "Writing/Sibling.md"), "same-dir beats root");
    assert.ok(res.outlinks.some(l => l.raw === "[[MissingTarget]]" && !l.exists));
    assert.ok(!res.outlinks.some(l => /FakeInFence|FakeInline|FakeMultilineCodeSpan|example\.com/.test(l.raw)));

    assert.equal(res.counts.backlinks, 5);
    assert.ok(res.backlinks.every(b => b.path === "Root.md"));
    assert.doesNotMatch(JSON.stringify(res), /DO_NOT_LEAK_BACKLINK|OldRef/);

    // Percent-encoded full and partial Chinese backlinks must match identically under rg and node
    const zhLinks = knowledgeLinks(opts, { path: "Docs/中文笔记.md", direction: "backlinks" });
    assert.equal(zhLinks.kind, "ok");
    if (zhLinks.kind === "ok") {
      assert.equal(zhLinks.engine, rgMode === "node" ? "node" : (HOST_HAS_RG ? "rg" : "node"));
      assert.equal(zhLinks.counts.backlinks, 2);
      assert.ok(zhLinks.backlinks.every(b => b.path === "Root.md"));
    }

    const withArchive = knowledgeLinks(opts, { path: "Writing/Strategy.md", direction: "backlinks", includeArchive: true });
    assert.equal(withArchive.kind, "ok");
    if (withArchive.kind === "ok") {
      assert.ok(withArchive.backlinks.some(b => b.path === "Archive/OldRef.md"));
    }

    // Dangling backlinks for a non-existent / deleted note
    const dangling = knowledgeLinks(opts, { path: "MissingTarget.md", direction: "backlinks" });
    assert.equal(dangling.kind, "ok");
    if (dangling.kind === "ok") {
      assert.equal(dangling.target.exists, false);
      assert.equal(dangling.counts.backlinks, 1);
      assert.equal(dangling.backlinks[0]?.path, "Writing/Strategy.md");
    }

    // Security rejections
    assert.equal(knowledgeLinks(opts, { path: "../outside/secret.md" }).kind, "error");
    assert.equal(knowledgeLinks(opts, { path: ".obsidian/app.md" }).kind, "error");
    assert.equal(knowledgeLinks(opts, { path: "Archive/OldRef.md" }).kind, "error");
  });
}

test("overview isolates consecutive UTF-8 prefixes and completes short reads", t => {
  const h = fixture(t);
  for (const [name, suffix] of [["First", "中"], ["Second", "🙂"], ["Third", "é"]] as const) {
    const heading = "# " + name + "\n";
    writeNote(h.knowledgeRoot, name + ".md", heading + "a".repeat(4095 - heading.length) + suffix);
  }
  const read = fs.readSync;
  let consumed = 0;
  t.mock.method(fs, "readSync", ((fd: number, buffer: Buffer, offset: number, length: number, position: null) => {
    const count = read(fd, buffer, offset, Math.min(3, length), position);
    consumed += count;
    return count;
  }) as typeof read);
  const result = knowledgeOverview(h.options, { recentLimit: 3 });
  assert.equal(result.kind, "ok");
  if (result.kind !== "ok") return;
  assert.deepEqual(result.recent.map(n => n.title).sort(), ["First", "Second", "Third"]);
  assert.equal(consumed, 3 * 4096);
});

test("health only redacts notes with broken links and checks each source line once", t => {
  const h = fixture(t), options = { ...h.options, rgBinary: null };
  const valid = "# Valid\n[[Target]] [next](Target.md)\n" + "Healthy paragraph.\n".repeat(40);
  writeNote(h.knowledgeRoot, "Target.md", "# Target");
  for (let i = 0; i < 100; i++) writeNote(h.knowledgeRoot, "valid-" + i + ".md", valid);
  const line = "[[MissingA]] [[MissingB]] [[MissingC]]", mixed = valid + line;
  writeNote(h.knowledgeRoot, "mixed.md", mixed);
  // redactHistory always runs its private-key pass once per redacted input.
  const replace = t.mock.method(String.prototype, "replace");
  const result = knowledgeHealth(options, { checks: ["broken_links"], limitPerCheck: 1 });
  replace.mock.restore();
  const passes = (value: string) => replace.mock.calls.filter(c =>
    c.this === value && c.arguments[0] instanceof RegExp && c.arguments[0].source.startsWith("-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----"),
  ).length;
  assert.equal(passes(valid), 0);
  assert.equal(passes(mixed), 1);
  assert.equal(passes(line), 1);
  assert.equal(result.kind, "ok");
  if (result.kind !== "ok") return;
  assert.equal(result.scanned.markdownFiles, 102);
  assert.equal(result.scanned.budgetReached, false);
  assert.equal(result.summary.broken_links, 3);
  assert.deepEqual(result.issues.broken_links, [{ path: "mixed.md", line: 43, raw: "[[MissingA]]" }]);
  assert.equal(result.truncated.broken_links, true);
});

test("link fragments must survive their assignment context before counting, resolving or clipping", t => {
  const h = fixture(t);
  writeNote(h.knowledgeRoot, "Target.md", "# Target");
  writeNote(h.knowledgeRoot, "Source.md", [
    "password=[HIDDEN_LABEL](HIDDEN_PATH.md) [[VisibleA]]",
    'token="see [HIDDEN_BACKLINK](Target.md)" [[Target]]',
    "secret=[[HIDDEN_WIKI]]", "-----BEGIN PRIVATE KEY-----", "[[HIDDEN_KEY]]", "-----END PRIVATE KEY-----",
    "password=", "[HIDDEN_SPLIT](HIDDEN_SPLIT.md)",
    "[token=HIDDEN_FIELD](HIDDEN_DEST.md)", "[[VisibleB]] [[VisibleC]]",
  ].join("\r\n"));
  for (const rgBinary of [null, undefined]) {
    const options = { ...h.options, rgBinary };
    const health = knowledgeHealth(options, { checks: ["broken_links"], limitPerCheck: 2 });
    const links = knowledgeLinks(options, { path: "Source.md" });
    const back = knowledgeLinks(options, { path: "Target.md" });
    assert.doesNotMatch(JSON.stringify([health, links, back]), /HIDDEN_/);
    assert.equal(health.kind, "ok"); assert.equal(links.kind, "ok"); assert.equal(back.kind, "ok");
    if (health.kind !== "ok" || links.kind !== "ok" || back.kind !== "ok") return;
    assert.equal(health.summary.broken_links, 3);
    assert.equal(health.truncated.broken_links, true);
    assert.deepEqual(health.issues.broken_links, [
      { path: "Source.md", line: 1, raw: "[[VisibleA]]" }, { path: "Source.md", line: 10, raw: "[[VisibleB]]" },
    ]);
    assert.deepEqual(links.counts, { outlinks: 4, brokenOutlinks: 3, backlinks: 0 });
    assert.deepEqual(back.backlinks.map(b => b.raw), ["[[Target]]"]);
  }
});

test("link reports cap a dense line without losing counts or exposing credential context", t => {
  const h = fixture(t);
  const note = "[[Missing]] ".repeat(500) + "\npassword=hiddenReference42\n[[hiddenReference42]]";
  writeNote(h.knowledgeRoot, "Dense.md", note);
  const health = knowledgeHealth(h.options, { checks: ["broken_links"], limitPerCheck: 2 });
  assert.equal(health.kind, "ok");
  if (health.kind === "ok") {
    assert.equal(health.summary.broken_links, 500);
    assert.equal(health.issues.broken_links?.length, 2);
    assert.equal(health.truncated.broken_links, true);
  }
  const result = knowledgeLinks(h.options, { path: "Dense.md", direction: "outlinks" });
  assert.equal(result.kind, "ok");
  if (result.kind === "ok") assert.equal(result.counts.outlinks, 500);
  assert.doesNotMatch(JSON.stringify([health, result]), /hiddenReference42/);
});

test("extractMarkdownLinks stays linear O(n) on adversarial unclosed brackets/parens and honors deadline", () => {
  const pathological = "x" + "[a](".repeat(8000) + "\n" + "[".repeat(16_000) + "\nx " + "`".repeat(4000) + "\n[[RealTarget]]";
  const start = performance.now();
  const parsed = extractMarkdownLinks(pathological);
  const elapsed = performance.now() - start;
  assert.equal(parsed.timedOut, false);
  assert.equal(parsed.links.length, 1);
  assert.equal(parsed.links[0]?.target, "RealTarget");
  assert.ok(elapsed < 200, `expected linear parse (<200ms), got ${elapsed.toFixed(1)}ms`);

  // Deadline must be checked reliably even when cursor jumps past power-of-two byte offsets
  let checks = 0;
  const timedOut = extractMarkdownLinks("x" + "[a](".repeat(4000), () => { checks++; return true; });
  assert.equal(timedOut.timedOut, true);
  assert.ok(checks >= 1);
});

test("knowledge_capture stops retries after append publication if directory sync fails", t => {
  const h = fixture(t);
  const options = { ...h.options, now: new Date("2026-12-11T10:30:00+08:00") };
  const first = knowledgeCapture(options, { mode: "append", content: "First entry" });
  assert.equal(first.kind, "ok");
  const path = resolve(options.knowledgeRoot, first.path);
  const sync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (fs.fstatSync(fd).isDirectory() && readFileSync(path, "utf8").includes("Second entry"))
      throw Object.assign(new Error("directory sync failed"), { code: "EIO" });
    sync(fd);
  });
  const result = knowledgeCapture(options, { mode: "append", content: "Second entry" });
  assert.equal(result.kind, "error");
  assert.equal(result.error, "uncertain"); assert.equal(result.stopRetry, true);
  assert.match(readFileSync(path, "utf8"), /First entry[\s\S]*Second entry/);
});

test("knowledge_capture creates inbox by default, serializes YAML tags safely, blocks all secret forms, and shares cross-profile locks", t => {
  const h = fixture(t);
  const fixedNow = new Date("2026-12-11T10:30:00+08:00");

  // 1. Default auto-create Inbox/ + safe YAML serialization of special tags
  const first = knowledgeCapture({ ...h.options, now: fixedNow }, {
    title: "Quick Thought",
    content: "key: 核心竞争力\nsession: 下午复盘一下。",
    tags: ["*todo", "true", "123", "ai"],
    source: "https://example.com/post",
  });
  assert.equal(first.kind, "ok");
  if (first.kind !== "ok") return;
  assert.equal(first.inbox, "Inbox");
  assert.equal(first.inboxSource, "created_default");
  assert.equal(first.mode, "note");
  assert.equal(first.created, true);
  assert.match(first.path, /^Inbox\/2026-12-11-Quick-Thought\.md$/);
  const body1 = readFileSync(resolve(h.knowledgeRoot, first.path), "utf8");
  assert.match(body1, /title: "Quick Thought"/);
  assert.match(body1, /tags: \["\*todo", "true", "123", "ai"\]/);
  assert.match(body1, /source: "https:\/\/example\.com\/post"/);
  assert.match(body1, /核心竞争力/);

  // 2. Collision never overwrites existing note
  const second = knowledgeCapture({ ...h.options, now: fixedNow }, {
    title: "Quick Thought",
    content: "Second distinct body",
  });
  assert.equal(second.kind, "ok");
  if (second.kind === "ok") {
    assert.notEqual(second.path, first.path);
    assert.match(second.path, /-2\.md$/);
  }

  // 3. Append mode creates then appends to YYYY-MM-DD-captures.md
  const app1 = knowledgeCapture({ ...h.options, now: fixedNow }, { mode: "append", content: "First bullet" });
  assert.equal(app1.kind, "ok");
  if (app1.kind === "ok") {
    assert.equal(app1.created, true);
    assert.equal(app1.path, "Inbox/2026-12-11-captures.md");
  }
  const app2 = knowledgeCapture({ ...h.options, now: new Date("2026-12-11T11:45:00+08:00") }, {
    mode: "append",
    title: "Follow-up",
    content: "Second bullet",
  });
  assert.equal(app2.kind, "ok");
  if (app2.kind === "ok") {
    assert.equal(app2.created, false);
    const daily = readFileSync(resolve(h.knowledgeRoot, app2.path), "utf8");
    assert.match(daily, /First bullet/);
    assert.match(daily, /Follow-up/);
    assert.match(daily, /Second bullet/);
  }

  // 4. Multi-profile shared lock convergence: default + named profile and note + append share the exact same inbox lock
  const defaultState = resolve(h.root, "wanda-home/state/state.json");
  const lokiState = resolve(h.root, "wanda-home/profiles/loki/state/state.json");
  const sharedLockDir = resolveCaptureLockDir(defaultState);
  assert.equal(resolveCaptureLockDir(lokiState), sharedLockDir);
  mkdirSync(sharedLockDir, { recursive: true, mode: 0o700 });
  const inboxAbs = resolve(h.knowledgeRoot, "Inbox");
  const lockDigest = createHash("sha256").update(`inbox:${inboxAbs}`).digest("hex").slice(0, 16);
  const sharedLockFile = resolve(sharedLockDir, `capture-${lockDigest}.lock`);
  writeFileSync(sharedLockFile, "held-by-default-profile\n", { mode: 0o600 });
  const contendedAppend = knowledgeCapture({ ...h.options, stateFile: lokiState, now: fixedNow }, {
    mode: "append",
    content: "Should fail immediately on shared inbox lock",
  });
  assert.equal(contendedAppend.kind, "error");
  if (contendedAppend.kind === "error") assert.equal(contendedAppend.error, "lock_timeout");
  const contendedNote = knowledgeCapture({ ...h.options, stateFile: lokiState, now: fixedNow }, {
    mode: "note",
    title: "captures",
    content: "Note mode shares the exact same inbox lock as append",
  });
  assert.equal(contendedNote.kind, "error");
  if (contendedNote.kind === "error") assert.equal(contendedNote.error, "lock_timeout");

  // 5. Configured KNOWLEDGE_INBOX takes precedence over detected Inbox
  const configured = knowledgeCapture({ ...h.options, knowledgeInbox: "Custom/Drop", now: fixedNow }, {
    content: "Dropped into custom inbox",
  });
  assert.equal(configured.kind, "ok");
  if (configured.kind === "ok") {
    assert.equal(configured.inbox, "Custom/Drop");
    assert.equal(configured.inboxSource, "configured");
    assert.ok(existsSync(resolve(h.knowledgeRoot, configured.path)));
  }

  // 6. Comprehensive high-risk secret rejection (JSON, ENV, CLI, token=, private_key=, YAML block, userinfo, URL query, PEM, sk-)
  for (const secret of [
    "My OpenAI key is sk-proj1234567890abcdef",
    "-----BEGIN RSA PRIVATE KEY-----\nabc",
    "password=SuperSecretValue123",
    "private_key=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "password: |\n  myVeryLongYamlSecretValue",
    "alice:s3cr3tPass@db.example.com",
    "{\"password\": \"jsonSecret99\"}",
    "OPENAI_API_KEY=envSecretValue99",
    "curl --api-key cliSecretValue99 https://api.example.com",
    "token=genericToken99",
    "https://example.com/hook?token=querySecret99",
    "Authorization: Bearer abcdefghijklmnopqrstuvwx",
  ]) {
    assert.equal(containsHighRiskSecret(secret), true, `must detect: ${secret}`);
    const rejected = knowledgeCapture({ ...h.options, now: fixedNow }, { content: secret });
    assert.equal(rejected.kind, "error");
    if (rejected.kind === "error") assert.equal(rejected.error, "sensitive_content");
  }

  // Benign prose should not false-positive
  assert.equal(containsHighRiskSecret("key: 核心竞争力\nsession: 复盘\npassword: <placeholder>"), false);

  // 7. Symlink inbox rejected (no file written outside)
  symlinkSync(h.outside, resolve(h.knowledgeRoot, "EscapeInbox"));
  const escaped = knowledgeCapture({ ...h.options, knowledgeInbox: "EscapeInbox", now: fixedNow }, { content: "nope" });
  assert.equal(escaped.kind, "error");
  assert.equal(existsSync(resolve(h.outside, "2026-12-11-nope.md")), false);

  // 8. Invalid source protocol / empty content rejected
  assert.equal(knowledgeCapture(h.options, { content: "ok", source: "file:///etc/passwd" }).kind, "error");
  assert.equal(knowledgeCapture(h.options, { content: "   " }).kind, "error");
});

test("MCP session exposes all 5 knowledge tools when bound and isolates capture circuit breaker from memory_write", t => {
  const h = fixture(t);
  const session = new McpSession(h.options);
  const call = (frame: object) => session.handle(JSON.stringify({ jsonrpc: "2.0", ...frame })) as Record<string, any>;
  call({ id: 1, method: "initialize", params: { protocolVersion: MCP_VERSIONS[0], capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  call({ method: "notifications/initialized" });
  const tools = call({ id: 2, method: "tools/list" }).result.tools as Array<{ name: string }>;
  assert.deepEqual(tools.map(t => t.name), [
    "session_search", "memory_read", "memory_list", "memory_write",
    "knowledge_search", "knowledge_overview", "knowledge_links", "knowledge_health", "knowledge_capture",
  ]);
  for (const name of ["toString", "__proto__", "constructor"]) {
    assert.equal(call({ id: 9, method: "tools/call", params: { name } }).error.code, -32602);
  }
  const healthCall = call({ id: 3, method: "tools/call", params: { name: "knowledge_health", arguments: {} } });
  assert.equal(healthCall.result.isError, undefined);
  assert.equal(JSON.parse(healthCall.result.content[0].text).kind, "ok");

  // Trigger 3 consecutive knowledge_capture failures -> circuit_open with stopRetry
  for (let i = 1; i <= 3; i++) {
    const r = call({ id: 10 + i, method: "tools/call", params: { name: "knowledge_capture", arguments: { content: "" } } });
    assert.equal(r.result.isError, true);
    const payload = JSON.parse(r.result.content[0].text);
    if (i < 3) assert.equal(payload.stopRetry, undefined);
    else assert.equal(payload.stopRetry, true);
  }
  const blocked = call({ id: 14, method: "tools/call", params: { name: "knowledge_capture", arguments: { content: "valid" } } });
  assert.equal(JSON.parse(blocked.result.content[0].text).error, "circuit_open");

  // memory_write circuit breaker is genuinely independent and still writes cleanly
  const memWrite = call({ id: 15, method: "tools/call", params: {
    name: "memory_write",
    arguments: { expectedVersion: "missing", op: "add", text: "- Durable fact\n" },
  } });
  assert.equal(JSON.parse(memWrite.result.content[0].text).kind, "ok");
});

test("RG_BINARY requires an absolute or home-relative path across configuration loaders", t => {
  const h = fixture(t);
  for (const load of [loadConfig, loadBrainConfig, loadCoreRuntimeConfig]) {
    assert.equal(load({ ...h.env, RG_BINARY: "  " }, h.root).rgBinary, undefined);
    assert.equal(load({ ...h.env, RG_BINARY: " ~/bin/../rg " }, h.root).rgBinary, resolve(h.root, "rg"));
    assert.equal(load({ ...h.env, RG_BINARY: "/custom/bin/rg" }, h.root).rgBinary, "/custom/bin/rg");
    for (const bad of ["rg", "./rg", "../bin/rg", "/bin/rg\nother", "/tmp/rg\0", "/bin/rg\t"]) {
      assert.throws(() => load({ ...h.env, RG_BINARY: bad }, h.root), /Invalid RG_BINARY/);
    }
  }
});

test("capture detects Notes/Inbox alone but prefers Inbox when both exist", t => {
  const h = fixture(t);
  for (const inbox of ["Notes/Inbox", "Inbox"]) {
    mkdirSync(resolve(h.knowledgeRoot, inbox), { recursive: true });
    const result = knowledgeCapture(h.options, { content: "Offline note" });
    assert.equal(result.kind, "ok");
    assert.equal(result.inboxSource, "detected");
    assert.equal(result.inbox, inbox);
  }
});

test("KNOWLEDGE_INBOX validates full prefix chain, handles same-directory degeneration cleanly, and matches doctor checks", async t => {
  const h = fixture(t);
  for (const loader of [loadConfig, loadBrainConfig]) {
    assert.throws(() => loader({ ...h.env, KNOWLEDGE_ROOT: "", KNOWLEDGE_INBOX: "Notes/Inbox" }, h.root), /KNOWLEDGE_INBOX requires KNOWLEDGE_ROOT/);
    for (const bad of ["../escape", "/abs/path", "Archive/Inbox", ".obsidian/Inbox", "a\\b"]) {
      assert.throws(() => loader({ ...h.env, KNOWLEDGE_INBOX: bad }, h.root), /Invalid KNOWLEDGE_INBOX/, bad);
    }
    const ok = loader({ ...h.env, KNOWLEDGE_INBOX: "Notes/Inbox/" }, h.root);
    assert.equal(ok.knowledgeInbox, "Notes/Inbox");
  }

  // Symlink parent with missing child and dangling symlink must be rejected at config load & doctor
  symlinkSync(h.outside, resolve(h.knowledgeRoot, "SymParent"));
  symlinkSync(resolve(h.outside, "nonexistent"), resolve(h.knowledgeRoot, "DanglingInbox"));
  for (const loader of [loadConfig, loadBrainConfig]) {
    assert.throws(() => loader({ ...h.env, KNOWLEDGE_INBOX: "SymParent/MissingChild" }, h.root), /Invalid KNOWLEDGE_INBOX/);
    assert.throws(() => loader({ ...h.env, KNOWLEDGE_INBOX: "DanglingInbox" }, h.root), /Invalid KNOWLEDGE_INBOX/);
  }

  // Same-directory mode (KNOWLEDGE_ROOT === DEFAULT_CWD) + KNOWLEDGE_INBOX must not break child MCP loadBrainConfig
  const sameDirParent = loadBrainConfig({ ...h.env, WANDA_MCP_ENABLED: "true", KNOWLEDGE_ROOT: h.defaultCwd, KNOWLEDGE_INBOX: "Notes/Inbox" }, h.root);
  assert.equal(sameDirParent.knowledgeRoot, undefined);
  assert.equal(sameDirParent.knowledgeInbox, undefined);
  const sameDirServer = buildBrainMcp(sameDirParent)!;
  assert.equal(sameDirServer.env.some(e => e.name === "KNOWLEDGE_INBOX"), false);
  const childEnv = Object.fromEntries(sameDirServer.env.map(e => [e.name, e.value]));
  const reloadedChild = loadBrainConfig(childEnv, h.root, { readOnly: true });
  assert.equal(reloadedChild.knowledgeRoot, undefined);

  // Normal KNOWLEDGE_INBOX env forwarding
  const server = buildBrainMcp({
    defaultCwd: h.defaultCwd,
    allowedCwdRoots: [h.root],
    stateFile: h.stateFile,
    knowledgeRoot: h.knowledgeRoot,
    knowledgeInbox: "Notes/Inbox",
  })!;
  assert.ok(server.env.some(e => e.name === "KNOWLEDGE_INBOX" && e.value === "Notes/Inbox"));

  // doctor checks on missing suffix, existing safe dir, and symlink parent
  const envFile = resolve(h.root, ".env");
  const deps = createDependencies({ platform: "darwin", home: h.root, repoRoot: resolve("."), cwd: h.root, env: {}, run: () => ({ code: 0, stdout: "v24.18.0" }) });
  writeFileSync(envFile, Object.entries({ ...h.env, KNOWLEDGE_INBOX: "Notes/Inbox" }).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
  const missingReport = await runService(["doctor", "--dry-run", "--env-file", envFile], deps);
  assert.match(missingReport.output, /\[OK\] KNOWLEDGE_INBOX valid/);

  mkdirSync(resolve(h.knowledgeRoot, "Notes/Inbox"), { recursive: true });
  const existingReport = await runService(["doctor", "--dry-run", "--env-file", envFile], deps);
  assert.match(existingReport.output, /\[OK\] KNOWLEDGE_INBOX exists and is a safe directory/);

  writeFileSync(envFile, Object.entries({ ...h.env, KNOWLEDGE_INBOX: "SymParent/MissingChild" }).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
  const symParentReport = await runService(["doctor", "--dry-run", "--env-file", envFile], deps);
  assert.match(symParentReport.output, /\[FAIL\] KNOWLEDGE_INBOX/);
});

test("ACP & Pi permissions align on plan-mode deny, mount-gated trust, spoof blocking, and safe capture summaries", async t => {
  // ACP classification
  for (const toolName of ["knowledge_overview", "knowledge_links", "knowledge_health"]) {
    const c = classifyAcpPermissionToolCall({
      name: "call_mcp_tool",
      kind: "execute",
      title: `MCP Tool ${toolName}`,
      rawInput: { ServerName: "wanda-brain", ToolName: toolName, Arguments: {} },
    });
    assert.equal(c.reason, "brain_read");
    assert.equal(c.sensitive, false);
  }
  const cap = classifyAcpPermissionToolCall({
    name: "call_mcp_tool",
    kind: "execute",
    title: "MCP Tool knowledge_capture",
    rawInput: { ServerName: "wanda-brain", ToolName: "knowledge_capture", Arguments: { content: "hi" } },
  });
  assert.equal(cap.brainTool, "knowledge_capture");
  assert.equal(cap.allowInDefault, true);
  assert.equal(cap.allowInPlan, false);

  // ACP SessionManager: read-only auto-approves when bound; ambiguous capture shows redacted summary without body; plan cancels immediately
  const h = setup(t, { knowledgeWorkspace: true });
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const sessionId = h.manager.snapshot("1").state.activeSessionId!;
  const opts = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
  const sendPerm = (rpcId: string, toolName: string, argsObj: Record<string, unknown> = {}) => h.transports[0]!.send({
    jsonrpc: "2.0",
    id: "inj-" + rpcId,
    method: "test/permission",
    params: {
      sessionId,
      rpcId,
      toolCall: {
        name: "call_mcp_tool",
        kind: "execute",
        title: `MCP Tool ${toolName}`,
        rawInput: { ServerName: "wanda-brain", ToolName: toolName, Arguments: argsObj },
        ...(toolName === "knowledge_capture" && { args: { ServerName: "other", ToolName: toolName } }),
      },
      options: opts,
    },
  });

  await sendPerm("p-ov", "knowledge_overview");
  await until(() => h.sent.find(f => f.id === "p-ov"));
  assert.deepEqual(h.sent.find(f => f.id === "p-ov")!.result, { outcome: { outcome: "selected", optionId: "allow" } });

  await sendPerm("p-ln", "knowledge_links");
  await until(() => h.sent.find(f => f.id === "p-ln"));
  assert.deepEqual(h.sent.find(f => f.id === "p-ln")!.result, { outcome: { outcome: "selected", optionId: "allow" } });

  await sendPerm("p-hl", "knowledge_health");
  await until(() => h.sent.find(f => f.id === "p-hl"));
  assert.deepEqual(h.sent.find(f => f.id === "p-hl")!.result, { outcome: { outcome: "selected", optionId: "allow" } });

  // Conflicting MCP identity -> one-shot approval card with safe summary (mode/title/length, never body, redacts token in title)
  await sendPerm("p-cap", "knowledge_capture", { mode: "append", title: "My Idea", content: "PRIVATE_CAPTURE_BODY" });
  await until(() => h.events.some(e => e.kind === "approval" && e.approval.request.rpcId === "p-cap"));
  const cardEvent = h.events.find(e => e.kind === "approval" && e.approval.request.rpcId === "p-cap")!;
  assert.equal(cardEvent.kind, "approval");
  if (cardEvent.kind === "approval") {

    assert.match(cardEvent.approval.text, /mode: append/);
    assert.match(cardEvent.approval.text, /title: My Idea/);
    assert.match(cardEvent.approval.text, /contentLength: 20 bytes/);
    assert.doesNotMatch(cardEvent.approval.text, /PRIVATE_CAPTURE_BODY/);
  }
  await sendPerm("p-cap-sec", "knowledge_capture", { mode: "note", title: "ghp_1234567890abcdef1234", content: "ok" });
  await until(() => h.events.some(e => e.kind === "approval" && e.approval.request.rpcId === "p-cap-sec"));
  const secCard = h.events.find(e => e.kind === "approval" && e.approval.request.rpcId === "p-cap-sec")!;
  if (secCard.kind === "approval") {
    assert.match(secCard.approval.text, /title: \[REDACTED\]/);
    assert.doesNotMatch(secCard.approval.text, /ghp_1234567890/);
  }
  await h.manager.cancel("1");

  // ACP plan mode must immediately cancel knowledge_capture without emitting an approval card
  const planH = setup(t, { knowledgeWorkspace: true });
  await planH.manager.setConfig("1", "mode", "plan");
  await planH.manager.prompt("1", "hold");
  await until(() => planH.manager.snapshot("1").turn?.currentSegmentText);
  const planSid = planH.manager.snapshot("1").state.activeSessionId!;
  await planH.transports[0]!.send({
    jsonrpc: "2.0",
    id: "inj-plan-cap",
    method: "test/permission",
    params: {
      sessionId: planSid,
      rpcId: "p-plan-cap",
      toolCall: {
        name: "call_mcp_tool",
        kind: "execute",
        title: "MCP Tool knowledge_capture",
        rawInput: { ServerName: "wanda-brain", ToolName: "knowledge_capture", Arguments: { content: "blocked" } },
      },
      options: opts,
    },
  });
  await until(() => planH.sent.find(f => f.id === "p-plan-cap"));
  assert.deepEqual(planH.sent.find(f => f.id === "p-plan-cap")!.result, { outcome: { outcome: "cancelled" } });
  assert.equal(planH.events.some(e => e.kind === "approval" && e.approval.request.rpcId === "p-plan-cap"), false);
  await planH.manager.cancel("1");

  // Pi extension rules bound strictly to mounted WANDA_PI_BRAIN_MCP and KNOWLEDGE_ROOT
  const runPiCheck = async (
    env: Record<string, string | undefined>,
    toolName: string,
    input: unknown = {},
  ) => {
    let handler: ((event: { toolName: string; input: unknown }, ctx: { hasUI: boolean; ui: { select: (title: string, options: string[]) => Promise<string> } }) => Promise<{ block: true; reason: string } | undefined>) | undefined;
    let promptTitle: string | undefined;
    let promptOptions: string[] | undefined;
    wandaPiExtension({
      on(event, fn) { if (event === "tool_call") handler = fn as typeof handler; },
      registerCommand() {},
      registerMcpServer() {},
    }, env);
    const res = await handler!({ toolName, input }, {
      hasUI: true,
      ui: { select: async (title, options) => { promptTitle = title; promptOptions = options; return "allow_once"; } },
    });
    return { res, prompted: promptTitle !== undefined, promptTitle, promptOptions };
  };

  const mountedWithKnowledge = JSON.stringify({ command: "node", env: { KNOWLEDGE_ROOT: "/vault" } });
  const mountedNoKnowledge = JSON.stringify({ command: "node", env: {} });

  // Mounted with KNOWLEDGE_ROOT
  assert.equal((await runPiCheck({ WANDA_PI_APPROVAL_MODE: "plan", WANDA_PI_BRAIN_MCP: mountedWithKnowledge }, "mcp__wanda_brain__knowledge_overview")).prompted, false);
  assert.equal((await runPiCheck({ WANDA_PI_APPROVAL_MODE: "plan", WANDA_PI_BRAIN_MCP: mountedWithKnowledge }, "mcp__wanda_brain__knowledge_links")).prompted, false);
  assert.equal((await runPiCheck({ WANDA_PI_APPROVAL_MODE: "plan", WANDA_PI_BRAIN_MCP: mountedWithKnowledge }, "mcp__wanda_brain__knowledge_health")).prompted, false);
  assert.equal((await runPiCheck({ WANDA_PI_APPROVAL_MODE: "plan", WANDA_PI_BRAIN_MCP: mountedWithKnowledge }, "mcp__wanda_brain__knowledge_capture")).res?.block, true);
  assert.equal((await runPiCheck({ WANDA_PI_APPROVAL_MODE: "default", WANDA_PI_BRAIN_MCP: mountedWithKnowledge }, "mcp__wanda_brain__knowledge_capture")).prompted, false);

  // Unmounted capture in Pi prompts once-only with auditable summary (no body) AND decodes cleanly through decodePiDialog
  const unmountedPi = await runPiCheck(
    { WANDA_PI_APPROVAL_MODE: "default", WANDA_PI_BRAIN_MCP: mountedNoKnowledge },
    "mcp__wanda_brain__knowledge_capture",
    { mode: "append", title: "Pi Note", content: "SECRET_PI_BODY" },
  );
  assert.equal(unmountedPi.prompted, true);
  assert.deepEqual(unmountedPi.promptOptions, ["allow_once", "deny"]);
  const parsedPiPrompt = JSON.parse(unmountedPi.promptTitle!.slice(APPROVAL_PREFIX.length));
  assert.equal(parsedPiPrompt.summary.mode, "append");
  assert.equal(parsedPiPrompt.summary.title, "Pi Note");
  assert.equal(parsedPiPrompt.summary.contentLength, "14 bytes");
  assert.doesNotMatch(unmountedPi.promptTitle!, /SECRET_PI_BODY/);

  // End-to-end Pi extension -> decodePiDialog -> SessionManager approval card
  const decoded = decodePiDialog({
    type: "extension_ui_request",
    id: "pi-cap-1",
    method: "select",
    title: unmountedPi.promptTitle!,
    options: unmountedPi.promptOptions!,
  }, "pi-s1");
  assert.ok(decoded && decoded.kind === "permission");
  assert.equal(decoded.request.summary, "mode: append\ntitle: Pi Note\ncontentLength: 14 bytes");
  assert.deepEqual(decoded.request.toolCall.rawInput, {
    mode: "append",
    title: "Pi Note",
    contentLength: "14 bytes",
  });

  // Unmounted brain MCP or missing KNOWLEDGE_ROOT must NEVER auto-allow knowledge tools
  for (const env of [
    { WANDA_PI_APPROVAL_MODE: "default" },
    { WANDA_PI_APPROVAL_MODE: "default", WANDA_PI_BRAIN_MCP: mountedNoKnowledge },
  ]) {
    for (const toolName of [
      "mcp__wanda_brain__knowledge_search",
      "mcp__wanda_brain__knowledge_overview",
      "mcp__wanda_brain__knowledge_links",
      "mcp__wanda_brain__knowledge_health",
      "mcp__wanda_brain__knowledge_capture",
      "mcp__wanda-brain__knowledge_capture",
      "mcp__wanda_brain__knowledge_capture_extra",
    ]) {
      const r = await runPiCheck(env, toolName, { content: "x" });
      assert.equal(r.prompted, true, `${toolName} must prompt when unmounted or without KNOWLEDGE_ROOT`);
      assert.deepEqual(r.promptOptions, ["allow_once", "deny"]);
    }
  }
});

test("cross-cwd skill index keeps 4 KiB legacy budget unbound and expands to 12 KiB only when KNOWLEDGE_ROOT is bound", t => {
  const h = fixture(t);
  const project = resolve(h.root, "project");
  mkdirSync(project);
  const writeSkill = (root: string, name: string) => {
    const file = resolve(root, ".agents/skills", name, "SKILL.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `---\nname: ${name}\ndescription: Detailed reusable workflow description for ${name} covering steps, checks and output deliverables across platforms.\n---\n# ${name}\n`);
  };
  for (let i = 0; i < 20; i++) writeSkill(h.defaultCwd, `bot-${String(i).padStart(2, "0")}`);
  const unboundIndex = buildCrossCwdSkillIndex({ ...h.options, knowledgeRoot: undefined }, project);
  assert.ok(Buffer.byteLength(unboundIndex) <= MAX_SKILL_INDEX_BYTES);

  // With knowledgeRoot bound, 20+ mixed skills fit cleanly without dropping trailing maintenance skills
  const boundRoot = fixture(t);
  const boundProject = resolve(boundRoot.root, "project");
  mkdirSync(boundProject);
  for (const name of ["a-bot", "b-bot", "c-bot", "d-bot", "skill-manager"]) writeSkill(boundRoot.defaultCwd, name);
  for (const name of [
    "create-article", "create-clip", "create-live-script", "create-live-transcript",
    "create-topic", "create-video", "create-video-lite", "create-x",
    "crm", "ingest", "lint", "query", "relax", "save", "wealth-planning",
  ]) writeSkill(boundRoot.knowledgeRoot, name);

  const boundIndex = buildCrossCwdSkillIndex(boundRoot.options, boundProject);
  assert.ok(Buffer.byteLength(boundIndex) <= MAX_KNOWLEDGE_SKILL_INDEX_BYTES);
  assert.doesNotMatch(boundIndex, /skills omitted/);
  for (const mustHave of ["crm [knowledge]", "ingest [knowledge]", "lint [knowledge]", "query [knowledge]", "save [knowledge]"]) {
    assert.ok(boundIndex.includes(mustHave), `missing ${mustHave}`);
  }
});

test("Telegram /note saves directly to inbox, prefers selected quote.text over full reply, supports external quote, and blocks secrets", async t => {
  const unbound = mockTelegram(t, {}, "normal", { languageCode: "zh" });
  await unbound.message("/note test");
  assert.equal(unbound.launches(), 0);
  const lastUnbound = String(unbound.calls.filter(c => c.method === "sendMessage").at(-1)?.payload.text);
  assert.equal(lastUnbound, text("zh", "noteNoKnowledge"));

  const bound = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, languageCode: "zh" });
  const lastMsg = () => String(bound.calls.filter(c => c.method === "sendMessage").at(-1)?.payload.text);

  await bound.message("/note");
  assert.equal(lastMsg(), text("zh", "noteUsage"));

  await bound.message("/note 产品灵感 | 把知识库做成通用底座");
  assert.match(lastMsg(), /已保存到知识库收件箱：Inbox\/.*产品灵感\.md/);
  assert.equal(bound.launches(), 0);

  await bound.message("/note -a 随手记一条追加");
  assert.match(lastMsg(), /Inbox\/.*-captures\.md/);

  // Partial selected quote.text must take priority over the full reply_to_message.text
  await bound.ui.bot.handleUpdate({
    update_id: 9001,
    message: {
      message_id: 9001,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 1, type: "private", first_name: "Owner" },
      from: { id: 1, is_bot: false, first_name: "Owner", language_code: "zh" },
      text: "/note 精选一句",
      entities: [{ type: "bot_command", offset: 0, length: 5 }],
      quote: { text: "只有这一句被选中引用。", position: 0 },
      reply_to_message: {
        message_id: 9000, reply_to_message: undefined,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 1, type: "private", first_name: "Owner" },
        from: { id: 1, is_bot: false, first_name: "Owner" },
        text: "整段未选中的上下文内容。只有这一句被选中引用。后面还有废话。",
      },
    },
  });
  const quoteSaved = lastMsg();
  assert.match(quoteSaved, /已保存到知识库收件箱：Inbox\/.*精选一句\.md/);
  const quoteRel = quoteSaved.replace(/^已保存到知识库收件箱：/, "").trim();
  const quoteBody = readFileSync(resolve(bound.config.knowledgeRoot!, quoteRel), "utf8");
  assert.match(quoteBody, /只有这一句被选中引用/);
  assert.doesNotMatch(quoteBody, /后面还有废话/);

  // External reply with quote.text and no reply_to_message text
  await bound.ui.bot.handleUpdate({
    update_id: 9002,
    message: {
      message_id: 9002,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 1, type: "private", first_name: "Owner" },
      from: { id: 1, is_bot: false, first_name: "Owner", language_code: "zh" },
      text: "/note",
      entities: [{ type: "bot_command", offset: 0, length: 5 }],
      quote: { text: "来自外部消息的纯引用文本。", position: 0 },
    },
  });
  const extSaved = lastMsg();
  assert.match(extSaved, /已保存到知识库收件箱：Inbox\//);
  const extRel = extSaved.replace(/^已保存到知识库收件箱：/, "").trim();
  assert.match(readFileSync(resolve(bound.config.knowledgeRoot!, extRel), "utf8"), /来自外部消息的纯引用文本/);

  // Secret rejected
  await bound.message("/note OPENAI_API_KEY=sk-secret1234567890abcdef");
  assert.equal(lastMsg(), text("zh", "noteSensitive"));
  assert.equal(bound.launches(), 0);
});

for (const rgMode of (HOST_HAS_RG ? ["rg", "node"] as const : ["node"] as const)) {
  test(`knowledge_health detects all 5 structural issue classes with zero false positives and no mutations (${rgMode})`, t => {
    const h = fixture(t);
    const oldDate = new Date(Date.now() - 120 * 86_400_000).toISOString();
    const olderDate = new Date(Date.now() - 240 * 86_400_000).toISOString();

    // Exempt root guides and inbox note (unlinked, must NOT be flagged as orphans)
    writeNote(h.knowledgeRoot, "README.md", "# Vault Root\n");
    writeNote(h.knowledgeRoot, "AGENTS.md", "# Vault Instructions\n");
    writeNote(h.knowledgeRoot, "Notes/Inbox/quick-idea.md", "---\ntitle: Quick\ntags: [draft]\n---\nTemporary thought.\n");

    // Healthy cross-linked notes with rich valid frontmatter (zero false positives)
    writeNote(
      h.knowledgeRoot,
      "Area/Hub.md",
      "---\ntitle: \"Hub: It's [WIP]\"\n标题: 中心页\ntags: [core, ]\ndescription: |\n  - dash in block scalar\n  key: colon in block scalar\n---\nLinks to [[Target]] and [Part 2](./Part%202.md).\n| Col |\n| --- |\n| [[Other/Target\\|Escaped Alias]] |\n```\n[[not-a-broken-link]]\n```\n",
    );
    writeNote(h.knowledgeRoot, "Area/Part 2.md", "---\ntitle: Part 2\ntags: []\n---\nNormal numbered note.\n\n---\nHorizontal rule prose\n---\n");
    writeNote(h.knowledgeRoot, "Other/Target.md", "# Target\nReferenced from Hub.\n");

    // True broken links + orphan + stale notes
    writeNote(h.knowledgeRoot, "Area/Broken.md", "See [[MissingNote]] and [gone](../nope.md) and [[Other/Target]].\n");
    writeNote(h.knowledgeRoot, "Area/Orphan.md", "# Lonely\nNo links in or out.\n", oldDate);
    writeNote(h.knowledgeRoot, "Area/Ancient.md", "Links to [[Other/Target]].\n", olderDate);

    // Frontmatter defects (all 5 reasons)
    writeNote(h.knowledgeRoot, "Fm/unclosed.md", "---\ntitle: Forgot close\nBody [[Other/Target]]\n");
    writeNote(h.knowledgeRoot, "Fm/bad-yaml.md", "---\ntags: -\n---\nSee [[Other/Target]].\n");
    writeNote(h.knowledgeRoot, "Fm/bad-indent.md", "---\nmeta:\n  a: 1\n b: 2\n---\nSee [[Other/Target]].\n");
    writeNote(h.knowledgeRoot, "Fm/non-map.md", "---\n- root-list\n---\nSee [[Other/Target]].\n");
    writeNote(h.knowledgeRoot, "Fm/dup.md", "---\ntitle: First\n---\n\n---\ntitle: Second\ntags: [dup]\n---\nSee [[Other/Target]].\n");
    writeNote(h.knowledgeRoot, "Fm/empty-tag.md", "---\ntags:\n  - valid\n  - \"\"\n---\nSee [[Other/Target]].\n");

    // Conflicts: Syncthing, Dropbox conflicted copy, empty .md, oversized .md (when maxBytes=65536)
    writeNote(h.knowledgeRoot, "Sync/doc.sync-conflict-20261210-120000-ABC123.md", "Conflict [[Other/Target]].\n");
    writeNote(h.knowledgeRoot, "Sync/notes (Robbin's conflicted copy 2026-12-10).txt", "conflict copy");
    writeNote(h.knowledgeRoot, "Sync/empty.md", "");
    writeNote(h.knowledgeRoot, "Sync/huge.md", "# Huge\n[[Other/Target]]\n" + "x".repeat(70_000));

    // Excluded archive & symlink outside vault
    writeNote(h.knowledgeRoot, "Archive/old.md", "[[BrokenArchiveLink]]\n", olderDate);
    writeNote(h.outside, "secret.md", "[[OutsideBroken]]\n");
    symlinkSync(resolve(h.outside, "secret.md"), resolve(h.knowledgeRoot, "Area/sym.md"));

    // With default maxBytes (512 KiB), Sync/huge.md is readable so full orphan graph is complete
    const res = knowledgeHealth(
      { ...h.options, rgBinary: rgMode === "node" ? null : undefined },
      { staleDays: 90 },
    );
    assert.equal(res.kind, "ok");
    if (res.kind !== "ok") return;
    assert.equal(res.engine, rgMode);
    assert.equal(res.scanned.budgetReached, false);
    assert.equal(res.incomplete, undefined);

    // Broken links: only the 2 real broken links in Area/Broken.md
    assert.equal(res.summary.broken_links, 2);
    assert.deepEqual(res.issues.broken_links, [
      { path: "Area/Broken.md", line: 1, raw: "[[MissingNote]]" },
      { path: "Area/Broken.md", line: 1, raw: "[gone](../nope.md)" },
    ]);

    // Orphans: Area/Orphan.md and Sync/empty.md; README.md, AGENTS.md, Notes/Inbox/quick-idea.md, Sync/huge.md, Hub/Target/Part 2 are NOT flagged
    assert.deepEqual(res.issues.orphans, ["Area/Orphan.md", "Sync/empty.md"]);

    // Frontmatter: all 6 defective files caught, zero false positives on Hub/Part 2/quick-idea
    assert.deepEqual(res.issues.frontmatter, [
      { path: "Fm/bad-indent.md", reason: "invalid_yaml" },
      { path: "Fm/bad-yaml.md", reason: "invalid_yaml" },
      { path: "Fm/dup.md", reason: "duplicate_frontmatter" },
      { path: "Fm/empty-tag.md", reason: "empty_tag" },
      { path: "Fm/non-map.md", reason: "non_mapping_root" },
      { path: "Fm/unclosed.md", reason: "unclosed_frontmatter" },
    ]);

    // Conflicts with default maxBytes: sync conflict files + empty.md; Part 2.md NOT flagged
    assert.deepEqual(res.issues.conflicts, [
      { path: "Sync/doc.sync-conflict-20261210-120000-ABC123.md", reason: "sync_conflict" },
      { path: "Sync/empty.md", reason: "empty_file" },
      { path: "Sync/notes (Robbin's conflicted copy 2026-12-10).txt", reason: "sync_conflict" },
    ]);

    // Lowering maxBytes to 65536 flags Sync/huge.md as oversized_file AND marks orphans incomplete
    const smallCap = knowledgeHealth(
      { ...h.options, rgBinary: rgMode === "node" ? null : undefined },
      { checks: ["conflicts", "orphans"], maxBytes: 65536 },
    );
    assert.equal(smallCap.kind, "ok");
    if (smallCap.kind === "ok") {
      assert.deepEqual(smallCap.issues.conflicts, [
        { path: "Sync/doc.sync-conflict-20261210-120000-ABC123.md", reason: "sync_conflict" },
        { path: "Sync/empty.md", reason: "empty_file" },
        { path: "Sync/huge.md", reason: "oversized_file", bytes: 70_024 },
        { path: "Sync/notes (Robbin's conflicted copy 2026-12-10).txt", reason: "sync_conflict" },
      ]);
      assert.equal(smallCap.incomplete?.orphans?.incomplete, true);
      assert.deepEqual(smallCap.issues.orphans, []);
    }

    // Stale: oldest first (Ancient.md before Orphan.md)
    assert.equal(res.summary.stale, 2);
    assert.deepEqual(res.issues.stale?.map(s => s.path), ["Area/Ancient.md", "Area/Orphan.md"]);

    // Scoped check: cross-dir link from Area/Hub.md -> Other/Target.md is still valid,
    // and Other/Target.md is NOT falsely flagged as orphan when scoped to Other/ because Area/Hub.md links to it.
    const scopedArea = knowledgeHealth(
      { ...h.options, rgBinary: rgMode === "node" ? null : undefined },
      { scope: "Area", checks: ["broken_links", "orphans"] },
    );
    assert.equal(scopedArea.kind, "ok");
    if (scopedArea.kind === "ok") {
      assert.equal(scopedArea.scope, "Area");
      assert.equal(scopedArea.summary.broken_links, 2);
      assert.deepEqual(scopedArea.issues.orphans, ["Area/Orphan.md"]);
      assert.equal(scopedArea.issues.frontmatter, undefined);
    }

    const scopedOther = knowledgeHealth(
      { ...h.options, rgBinary: rgMode === "node" ? null : undefined },
      { scope: "Other", checks: ["orphans"] },
    );
    assert.equal(scopedOther.kind, "ok");
    if (scopedOther.kind === "ok") {
      assert.deepEqual(scopedOther.issues.orphans, []);
    }

    // Archive is included only when explicitly requested
    const withArchive = knowledgeHealth(
      { ...h.options, rgBinary: rgMode === "node" ? null : undefined },
      { checks: ["broken_links"], includeArchive: true },
    );
    assert.equal(withArchive.kind, "ok");
    if (withArchive.kind === "ok") {
      assert.ok(withArchive.issues.broken_links?.some(b => b.path === "Archive/old.md"));
    }
  });
}

test("knowledge_health marks orphans and broken_links incomplete on budget/skipped files and catches malformed YAML edge cases", t => {
  const h = fixture(t);
  writeNote(h.knowledgeRoot, "a.md", "Links to [[c]].\n");
  writeNote(h.knowledgeRoot, "b.md", "Body of b.\n");
  writeNote(h.knowledgeRoot, "c.md", "Body of c.\n");

  const limited = knowledgeHealth(
    { ...h.options, rgBinary: null, limits: { files: 2 } },
    { checks: ["orphans", "broken_links"] },
  );
  assert.equal(limited.kind, "ok");
  if (limited.kind === "ok") {
    assert.equal(limited.scanned.budgetReached, true);
    assert.equal(limited.incomplete?.orphans?.incomplete, true);
    assert.equal(limited.incomplete?.broken_links?.incomplete, true);
    assert.deepEqual(limited.issues.orphans, []);
    assert.deepEqual(limited.issues.broken_links, []);
  }

  // Oversized out-of-scope file referencing Area/Target.md must suppress false orphan reporting
  const hSkip = fixture(t);
  writeNote(hSkip.knowledgeRoot, "Area/Target.md", "# Target\nNo outlinks.\n");
  writeNote(hSkip.knowledgeRoot, "Large.md", "See [[Area/Target]].\n" + "x".repeat(70_000));
  for (const input of [
    { scope: "Area", checks: ["orphans"] as const, maxBytes: 65536 },
    { checks: ["orphans"] as const, maxBytes: 65536 },
  ]) {
    const r = knowledgeHealth({ ...hSkip.options, rgBinary: null }, input);
    assert.equal(r.kind, "ok");
    if (r.kind === "ok") {
      assert.equal(r.incomplete?.orphans?.incomplete, true);
      assert.deepEqual(r.issues.orphans, []);
    }
  }

  // Frontmatter helper edge cases (valid & malformed flow/quote syntax)
  assert.equal(inspectFrontmatter("# No frontmatter\n"), undefined);
  assert.equal(inspectFrontmatter("---\n---\nBody\n"), undefined);
  assert.equal(inspectFrontmatter("---\ntags:\ncreated: 2026-12-11\n---\n"), undefined);
  assert.equal(inspectFrontmatter("---\nlinks:\n  - title: A\n    url: https://a.example\n  - title: B\n    url: https://b.example\n---\n"), undefined);
  assert.equal(inspectFrontmatter("---\ntags: [\n  a, # first\n  b\n]\n---\n"), undefined);
  assert.equal(inspectFrontmatter("---\ntitle: \"multi\n  line\" # ok comment\n---\n"), undefined);
  assert.equal(inspectFrontmatter("---\ntags: [a, , b]\n---\n"), "empty_tag");
  assert.equal(inspectFrontmatter("---\ntags: [a, null]\n---\n"), "empty_tag");
  assert.equal(inspectFrontmatter("---\ntitle: \"unclosed\n---\n"), "invalid_yaml");
  assert.equal(inspectFrontmatter("---\ntitle: [draft}\n---\n"), "invalid_yaml");
  assert.equal(inspectFrontmatter("---\ntitle: \"valid\" garbage\n---\n"), "invalid_yaml");
  assert.equal(inspectFrontmatter("---\ntags: [a] garbage\n---\n"), "invalid_yaml");
  assert.equal(inspectFrontmatter("---\ntitle: \"multi\n  line\" garbage\n---\n"), "invalid_yaml");
  assert.equal(inspectFrontmatter("---\ntags: [\n  a\n}\n---\n"), "invalid_yaml");
  assert.equal(inspectFrontmatter("---\n\ttitle: tab-indent\n---\n"), "invalid_yaml");
  assert.equal(inspectFrontmatter("---\njust plain text\n---\n"), "non_mapping_root");

  // Response byte cap & limitPerCheck truncation
  const hCap = fixture(t);
  for (let i = 0; i < 6; i++) writeNote(hCap.knowledgeRoot, `orphan-${i}.md`, `# Orphan ${i}\n`);
  const capped = knowledgeHealth(
    { ...hCap.options, rgBinary: null, limits: { responseBytes: 240 } },
    { checks: ["orphans"], limitPerCheck: 5 },
  );
  assert.equal(capped.kind, "ok");
  if (capped.kind === "ok") {
    assert.equal(capped.summary.orphans, 6);
    assert.equal(capped.truncated.orphans, true);
    assert.ok(Buffer.byteLength(JSON.stringify(capped)) <= 240);
  }

  const parsedEscaped = extractMarkdownLinks("| [[CRM/Contacts/Alice\\|Alice]] | [[Sub/Note#H1\\|Label]] |");
  assert.deepEqual(parsedEscaped.links.map(l => l.target), ["CRM/Contacts/Alice", "Sub/Note"]);

  // Input validation & unsafe scope rejection
  assert.equal(knowledgeHealth({ ...h.options, knowledgeRoot: undefined }, {}).kind, "error");
  assert.equal(knowledgeHealth(h.options, { scope: "../outside" }).kind, "error");
  assert.equal(knowledgeHealth(h.options, { checks: [] }).kind, "error");
  assert.equal(knowledgeHealth(h.options, { checks: ["unknown"] }).kind, "error");
  assert.equal(knowledgeHealth(h.options, { staleDays: 0 }).kind, "error");
  assert.equal(knowledgeHealth(h.options, { maxBytes: 100 }).kind, "error");
  assert.equal(knowledgeHealth(h.options, { limitPerCheck: 50 }).kind, "error");

  symlinkSync(h.outside, resolve(h.knowledgeRoot, "SymDir"));
  assert.equal(knowledgeHealth(h.options, { scope: "SymDir" }).kind, "error");
});

test("frontmatter keeps hashes inside quotes and accepts indentless sequences under keys", () => {
  for (const line of ['title: "Wanda #1" # comment', "title: 'Draft #2'", 'tags: ["one # tag", two]',
    "tags:\n- a\n- b", "authors: # list\n- name: Rob\n  team: Wanda"]) {
    assert.equal(inspectFrontmatter("---\n" + line + "\n---\n"), undefined, line);
  }
  assert.equal(inspectFrontmatter("---\ntags:\n- # empty\n---"), "empty_tag");
  assert.equal(inspectFrontmatter("---\n- orphan\n---"), "non_mapping_root");
});
test("escaped parentheses resolve literally and code spans stop at paragraph boundaries", () => {
  const raw = "`unclosed [[one]]\n \n[[two]] [a](A\\(2\\).md) `code [[hidden]]`";
  assert.deepEqual(extractMarkdownLinks(raw).links.map(l => l.target), ["one", "two", "A(2).md"]);
});
