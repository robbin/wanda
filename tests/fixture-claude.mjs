import { appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const [trace, scenario, ...args] = process.argv.slice(2);
const arg = key => args[args.indexOf(key) + 1];
const review = args.includes("--safe-mode"), mode = arg("--permission-mode"), cwd = process.cwd();
const id = review ? "review" : arg(args.includes("--resume") ? "--resume" : "--session-id");
const line = f => JSON.stringify(f) + "\n";
const send = f => process.stdout.write(line(f));
const event = f => send({ session_id: id, ...f });
const result = (extra = {}) => event({ type: "result", subtype: "success", is_error: false, result: "duplicate", ...extra });
const assistant = (content, id = "message") => event({ type: "assistant", message: { id, content } });
const tool = { type: "tool_use", name: "Bash", id: "call", input: { command: "echo private-argument" } };
const stream = (type, rest) => event({ type: "stream_event", event: { type, ...rest } });
const boundary = () => event({ type: "system", subtype: "compact_boundary", compact_metadata: { pre_tokens: 90, post_tokens: 40 } });
const text = value => ({ type: "text", text: value });
const message = (value = "done") => { assistant([text(value)], "final"); result({ result: value }); };
const stats = { subscription_type: "max", rate_limits_available: true,
  rate_limits: { five_hour: { utilization: 25, resets_at: "2026-04-01T00:00:00Z" }, seven_day: { utilization: 46.5 } },
  session: { total_cost_usd: 0.12, model_usage: { a: { inputTokens: 3, outputTokens: 2, cacheReadInputTokens: 4, cacheCreationInputTokens: 1 } } } };
let seq = 0, pending = 0, current;
function ask(tool_name, input, extra = {}) {
  const request_id = `request-${++seq}`; pending++;
  send({ type: "control_request", request_id, request: { subtype: "can_use_tool", tool_use_id: `call-${seq}`, tool_name, input,
    permission_suggestions: [{ type: "setMode", mode: "bypassPermissions" }], ...extra } });
  return request_id;
}
const question = (question, multiSelect = false) => ({ question, multiSelect, header: "Title", options: [{ label: "A" }, { label: "B" }] });
function runReview() {
  const answer = '{"proposals":[]}';
  if (scenario === "wait") { setInterval(() => {}, 1000); return; }
  event({ type: "system", subtype: "ui_invalidate" });
  if (scenario !== "missing") event({ type: "system", subtype: "init", tools: scenario === "tools" ? ["Read"] : [],
    mcp_servers: scenario === "mcp" ? [{ name: "server" }] : [] });
  if (scenario === "auth") event({ type: "auth_status", isAuthenticating: false, output: ["not answer text"] });
  if (scenario === "auth-tool") event({ type: "auth_status", event: tool });
  if (scenario === "tool") assistant([tool]);
  if (scenario === "nested") event({ type: "system", subtype: "status", event: { type: "tool_result" } });
  if (scenario === "control") ask("Read", { file_path: "file" });
  if (scenario === "result-tool") event({ type: "user", message: { content: [{ type: "tool_result" }] } });
  if (scenario === "large") assistant([text("x".repeat(70000))]);
  if (scenario === "scan") for (let i = 0; i < 50; i++) event({ type: "thinking_tokens", text: "x".repeat(100000) });
  if (scenario === "exit") process.exitCode = 1;
  event({ type: "system", subtype: "thinking_tokens" });
  assistant([{ type: "thinking", thinking: "not answer text" }]);
  message(answer);
  if (scenario === "hook") event({ type: "system", subtype: "hook_started" });
  if (scenario === "truncated") process.stdout.write('{"type":');
}
for await (const raw of createInterface({ input: process.stdin })) {
  const f = JSON.parse(raw);
  if (review) { runReview(); continue; }
  appendFileSync(trace, line(f));
  if (f.type === "control_request") {
    const subtype = f.request.subtype;
    const reply = response => process.stdout.write(line({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response } })
      .repeat(scenario === "duplicate" ? 2 : 1));
    if (subtype === "initialize") {
      if (scenario === "stall") continue;
      if (scenario === "truncated") { process.stdout.write('{"type":', () => process.exit(1)); break; }
      reply({ current_permission_mode: scenario === "unsafe" ? "auto" : mode, capabilities: [], commands: [{ name: "compact" }],
        models: [{ value: "default", resolvedModel: "custom", displayName: "Default", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
          { value: "custom2", displayName: "Custom", supportsEffort: true, supportedEffortLevels: ["custom-effort"] }] });
    } else if (subtype === "interrupt") {
      reply({}); result({ is_error: true, terminal_reason: "aborted_streaming" }); process.exitCode = 1; break;
    } else if (subtype === "get_context_usage") reply({ totalTokens: 120, maxTokens: 1000, percentage: 12 });
    else if (subtype === "get_usage") reply(stats);
    else reply({});
  } else if (f.type === "control_response") {
    if (!--pending && current !== "denies") message();
  } else if (f.type === "user") {
    const content = f.message.content;
    current = typeof content === "string" ? content.split("\n").at(-1) : "image";
    if (!args.includes("--no-session-persistence")) {
      const dir = resolve(process.env.HOME, ".claude/projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
      mkdirSync(dir, { recursive: true });
      appendFileSync(resolve(dir, id + ".jsonl"), line({ type: "user", sessionId: id, cwd, message: f.message }));
    }
    const tools = arg("--tools").split(",");
    if (args.includes("--mcp-config")) tools.push("mcp__wanda-brain__memory_read");
    event({ type: "system", subtype: "init", cwd, permissionMode: mode, tools,
      mcp_servers: args.includes("--mcp-config") ? [{ name: scenario === "wrong" ? "wanda_brain" : "wanda-brain", status: "connected" }] : [] });
    if (scenario === "runtime") {
      if (current.startsWith("foreign:")) { message("[[skill-proposal: " + current.slice(8) + "]]"); continue; }
      if (current === "inside" || current === "outside") {
        if (process.env.TELEGRAM_BOT_TOKEN || process.env.DEFAULT_CWD || process.env.WANDA_PROFILE ||
            process.env.WANDA_ENV_FILE || !process.env.WANDA_RUNTIME_ROUTE) throw new Error("unexpected child environment");
        const { spawnSync } = await import("node:child_process");
        const { fileURLToPath } = await import("node:url");
        const proposal = { name: current, action: "create", rationale: "verify routing",
          content: "---\nname: " + current + "\ndescription: Runtime test\n---\nCheck the route.\n" };
        const cli = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"),
          fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "skills", "propose", "--stdin", "--json"], {
          cwd: current === "outside" ? resolve(process.env.HOME, "external") : cwd,
          input: JSON.stringify(proposal), encoding: "utf8", timeout: 15000,
        });
        if (cli.status !== 0) throw new Error("nested cli failed");
        message("[[skill-proposal: " + JSON.parse(cli.stdout).proposal.proposalId + "]]"); continue;
      }
    }
    if (current === "hold") continue;
    if (current === "silent-abort") { result({ is_error: true, terminal_reason: "aborted_streaming" }); continue; }
    if (current.startsWith("error:")) { result({ is_error: true, result: current.slice(6) }); continue; }
    if (current === "error") { result({ is_error: true, result: "429 rate limit" }); continue; }
    if (current.startsWith("/compact")) { boundary(); ask("Read", { file_path: "README" }); continue; }
    if (current === "stream") {
      boundary(); stream("message_start", { message: { id: "message" } });
      for (const [index, value] of ["你", "好"].entries()) {
        stream("content_block_start", { index, content_block: text("") });
        stream("content_block_delta", { index, delta: { type: "text_delta", text: value } }); assistant([text(value)]);
      }
      for (const id of ["one", "two"]) {
        assistant([{ ...tool, id }], id);
        event({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "private-output" }] } });
      }
      message(); continue;
    }
    if (current === "withdraw") {
      const request_id = ask("Bash", { command: "sudo echo test" }); pending--;
      send({ type: "control_cancel_request", request_id }); ask("Bash", { command: "sudo echo test" }); continue;
    }
    if (current === "denies") { for (let i = 0; i < 3; i++) ask("Bash", { command: "sudo echo test" }); continue; }
    if (["ask", "duplicate-question", "single"].includes(current)) {
      const questions = [question(" Exact? ")];
      if (current !== "single") questions.push(question(current === "ask" ? "Second?" : " Exact? ", true));
      ask("AskUserQuestion", { questions }); continue;
    }
    if (current === "web") {
      ask("WebSearch", { query: "docs token=private-query" });
      ask("WebFetch", { url: "https://example.org/private-path?token=private-url", prompt: "private-prompt" });
      continue;
    }
    if (current === "permissions") {
      ask("Bash", { command: "pwd" }); ask("Bash", { command: "rm -rf folder" }); ask("Bash", {}); ask("Unknown", {});
      ask("Read", { file_path: "file.txt" }); ask("Read", { file_path: ".env" });
      ask("mcp__wanda-brain__memory_read", {}, { mcp_server: { name: "wanda-brain", source: "dynamic" } });
      ask("Write", { file_path: "notes.txt", content: "body" }); continue;
    }
    message();
  }
}
