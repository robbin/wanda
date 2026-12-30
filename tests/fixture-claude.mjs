import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const [trace, scenario, ...args] = process.argv.slice(2);
const arg = key => args[args.indexOf(key) + 1];
const mode = arg("--permission-mode"), cwd = process.cwd();
const id = arg(args.includes("--resume") ? "--resume" : "--session-id");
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
let seq = 0, pending = 0, current, denials = 0;
function ask(tool_name, input, extra = {}) {
  const request_id = `request-${++seq}`; pending++;
  send({ type: "control_request", request_id, request: { subtype: "can_use_tool", tool_use_id: `call-${seq}`, tool_name, input,
    permission_suggestions: [{ type: "setMode", mode: "bypassPermissions" }], ...extra } });
  return request_id;
}
const question = (question, multiSelect = false) => ({ question, multiSelect, header: "Title", options: [{ label: "A" }, { label: "B" }] });
for await (const raw of createInterface({ input: process.stdin })) {
  const f = JSON.parse(raw);
  appendFileSync(trace, line(f));
  if (f.type === "control_request") {
    const subtype = f.request.subtype;
    const reply = response => process.stdout.write(line({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response } })
      .repeat(scenario === "duplicate" ? 2 : 1));
    if (scenario === "auth-config" && (subtype === "set_model" || subtype === "apply_flag_settings")) {
      send({ type: "control_response", response: { subtype: "error", request_id: f.request_id,
        error: "authentication required: private fixture diagnostic" } });
      continue;
    }
    if (subtype === "initialize") {
      if (scenario === "stall") continue;
      if (scenario === "truncated") { process.stdout.write('{"type":', () => process.exit(1)); break; }
      reply({ current_permission_mode: scenario === "unsafe" ? "auto" : mode, capabilities: [], commands: [{ name: "compact" }],
        models: [{ value: "default", resolvedModel: "custom", displayName: "Default", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
          { value: "custom2", displayName: "Custom", supportsEffort: true, supportedEffortLevels: scenario === "shared-effort" ? ["custom-effort", "high"] : ["custom-effort"] }] });
    } else if (subtype === "interrupt") {
      reply({}); result({ is_error: true, terminal_reason: "aborted_streaming" }); process.exitCode = 1; break;
    } else if (subtype === "get_context_usage") reply({ totalTokens: 120, maxTokens: 1000, percentage: 12 });
    else if (subtype === "get_usage") reply(stats);
    else reply({});
  } else if (f.type === "control_response") {
    if (!--pending && current === "denies") {
      const denied = f.response.response.behavior === "deny";
      if (denied) denials++;
      if (denials < 3) ask("Bash", { command: denied ? "pwd" : "sudo echo test" });
    } else if (!pending) message();
  } else if (f.type === "user") {
    const content = f.message.content;
    current = typeof content === "string" ? content.split("\n").at(-1) : "image";
    if (!args.includes("--no-session-persistence")) {
      const dir = resolve(process.env.HOME, ".claude/projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
      mkdirSync(dir, { recursive: true });
      appendFileSync(resolve(dir, id + ".jsonl"), line({ type: "user", sessionId: id, cwd, message: f.message }));
    }
    const tools = arg("--tools").split(",").filter(Boolean);
    if (scenario === "review-tools") tools.push("Read");
    const mounted = args.includes("--mcp-config") ? JSON.parse(readFileSync(arg("--mcp-config"), "utf8")).mcpServers : {};
    const servers = Object.keys(mounted);
    const denied = args.includes("--disallowedTools") ? arg("--disallowedTools").split(",") : [];
    const mcp_servers = servers.map(name => ({ name: scenario === "wrong" ? "wanda_brain" : name, status: "connected" }));
    for (const server of servers) {
      const names = server === "wanda-fs" ? ["fs_read", "fs_list", "fs_search", "fs_write", "fs_edit"] : ["memory_read"];
      if (server === "wanda-fs" && JSON.parse(mounted[server].env.WANDA_FS_POLICY).trash && scenario !== "missing-trash")
        names.push("fs_trash");
      const cron = mounted[server].env?.WANDA_CRON_TOOLS;
      if (cron) names.push("cron_list");
      if (cron === "full") names.push("cron_upsert", "cron_delete");
      for (const name of names) {
        const id = "mcp__" + server + "__" + name;
        if (!denied.includes(id) && !(scenario === "missing-tool" && name === "fs_search")) tools.push(id);
      }
    }
    if (scenario === "extra-tool" || scenario === "compact-drift" && current.startsWith("/compact")) tools.push("Bash");
    if (scenario === "extra-server") mcp_servers.push({ name: "external", status: "connected" });
    if (scenario === "duplicate-server") mcp_servers[1] = mcp_servers[0];
    if (scenario === "missing-server") mcp_servers.pop();
    if (scenario === "failed-server") mcp_servers.at(-1).status = "failed";
    if (scenario === "phantom-tool") tools.push("mcp__wanda-fs__fs_read");
    if (scenario === "extra-trash") tools.push("mcp__wanda-fs__fs_trash");
    event({ type: "system", subtype: "init", cwd, permissionMode: mode, tools, mcp_servers });
    if (scenario === "review") { message(JSON.stringify({ args, cwd, mode })); continue; }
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
    if (current.startsWith("/compact")) {
      if (scenario === "compact-skipped") { result(); continue; }
      boundary();
      if (scenario === "compact-cancelled") result({ terminal_reason: "aborted_streaming" });
      else if (scenario === "compact-failed") result({ is_error: true, result: "failed" });
      else ask("Read", { file_path: "README" });
      continue;
    }
    if (current === "auto-boundary") {
      event({ type: "system", subtype: "compact_boundary", parent_tool_use_id: "subagent" });
      event({ type: "system", subtype: "compact_boundary", compact_metadata: { future: true } });
      message(); continue;
    }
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
    if (current === "denies") { denials = 0; ask("Bash", { command: "sudo echo test" }); continue; }
    if (["ask", "duplicate-question", "single"].includes(current)) {
      const questions = [question(" Exact? ")];
      if (current !== "single") questions.push(question(current === "ask" ? "Second?" : " Exact? ", true));
      ask("AskUserQuestion", { questions, future: true }); continue;
    }
    if (current === "web") {
      ask("WebSearch", { query: "docs token=private-query" });
      ask("WebFetch", { url: "https://example.org/private-path?token=private-url", prompt: "private-prompt" });
      continue;
    }
    if (current === "trash-gates") {
      const fs = { mcp_server: { name: "wanda-fs", source: "dynamic" } };
      const input = { path: "notes/a.md", expectedVersion: "a".repeat(64) };
      ask("mcp__wanda-fs__fs_trash", input, fs);
      ask("mcp__wanda-fs__fs_trash", input, fs);
      ask("mcp__wanda-fs__fs_trash", { ...input, expectedVersion: "invalid" }, fs);
      ask("mcp__wanda-fs__fs_trash", input);
      continue;
    }
    if (current === "guardrails") {
      const fs = { mcp_server: { name: "wanda-fs", source: "dynamic" } };
      const brain = { mcp_server: { name: "wanda-brain", source: "dynamic" } };
      ask("Bash", { command: "pwd" }); ask("Read", { file_path: "notes" }); ask("Write", { file_path: "notes", content: "" });
      ask("WebFetch", { url: "https://example.org", prompt: "query" });
      ask("mcp__wanda-brain__memory_read", {}, brain);
      ask("mcp__wanda-fs__fs_read", { path: "notes" }, fs);
      ask("mcp__wanda-fs__fs_write", { path: "notes", content: "ok" }, fs);
      ask("mcp__wanda-fs__fs_read", { path: "notes" }, brain);
      ask("mcp__wanda-fs__fs_read", { path: "notes" }, { mcp_server: { name: "wanda-fs", source: "project" } });
      ask("mcp__wanda-fs__fs_read", { path: "notes" });
      ask("mcp__wanda-fs__fs_read", { path: "notes", command: "pwd" }, fs);
      ask("mcp__wanda-brain__memory_read", {}, fs);
      ask("WebSearch", { query: "test" }, fs);
      ask("mcp__external__fs_read", { path: "notes" }, { mcp_server: { name: "external", source: "dynamic" } });
      continue;
    }
    if (current === "cron-gates") {
      const brain = { mcp_server: { name: "wanda-brain", source: "dynamic" } };
      const target = { id: "daily", expectedVersion: "missing" };
      ask("mcp__wanda-brain__cron_list", {}, brain);
      ask("mcp__wanda-brain__cron_upsert", { ...target, enabled: true }, brain);
      ask("mcp__wanda-brain__cron_delete", target, brain);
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
