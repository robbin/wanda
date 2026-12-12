// Deterministic offline Pi 1.8 RPC fixture. No model, network, auth or user profile access.
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
const args = process.argv.slice(2), flag = name => args[args.indexOf(name) + 1];
const mode = process.env.PI_FIXTURE_MODE ?? "normal";
const sessionFile = args.includes("--session") ? flag("--session") : undefined;
const header = sessionFile ? JSON.parse(readFileSync(sessionFile, "utf8").split("\n")[0]) : undefined;
const sessionId = mode === "wrong-session" ? randomUUID() : header?.id ?? randomUUID();
const file = sessionFile ?? (!args.includes("--no-session") ? resolve(flag("--session-dir"), sessionId + ".jsonl") : undefined);
if (file && !sessionFile) writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: process.cwd(), timestamp: new Date().toISOString() }) + "\n", { mode: 0o600 });
const output = frame => process.stdout.write(JSON.stringify(frame) + "\n");
const response = (req, data) => output({ type: "response", id: req.id, command: req.type, success: true, ...(data === undefined ? {} : { data }) });
const error = (req, message = "429 secret=FAKE_PRIVATE_BODY") => output({ type: "response", id: req.id, command: req.type, success: false, error: message });
let active = false, thinking = args.includes("--thinking") ? flag("--thinking") : "medium";
let model = { provider: "provider-a", id: "model/one", name: "Model One", contextWindow: 10000 };
let used = 1200, pendingUi = new Set(), worker;
const models = [model, { provider: "provider-b", id: "two", name: "Model Two", contextWindow: 20000 }];
const delta = (text, type = "text_delta") => output({ type: "message_update", assistantMessageEvent: { type, delta: text } });
function settled(aborted = false) { active = false; output({ type: "agent_settled", aborted }); }
function reply(req) {
  if (process.env.PI_FIXTURE_TRACE) appendFileSync(process.env.PI_FIXTURE_TRACE, JSON.stringify(req) + "\n");
  if (req.type === "get_state") {
    if (mode === "hang-state") return;
    if (mode === "crash-state") return process.exit(2);
    if (mode === "bad-state") return response(req, { sessionId });
    return response(req, { sessionId, model, thinkingLevel: thinking });
  }
  if (req.type === "get_available_models") {
    if (mode === "invalid-models") { process.stdout.write("{broken}\n"); return; }
    return response(req, { models });
  }
  if (req.type === "get_available_thinking_levels") return response(req, { levels: model.provider === "provider-b" ? ["off", "high"] : ["off", "low", "medium"] });
  if (req.type === "get_commands") return response(req, { commands: [{ name: "good-command", description: "secret=HIDDEN help" }, { name: "model" }, { name: "../bad" }, ...(mode === "missing-extension" ? [] : [{ name: "wanda-internal-mode" }])] });
  if (req.type === "set_model") { model = models.find(m => m.provider === req.provider && m.id === req.modelId) ?? model; return response(req, model); }
  if (req.type === "set_thinking_level") { thinking = req.level; return response(req); }
  if (req.type === "get_session_stats") {
    if (mode === "compact-stats-failed") return error(req);
    return response(req, { sessionId, sessionFile: file, userMessages: 1, assistantMessages: 1, toolCalls: 1, toolResults: 1, totalMessages: 3,
      tokens: { input: 1000, output: 100, cacheRead: 50, cacheWrite: 50, total: 1200 }, cost: 0,
      contextUsage: { tokens: used, contextWindow: model.contextWindow, percent: used === null ? null : used / model.contextWindow * 100 } });
  }
  if (req.type === "compact") {
    if (mode === "compact-too-small") return error(req, "Nothing to compact (session too small)");
    if (mode === "compact-already") return error(req, "Already compacted");
    if (mode === "compact-error") return error(req, "unexpected backend error");
    used = mode === "compact-stats-null" ? null : mode === "compact-stats-zero" ? 0 : 200;
    return response(req, { summary: "Short summary secret=PRIVATE", tokensBefore: 1200, estimatedTokensAfter: 175 });
  }
  if (req.type === "clear_queue") return response(req, { steering: [], followUp: [] });
  if (req.type === "abort") {
    response(req); if (active) settled(true); return;
  }
  if (req.type === "extension_ui_response") {
    pendingUi.delete(req.id); if (!pendingUi.size) { delta("dialogs cancelled"); settled(); } return;
  }
  if (req.type !== "prompt") return error(req);
  const text = req.message;
  if (text.startsWith("/wanda-internal-mode ")) return mode === "bad-mode-ack" ? response(req, { disposition: "started" }) : response(req, { disposition: "handled" });
  if (text.startsWith("error:")) return error(req, text.slice(6));
  if (text === "reject") return error(req);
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
  if (file) appendFileSync(file, JSON.stringify({ type: "message", message: { role: "user", content: text } }) + "\n");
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
  if (text === "env") delta(JSON.stringify({ args, telegram: process.env.TELEGRAM_BOT_TOKEN ?? null, fallback: process.env.GEMINI_FALLBACK_API_KEY ?? null,
    gemini: process.env.GEMINI_API_KEY ?? null, allowedIds: process.env.TELEGRAM_ALLOWED_USER_IDS ?? null }));
  else delta("reply:" + text + (req.images?.length ? ":images=" + req.images.length : ""));
  output({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "read", args: { path: "test.txt" } });
  if (!text.startsWith("unclosed")) output({ type: "tool_execution_end", toolCallId: "tool-1", toolName: "read", isError: text === "tool-fail" });
  output({ type: "message_end", message: { role: "assistant", stopReason: /^(429|503|unknown)/.test(text) ? "error" : "stop",
    errorMessage: text + " secret=FAKE_PRIVATE_BODY", usage: { input: 1000, output: 100, cacheRead: 50, cacheWrite: 50 } } });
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
