import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync, unlinkSync, renameSync, symlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setup, until } from "./helpers.js";
import type { PromptContentBlock } from "../src/backend/types.js";
import { Watch } from "../src/bridge/session/watch.js";
import { continuationPrompt } from "../src/backend/agy/recovery.js";

const prompts = (h: ReturnType<typeof setup>) => h.sent.filter(f => f.method === "session/prompt")
  .map(f => (f.params as { prompt: PromptContentBlock[] }).prompt.filter(b => b.type === "text").map(b => b.text).join("\n"));
const idle = (h: ReturnType<typeof setup>) => until(() => !h.manager.snapshot("1").turn);
function put(h: ReturnType<typeof setup>, name = "demo", body = "first") {
  const path = resolve(h.cwd, ".agents/skills", name, "SKILL.md"); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); return path;
}

test("Telegram delta: first baseline, added/modified/removed each once, raw archive and state v1", async t => {
  const h = setup(t, { sessionInstructions: true });
  const path = put(h);
  await h.manager.prompt("1", "first"); await idle(h);
  assert.doesNotMatch(prompts(h)[0]!, /Bot Skills Delta/);
  await h.manager.prompt("1", "unchanged"); await idle(h); assert.equal(prompts(h)[1], "unchanged");
  writeFileSync(path, "second"); put(h, "other");
  await h.manager.prompt("1", "changed"); await idle(h);
  assert.match(prompts(h)[2]!, /modified: demo/); assert.match(prompts(h)[2]!, /added: other/);
  await h.manager.prompt("1", "same"); await idle(h); assert.equal(prompts(h)[3], "same");
  unlinkSync(path); await h.manager.prompt("1", "removed"); await idle(h);
  assert.match(prompts(h)[4]!, /removed: demo/);
  await h.manager.prompt("1", "same again"); await idle(h); assert.equal(prompts(h)[5], "same again");
  const rows = readdirSync(resolve(h.cwd, "history")).flatMap(file => readFileSync(resolve(h.cwd, "history", file), "utf8").trim().split("\n").map(line => JSON.parse(line)));
  assert.deepEqual(rows.filter(r => r.role === "user").map(r => r.text), ["first", "unchanged", "changed", "same", "removed", "same again"]);
  const state = readFileSync(h.stateFile, "utf8"); assert.equal(JSON.parse(state).version, 1);
  assert.doesNotMatch(state, /skillSnapshot|digest|Bot Skills Delta/);
});
test("Telegram missing directory baseline notices first skill; slash and no-inject preserve pending changes", async t => {
  const h = setup(t, { sessionInstructions: true, mode: "native-commands" });
  await h.manager.prompt("1", "first"); await idle(h); put(h);
  await h.manager.prompt("1", [{ type: "text", text: "/other slash" }]); await idle(h);
  assert.equal(prompts(h)[1], "/other slash");
  await h.manager.nativeCommand("1", "/compact --skip-flush"); await idle(h); assert.equal(prompts(h)[2], "/compact");
  const runtime = h.manager["runtimes"].get("1")!;
  h.manager["delivery"]["startPrompt"]("1", runtime, "internal", { injectInstructions: false, archive: false }); await idle(h);
  assert.equal(prompts(h)[3], "internal");
  await h.manager.prompt("1", [{ type: "image", data: "eA==", mimeType: "image/png" }]); await idle(h);
  assert.match(prompts(h)[4]!, /Telegram Bridge Session Instructions[\s\S]+Bot Skills Delta[\s\S]+added: demo/);
  await h.manager.prompt("1", "last"); await idle(h); assert.equal(prompts(h)[5], "last");
});
test("Telegram actual auto-recovery skips delta and the next user turn receives it", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = setup(t, { sessionInstructions: true, stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 0 });
  const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now;
  await h.manager.prompt("1", "first"); await idle(h);
  await h.manager.prompt("1", "silent-hold"); put(h); h.client.sessions.turns.values().next().value!.recovery!.tick(now + 1100);
  await until(() => prompts(h).includes(continuationPrompt(1))); await idle(h);
  assert.equal(prompts(h)[2], continuationPrompt(1));
  await h.manager.prompt("1", "continue"); await idle(h); assert.match(prompts(h)[3]!, /added: demo/);
});
test("Telegram unsafe reads retain old snapshot and safe recovery reports the real edit", async t => {
  const h = setup(t, { sessionInstructions: true }), path = put(h);
  await h.manager.prompt("1", "first"); await idle(h);
  const baseline = h.manager["runtimes"].get("1")!.session?.skillSnapshot;
  writeFileSync(path, "\0"); await h.manager.prompt("1", "unsafe"); await idle(h);
  assert.equal(prompts(h)[1], "unsafe"); assert.equal(h.manager["runtimes"].get("1")!.session?.skillSnapshot, baseline);
  writeFileSync(path, "fixed"); await h.manager.prompt("1", "safe"); await idle(h);
  assert.match(prompts(h)[2]!, /modified: demo/);
});
test("a nested symlink or incomplete inventory cannot announce removals or advance the baseline", async t => {
  const h = setup(t, { sessionInstructions: true }), path = put(h), other = put(h, "other");
  const dir = resolve(dirname(path), "references/api"), guide = resolve(dir, "guide.md");
  mkdirSync(dir, { recursive: true }); writeFileSync(guide, "before");
  await h.manager.prompt("1", "first"); await idle(h);
  const session = h.manager["runtimes"].get("1")!.session!, baseline = session.skillSnapshot;
  unlinkSync(other);
  renameSync(dir, dir + "-old"); symlinkSync(dir + "-old", dir);
  await h.manager.prompt("1", "unsafe"); await idle(h);
  assert.equal(prompts(h)[1], "unsafe"); assert.equal(session.skillSnapshot, baseline);
  unlinkSync(dir); renameSync(dir + "-old", dir); writeFileSync(guide, "after");
  await h.manager.prompt("1", "recovered"); await idle(h);
  assert.match(prompts(h)[2]!, /modified: demo/); assert.match(prompts(h)[2]!, /removed: other/);
  await h.manager.prompt("1", "unchanged"); await idle(h);
  assert.equal(prompts(h)[3], "unchanged");
});

