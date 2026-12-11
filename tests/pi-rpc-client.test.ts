import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { AcpRpcError } from "../src/backend/agy/client.js";
import { BackendRpcError, PI_CAPABILITIES } from "../src/backend/types.js";
import { ensurePiSessionDirectory, findPiSessionFile, listPiSessions, MAX_SESSION_HEADER_BYTES, piSessionDirectory } from "../src/backend/pi/sessions.js";
import { formatPiToolTitle } from "../src/backend/pi/rpc-client.js";
import { parseSupportedPiVersion, checkPiVersion } from "../src/backend/pi/version.js";
import { temp, until } from "./helpers.js";
import { piSetup } from "./pi-helpers.js";

test("Pi versions >=1.8.0 only; probe is injectable and failures never expose output", async () => {
  for (const version of ["1.8.0", "1.8.1", "2.0.0", "1.9.0-rc.1"]) assert.equal(parseSupportedPiVersion("pi " + version), version);
  for (const version of ["1.7.99", "0.99.0", "1.8.0-rc.1", "secret=PRIVATE"]) assert.throws(() => parseSupportedPiVersion(version));
  assert.equal(await checkPiVersion("offline-pi", async binary => { assert.equal(binary, "offline-pi"); return "1.8.0"; }), "1.8.0");
  await assert.rejects(checkPiVersion("offline-pi", async () => { throw new Error("secret=PRIVATE"); }), error => error instanceof Error && !error.message.includes("PRIVATE"));
  assert.equal(AcpRpcError, BackendRpcError);
  assert.ok(new BackendRpcError(429) instanceof AcpRpcError);
});
test("Pi handshake, image prompt, model provider split, thinking and sanitized child env", async t => {
  const h = piSetup(t, { model: "provider-a/model/one", thinking: "low", env: { ...process.env,
    TELEGRAM_BOT_TOKEN: "private", TELEGRAM_ALLOWED_USER_IDS: "123", GEMINI_FALLBACK_API_KEY: "private", GEMINI_API_KEY: "private" } });
  assert.deepEqual(h.client.capabilities, PI_CAPABILITIES);
  await h.client.ensureConnected(); assert.equal(h.launches.length, 0);
  const session = await h.client.newSession(h.cwd);
  assert.deepEqual(session.configOptions.map(o => [o.id, o.currentValue]), [["model", "provider-a/model/one"], ["thought_level", "low"], ["mode", "default"]]);
  assert.deepEqual(session.configOptions[0]!.options[0], { value: "provider-a/model/one", name: "Model One (provider-a)" });
  assert.ok(h.launches[0]!.detached); assert.ok(!h.launches[0]!.args.includes("--approve"));
  const commands = h.updates.find(e => e.update.sessionUpdate === "available_commands_update")!.update.availableCommands;
  assert.deepEqual(commands, [{ name: "good-command", description: "[sensitive field hidden] help" }]);
  await h.client.prompt(session.sessionId, "env").promise;
  const envText = h.updates.map(e => e.update.content).find(c => (c as { text?: string })?.text?.startsWith('{"args"')) as { text: string };
  const env = JSON.parse(envText.text);
  for (const key of ["telegram", "fallback", "gemini", "allowedIds"]) assert.equal(env[key], null);
  const result = await h.client.prompt(session.sessionId, [{ type: "text", text: "image" }, { type: "image", data: "AAAA", mimeType: "image/png" }]).promise;
  assert.equal(result.stopReason, "end_turn"); assert.ok(h.updates.some(e => (e.update.content as { text?: string })?.text === "reply:image:images=1"));
  const options = await h.client.setConfigOption(session.sessionId, "model", "provider-b/two");
  assert.equal(options[0]!.currentValue, "provider-b/two"); assert.deepEqual(options[1]!.options.map(o => o.value), ["off", "high"]);
  assert.equal((await h.client.setConfigOption(session.sessionId, "thought_level", "high"))[1]!.currentValue, "high");
});
test("Pi response acknowledgement does not settle a started prompt before agent_settled", async t => {
  const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
  let done = false;
  const req = h.client.prompt(sessionId, "delayed-settled"); void req.promise.then(() => { done = true; });
  await until(() => h.updates.some(e => e.update.sessionUpdate === "usage_update")); assert.equal(done, false);
  assert.equal((await req.promise).stopReason, "end_turn");
  assert.equal((await h.client.prompt(sessionId, "handled").promise).stopReason, "end_turn");
});
test("Pi maps text/thought/tools/usage and synthetically closes unfinished tools at both boundaries", async t => {
  const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
  for (const prompt of ["normal", "tool-fail", "unclosed-turn", "unclosed-settled"]) {
    h.updates.length = 0; await h.client.prompt(sessionId, prompt).promise;
    assert.ok(h.updates.some(e => e.update.sessionUpdate === "agent_thought_chunk"));
    const start = h.updates.find(e => e.update.sessionUpdate === "tool_call")!.update;
    assert.deepEqual([start.toolCallId, start.name, start.title, start.status, start.rawInput], ["tool-1", "read", "read: test.txt", "in_progress", { path: "test.txt" }]);
    const end = h.updates.find(e => e.update.sessionUpdate === "tool_call_update")!.update;
    assert.equal(end.title, "read: test.txt");
    assert.equal(end.status, prompt.startsWith("unclosed") ? "cancelled" : prompt === "tool-fail" ? "failed" : "completed");
    assert.ok(h.updates.some(e => e.update.sessionUpdate === "usage_update" && e.update.used === 1200 && e.update.size === 10000));
  }
});
test("Pi tool title formatter shows bounded redacted summaries for bash, files, search and MCP", () => {
  assert.equal(formatPiToolTitle("bash", { command: "wanda profile list --json\necho second" }), "bash: wanda profile list --json");
  assert.doesNotMatch(formatPiToolTitle("bash", { command: "curl -H 'Bearer secret123' https://private.invalid/?k=1" }), /secret123|private\.invalid/);
  assert.equal(formatPiToolTitle("read", { path: "/Users/robbin/.wanda/profiles/pepper/workspace/BOT.md" }), "read: workspace/BOT.md");
  assert.equal(formatPiToolTitle("edit", { file_path: "src/config.ts" }), "edit: src/config.ts");
  assert.equal(formatPiToolTitle("grep", { pattern: "PI_MODEL", path: "src/config.ts" }), "grep: PI_MODEL (src/config.ts)");
  assert.equal(formatPiToolTitle("ls", { path: "/Users/robbin/.wanda/profiles" }), "ls: .wanda/profiles");
  assert.equal(formatPiToolTitle("mcp__wanda_brain__memory_read", {}), "wanda-brain: memory_read");
  assert.equal(formatPiToolTitle("mcp__wanda_brain__knowledge_search", { query: "budget 2026" }), "wanda-brain: knowledge_search (budget 2026)");
  assert.equal(formatPiToolTitle("mcp__chrome_devtools__take_snapshot", {}), "chrome_devtools: take_snapshot");
  assert.equal(formatPiToolTitle("codemode", { code: "return 1" }), "codemode");
});
for (const [prompt, kind] of [["429", "rate_limited"], ["503", "overloaded"], ["unknown", "unknown"], ["retry-fail", "overloaded"]] as const)
  test("Pi classifies and redacts final errors: " + prompt, async t => {
    const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
    await assert.rejects(h.client.prompt(sessionId, prompt).promise, error => error instanceof BackendRpcError && error.kind === kind && !JSON.stringify(error).includes("PRIVATE"));
  });
