import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runPiReviewModel, type ReviewRunnerEvidence } from "../src/bridge/review/runner.js";
import { ReviewService } from "../src/bridge/review/review.js";
import { REVIEW_LIMITS } from "../src/bridge/review/history.js";
import { ReviewError } from "../src/bridge/review/files.js";
import { loadBrainConfig } from "../src/config.js";
import { runCli } from "../src/cli.js";

const FLAGS = ["--mode", "rpc", "--no-session", "--no-tools", "--no-extensions", "--no-mcp", "--no-skills",
  "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve"];
function fixture(t: TestContext, mode = "ok") {
  const root = mkdtempSync(resolve("tests", ".review-pi-test-")), binary = resolve(root, "fake-pi.mjs"), capture = resolve(root, "capture.json");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(binary, `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
const mode = ${JSON.stringify(mode)}, capture = ${JSON.stringify(capture)};
const emit = f => process.stdout.write(JSON.stringify(f) + "\\n");
const update = (delta, index = 0) => emit({type:"message_update", assistantMessageEvent:{type:"text_delta", contentIndex:index, delta}});
const message = (text, stopReason = "stop", content) => emit({type:"message_end", message:{role:"assistant", content: content ?? [{type:"text",text}], stopReason}});
const settled = () => emit({type:"agent_settled", aborted:false});
let data = "";
process.stdin.on("data", chunk => {
  data += chunk.toString();
  const lf = data.indexOf("\\n"); if (lf < 0) return;
  const command = JSON.parse(data.slice(0, lf)); data = data.slice(lf + 1);
  writeFileSync(capture, JSON.stringify({args:process.argv.slice(2), cwd:process.cwd(), env:process.env, command}));
  if (mode === "agy") {
    const send = result => emit({jsonrpc:"2.0", id:command.id, result});
    const option = {id:"mode",currentValue:"plan",options:[{value:"plan"}]};
    if (command.method === "initialize") send({protocolVersion:1});
    else if (command.method === "session/new") send({sessionId:"fixture",configOptions:[option]});
    else if (command.method === "session/set_config_option") send({configOptions:[option]});
    else if (command.method === "session/prompt") {
      emit({jsonrpc:"2.0",method:"session/update",params:{update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:'{"proposals":[]}'}}}});
      send({stopReason:"end_turn"});
    } else if (command.method === "session/close") send({});
    return;
  }
  if (mode === "descendant") {
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], {stdio:"ignore"});
    writeFileSync(${JSON.stringify(resolve(root, "child.pid"))}, String(child.pid));
  }
  if (mode === "hold") {
    process.on("SIGTERM", () => {});
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], {stdio:"ignore"});
    writeFileSync(${JSON.stringify(resolve(root, "child.pid"))}, String(child.pid));
    setInterval(()=>{},1000); return;
  }
  if (mode === "exit") { process.exit(0); }
  if (mode === "bad-json") { process.stdout.write("not-json\\n"); return; }
  if (mode === "bad-utf8") { process.stdout.write(Buffer.from([0xff,10])); return; }
  if (mode === "truncated") { process.stdout.end('{"type":'); return; }
  if (mode === "frame-budget") { process.stdout.write("x".repeat(256*1024+1)); return; }
  if (mode === "stdout-budget") { for (let i=0;i<70;i++) emit({type:"noise", text:"x".repeat(65536)}); return; }
  if (mode === "stderr-budget") { process.stderr.write("secret".repeat(180000)); return; }
  emit({id:command.id, type:"response", command:"prompt", success:mode !== "rpc-error", data:{disposition:mode === "handled" ? "handled" : mode === "queued" ? "queued" : "started"}});
  if (mode.startsWith("ui-")) { emit({type:"extension_ui_request",id:"ui",method:mode.slice(3)}); if (mode !== "ui-notify") return; }
  if (mode === "tool") { emit({type:"tool_execution_start",toolName:"bash"}); return; }
  if (mode === "tool-delta") { emit({type:"message_update", assistantMessageEvent:{type:"toolcall_start",contentIndex:0}}); return; }
  if (mode === "tool-snapshot") { message("", "toolUse", [{type:"toolCall",id:"t",name:"bash",arguments:{}}]); return; }
  if (mode === "output-budget") { update("文".repeat(22000)); return; }
  if (mode === "snapshot-budget") { message("x".repeat(65537)); return; }
  if (mode === "error") { message("private provider error", "error"); settled(); return; }
  if (mode === "retry-error") { emit({type:"auto_retry_end", success:false, finalError:"secret"}); return; }
  if (mode === "aborted") { emit({type:"agent_settled", aborted:true}); return; }
  if (mode === "retry") {
    update("invalid partial"); message("invalid partial", "error");
    emit({type:"agent_end",willRetry:true,messages:[]}); emit({type:"auto_retry_end",success:true});
  }
  if (mode === "stream") {
    update('[]} ',1); update('{"proposals":',0);
    emit({type:"message_update",assistantMessageEvent:{type:"text_end",contentIndex:1,content:'[]}'}});
    settled(); return;
  }
  update("partial text that must be replaced");
  message('\\x60\\x60\\x60json\\n{"proposals":[]}\\n\\x60\\x60\\x60');
  emit({type:"agent_end",willRetry:false,messages:[]}); emit({type:"turn_end"});
  if (mode === "early-end") return;
  if (mode === "late-tool") { settled(); emit({type:"tool_execution_end"}); return; }
  setTimeout(() => { settled(); if (mode === "nonzero") process.exitCode=3; }, 40);
});
process.stdin.on("end", () => { if (mode !== "hold") process.exit(process.exitCode ?? 0); });
`, { mode: 0o700 });
  const recorded = () => JSON.parse(readFileSync(capture, "utf8"));
  return { root, binary, capture, recorded };
}
const errorCode = (code: string) => (error: unknown) => error instanceof ReviewError && error.code === code;
async function waitFor(path: string) {
  for (let i = 0; i < 200 && !existsSync(path); i++) await sleep(10);
  assert.ok(existsSync(path), path);
}

