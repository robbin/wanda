// Manual, opt-in live test. Requires an installed agy and existing OS-keychain authentication.
// Run after pnpm build: node scripts/phase3-agy-smoke.mjs [--keychain-home] [--process-per-session]
// WANDA_SMOKE_AGY selects the executable; WANDA_SMOKE_AGY_VERSION can pin a supported version.
// --keychain-home preserves HOME for the OS keychain only; --gemini-dir still isolates all agy config/data.
// Uses only synthetic archives/memory. Never reads/copies credentials or production brain/config.
// Evidence records names, hashes and booleans only; not raw model/tool content.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, existsSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
const keychainHome = process.argv.includes("--keychain-home"), perSession = process.argv.includes("--process-per-session");
if (process.argv.slice(2).some(arg => !["--keychain-home", "--process-per-session"].includes(arg))) throw new Error("Unknown option");
const repo = resolve(dirname(fileURLToPath(import.meta.url)), ".."), entry = resolve(repo, "dist/mcp/entry.js");
if (!existsSync(entry)) throw new Error("Build first");
// Reuse the runtime's semver gate for versions.json requirements.backends.agy.
const { backendCli } = await import("../dist/backend/registry.js");
const agy = process.env.WANDA_SMOKE_AGY?.trim() || execFileSync("which", ["agy"], { encoding: "utf8" }).trim();
const version = await backendCli.agy.checkVersion(agy);
const pin = process.env.WANDA_SMOKE_AGY_VERSION?.trim();
if (pin && version !== pin) throw new Error(`Expected agy ${pin}, found ${version}`);
if (!perSession) throw new Error("This gate requires --process-per-session");
const root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-phase3-agy-")));
const home = resolve(root, "home"), cwd = resolve(root, "work"), evidence = resolve(root, "evidence.jsonl"), probeFile = resolve(root, "probe.mjs"), probeLog = resolve(root, "mcp-events.jsonl");
for (const dir of [home, cwd, resolve(home, ".gemini/config")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const record = (event, data = {}) => { const line = JSON.stringify({ at: new Date().toISOString(), event, ...data }); appendFileSync(evidence, line + "\n", { mode: 0o600 }); console.log(line); };
record("environment", { root, keychainHome, perSession, node: process.version, agy: version });
writeFileSync(probeFile, `import {appendFileSync} from 'node:fs';
const log=${JSON.stringify(probeLog)};
const event=(event,extra={})=>appendFileSync(log,JSON.stringify({at:new Date().toISOString(),pid:process.pid,event,...extra})+'\\n',{mode:0o600});
event('start'); let incoming='',outgoing=''; const calls=new Map();
const inspect=(direction,data)=>{if(data===null){event('eof');return;} let s=direction==='in'?incoming:outgoing;s+=data.toString();let at;
while((at=s.indexOf('\\n'))>=0){const line=s.slice(0,at);s=s.slice(at+1);try{const f=JSON.parse(line);
if(direction==='in'&&f.method==='tools/call'){
  const name=['session_search','memory_read','memory_write'].includes(f.params?.name)?f.params.name:'other';
  calls.set(f.id,name); event('tools_call',{name,op:f.params?.arguments?.op,expectedVersion:f.params?.arguments?.expectedVersion,keys:Object.keys(process.env).sort()});
}
if(direction==='out'&&f.result?.tools)event('tools_list',{names:f.result.tools.map(t=>t.name),bytes:Buffer.byteLength(JSON.stringify(f.result))});
if(direction==='out'&&f.result?.content){
  const text=f.result.content.map(c=>c.text??'').join(''); let body;try{body=JSON.parse(text)}catch{}
  event('tool_result',{name:calls.get(f.id),kind:body?.kind,version:body?.version,bytes:body?.bytes,historySentinel:text.includes('WANDA_PHASE3_SESSION_SENTINEL'),memorySentinel:text.includes('WANDA_PHASE3_MEMORY_SENTINEL'),error:!!f.result.isError});
}
}catch{}} if(s.length>1048576)s=''; if(direction==='in')incoming=s;else outgoing=s;};
const push=process.stdin.push;process.stdin.push=function(data,...rest){inspect('in',data);return push.call(this,data,...rest)};
const write=process.stdout.write;process.stdout.write=function(data,...rest){inspect('out',data);return write.call(this,data,...rest)};
process.on('exit',code=>event('exit',{code}));
`);
function server(label) {
  const brain = resolve(root, label), state = resolve(root, label + "-state.json"); mkdirSync(resolve(brain, "history"), { recursive: true, mode: 0o700 });
  writeFileSync(resolve(brain, "history/2026-06.jsonl"), JSON.stringify({ ts: "2026-06-01T00:00:00Z", v: 2, id: label + "-event", sessionId: "synthetic-session", origin: "interactive", chatKey: "paseo", role: "user", kind: "message", text: `synthetic-marker WANDA_PHASE3_${label.toUpperCase()}_SENTINEL` }) + "\n", { mode: 0o600 });
  return { name: "wanda-brain", command: process.execPath, args: ["--import", probeFile, entry], env: Object.entries({ DEFAULT_CWD: brain, ALLOWED_CWD_ROOTS: root, STATE_FILE: state, HISTORY_ARCHIVE_ENABLED: "true", WANDA_MCP_ENABLED: "true" }).map(([name, value]) => ({ name, value })) };
}
const local = server("session");
const env = Object.fromEntries(["PATH", "TMPDIR", "LANG", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"].flatMap(k => process.env[k] ? [[k, process.env[k]]] : []));
Object.assign(env, { HOME: keychainHome ? process.env.HOME : home, XDG_CONFIG_HOME: resolve(home, ".config"), XDG_CACHE_HOME: resolve(home, ".cache"), XDG_DATA_HOME: resolve(home, ".local/share") });
const probes = () => existsSync(probeLog) ? readFileSync(probeLog, "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s)) : [];
function livePids() { return [...new Set(probes().filter(x => x.event === "start").map(x => x.pid))].flatMap(pid => { try { const state = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); return state ? [{ pid, state }] : []; } catch { return []; } }); }
let host, counter = 0;
async function launch() {
  const child = spawn(agy, ["acp", ...(perSession ? ["--process-per-session"] : []), "--gemini-dir", resolve(home, ".gemini"), "--include-default-customizations=false", "--disable-telemetry", "--log-file", resolve(root, `agy-${++counter}.log`)], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  let id = 0, buffer = "", stderrBytes = 0; const pending = new Map();
  child.stderr.on("data", b => { stderrBytes += b.length; }); child.stdin.on("error", () => {});
  const closed = new Promise(r => child.once("close", (code, signal) => { for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error("host_closed")); } pending.clear(); r({ code, signal, stderrBytes }); }));
  const send = f => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...f }) + "\n");
  child.stdout.on("data", bytes => { buffer += bytes; let at; while ((at = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1); let f; try { f = JSON.parse(line); } catch { record("invalid_host_frame"); continue; }
    if (f.method === "session/request_permission") {
      const tool = f.params?.toolCall ?? {}, isSearch = /session_search|memory_read|memory_write/.test(JSON.stringify(tool));
      const option = f.params?.options?.find(o => o.kind === (isSearch ? "allow_once" : "reject_once"));
      send({ id: f.id, result: { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } } });
      record("permission", { brainTool: isSearch });
    } else if (f.id !== undefined && pending.has(f.id)) {
      const p = pending.get(f.id); clearTimeout(p.timer); pending.delete(f.id);
      if (f.error) { const e = new Error("rpc_error"); e.code = f.error.code; e.auth = /auth/i.test(f.error.message ?? ""); p.reject(e); } else p.resolve(f.result);
    } else if (f.id !== undefined && f.method) send({ id: f.id, error: { code: -32601, message: "Unsupported by smoke host" } });
  } });
  const request = (method, params, timeout = 60_000) => new Promise((resolve, reject) => { const rpcId = ++id; const timer = setTimeout(() => { pending.delete(rpcId); reject(new Error("rpc_timeout")); }, timeout); pending.set(rpcId, { resolve, reject, timer }); send({ id: rpcId, method, params }); });
  host = { child, closed, request };
  const init = await request("initialize", { protocolVersion: 1, clientInfo: { name: "wanda-phase3-smoke", version: "1" }, clientCapabilities: {} });
  record("initialize", { pid: child.pid, capabilities: init.agentCapabilities }); return host;
}
async function stop() {
  if (!host) return; const current = host; host = undefined; current.child.stdin.end();
  let result = await Promise.race([current.closed, sleep(12_000, undefined, { ref: false }).then(() => null)]);
  if (!result) { record("host_eof_timeout"); try { process.kill(-current.child.pid, "SIGTERM"); } catch {} result = await Promise.race([current.closed, sleep(3000, undefined, { ref: false }).then(() => null)]); }
  if (!result) { try { process.kill(-current.child.pid, "SIGKILL"); } catch {} result = await current.closed; }
  await sleep(300); record("host_exit", { ...result, liveMcp: livePids() }); return result;
}
async function callModel(label, sessionId) {
  const before = probes().length, start = Date.now();
  await host.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Synthetic smoke test. Use only these wanda-brain MCP tools, no native files or commands: (1) session_search query synthetic-marker; (2) memory_read; (3) memory_write using the exact returned version as expectedVersion, op add, text WANDA_PHASE3_MEMORY_SENTINEL followed by a newline; (4) memory_read again to verify. All three tools must really be called. If unavailable, report failure; do not use fallback tools. Summarize results briefly." }] }, 120_000);
  const events = probes().slice(before), calls = events.filter(e => e.event === "tools_call"), results = events.filter(e => e.event === "tool_result");
  record("model_call", { label, ms: Date.now() - start, calls, results, liveMcp: livePids() });
  const names = ["session_search", "memory_read", "memory_write"];
  if (!probes().some(e => e.event === "tools_list" && names.every(n => e.names.includes(n))) ||
    !names.every(n => results.some(r => r.name === n && !r.error && r.kind === "ok")) ||
    !results.some(r => r.historySentinel) || !results.some(r => r.name === "memory_read" && r.memorySentinel))
    throw new Error("model_did_not_call_successfully");
  const memory = readFileSync(resolve(root, "session/MEMORY.md"), "utf8");
  if (memory !== "WANDA_PHASE3_MEMORY_SENTINEL\n") throw new Error("unexpected_memory");
  record("disk_verified", { exactSyntheticContent: true, bytes: Buffer.byteLength(memory) });
}