test("Pi steer delivered queued/handled/started and explicit rejection; started race retains same-chunk output", async t => {
  const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
  const hold = h.client.prompt(sessionId, "hold");
  await until(() => h.updates.some(e => (e.update.content as { text?: string })?.text === "holding"));
  assert.deepEqual(await h.client.steer(sessionId, "queued"), { status: "delivered", disposition: "queued" });
  assert.deepEqual(await h.client.steer(sessionId, "handled"), { status: "delivered", disposition: "handled" });
  assert.deepEqual(await h.client.steer(sessionId, "reject"), { status: "not_delivered", reason: "backend_rejected" });
  const raced = await h.client.steer(sessionId, "race-started");
  assert.equal((await hold.promise).stopReason, "end_turn");
  assert.equal(raced.status, "delivered");
  if (raced.status !== "delivered") throw new Error("expected delivery");
  assert.equal(raced.disposition, "started"); assert.ok(raced.rpcId); assert.ok(raced.promise);
  assert.equal((await raced.promise!).stopReason, "end_turn");
  assert.ok(h.updates.some(e => (e.update.content as { text?: string })?.text === "reply:race-started"));
  const aborted = new AbortController(); aborted.abort();
  assert.equal((await h.client.steer(sessionId, "never-sent", { signal: aborted.signal })).status, "not_delivered");
  assert.equal((await h.client.steer("missing", "never-sent")).status, "not_delivered");
});
for (const message of ["exit-before-ack", "hang-ack", "bad-ack", "invalid"]) test("Pi steer possibly_delivered after write: " + message, async t => {
  const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
  const result = await h.client.steer(sessionId, message, { timeoutMs: 60 });
  assert.equal(result.status, "possibly_delivered"); assert.doesNotMatch(JSON.stringify(result), /PRIVATE|secret=/);
  assert.equal(h.sent().filter(req => req.message === message).length, 1);
});
test("Pi compact uses native RPC/stats; blocking extension UI auto-cancels while notifications are ignored", async t => {
  const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
  const result = await h.client.compact(sessionId, "keep decisions");
  assert.equal(result.tokensBefore, 1200); assert.equal(result.estimatedTokensAfter, 200); assert.doesNotMatch(result.summary!, /PRIVATE/);
  assert.ok(h.sent().some(f => f.type === "compact" && f.customInstructions === "keep decisions"));
  assert.equal((await h.client.getSessionStats(sessionId)).contextUsage?.tokens, 200);
  await h.client.prompt(sessionId, "ui").promise;
  const replies = h.sent().filter(f => f.type === "extension_ui_response");
  assert.equal(replies.length, 4); assert.ok(replies.every(f => f.cancelled === true));
  const hold = h.client.prompt(sessionId, "hold"); await until(() => h.sent().some(f => f.message === "hold"));
  await h.client.cancel(sessionId); assert.equal((await hold.promise).stopReason, "cancelled");
  const sent = h.sent(); assert.ok(sent.findIndex(f => f.type === "clear_queue") < sent.findIndex(f => f.type === "abort"));
});
for (const [mode, expected] of [["compact-stats-null", 175], ["compact-stats-failed", 175], ["compact-stats-zero", 0]] as const)
  test("Pi compact preserves response estimate unless fresh stats provide tokens: " + mode, async t => {
    const h = piSetup(t, { env: { PI_FIXTURE_MODE: mode } }), { sessionId } = await h.client.newSession(h.cwd);
    const result = await h.client.compact(sessionId);
    assert.equal(result.tokensBefore, 1200); assert.equal(result.estimatedTokensAfter, expected);
    if (mode === "compact-stats-null") assert.equal((await h.client.getSessionStats(sessionId)).contextUsage?.tokens, null);
    assert.ok(h.sent().some(f => f.type === "get_session_stats"));
  });