test("Pi review exact isolation flags, JSONL stdin, environment and final snapshot without duplicate deltas", async t => {
  const f = fixture(t); let evidence: ReviewRunnerEvidence | undefined;
  const prompt = "private prompt\nUnicode 文\u2028next\u2029end";
  const result = await runPiReviewModel(f.binary, prompt, AbortSignal.timeout(5000), {
    model: "provider/model", thinking: "high", env: { HOME: f.root, PATH: process.env.PATH,
      TELEGRAM_BOT_TOKEN: "secret", NODE_OPTIONS: "--bad", PI_CODING_AGENT_DIR: "/private", HTTP_PROXY: "http://localhost:7890" },
    evidence: e => { evidence = e; },
  });
  assert.equal(result, '{"proposals":[]}');
  const r = f.recorded();
  assert.deepEqual(r.args, [...FLAGS, "--model", "provider/model", "--thinking", "high"]);
  assert.deepEqual(r.command, { id: "review-prompt", type: "prompt", message: prompt });
  assert.equal(r.env.HOME, f.root); assert.equal(r.env.HTTP_PROXY, "http://localhost:7890");
  for (const key of ["TELEGRAM_BOT_TOKEN", "NODE_OPTIONS", "PI_CODING_AGENT_DIR"]) assert.equal(r.env[key], undefined);
  assert.equal(r.env.XDG_CONFIG_HOME, resolve(dirname(r.cwd), "config"));
  assert.equal(existsSync(dirname(r.cwd)), false);
  assert.equal(evidence?.cleanup, true); assert.equal(evidence?.mode, "no-tools"); assert.equal(evidence?.exitCode, 0);
});
for (const mode of ["stream", "retry", "ui-notify"]) test("Pi review collects settled text: " + mode, async t => {
  const f = fixture(t, mode);
  assert.equal(await runPiReviewModel(f.binary, "synthetic", AbortSignal.timeout(5000)), '{"proposals":[]}');
  assert.deepEqual(f.recorded().args, FLAGS);
  assert.equal(existsSync(dirname(f.recorded().cwd)), false);
});
for (const mode of ["rpc-error", "handled", "queued", "tool", "tool-delta", "tool-snapshot", "late-tool",
  "ui-select", "ui-confirm", "ui-input", "ui-editor", "ui-unknown", "output-budget", "snapshot-budget", "frame-budget",
  "stdout-budget", "stderr-budget", "error", "retry-error", "aborted", "exit", "nonzero", "bad-json", "bad-utf8", "truncated"]) {
  test("Pi review fails closed and removes temporary workspace: " + mode, async t => {
    const f = fixture(t, mode); let evidence: ReviewRunnerEvidence | undefined;
    await assert.rejects(runPiReviewModel(f.binary, "synthetic", AbortSignal.timeout(5000), { env: { HOME: f.root }, evidence: e => { evidence = e; } }), errorCode("model_failed"));
    assert.equal(evidence?.cleanup, true);
    assert.equal(existsSync(dirname(f.recorded().cwd)), false);
  });
}
test("Pi review cannot complete on agent_end/turn_end; direct deadline is bounded", async t => {
  const f = fixture(t, "early-end"); let evidence: ReviewRunnerEvidence | undefined;
  await assert.rejects(runPiReviewModel(f.binary, "synthetic", new AbortController().signal, { timeoutMs: 250, evidence: e => { evidence = e; } }), errorCode("timeout"));
  assert.equal(evidence?.aborted, true); assert.equal(evidence?.cleanup, true);
  assert.equal(existsSync(dirname(f.recorded().cwd)), false);
});
test("Pi review rejects over-budget input, pre-abort and an enlarged deadline without spawning", async () => {
  const never = (() => { throw new Error("must not spawn"); }) as typeof spawn;
  await assert.rejects(runPiReviewModel("unused", "文".repeat(44000), new AbortController().signal, { spawn: never }), errorCode("history_budget"));
  await assert.rejects(runPiReviewModel("unused", "x", AbortSignal.abort(), { spawn: never }), errorCode("cancelled"));
  await assert.rejects(runPiReviewModel("unused", "x", new AbortController().signal, { spawn: never, timeoutMs: REVIEW_LIMITS.timeoutMs + 1 }), errorCode("model_failed"));
});
test("Pi review spawn throw/ENOENT removes temp directories and sanitizes errors", async () => {
  for (const synchronous of [true, false]) {
    let root = "", evidence: ReviewRunnerEvidence | undefined;
    const injected = ((binary: string, args: string[], options: any) => {
      root = dirname(options.cwd);
      if (synchronous) throw new Error("secret detail");
      return spawn(binary, args, options);
    }) as typeof spawn;
    await assert.rejects(runPiReviewModel("/nonexistent/wanda-test-pi", "x", new AbortController().signal, { spawn: injected, evidence: e => { evidence = e; } }), errorCode("model_failed"));
    assert.equal(existsSync(root), false); assert.equal(evidence?.cleanup, true);
  }
});
test("Pi review cancellation reclaims TERM-resistant descendants before rejecting", async t => {
  const f = fixture(t, "hold"), controller = new AbortController(); let evidence: ReviewRunnerEvidence | undefined;
  const check = assert.rejects(runPiReviewModel(f.binary, "synthetic", controller.signal, { evidence: e => { evidence = e; } }), errorCode("cancelled"));
  const pidFile = resolve(f.root, "child.pid"); await waitFor(pidFile); await sleep(100);
  const pid = Number(readFileSync(pidFile, "utf8")); controller.abort(); await check;
  assert.equal(evidence?.aborted, true); assert.equal(evidence?.cleanup, true);
  assert.equal(existsSync(dirname(f.recorded().cwd)), false);
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 200 && alive(); i++) await sleep(10);
  assert.equal(alive(), false);
});

