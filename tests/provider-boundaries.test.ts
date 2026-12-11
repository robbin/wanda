import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkAgyVersion } from "../src/index.js";
import { registerSecret } from "../src/logger.js";
import { StateStore } from "../src/bridge/state-store.js";
import { appendHistory, scanHistory } from "../src/bridge/memory/history.js";
import { TurnTracker, turnText } from "../src/bridge/session/turn-tracker.js";
import { temp } from "./helpers.js";

const secret = "TEST_ONLY_boundary_credential_123456789";

test("version probe strips both Gemini keys and Telegram credentials without executing a child", async t => {
  const names = ["GEMINI_FALLBACK_API_KEY", "GEMINI_API_KEY", "TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS"];
  const previous = names.map(name => process.env[name]);
  let observed = false;
  const originalExecFile = childProcess.execFile;
  const exec = (() => { throw new Error("unexpected_unmocked_probe"); }) as unknown as typeof childProcess.execFile;
  Object.defineProperty(exec, promisify.custom, { configurable: true, value: async (_binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    observed = true;
    assert.deepEqual(args, ["--version"]);
    for (const name of names) assert.equal(options.env[name], undefined);
    return { stdout: "agy 1.5.27", stderr: "" };
  } });
  childProcess.execFile = exec; syncBuiltinESMExports();
  try {
    for (const name of names) process.env[name] = secret;
    assert.equal(await checkAgyVersion("/offline/not-executed"), "1.5.27");
    assert.equal(observed, true);
  } finally {
    names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
    childProcess.execFile = originalExecFile; syncBuiltinESMExports();
  }
});

test("state refuses credential-bearing backend identifiers/preferences before creating any file", t => {
  registerSecret(secret);
  const root = temp(t), path = resolve(root, "state", "state.json"), store = new StateStore(path);
  const base = { defaultCwd: root, updatedAt: "2026-01-01" };
  for (const field of ["activeSessionId", "preferredModel", "apiPreferredModel", "apiPreferredEffort"] as const) {
    assert.throws(() => store.set("1", { ...base, [field]: secret }), /sensitive_state_rejected/);
    assert.equal(existsSync(path), false); assert.equal(store.get("1"), undefined);
  }
  store.set("1", base);
  const previous = readFileSync(path, "utf8");
  assert.throws(() => store.set("1", { ...base, activeSessionId: secret }), /sensitive_state_rejected/);
  assert.equal(readFileSync(path, "utf8"), previous);
});

test("archive removes exact credentials in text and backend metadata", t => {
  registerSecret(secret);
  const root = temp(t), cwd = resolve(root, "work"); mkdirSync(cwd);
  const options = { defaultCwd: cwd, allowedRoots: [root], stateFile: resolve(root, "state", "state.json") };
  appendHistory(options, { role: "assistant", kind: "message", origin: "interactive", chatKey: "1",
    sessionId: secret, cwd: "/workspace/" + secret, text: "Output: " + secret });
  const rows = scanHistory(options).rows;
  assert.equal(rows.length, 1);
  assert.equal(JSON.stringify(rows).includes(secret), false);
});

test("turn output cap cannot archive a trailing fragment of a registered credential", () => {
  registerSecret(secret);
  let output = "";
  const tracker = new TurnTracker(() => {}, turn => { output = turnText(turn); }, { maxOutputChars: 20 });
  tracker.register("session", 1);
  tracker.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "text " + secret } });
  tracker.settle(1);
  assert.ok(output.includes("[output truncated]"));
  assert.ok(!output.includes(secret.slice(0, 15)));
});