test("Pi compact classifies nothing-to-compact and already-compacted without rejecting unexpected errors", async t => {
  for (const [mode, reason] of [["compact-too-small", "nothing_to_compact"], ["compact-already", "already_compacted"]] as const) {
    const h = piSetup(t, { env: { PI_FIXTURE_MODE: mode } }), { sessionId } = await h.client.newSession(h.cwd);
    const result = await h.client.compact(sessionId);
    assert.deepEqual(result, { skippedReason: reason });
  }
  const h = piSetup(t, { env: { PI_FIXTURE_MODE: "compact-error" } }), { sessionId } = await h.client.newSession(h.cwd);
  await assert.rejects(h.client.compact(sessionId), err => err instanceof Error && err.name === "AcpRpcError");
});
test("Pi model/thinking defaults apply to new sessions but never override restored sessions", async t => {
  const h = piSetup(t, { model: "provider-a/model/one", thinking: "low" });
  const { sessionId } = await h.client.newSession(h.cwd);
  const created = h.launches[0]!.args;
  assert.equal(created[created.indexOf("--model") + 1], "provider-a/model/one");
  assert.equal(created[created.indexOf("--thinking") + 1], "low");
  await h.client.closeSession(sessionId);
  await h.client.resumeSession(sessionId, h.cwd);
  const resumed = h.launches[1]!.args;
  assert.ok(resumed.includes("--session"));
  assert.ok(!resumed.includes("--model")); assert.ok(!resumed.includes("--thinking"));
});
test("Pi lists without spawning, restores exact sessions, closing one process preserves siblings", async t => {
  const h = piSetup(t), a = await h.client.newSession(h.cwd), b = await h.client.newSession(h.cwd);
  await h.client.prompt(a.sessionId, "title secret=PRIVATE").promise;
  const list = await h.client.listSessions(h.cwd); assert.equal(list.length, 2); assert.equal(h.launches.length, 2);
  assert.doesNotMatch(JSON.stringify(list), /PRIVATE/);
  assert.equal(statSync(h.client.sessionDir).mode & 0o777, 0o700);
  await h.client.closeSession(a.sessionId);
  assert.equal((await h.client.prompt(b.sessionId, "sibling").promise).stopReason, "end_turn");
  const restored = await h.client.resumeSession(a.sessionId, h.cwd); assert.equal(restored.sessionId, a.sessionId);
  assert.ok(h.launches.at(-1)!.args.includes("--session"));
  const launches = h.launches.length;
  await assert.rejects(h.client.resumeSession("absent", h.cwd), /pi_session_not_found/);
  assert.equal(h.launches.length, launches);
  assert.deepEqual(h.stops[0], { pid: h.captures[0]!.pid, options: { expectedStartTime: h.captures[0]!.startTime } });
});
test("Pi pool caps concurrent openings and ephemeral tasks never persist transcripts", async t => {
  const h = piSetup(t, { maxSessions: 2 });
  const results = await Promise.allSettled(Array.from({ length: 3 }, () => h.client.newSession(h.cwd, { ephemeral: true })));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 2); assert.equal(h.launches.length, 2);
  assert.ok(h.launches.every(l => l.args.includes("--no-session") && !l.args.includes("--session-dir")));
  assert.deepEqual(await h.client.listSessions(), []);
});
test("Pi single-session crash/parser failure never resets a healthy sibling", async t => {
  const h = piSetup(t), a = await h.client.newSession(h.cwd), b = await h.client.newSession(h.cwd);
  await assert.rejects(h.client.prompt(a.sessionId, "invalid").promise);
  await until(() => h.disconnects.length > 0);
  assert.deepEqual(h.disconnects.map(d => d.id), [a.sessionId]);
  assert.equal((await h.client.prompt(b.sessionId, "healthy").promise).stopReason, "end_turn");
});
test("Pi resume mismatch/startup failure destroys only the failed process; no blank fallback", async t => {
  for (const mode of ["wrong-session", "hang-state", "bad-state", "crash-state", "invalid-models"]) {
    const h = piSetup(t, { env: { ...process.env, PI_FIXTURE_MODE: mode }, startupTimeoutMs: 80 });
    ensurePiSessionDirectory(h.stateFile);
    writeFileSync(resolve(h.client.sessionDir, "saved.jsonl"), JSON.stringify({ type: "session", id: "saved", cwd: h.cwd, timestamp: new Date().toISOString() }) + "\n");
    await assert.rejects(h.client.resumeSession("saved", h.cwd), /pi_resume_failed/);
    assert.equal(h.launches.length, 1); assert.equal(h.stops.length, 1);
    assert.deepEqual(h.disconnects, [], "an unregistered restore must not broadcast a disconnect");
    assert.equal(readFileSync(resolve(h.client.sessionDir, "saved.jsonl"), "utf8").split("\n").filter(Boolean).length, 1);
  }
});
test("Pi shutdown reaps detached stubborn worker groups with the captured fingerprint", async t => {
  const h = piSetup(t), { sessionId } = await h.client.newSession(h.cwd);
  const prompt = h.client.prompt(sessionId, "worker"); const rejected = assert.rejects(prompt.promise, /backend_closed/);
  await until(() => h.updates.some(e => (e.update.content as { text?: string })?.text?.startsWith("worker:")));
  const update = h.updates.find(e => (e.update.content as { text?: string })?.text?.startsWith("worker:"))!;
  const workerPid = Number((update.update.content as { text: string }).text.split(":")[1]);
  await h.client.closeSession(sessionId); await rejected;
  await until(() => { try { process.kill(workerPid, 0); return false; } catch { return true; } });
  assert.equal(h.stops[0]!.options.expectedStartTime, h.captures[0]!.startTime);
});
test("Pi scanner rejects symlinks/hardlinks/nonregular/corrupt/oversized headers and ambiguous IDs", t => {
  const root = temp(t), state = resolve(root, "state/state.json"), dir = ensurePiSessionDirectory(state);
  const header = (id: string) => JSON.stringify({ type: "session", id, cwd: root, timestamp: new Date().toISOString() }) + "\n";
  const valid = resolve(dir, "valid.jsonl"); writeFileSync(valid, header("good") + JSON.stringify({ type: "session_info", name: "secret=PRIVATE title" }) + "\n");
  const outside = resolve(root, "outside.jsonl"); writeFileSync(outside, header("outside"));
  symlinkSync(outside, resolve(dir, "link.jsonl")); linkSync(outside, resolve(dir, "hardlink.jsonl")); mkdirSync(resolve(dir, "directory.jsonl"));
  writeFileSync(resolve(dir, "broken.jsonl"), "{broken}\n");
  writeFileSync(resolve(dir, "oversized.jsonl"), " ".repeat(MAX_SESSION_HEADER_BYTES + 1) + header("too-large"));
  writeFileSync(resolve(dir, "bad-entry.jsonl"), header("bad-entry") + "{bad}\n");
  assert.deepEqual(listPiSessions(dir).map(s => s.sessionId), ["good"]);
  assert.doesNotMatch(JSON.stringify(listPiSessions(dir)), /PRIVATE/);
  assert.equal(findPiSessionFile(dir, "good"), valid); assert.equal(findPiSessionFile(dir, "goo"), undefined);
  for (const id of ["outside", "bad-entry", "../good", "too-large"]) assert.equal(findPiSessionFile(dir, id), undefined);
  writeFileSync(resolve(dir, "duplicate.jsonl"), header("good")); assert.equal(findPiSessionFile(dir, "good"), undefined);
  assert.deepEqual(listPiSessions(dir), []);
  const linkedState = resolve(root, "linked/state.json"); mkdirSync(resolve(root, "linked")); symlinkSync(dir, piSessionDirectory(linkedState));
  assert.throws(() => ensurePiSessionDirectory(linkedState));
  chmodSync(dir, 0o755); ensurePiSessionDirectory(state); assert.equal(statSync(dir).mode & 0o777, 0o700);
  appendFileSync(valid, "x".repeat(300000)); // Transcript bodies are not loaded in full just to list a header.
});