function brain(t: TestContext, mode = "ok") {
  const f = fixture(t, mode), cwd = resolve(f.root, "brain"), stateFile = resolve(f.root, "state", "state.json");
  mkdirSync(resolve(cwd, "history"), { recursive: true }); mkdirSync(dirname(stateFile));
  writeFileSync(resolve(cwd, "history", "2026-01.jsonl"), JSON.stringify({ v: 2, id: "e1", origin: "interactive", kind: "message", role: "user",
    chatKey: "test", sessionId: "s", ts: "2026-01-01T00:00:00.000Z", text: "The user prefers plain text." }) + "\n");
  const env = { HOME: f.root, DEFAULT_CWD: cwd, STATE_FILE: stateFile, ALLOWED_CWD_ROOTS: f.root,
    AGENT_BACKEND: "pi", PI_BINARY: f.binary, PI_MODEL: "provider/review", PI_THINKING: "minimal", AGY_BINARY: "/must-not-run-agy" };
  return { ...f, cwd, stateFile, env };
}
test("BrainConfig parses Pi options without Telegram credentials and retains agy defaults", t => {
  const f = brain(t), config = loadBrainConfig(f.env, f.root, { readOnly: true });
  assert.equal(config.agentBackend, "pi"); assert.equal(config.piBinary, f.binary);
  assert.equal(config.piModel, "provider/review"); assert.equal(config.piThinking, "minimal");
  const defaults = loadBrainConfig({}, f.root, { readOnly: true });
  assert.equal(defaults.agentBackend, "agy"); assert.equal(defaults.piBinary, "pi"); assert.equal(defaults.piModel, ""); assert.equal(defaults.piThinking, "");
  for (const bad of [{ AGENT_BACKEND: "other" }, { PI_BINARY: " " }, { PI_THINKING: "extreme" }])
    assert.throws(() => loadBrainConfig({ ...f.env, ...bad }, f.root, { readOnly: true }));
});
test("ReviewService dispatches Pi without agy fallback and commits only on success", async t => {
  for (const mode of ["ok", "tool"]) {
    const f = brain(t, mode), config = loadBrainConfig(f.env, f.root, { readOnly: true });
    const result = await new ReviewService({ ...config, allowedRoots: config.allowedCwdRoots }, { env: f.env }).run();
    assert.equal(result.kind, mode === "ok" ? "ok" : "error");
    if (result.kind === "error") assert.equal(result.error, "model_failed");
    assert.equal(existsSync(resolve(dirname(f.stateFile), "review-state.json")), mode === "ok");
    assert.deepEqual(f.recorded().args, [...FLAGS, "--model", "provider/review", "--thinking", "minimal"]);
  }
});
test("Pi review also reclaims descendants after the leader exits normally", async t => {
  const f = fixture(t, "descendant");
  assert.equal(await runPiReviewModel(f.binary, "synthetic", AbortSignal.timeout(5000)), '{"proposals":[]}');
  const pid = Number(readFileSync(resolve(f.root, "child.pid"), "utf8"));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 200 && alive(); i++) await sleep(10);
  assert.equal(alive(), false); assert.equal(existsSync(dirname(f.recorded().cwd)), false);
});
test("ReviewService Pi cancellation releases lock only after cleanup without advancing cursor", async t => {
  const f = brain(t, "hold"), config = loadBrainConfig(f.env, f.root, { readOnly: true }), controller = new AbortController();
  const service = new ReviewService({ ...config, allowedRoots: config.allowedCwdRoots }, { env: f.env });
  const pending = service.run({ signal: controller.signal }); await waitFor(resolve(f.root, "child.pid"));
  const busy = await service.run(); assert.equal(busy.kind, "error"); if (busy.kind === "error") assert.equal(busy.error, "busy");
  controller.abort(); const result = await pending;
  assert.equal(result.kind, "error"); if (result.kind === "error") assert.equal(result.error, "cancelled");
  assert.equal(existsSync(resolve(dirname(f.stateFile), "review-state.json")), false);
  assert.equal(existsSync(resolve(dirname(f.stateFile), "review.lock")), false);
  assert.equal(existsSync(dirname(f.recorded().cwd)), false);
});
for (const backend of [undefined, "agy"]) test("CLI review preserves agy route: " + (backend ?? "default"), async t => {
  const f = brain(t, "agy"), output: string[] = [];
  const env = { ...f.env, AGENT_BACKEND: backend, AGY_BINARY: f.binary, PI_BINARY: "/must-not-run-pi" };
  const code = await runCli(["review", "run", "--json"], { appRoot: f.root, home: f.root, cwd: f.root, env, isTTY: false,
    stdout: s => output.push(s), stderr: s => assert.fail(s) });
  assert.equal(code, 0); assert.equal(JSON.parse(output.at(-1)!).consumed, 1);
  const args = f.recorded().args;
  assert.equal(args[0], "acp"); assert.ok(args.includes("--sandbox")); assert.ok(args.includes("--include-default-customizations=false"));
  assert.ok(!args.includes("--no-tools")); assert.equal(existsSync(dirname(f.recorded().cwd)), false);
});
test("CLI review --env-file routes Pi using brain config; list never spawns", async t => {
  const f = brain(t), envFile = resolve(f.root, "review.env");
  writeFileSync(envFile, Object.entries(f.env).map(([k,v]) => `${k}=${v}`).join("\n"));
  const output: string[] = [], errors: string[] = [];
  const context = { appRoot: f.root, home: f.root, cwd: f.root, env: {}, isTTY: false, stdout: (s: string) => output.push(s), stderr: (s: string) => errors.push(s) };
  assert.equal(await runCli(["review", "list", "--env-file", envFile, "--json"], context), 0);
  assert.equal(existsSync(f.capture), false);
  assert.equal(await runCli(["review", "run", "--env-file", envFile, "--json"], context), 0);
  assert.deepEqual(errors, []); assert.equal(JSON.parse(output.at(-1)!).consumed, 1);
  assert.deepEqual(f.recorded().args, [...FLAGS, "--model", "provider/review", "--thinking", "minimal"]);
  assert.equal(f.recorded().env.HOME, f.root);
});
