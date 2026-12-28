import { createInterface } from "node:readline";
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawn } from "node:child_process";

if (process.argv.includes("--version")) { console.log("codex-cli 0.177.3"); process.exit(0); }
const [trace, scenario] = process.argv.slice(2);
const record = data => appendFileSync(trace, JSON.stringify(data) + "\n", { mode: 0o600 });
const send = f => process.stdout.write(JSON.stringify(f) + "\n");
const event = (method, params) => send({ method, params });
const models = ["small", "large"].map((model, i) => ({ id: model, model, displayName: model.toUpperCase(),
  defaultReasoningEffort: i ? "high" : "low", supportedReasoningEfforts: (i ? ["high", "xhigh", ...(scenario === "shared-effort" ? ["low"] : [])] : ["low"]).map(reasoningEffort => ({ reasoningEffort })), isDefault: !i }));
const first = !existsSync(trace);
let sessions = 0, turns = 0, rpc = 0;
const pending = new Map(), steered = Promise.withResolvers();
const review = scenario.startsWith("review");
const home = process.env.CODEX_HOME;
if (review) {
  const auth = resolve(home, "auth.json");
  record({ startup: true, home, cwd: process.cwd(), privateHome: statSync(home).mode & 0o777, privateAuth: statSync(auth).mode & 0o777,
    same: statSync(auth).ino === statSync(resolve(process.argv[4], "auth.json")).ino,
    isolated: !process.env.TELEGRAM_BOT_TOKEN && !process.env.OPENAI_API_KEY && !process.env.NODE_OPTIONS && process.env.HOME !== process.argv[4],
    config: readFileSync(resolve(home, "config.toml"), "utf8") });
  writeFileSync(auth, "fixture-refresh");
} else record({ startup: true, sanitized: !process.env.TELEGRAM_BOT_TOKEN && !process.env.GEMINI_API_KEY });
if (scenario === "review-descendant") {
  const worker = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" });
  record({ pid: worker.pid }); worker.unref();
}
const finish = (threadId, turnId, status = "completed") => event("turn/completed", { threadId, turn: { id: turnId, status } });
const request = (method, p) => new Promise(resolve => { const id = `callback-${++rpc}`; pending.set(id, resolve); send({ id, method, params: p }); });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function compaction(threadId, turnId, scenario) {
  const common = { threadId, turnId };
  const item = id => event("item/completed", { ...common, item: { type: "contextCompaction", id } });
  const legacy = () => event("thread/compacted", common);
  const usage = totalTokens => event("thread/tokenUsage/updated", { ...common, tokenUsage: { last: { totalTokens }, modelContextWindow: 100 } });
  event("thread/compacted", { ...common, turnId: "stale" });
  usage(83);
  if (scenario === "compact-legacy") return legacy();
  if (scenario === "compact-usage-only") return;
  if (scenario === "compact-reverse") legacy(); else item("one");
  if (scenario === "compact-single") return;
  usage(24);
  if (scenario === "compact-reverse") item("one"); else legacy();
  if (scenario === "auto-compact") { item("two"); usage(12); item("three"); }
}
async function work(threadId, turnId, text) {
  const common = { threadId, turnId }, itemId = "item", ids = { ...common, itemId };
  const item = (type, fields = {}) => event("item/started", { ...common, item: { id: itemId, type, ...fields } });
  const command = command => request("item/commandExecution/requestApproval", { ...ids, command, kind: "command" });
  const change = (path, move_path = null) => ({ path, kind: { type: "update", move_path }, diff: "private patch" });
  const askPatch = () => request("item/fileChange/requestApproval", ids);
  const mcp = (name, tool, tool_params = { private: "not-for-progress" }) => request("mcpServer/elicitation/request", { ...common, mode: "form", serverName: name,
    _meta: { codex_approval_kind: "mcp_tool_call", tool_name: tool, tool_params } });
  if (review) {
    if (scenario === "review-hang") return;
    if (scenario === "review-tool") item("commandExecution");
    if (scenario === "review-approval") await command("ls");
    if (scenario === "review-form") await mcp("wanda-brain", "memory_read");
    if (scenario === "review-other") await request("other/request", common);
    if (scenario === "review-after-submit") { console.error("sqlite_state_initialization"); process.exit(1); }
    if (scenario === "review-error") return finish(threadId, turnId, "failed");
    const answer = scenario === "review-large" ? "x".repeat(70_000) : '{"proposals":[]}';
    event("item/agentMessage/delta", { ...ids, delta: answer });
    event("item/completed", { ...common, item: { type: "agentMessage", id: itemId, text: answer } });
    finish(threadId, turnId); return;
  }
  if (text === "auto-compact" || text === "compact-legacy") {
    compaction(threadId, turnId, text);
    return finish(threadId, turnId);
  }
  if (text === "hang") return;
  if (text === "silent-abort") return finish(threadId, turnId, "interrupted");
  if (text.startsWith("error:")) return event("turn/completed", { threadId,
    turn: { id: turnId, status: "failed", error: { message: text.slice(6) } } });
  if (text === "crash") { console.error("DO_NOT_FORWARD"); process.exit(2); }
  if (text === "malformed") { process.stdout.write("{bad}\n"); return; }
  if (text === "partial") { process.stdout.write('{"id":'); process.exit(1); }
  if (text === "wait-permission") { await command("cat .env"); return; }
  if (text.endsWith("deny")) {
    for (let i = 0; i < 3; i++) { await command("pwd"); await command("cat .env"); }
    return;
  }
  if (text === "control") {
    item("commandExecution", { command: "cat .env PRIVATE_COMMAND" });
    event("item/completed", { ...common, item: { id: itemId, type: "commandExecution", status: "completed", aggregatedOutput: "PRIVATE_RESULT" } });
    await steered.promise;
  }
  if (text.endsWith("plan-read-check")) {
    const read = { type: "read", command: "cat readme.txt", name: "readme.txt", path: resolve(process.cwd(), "readme.txt") };
    const shell = (script, action) => request("item/commandExecution/requestApproval", {
      ...ids, kind: "command", cwd: process.cwd(), command: `/bin/zsh -lc '${script}'`, commandActions: [action],
    });
    await shell(read.command, read);
    await shell("printf blocked > write-check.txt", { type: "unknown", command: "printf blocked > write-check.txt" });
  }
  if (text === "cron-gates") {
    const target = { id: "daily", expectedVersion: "missing" };
    await mcp("wanda-brain", "cron_list", {});
    await mcp("wanda-brain", "cron_upsert", { ...target, enabled: true });
    await mcp("wanda-brain", "cron_delete", target);
    await mcp("wanda-brain", "cron_delete", { ...target, unexpected: "private" });
  }
  if (text === "approval") {
    await command("echo ok"); await command("rm -rf scratch"); await command("cat .env"); await command("echo bad > BOT.md");
    await mcp("wanda-brain", "memory_read"); await mcp("wanda-brain", "memory_write"); await mcp("external", "write");
    await request("mcpServer/elicitation/request", { ...common, mode: "form", serverName: "external", message: "Choose?", requestedSchema: { type: "object" } });
    await request("unsupported", common);
    await mcp("Wanda-Brain", "memory_read");
    await mcp("WANDA-BRAIN", "memory_write");
  }
  if (text.startsWith("patch")) {
    const changes = [change("ordinary.txt")];
    if (text === "patch-mixed") changes.push(change("MEMORY.md"));
    if (text === "patch-move") changes.push(change("old", ".env"));
    if (text === "patch-source") changes.push(change("BOT.md", "new"));
    if (text === "patch-bad") changes.push({ path: "safe", kind: { type: "unknown" }, diff: "" });
    if (text === "patch-wrong-turn" || text === "patch-wrong-thread") event("item/started", {
      threadId: text === "patch-wrong-thread" ? "foreign" : threadId, turnId: text === "patch-wrong-turn" ? "old" : turnId,
      item: { type: "fileChange", id: itemId, changes } });
    else if (text !== "patch-missing") item("fileChange", { changes });
    if (text === "patch-duplicate") item("fileChange", { changes });
    if (text === "patch-ended") event("item/completed", { ...common, item: { type: "fileChange", id: itemId } });
    await askPatch();
  }
  event("new/protocol/notification", common);
  event("item/agentMessage/delta", { ...ids, delta: "你好" });
  event("item/completed", { ...common, item: { id: itemId, type: "agentMessage", text: "你好" } });
  event("thread/tokenUsage/updated", { ...common, tokenUsage: { total: { totalTokens: 999 }, last: { totalTokens: 81 }, modelContextWindow: 100 } });
  finish(threadId, turnId);
}
createInterface({ input: process.stdin }).on("line", async line => {
  const f = JSON.parse(line); record(f);
  const { id, method, params: p } = f;
  const reply = result => send({ jsonrpc: "2.0", id, result });
  if (!method) { pending.get(id)?.(f); pending.delete(id); return; }
  if (method === "initialized") return;
  if (method === "initialize") {
    if (scenario === "always-busy" || first && scenario.endsWith("retry")) { console.error("sqlite_state_initialization"); process.exit(1); }
    if (scenario === "stalled") return;
    return reply({ userAgent: "wanda/0.177.3" });
  }
  if (method === "model/list") return reply({ data: [models[p.cursor ? 1 : 0]], nextCursor: p.cursor ? null : "next" });
  if (method === "skills/extraRoots/set") return reply({});
  if (method === "hooks/list") return reply({ data: [{ hooks: scenario === "review-hooks" ? [{}] : [], errors: [] }] });
  if (method === "skills/list") return reply({ data: [{ skills: scenario === "review-skills" ? [{}] : [], errors: [] }] });
  if (method === "mcpServerStatus/list") return reply({ data: scenario === "review-mcp" ? [{}] : [], nextCursor: null });
  if (method === "thread/list") return reply({ data: [{ id: "stored", cwd: process.cwd(), name: "Stored", updatedAt: 100 }] });
  if (method === "thread/start" || method === "thread/resume") {
    if (scenario === "slow-open") {
      while (!existsSync(trace + ".release") && !process.stdin.readableEnded) await pause(5);
    }
    return reply({ thread: { id: p.threadId ?? "thread-" + ++sessions, ephemeral: !!p.ephemeral, environments: p.environments },
      approvalPolicy: scenario === "unsafe" ? "never" : p.approvalPolicy, approvalsReviewer: p.approvalsReviewer,
      sandbox: { type: p.sandbox === "read-only" ? "readOnly" : "dangerFullAccess", networkAccess: false }, model: p.model || "small", reasoningEffort: "low" });
  }
  if (method === "turn/start" || method === "thread/compact/start") {
    const turn = { id: `turn-${++turns}`, status: "inProgress" };
    if (scenario === "slow-turn") await pause(50);
    reply(method === "turn/start" ? { turn } : {}); event("turn/started", { threadId: p.threadId, turn });
    if (method === "turn/start") await work(p.threadId, turn.id, p.input.find(b => b.type === "text")?.text ?? "");
    else if (scenario !== "compact-hold") {
      if (scenario.startsWith("compact-")) compaction(p.threadId, turn.id, scenario);
      finish(p.threadId, turn.id, scenario === "compact-cancel" ? "interrupted" : "completed");
    }
    return;
  }
  if (method === "turn/steer") { reply({ turnId: p.expectedTurnId }); steered.resolve(); return; }
  if (method === "turn/interrupt") { reply({}); finish(p.threadId, p.turnId, "interrupted"); return; }
  if (method === "account/rateLimits/read") return reply({ rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1700000000 },
    secondary: { usedPercent: 5, windowDurationMins: 10080 }, credits: { hasCredits: true, unlimited: false, balance: "45.5" } }, accountId: "private" });
  if (method === "thread/unsubscribe") return reply({ status: "unsubscribed" });
  send({ id, error: { code: -1, message: "unexpected call" } });
});