for (const failure of ["sync", "async"]) test("Telegram failed dispatch cannot consume skill changes: " + failure, async t => {
  const h = setup(t, { sessionInstructions: true }), path = put(h);
  await h.manager.prompt("1", "first"); await idle(h); writeFileSync(path, "edited");
  const baseline = h.manager["runtimes"].get("1")!.session?.skillSnapshot;
  const mock = t.mock.method(h.client, "prompt", () => {
    if (failure === "sync") throw new Error("send failed");
    return { rpcId: 9000, promise: Promise.reject(new Error("send failed")) };
  });
  if (failure === "sync") await assert.rejects(h.manager.prompt("1", "failed"));
  else { await h.manager.prompt("1", "failed"); await idle(h); }
  assert.equal(h.manager["runtimes"].get("1")!.session?.skillSnapshot, baseline); mock.mock.restore();
  await h.manager.prompt("1", "retry"); await idle(h); assert.match(prompts(h).at(-1)!, /modified: demo/);
});
test("Telegram advances snapshot on write acknowledgement, not on long-running turn completion", async t => {
  const h = setup(t, { sessionInstructions: true });
  await h.manager.prompt("1", "first"); await idle(h); put(h);
  const original = h.client.prompt.bind(h.client);
  t.mock.method(h.client, "prompt", (...args: Parameters<typeof h.client.prompt>) => {
    const sent = original(...args);
    return { ...sent, promise: sent.promise.then(() => new Promise<never>(() => {})) };
  });
  await h.manager.prompt("1", "change");
  await until(() => h.manager["runtimes"].get("1")!.session?.skillSnapshot?.has("demo"));
  assert.ok(h.manager.snapshot("1").turn);
  await h.manager.prompt("1", "steer"); assert.equal(prompts(h).at(-1), "steer");
});
test("Telegram overlapping writes reserve one delta but only acknowledgements commit it", async t => {
  const h = setup(t, { sessionInstructions: true });
  await h.manager.prompt("1", "first"); await idle(h); put(h);
  const baseline = h.manager["runtimes"].get("1")!.session?.skillSnapshot;
  const captured: string[] = [], acknowledgements: Array<() => void> = [];
  let id = 9000;
  t.mock.method(h.client, "prompt", (...args: Parameters<typeof h.client.prompt>) => {
    captured.push(String(args[1])); acknowledgements.push(args[2]!.onSent!);
    return { rpcId: id++, promise: Promise.resolve({ stopReason: "end_turn" }) };
  });
  await h.manager.prompt("1", "changed"); await h.manager.prompt("1", "steer");
  assert.match(captured[0]!, /added: demo/); assert.equal(captured[1], "steer");
  assert.equal(h.manager["runtimes"].get("1")!.session?.skillSnapshot, baseline);
  acknowledgements[0]!(); acknowledgements[1]!();
  assert.ok(h.manager["runtimes"].get("1")!.session?.skillSnapshot?.has("demo"));
  assert.equal(h.manager["runtimes"].get("1")!.session?.skillSnapshotPending, undefined);
  await h.manager.prompt("1", "next"); assert.equal(captured[2], "next");
});

test("Telegram resume/reset/new establish fresh baselines; deletion and late callbacks cannot retain snapshots", async t => {
  const h = setup(t, { sessionInstructions: true });
  const path = put(h); await h.manager.prompt("1", "first"); await idle(h);
  writeFileSync(path, "before resume"); await h.manager.resumeSession("1", { sessionId: "restored", cwd: h.cwd });
  await h.manager.prompt("1", "resumed"); await idle(h); assert.equal(prompts(h).at(-1), "resumed");
  writeFileSync(path, "after resume"); await h.manager.prompt("1", "edited"); await idle(h); assert.match(prompts(h).at(-1)!, /modified: demo/);
  await h.client.forceReset("test"); assert.equal(h.manager["runtimes"].get("1")!.session?.skillSnapshot, undefined);
  writeFileSync(path, "before reset resume"); await h.manager.prompt("1", "reset"); await idle(h); assert.equal(prompts(h).at(-1), "reset");
  await h.manager.newSession("1"); assert.equal(h.manager["runtimes"].get("1")!.session?.skillSnapshot, undefined);
  writeFileSync(path, "before first"); await h.manager.prompt("1", "new"); await idle(h);
  assert.match(prompts(h).at(-1)!, /Telegram Bridge Session Instructions/); assert.doesNotMatch(prompts(h).at(-1)!, /Bot Skills Delta/);
  const runtime = h.manager["runtimes"].get("1")!;
  let acknowledge: (() => void) | undefined;
  t.mock.method(h.client, "prompt", (...args: Parameters<typeof h.client.prompt>) => {
    acknowledge = args[2]?.onSent;
    return { rpcId: 9000, promise: Promise.resolve({ stopReason: "end_turn" }) };
  });
  writeFileSync(path, "late"); await h.manager.prompt("1", "queued send"); await idle(h);
  await h.manager.deleteChat("1"); acknowledge?.();
  assert.equal(runtime.session?.skillSnapshot, undefined); assert.equal(h.manager["runtimes"].has("1"), false);
});
