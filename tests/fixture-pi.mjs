// Deterministic offline Pi RPC fixture. No model, network, auth or user profile access.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
const args = process.argv.slice(2), flag = name => args[args.indexOf(name) + 1];
const mode = process.env.PI_FIXTURE_MODE ?? "normal";
const policy = process.env.WANDA_PI_CAPABILITY_POLICY;
let approvalMode = process.env.WANDA_PI_APPROVAL_MODE, reports = 0;
const sessionFile = args.includes("--session") ? flag("--session") : undefined;
const saved = sessionFile ? readFileSync(sessionFile, "utf8") : "";
const entries = saved.trimEnd().split("\n").filter(Boolean).map(line => JSON.parse(line));
const header = entries.shift() ?? { type: "session", version: 3, id: randomUUID(), cwd: process.cwd(), timestamp: new Date().toISOString() };
if (header?.type !== "session" || typeof header.id !== "string" || !header.id || typeof header.cwd !== "string" ||
    !Number.isFinite(Date.parse(header.timestamp))) process.exit(2);
const sessionId = mode === "wrong-session" ? randomUUID() : header.id;
const file = sessionFile ?? (!args.includes("--no-session") ? resolve(flag("--session-dir"), sessionId + ".jsonl") : undefined);
let flushed = !!saved;
function append(entry) {
  if (flushed) appendFileSync(file, JSON.stringify(entry) + "\n");
  else if (file) entries.push(entry);
}
function flushHeader() {
  if (!file || flushed) return;
  writeFileSync(file, [header, ...entries].map(e => JSON.stringify(e) + "\n").join(""), { mode: 0o600 });
  flushed = true;
}
const output = frame => process.stdout.write(JSON.stringify(frame) + "\n");
const response = (req, data) => output({ type: "response", id: req.id, command: req.type, success: true, ...(data === undefined ? {} : { data }) });
const error = (req, message = "429 secret=FAKE_PRIVATE_BODY") => output({ type: "response", id: req.id, command: req.type, success: false, error: message });
let active = false, thinking = args.includes("--thinking") ? flag("--thinking") : "medium";
const collision = mode.startsWith("provider-collision");
let model = collision ? { provider: "alpha/beta", id: "model", name: "Native default" } : { provider: "provider-a", id: "model/one", name: "Model One", contextWindow: 10000 };
let used = 1200, pendingUi = new Set(), worker;
const models = [model, { provider: "provider-b", id: "two", name: "Model Two", contextWindow: 20000 }];
const liveRebound = mode === "catalog-live-rebound";
if (mode === "catalog-simple" || mode.startsWith("catalog-nested") || liveRebound) {
  const nested = mode.startsWith("catalog-nested") || (liveRebound && args.includes("--no-session"));
  model = { provider: "alpha", id: "default", name: "Default" };
  models.splice(0, models.length, model, ...[4, 5].map(n => ({
    provider: nested ? "alpha/beta" : "alpha", id: (nested ? "" : "beta/") + "family/" + n, name: "Model " + n,
  })));
  if (!nested && args.includes("--no-session")) { models.shift(); model = models[0]; }
}
if (mode === "provider-rebound") {
  const isolated = args.includes("--no-session");
  model = isolated ? { provider: "alpha/beta", id: "family/4", name: "Other provider" }
    : { provider: "alpha", id: "beta/family/4", name: "Main provider" };
  models.splice(0, models.length, model);
  if (isolated) models.push({ provider: "alpha/beta", id: "family/5", name: "Alternative" });
}
if (mode === "missing-inherited") {
  model = { provider: "openrouter", id: "other", name: "Other" };
  models.splice(0, models.length, model, { provider: "openrouter", id: "openai/gpt-4o", name: "Routed GPT" });
}
if (mode === "slash-models") {
  models.push({ provider: "alpha", id: "foreign", name: "Other group" });
  for (let i = 0; i < 23; i++) models.push({ provider: "alpha/beta", id: "family/" + i, name: "Nested " + i });
}
if (collision && mode !== "provider-collision-missing") models.push({ provider: "alpha", id: "beta/model", name: "Approved" });
if (mode === "missing-model") models.pop();
if (mode === "missing-current-model") models.shift();
const recordModel = () => append({ type: "model_change", provider: model.provider, modelId: model.id });
const recordThinking = () => append({ type: "thinking_level_change", thinkingLevel: thinking });
// Pi only restores the recorded selection once the session contains a message.
if (entries.some(e => e.type === "message")) {
  const last = entries.findLast(e => e.type === "model_change");
  model = models.find(m => m.provider === last?.provider && m.id === last.modelId) ?? model;
  thinking = entries.findLast(e => e.type === "thinking_level_change")?.thinkingLevel ?? thinking;
} else if (mode !== "empty-seed") {
  if (args.includes("--model")) model = models.find(m => `${m.provider}/${m.id}` === flag("--model")) ?? model;
  recordModel(); recordThinking();
  if (saved && mode === "custom-handshake" && !entries.some(e => e.type === "custom")) {
    append({ type: "custom", customType: "extension-startup" });
    models.pop();
  }
  if (sessionFile) flushHeader();
}
const delta = (text, type = "text_delta") => output({ type: "message_update", assistantMessageEvent: { type, delta: text } });
function settled(aborted = false) { active = false; output({ type: "agent_settled", aborted }); }
function reply(req) {
  if (process.env.PI_FIXTURE_TRACE) appendFileSync(process.env.PI_FIXTURE_TRACE, JSON.stringify(req) + "\n");
  if (req.type === "get_state") {
    if (mode === "hang-state") return;
    if (mode === "crash-state") return process.exit(2);
    if (mode === "bad-state") return response(req, { sessionId });
    if (mode === "catalog-nested-missing" && model.id === "family/4") return response(req, { sessionId, thinkingLevel: thinking });
    const messageCount = entries.filter(e => e.type === "message").length;
    if (liveRebound && model.id === "beta/family/4")
      return response(req, { sessionId, model: { ...model, provider: "alpha/beta", id: "family/4" }, thinkingLevel: thinking, messageCount });
    return response(req, { sessionId, model, thinkingLevel: thinking, messageCount });
  }
  if (req.type === "get_available_models") {
    if (mode === "invalid-models") { process.stdout.write("{broken}\n"); return; }
    return response(req, { models });
  }
  if (req.type === "get_available_thinking_levels") {
    const levels = model.provider === "provider-b" ? ["off", "high"] : ["off", "low", "medium"];
    return response(req, { levels: mode === "missing-current-thinking" ? levels.filter(l => l !== thinking) : levels });
  }
  if (req.type === "get_commands") return response(req, { commands: [{ name: "good-command", description: "secret=HIDDEN help" }, { name: "model" }, { name: "note" }, { name: "FOOTER" }, { name: "compact" }, { name: "../bad" }, ...(mode === "missing-extension" ? [] : [{ name: "wanda-internal-mode" }]), ...(policy && mode !== "missing-policy" ? [{ name: "wanda-internal-policy" }] : [])] });
  if (req.type === "set_model" && (mode === "ignore-model" || mode === "catalog-nested-ignore" && req.modelId === "family/4"))
    return response(req, model);
  if (req.type === "set_model" && (mode === "provider-collision-ignored" || mode === "provider-collision-wrong-id")) {
    // Successful ack for the requested pair, but get_state still disagrees.
    if (mode === "provider-collision-wrong-id") model = { ...model, provider: "alpha" };
    return response(req, models.find(m => m.provider === req.provider && m.id === req.modelId));
  }
  if (req.type === "set_model") {
    model = models.find(m => m.provider === req.provider && m.id === req.modelId) ?? model;
    recordModel(); return response(req, model);
  }
  if (req.type === "set_thinking_level") {
    if (mode !== "ignore-thinking") { thinking = req.level; recordThinking(); }
    return response(req);
  }
  if (req.type === "get_session_stats") {
    if (mode.endsWith("-stats-disconnect")) return process.exit(2);
    if (mode === "compact-stats-failed") return error(req);
    if (mode === "stats-unknown") used = null;
    if (mode === "stats-race") {
      output({ type: "compaction_start", reason: "overflow" });
      output({ type: "compaction_end", reason: "overflow", aborted: false, willRetry: true, result: { estimatedTokensAfter: 300 } });
    }
    return response(req, { sessionId, sessionFile: file, userMessages: 1, assistantMessages: 1, toolCalls: 1, toolResults: 1, totalMessages: 3,
      tokens: { input: 1000, output: 100, cacheRead: 50, cacheWrite: 50, total: 1200 }, cost: 0,
      contextUsage: { tokens: used, contextWindow: model.contextWindow, percent: used === null ? null : used / model.contextWindow * 100 } });
  }
  if (req.type === "compact") {
    if (mode === "compact-too-small") return error(req, "Nothing to compact (session too small)");
    if (mode === "compact-already") return error(req, "Already compacted");
    if (mode === "compact-error") return error(req, "unexpected backend error");
    used = mode === "compact-stats-null" ? null : mode === "compact-stats-zero" ? 0 : 200;
    const result = { summary: "Short summary secret=PRIVATE", tokensBefore: 1200, estimatedTokensAfter: 175 };
    if (!mode.startsWith("compact-rpc-only")) {
      output({ type: "compaction_start", reason: "manual" });
      output({ type: "compaction_end", reason: "manual", result, aborted: false, willRetry: false });
    }
    return response(req, result);
  }
  if (req.type === "clear_queue") return response(req, { steering: [], followUp: [] });
  if (req.type === "abort") {
    pendingUi.clear(); response(req); if (active) settled(true); return;
  }
  if (req.type === "extension_ui_response") {
    pendingUi.delete(req.id); if (!pendingUi.size) { delta("dialogs cancelled"); settled(); } return;
  }
  if (req.type !== "prompt") return error(req);
  const text = req.message;
  if (text.startsWith("/wanda-internal-mode ")) {
    approvalMode = text.split(" ")[1];
    return mode === "bad-mode-ack" ? response(req, { disposition: "started" }) : response(req, { disposition: "handled" });
  }
  if (text === "/wanda-internal-policy" && policy) {
    const tools = process.env.WANDA_PI_SANDBOXED_FS_MCP && mode !== "missing-fs" ?
      ["read", "write", "edit", "list", "search"].map(name => "mcp__wanda_fs__fs_" + name) : [];
    if (mode.startsWith("exposed:")) tools.push(mode.slice(8));
    const digest = createHash("sha256").update(mode === "bad-policy" || mode === "drift" && reports ? "wrong" : policy).digest("hex");
    reports++;
    if (mode !== "no-report") output({ type: "extension_ui_request", id: "verify", method: "notify",
      message: "[WANDA_POLICY_V1] " + JSON.stringify({ digest, mode: approvalMode, tools }) });
    return response(req, { disposition: "handled" });
  }
  if (text.startsWith("error:")) return error(req, text.slice(6));
  if (text === "reject" || mode === "quota" || mode === "provider-collision-manual") return error(req);
  if (text === "exit-before-ack") return process.exit(2);
  if (text === "hang-ack") return;
  if (text === "invalid") { process.stdout.write("{broken}\n"); return; }
  if (text === "bad-ack") return response(req, { disposition: "future-value" });
  if (text === "handled") return response(req, { disposition: "handled" });
  if (text === "race-started" && active) settled();
  if (req.streamingBehavior === "steer" && active) {
    response(req, { disposition: "queued" }); delta("steered:" + text); return;
  }
  active = true;
  response(req, { disposition: "started" });
  flushHeader();
  append({ type: "message", message: { role: "user", content: text } });
  if (mode === "review") { delta('{"proposals":[]}'); return settled(); }
  if (text.endsWith("denies")) {
    // Keep working after the third denial until a real abort arrives.
    pendingUi.add("hold-open");
    for (let i = 0; i < 4; i++) output({ type: "extension_ui_request", id: randomUUID(), method: "select",
      title: '[WANDA_APPROVAL] {"toolName":"bash","summary":{"command":"sudo ls"}}', options: ["allow_once", "deny"] });
    return;
  }
  if (text.startsWith("frames:")) {
    const { frames, crash } = JSON.parse(text.slice("frames:".length));
    for (const frame of frames) output(frame);
    if (crash) return process.stdout.write("", () => process.exit(2));
    return settled();
  }
  if (text.startsWith("dialogs:")) {
    const frames = JSON.parse(text.slice("dialogs:".length));
    for (const frame of frames) pendingUi.add(frame.id);
    for (const frame of frames) output({ type: "extension_ui_request", ...frame });
    return;
  }
  if (text === "silent-abort") return settled(true);
  if (text === "hold") { delta("holding"); return; }
  if (text === "worker") {
    worker = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" });
    delta("worker:" + worker.pid); process.on("SIGTERM", () => {}); return;
  }
  if (text === "ui") {
    for (const method of ["notify", "setStatus", "setWidget", "setTitle", "set_editor_text", "select", "confirm", "input", "editor"]) {
      const id = "ui-" + method;
      if (["select", "confirm", "input", "editor"].includes(method)) pendingUi.add(id);
      output({ type: "extension_ui_request", id, method, title: "private", message: "private" });
    }
    return;
  }
  delta("think", "thinking_delta");
  if (text === "selection") delta(`${model.provider}/${model.id}:${thinking}`);
  else if (text === "env") delta(JSON.stringify({ args, agent: process.env.WANDA_AGENT_SUBPROCESS, telegram: process.env.TELEGRAM_BOT_TOKEN ?? null, fallback: process.env.GEMINI_FALLBACK_API_KEY ?? null,
    gemini: process.env.GEMINI_API_KEY ?? null, allowedIds: process.env.TELEGRAM_ALLOWED_USER_IDS ?? null }));
  else delta("reply:" + text + (req.images?.length ? ":images=" + req.images.length : ""));
  if (args.includes("--no-tools") && text === "env") { settled(); return; }
  output({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "read", args: { path: "test.txt" } });
  if (!text.startsWith("unclosed")) output({ type: "tool_execution_end", toolCallId: "tool-1", toolName: "read", isError: text === "tool-fail" });
  output({ type: "message_end", message: { role: "assistant", stopReason: /^(429|503|unknown)/.test(text) ? "error" : "stop",
    errorMessage: text + " secret=FAKE_PRIVATE_BODY", usage: { input: text === "high-usage" || text.startsWith("auto-compact") ? 9000 : 1000,
      output: 100, cacheRead: 50, cacheWrite: 50 } } });
  if (text.startsWith("auto-compact")) {
    output({ type: "compaction_start", reason: "threshold" });
    const aborted = text === "auto-compact-aborted", failed = text === "auto-compact-failed";
    const result = aborted || failed ? undefined : { tokensBefore: 1200,
      estimatedTokensAfter: text === "auto-compact-unknown" ? undefined : 175 };
    if (result) used = null;
    output({ type: "compaction_end", reason: "threshold", aborted, result, willRetry: false, errorMessage: failed ? "failed" : undefined });
  }
  if (text === "retry-fail") output({ type: "auto_retry_end", success: false, finalError: "503 secret=FAKE_PRIVATE_BODY" });
  if (text !== "unclosed-settled") output({ type: "turn_end" });
  if (text === "delayed-settled") setTimeout(() => settled(), 100);
  else settled();
}
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  input += chunk;
  let lf;
  while ((lf = input.indexOf("\n")) >= 0) { const line = input.slice(0, lf); input = input.slice(lf + 1); if (line) reply(JSON.parse(line)); }
});
process.stdin.on("end", () => { if (!worker) process.exit(0); });