try {
  await launch(); const fresh = await host.request("session/new", { cwd, mcpServers: [local] }); const sid = fresh.sessionId;
  record("session_new", { sessionId: sid, configOptions: fresh.configOptions?.map(o => ({ id: o.id, currentValue: o.currentValue })) });
  const model = fresh.configOptions?.find(o => o.id === "model"), fast = model?.options?.find(o => /hydrogen.*low|flash/i.test(o.value));
  if (fast) { await host.request("session/set_config_option", { sessionId: sid, configId: "model", value: fast.value }); record("model_selected", { model: fast.value }); }
  await callModel("new", sid);
  await host.request("session/close", { sessionId: sid }); await sleep(5000);
  const events = probes().filter(e => ["eof", "exit"].includes(e.event));
  record("session_close", { liveMcp: livePids(), events });
  if (livePids().length || !events.some(e => e.event === "eof") || !events.some(e => e.event === "exit" && e.code === 0)) throw new Error("session_close_not_clean");
  const exit = await stop();
  if (exit?.code !== 0 || exit?.signal) throw new Error("host_eof_not_clean");
  record("completed", { liveMcp: livePids(), probeEvents: probes().length });

} catch (e) { record("failed", { reason: ["rpc_error", "rpc_timeout", "host_closed", "model_did_not_call_successfully", "unexpected_memory", "session_close_not_clean", "host_eof_not_clean"].includes(e.message) ? e.message : "unexpected", code: e.code, authenticationRequired: e.auth }); process.exitCode = 1; }
finally {
  await stop();
  const remaining = livePids(); record("cleanup", { remaining });
  // Only PIDs created by our preload probe are eligible for cleanup, never other tasks' MCPs.
  for (const { pid } of remaining) { try { process.kill(pid, "SIGTERM"); } catch {} }
  record("evidence", { file: evidence, probeLog });
}
