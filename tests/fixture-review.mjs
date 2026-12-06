// Offline ACP fixture. Mode comes from its executable basename, never an inherited env secret.
import { basename, resolve } from "node:path";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const mode = basename(process.argv[1]);
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
let buffer = "", promptId, denied = 0;
const options = [{ id: "mode", name: "Mode", type: "select", currentValue: "auto", options: mode.includes("no-plan") ? [] : [{ name: "Plan", value: "plan" }] }];
const finish = () => {
  const invalid = Object.keys(process.env).filter(k => /TOKEN|SECRET|PASSWORD|NODE_OPTIONS|AGY_API|TEST_LEAK/.test(k));
  send({ method: "session/update", params: { sessionId: "fixture", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ proposals: [], invalidEnvironment: invalid, denied, flagsSafe: process.argv.includes("--sandbox") && process.argv.includes("--include-default-customizations=false") && !process.argv.includes("--dangerously-skip-permissions") }) } } } });
  send({ id: promptId, result: { stopReason: "end_turn" } });
};
process.stdin.on("data", b => {
  buffer += b; let at;
  while ((at = buffer.indexOf("\n")) >= 0) {
    const f = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1);
    if (f.method === "initialize") send({ id: f.id, result: { protocolVersion: 1 } });
    else if (f.method === "session/new") send({ id: f.id, result: { sessionId: "fixture", configOptions: options } });
    else if (f.method === "session/set_config_option") send({ id: f.id, result: { configOptions: [{ ...options[0], currentValue: "plan" }] } });
    else if (f.method === "session/prompt") {
      promptId = f.id;
      if (mode.includes("hold")) {
        const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" });
        writeFileSync(resolve(process.argv[1], "..", "child.pid"), String(child.pid));
        send({ method: "session/update", params: { sessionId: "fixture", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(child.pid) } } } });
        process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);
      } else if (mode.includes("large")) send({ method: "session/update", params: { sessionId: "fixture", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(70000) } } } });
      else if (mode.includes("permissions")) {
        send({ id: "permission", method: "session/request_permission", params: { toolCall: { title: "write" }, options: [{ optionId: "allow", kind: "allow_once" }] } });
        send({ id: "write", method: "fs/write_text_file", params: {} });
        send({ id: "terminal", method: "terminal/create", params: {} });
      } else finish();
    } else if (f.method === "session/close") send({ id: f.id, result: {} });
    else if (["permission", "write", "terminal"].includes(f.id)) {
      if (f.id === "permission" ? f.result?.outcome?.outcome === "cancelled" : f.error?.code === -32601) denied++;
      if (denied === 3) finish();
    }
  }
});
process.stdin.on("end", () => { if (!mode.includes("hold")) process.exit(0); });
