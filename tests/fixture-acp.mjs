// Offline ACP fixture. Never invokes agy, Telegram, or a model.
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
const mode = process.argv[2] ?? "normal";
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const response = (id, result) => send({ id, result });
const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
if (mode.startsWith("usage-")) {
  if (process.env.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_ALLOWED_USER_IDS) {
    process.stdout.write(JSON.stringify({ status: "ERROR", error: "bridge environment leaked" })); process.exitCode = 1;
  } else if (mode === "usage-timeout") {
    process.on("SIGTERM", () => {}); process.stdout.write("ready\n"); setInterval(() => {}, 1000);
  } else if (mode === "usage-large" || mode === "usage-large-stderr") {
    (mode === "usage-large" ? process.stdout : process.stderr).write("x".repeat(1024 * 1024 + 1));
  } else if (mode === "usage-auth" || mode === "usage-region") {
    process.stdout.write(JSON.stringify({ status: "ERROR", error: mode === "usage-auth"
      ? "Unauthenticated https://accounts.google.com/o/oauth2/auth?secret=DO_NOT_ECHO" : "Account is not eligible in this region DO_NOT_ECHO" }));
    process.exitCode = 1;
  } else if (mode === "usage-malformed") {
    process.stdout.write("RAW_OUTPUT_DO_NOT_ECHO");
  } else {
    process.stdout.write(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [
      { id: "gemini", name: "Gemini", buckets: [
        { id: "short", window: "5h", remaining_fraction: 0.75, reset_time: "2026-12-03T12:00:00Z", disabled: false },
        { id: "long", window: "weekly", remaining_fraction: 0.4, reset_time: "2026-12-07T00:00:00Z" },
      ] },
      { id: "claude", name: "Claude", buckets: [
        { name: "five hours", window: "5h", remaining_fraction: 0.1, reset_time: null },
        { window: "weekly", disabled: true },
      ] },
    ] } } }));
  }
} else if (mode === "blocked-pipe") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000); // Deliberately never consume stdin.
} else if (mode === "group-term" || mode === "group-ignore" || mode === "group-tree") {
  if (mode === "group-ignore") process.on("SIGTERM", () => {});
  if (mode === "group-tree") {
    const child = spawn(process.execPath, [import.meta.filename, "group-ignore"], { stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.once("data", () => process.stdout.write(JSON.stringify({ ready: true, worker: child.pid }) + "\n"));
  } else process.stdout.write("ready\n");
  setInterval(() => {}, 1000);
} else if (mode === "utf8-eof") {
  const data = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "中文🙂尾帧" }));
  for (const byte of data) { process.stdout.write(Buffer.from([byte])); await sleep(1); }
} else if (mode === "login" || mode === "stderr-login") {
  const stream = mode === "login" ? process.stdout : process.stderr;
  stream.write("Open https://accounts.google.com/o/oauth2/auth?secret=never-leak\n");
  setInterval(() => {}, 1000);
} else if (mode === "oversize") {
  process.stdout.write("x".repeat(16 * 1024 * 1024 + 1) + "\n");
} else if (mode === "raw-input") {
  send({ id: "permission-1", method: "session/request_permission", params: { sessionId: "s1", toolCall: { title: "tool" }, options: [] } });
} else {
  if (mode === "blocked-input") setInterval(() => {}, 1000);
  let count = 0;
  const sessions = new Map();
  const turns = new Map();
  const permissions = new Map();
  const questions = new Map();
  const schemaFor = kind => {
    const choice = kind === "single-oneof" ? { type: "string", oneOf: [{ const: "a", title: "Alpha" }, { const: "b", title: "Beta" }] }
      : { type: "string", enum: ["a", "b"] };
    if (kind === "other") return { type: "object", properties: { choice, choice_other: { type: "string" } } };
    if (kind === "text") return { type: "object", properties: { answer: { type: "string", minLength: 1, maxLength: 200 } }, required: ["answer"] };
    if (kind === "numeric") return { type: "object", properties: { count: { type: "number" } } };
    if (kind.startsWith("multi")) return { type: "object", properties: { choices: { type: "array", minItems: 1, maxItems: 2,
      items: kind === "multi-oneof" ? { oneOf: [{ const: "a", title: "Alpha" }, { const: "b", title: "Beta" }, { const: "c", title: "Gamma" }] }
        : { type: "string", enum: ["a", "b", "c"] } } } };
    return { type: "object", properties: { choice }, required: ["choice"] };
  };
  const trace = [];
  const config = state => [
    { id: "model", category: "model", name: "Model", type: "select", currentValue: state.model,
      options: [{ value: "neon", name: "Neon" }, { value: "carbon", name: "Carbon" }, { value: "orchestrator", name: "Orchestrator" }] },
    ...(state.model === "orchestrator" ? [] : [{ id: "thought_level", category: "thought_level", name: "Thought", type: "select", currentValue: state.effort,
      options: (state.model === "carbon" ? ["low", "medium", "high"] : ["low", "medium", "high", "xhigh"]).map(value => ({ value, name: value })) }]),
    { id: "mode", category: "mode", name: "Mode", type: "select", currentValue: state.mode,
      options: ["default", "accept-edits", "auto", "plan"].map(value => ({ value, name: value })) },
  ];
  const fresh = cwd => ({ cwd, model: "neon", effort: "high", mode: "default" });
  const stop = sessionId => {
    const turn = turns.get(sessionId);
    if (!turn || turn.ignoreCancel) return;
    for (const timer of turn.timers) clearTimeout(timer);
    for (const id of turn.ids) {
      if (mode === "cancel-error") send({ id, error: { code: -32603, message: "503 DO_NOT_ECHO" } });
      else response(id, { stopReason: mode === "cancel-completed" ? "end_turn" : "cancelled" });
    }
    turns.delete(sessionId);
    for (const [id, permission] of permissions) if (permission.sessionId === sessionId) permissions.delete(id);
  };
  const schedule = (turn, ms, fn) => { const timer = setTimeout(fn, Math.max(0, ms)); turn.timers.push(timer); };
  createInterface({ input: process.stdin }).on("line", line => {
    const frame = JSON.parse(line), { id, method, params = {} } = frame;
    if (!method) {
      const question = questions.get(id);
      if (question) {
        questions.delete(id); trace.push({ method: "elicitation-response", result: frame.result });
        if (question.finish && mode !== "human-response-hold") {
          const turn = turns.get(question.sessionId);
          if (turn) {
            update(question.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "question answered" } });
            for (const promptId of turn.ids) response(promptId, { stopReason: "end_turn" });
            turns.delete(question.sessionId);
          }
        }
        return;
      }
      const permission = permissions.get(id);
      if (permission) {
        permissions.delete(id); trace.push({ method: "permission-response", result: frame.result });
        if (permission.finish === false) return;
        if (frame.result?.outcome?.outcome === "cancelled") stop(permission.sessionId);
        else if (mode !== "human-response-hold") {
          update(permission.sessionId, {
            sessionUpdate: "tool_call_update", toolCallId: "tool-" + id, title: null, status: "completed",
            content: [{ type: "diff", path: "/tmp/hello.txt", oldText: "", newText: "hi" }],
          });
          update(permission.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "approved" } });
          const turn = turns.get(permission.sessionId);
          if (turn) { for (const promptId of turn.ids) response(promptId, { stopReason: "end_turn" }); turns.delete(permission.sessionId); }
        }
      }
      return;
    }
    trace.push({ method, params });
    if (method === "initialize") {
      if (mode === "hang-initialize") return;
      response(id, { protocolVersion: 1, agentInfo: { name: "fixture", version: "1.5.22" }, agentCapabilities: { sessionCapabilities: { resume: {}, list: {} } } });
    } else if (method === "session/new" || method === "session/resume" || method === "session/load") {
      const sessionId = method === "session/new" ? "session-" + (++count) : params.sessionId;
      const state = fresh(params.cwd); sessions.set(sessionId, state);
      if (mode === "phase2") update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }, { name: "native-test" }] });
      if (mode === "native-commands" || mode === "native-collab") update(sessionId, {
        sessionUpdate: "available_commands_update", availableCommands: [
          { name: "swarm", description: "Coordinate\nworkers\t https://private.invalid/login?token=HIDDEN token=PRIVATE" },
          { name: "teamwork", description: "Work together" }, { name: "boost", description: "Boost a task" },
          { name: "plan", description: "Plan work" }, { name: "goal", description: "Set a goal" },
          { name: "grill-me", description: "Ask questions" }, { name: "Mixed-Case", description: "Canonical spelling" },
        ],
      });
      if (mode === "native-empty") update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [] });
      if (mode === "async-history") {
        update(sessionId, { sessionUpdate: "agent_message_chunk", messageId: "history", content: { type: "text", text: "HISTORY_MUST_NOT_SEND" } });
        update(sessionId, { sessionUpdate: "tool_call", toolCallId: "history-tool", status: "in_progress" });
        update(sessionId, { sessionUpdate: "usage_update", used: 20, size: 100 });
      }
      // Real resume may omit sessionId.
      response(id, { ...(method === "session/new" ? { sessionId } : {}), configOptions: config(state) });
    } else if (method === "session/close") { stop(params.sessionId); response(id, {}); }
    else if (method === "session/set_config_option") {
      const state = sessions.get(params.sessionId);
      const option = config(state).find(o => o.id === params.configId);
      if (!option?.options.some(o => o.value === params.value)) {
        send({ id, error: { code: -32602, message: "unsafe remote body secret=do-not-leak" } }); return;
      }
      if (params.configId === "model") { state.model = params.value; state.effort = "high"; }
      if (params.configId === "thought_level") state.effort = params.value;
      if (params.configId === "mode") state.mode = params.value;
      if (mode === "async-history") update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PREFERENCE_REPLAY_MUST_NOT_SEND" } });
      update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: config(state) });
      response(id, { configOptions: config(state) });
    } else if (method === "session/list") {
      const cwd = process.cwd();
      const list = Array.from({ length: 12 }, (_, i) => ({ sessionId: "history-" + i, title: "History " + i,
        cwd: i % 3 ? cwd : cwd + "/other", updatedAt: new Date(1700000000000 + i * 1000).toISOString() }));
      list.unshift({ ...list[11], updatedAt: "2000-01-01T00:00:00.000Z" });
      response(id, { sessions: list });
    } else if (method === "session/cancel") {
      if (mode === "cancel-permission") send({ id: "late-permission", method: "session/request_permission", params: {
        sessionId: params.sessionId, toolCall: { title: "late tool" }, options: [{ optionId: "allow", name: "Allow" }],
      } });
      stop(params.sessionId);
    }
    else if (method === "test/update") { update(params.sessionId, params.update); response(id, {}); }
    else if (method === "test/elicitation") {
      const requestId = params.rpcId;
      questions.set(requestId, { sessionId: params.sessionId, finish: false });
      send({ id: requestId, method: "elicitation/create", params: { sessionId: params.sessionId, mode: params.mode ?? "form",
        message: params.message ?? "Fixture question", requestedSchema: params.schema ?? schemaFor(params.kind ?? "single") } });
      response(id, {});
    }
    else if (method === "test/permission") {
      const requestId = params.rpcId;
      permissions.set(requestId, { sessionId: params.sessionId, finish: false });
      send({ id: requestId, method: "session/request_permission", params: {
        sessionId: params.sessionId, toolCall: params.toolCall, options: params.options,
      } });
      response(id, {});
    }
    else if (method === "test/finish") {
      const turn = turns.get(params.sessionId);
      if (turn) { for (const promptId of turn.ids) response(promptId, { stopReason: "end_turn" }); turns.delete(params.sessionId); }
      response(id, {});
      if (mode === "native-collab") setTimeout(() => {
        update(params.sessionId, { sessionUpdate: "tool_call", toolCallId: "background-agent", name: "invoke_subagent", status: "in_progress" });
        update(params.sessionId, { sessionUpdate: "agent_message_chunk", messageId: "background-result", content: { type: "text", text: "Background subagent result" } });
        update(params.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "background-agent", status: "completed" });
        update(params.sessionId, { sessionUpdate: "usage_update" });
      }, 20);
    }
    else if (method === "test/error") send({ id, error: { code: -32603, message: params.message ?? "", data: params.data } });
    else if (method === "test/trace") response(id, trace);
    else if (method === "test/echo") response(id, { size: params.text?.length ?? 0 });
    else if (method === "test/env") response(id, { hasToken: !!process.env.TELEGRAM_BOT_TOKEN, hasIds: !!process.env.TELEGRAM_ALLOWED_USER_IDS });
    else if (method === "session/prompt") {
      const text = params.prompt.filter(block => block.type === "text").map(block => block.text).join("\n");
      if (text === "silent-abort") return response(id, { stopReason: "cancelled" });
      if (text.startsWith("error:tool:")) update(params.sessionId, {
        sessionUpdate: "tool_call", toolCallId: "tool", name: text.split(":")[2], status: "completed",
      });
      if (text === "crash") { process.exit(9); }
      if (text.startsWith("error:")) {
        update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial safe output" } });
        send({ id, error: { code: -32603, message: "unsafe remote body DO_NOT_ECHO https://upstream.invalid/private?token=SECRET",
          data: { detail: text.slice(6), credential: "DO_NOT_ECHO" } } }); return;
      }
      let turn = turns.get(params.sessionId);
      if (!turn) { turn = { ids: new Set(), timers: [], endAt: Date.now(), ignoreCancel: false }; turns.set(params.sessionId, turn); }
      for (const previous of turn.ids) { response(previous, { stopReason: "end_turn" }); turn.ids.delete(previous); }
      turn.ids.add(id);
      if (text === "foreign-permission") send({ id: "foreign-request", method: "session/request_permission", params: {
        sessionId: "not-owned-session", toolCall: { title: "foreign tool" }, options: [{ optionId: "allow", name: "Allow" }],
      } });
      if (text.startsWith("question:")) {
        const kind = text.slice("question:".length), requestId = "question-" + id;
        questions.set(requestId, { sessionId: params.sessionId, finish: true });
        send({ id: requestId, method: "elicitation/create", params: { sessionId: kind === "wrong-session" ? "foreign" : params.sessionId,
          mode: kind === "url" ? "url" : "form", message: "Fixture question: " + kind, requestedSchema: schemaFor(kind) } });
        return;
      }
      if (text === "hang-cancel") turn.ignoreCancel = true;
      if (text === "permission") {
        const permissionId = "permission-" + id;
        permissions.set(permissionId, { sessionId: params.sessionId });
        send({ id: permissionId, method: "session/request_permission", params: {
          sessionId: params.sessionId, toolCall: { title: "Run command", rawInput: mode === "native-permission" ? {
            CommandLine: "echo native --token SHOULD_NOT_APPEAR", Path: "/workspace/native.txt",
            Cmd: "pwd", FILE_PATH: "/workspace/file.py", FilePath: "/workspace/other.txt", CWD: "/workspace",
            URL: "https://example.invalid/private?token=SHOULD_NOT_APPEAR",
            Token: "SHOULD_NOT_APPEAR", Nested: { command: "SHOULD_NOT_APPEAR" }, command: "echo " + "x".repeat(600),
          } : { command: "rm -rf /tmp/fixture", token: "secret" } },
          options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "deny-once", name: "Deny", kind: "reject_once" }],
        } }); return;
      }
      if (text.startsWith("[System Auto-Recovery]")) {
        if (mode === "recovery-no-progress") {
          update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " \n\t" } });
          update(params.sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking only" } }); return;
        }
        if (mode === "recovery-text" || mode === "recovery-tool") {
          update(params.sessionId, mode === "recovery-text"
            ? { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "remaining step done" } }
            : { sessionUpdate: "tool_call_update", toolCallId: "recovered-tool", status: "completed" }); return;
        }
        if (mode === "recovery-error") {
          turns.delete(params.sessionId);
          send({ id, error: { code: -32603, message: "503 DO_NOT_ECHO" } }); return;
        }
        update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered safely" } });
        turns.delete(params.sessionId); response(id, { stopReason: "end_turn" }); return;
      }
      if (mode === "native-collab" && text.startsWith("/swarm")) {
        for (const [index, name] of ["invoke_subagent", "swarm", "run_workflow", "read_file", "shell"].entries())
          update(params.sessionId, { sessionUpdate: "tool_call", toolCallId: "parallel-" + index,
            name, title: "Task " + index, status: "in_progress" });
        return;
      }
      if (text === "tool-hold") {
        update(params.sessionId, { sessionUpdate: "tool_call", toolCallId: "busy-tool", status: "in_progress" }); return;
      }
      if (text === "silent-hold") return;
      if (text === "hold" || text === "hang-cancel") {
        if (mode === "blocked-input") process.stdin.pause();
        update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } }); return;
      }
      const start = Math.max(Date.now(), turn.endAt), offset = start - Date.now();
      turn.endAt = start + 100;
      schedule(turn, offset, () => update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text + "-start" } }));
      schedule(turn, offset + 65, () => {
        update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "-end" } });
        update(params.sessionId, { sessionUpdate: "usage_update", usage: { totalTokens: 1 },
          ...(mode === "phase2" ? { used: 24500, size: 1048576 } : {}) });
      });
      schedule(turn, offset + 90, () => {
        if (turn.ids.has(id)) {
          turn.ids.delete(id); response(id, { stopReason: "end_turn", usage: { totalTokens: 1, ...(mode === "phase2" ? { cachedReadTokens: 300 } : {}) } });
          if (!turn.ids.size) turns.delete(params.sessionId);
        }
      });
    } else if (id !== undefined) send({ id, error: { code: -32601, message: "unsupported" } });
  });
}
