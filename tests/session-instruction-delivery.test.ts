import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { JsonRpcMessage, PromptResult } from "../src/backend/types.js";
import { StateStore } from "../src/bridge/state-store.js";
import { busySetup } from "./busy-helpers.js";
import { setup, until } from "./helpers.js";

const header = /\[Telegram Bridge Session Instructions\]/;
const pending = (h: ReturnType<typeof setup>) => h.manager.snapshot("1").state.sessionInstructionsPending;
const persisted = (h: ReturnType<typeof setup>) => new StateStore(h.stateFile).get("1")?.sessionInstructionsPending;
function delayed(t: TestContext, h: ReturnType<typeof setup>) {
  const calls: Array<{ text: string; ack(): void; resolve(): void; reject(): void }> = [];
  t.mock.method(h.client, "prompt", (...args: Parameters<typeof h.client.prompt>) => {
    let complete!: (result: PromptResult) => void, fail!: (error: Error) => void;
    const promise = new Promise<PromptResult>((res, rej) => { complete = res; fail = rej; });
    calls.push({ text: String(args[1]), ack: args[2]!.onSent!,
      resolve: () => complete({ stopReason: "end_turn" }), reject: () => fail(new Error("unsent")) });
    return { rpcId: 9000 + calls.length, promise };
  });
  return calls;
}

const autoCompact = { sessionUpdate: "usage_update", contextReset: true, compacted: true };

for (const late of [false, true]) test("a reset supersedes an unacknowledged injection, late ack=" + late, async t => {
  const h = setup(t, { sessionInstructions: true }); await h.manager.ensureSession("1");
  const calls = delayed(t, h), runtime = h.manager["runtimes"].get("1")!, live = runtime.session!;
  await h.manager.prompt("1", "first");
  const old = calls[0]!, set = t.mock.method(h.store, "set");
  h.manager["runtimes"].markInstructionsPending("1", runtime);
  assert.equal(set.mock.callCount(), 0); assert.equal(live.instructionsRevision, 1);
  if (!late) old.ack();
  assert.equal(pending(h), true);
  writeFileSync(resolve(h.cwd, "MEMORY.md"), "Flushed fact");
  await h.manager.prompt("1", "new");
  assert.match(calls[1]!.text, /Flushed fact/);
  if (late) old.ack();
  assert.equal(live.skillSnapshot, undefined);
  assert.equal(pending(h), true); assert.equal(persisted(h), true);
  await h.manager.prompt("1", "steer"); assert.equal(calls[2]!.text, "steer");
  calls[1]!.ack(); assert.ok(live.skillSnapshot); assert.equal(persisted(h), undefined);
  assert.doesNotMatch(readFileSync(h.stateFile, "utf8"), /instructionsRevision|InFlight|compactTurn/);
  for (const call of calls) call.resolve();
});

test("compaction save failure keeps the live re-arm without failing compact or pausing the queue", async t => {
  const h = busySetup(t, "pi"), logs: string[] = [];
  await h.manager.resumeSession("1", { sessionId: "existing", cwd: h.cwd });
  t.mock.method(console, "log", (line: unknown) => logs.push(String(line)));
  const save = t.mock.method(h.store, "set", () => { throw new Error("private diagnostic"); });
  assert.equal((await h.manager.compact("1", undefined, { skipFlush: true }))?.tokensBefore, 100);
  h.update("existing", autoCompact);
  assert.equal(h.manager["runtimes"].get("1")!.session!.instructionsRevision, 2);
  assert.equal(save.mock.callCount(), 1);
  assert.deepEqual(logs.map(line => JSON.parse(line).event), ["state_invalid"]);
  assert.doesNotMatch(logs.join(""), /private/);
  assert.equal(h.manager.listQueue("1").paused, false);
  save.mock.restore();
  await h.manager.prompt("1", "next"); assert.match(h.prompts[0]!.text, header);
});

test("only live, enabled bindings can re-arm; deleting and stopping cannot save", async t => {
  const h = busySetup(t, "pi");
  await h.manager.resumeSession("1", { sessionId: "existing", cwd: h.cwd });
  const runtimes = h.manager["runtimes"], r = runtimes.get("1")!, live = r.session!;
  const save = t.mock.method(h.store, "set");
  runtimes.markInstructionsPending("1", r, { expectedSessionId: "old" });
  runtimes.markInstructionsPending("1", r, { expectedEpoch: r.sessionEpoch - 1 });
  runtimes.markInstructionsPending("1", { ...r });
  const done = h.manager["controls"].beginDeletion("1");
  h.update("existing", autoCompact); done();
  await h.manager.dispose();
  runtimes.markInstructionsPending("1", r);
  assert.equal(live.instructionsRevision, 0); assert.equal(save.mock.callCount(), 0);

  const disabled = setup(t);
  await disabled.manager.ensureSession("1");
  await disabled.manager.compact("1"); await until(() => !disabled.manager.snapshot("1").turn);
  assert.equal(disabled.manager["runtimes"].get("1")!.session!.instructionsRevision, 0);
  assert.equal(persisted(disabled), undefined);
});

test("native backends never infer compaction from ordinary prompts, skipped results or rejected RPCs", async t => {
  const h = busySetup(t, "pi");
  await h.manager.resumeSession("1", { sessionId: "existing", cwd: h.cwd });
  await h.manager.prompt("1", "/compact");
  h.prompts[0]!.resolve({ stopReason: "end_turn" }); await until(() => !h.manager.snapshot("1").turn);
  for (const skippedReason of ["nothing_to_compact", "already_compacted"] as const) {
    h.client.compact = async () => ({ skippedReason });
    await h.manager.compact("1", undefined, { skipFlush: true });
  }
  h.client.compact = async () => { h.update("existing", { sessionUpdate: "usage_update", contextReset: true }); throw new Error("failed"); };
  await assert.rejects(h.manager.compact("1", undefined, { skipFlush: true }), /failed/);
  assert.equal(h.manager["runtimes"].get("1")!.session!.instructionsRevision, 0);
  assert.equal(h.store.get("1")?.sessionInstructionsPending, undefined);
});
for (const stop of ["cancelled", "interrupted", "error", "loop", "steer", "limit"])
  test("agy never re-arms from an unsuccessful or non-root compact: " + stop, async t => {
    const h = busySetup(t);
    await h.manager.resumeSession("1", { sessionId: "existing", cwd: h.cwd });
    if (stop === "steer") await h.manager.prompt("1", "root");
    await h.manager.prompt("1", "/compact details");
    if (stop === "loop") h.manager["runtimes"].get("1")!.tracker.activeTurn!.loopAborted = true;
    for (const p of h.prompts) {
      if (stop === "error") p.reject(new Error("failed"));
      else p.resolve({ stopReason: stop === "cancelled" || stop === "limit" ? stop : "end_turn", interrupted: stop === "interrupted" });
    }
    await until(() => !h.manager.snapshot("1").turn);
    assert.equal(h.manager["runtimes"].get("1")!.session!.compactTurn, undefined);
    assert.equal(h.manager.snapshot("1").state.sessionInstructionsPending, undefined);
  });

test("first actual delivery after a pipe failure still includes bridge, BOT and MEMORY instructions", async t => {
  const h = setup(t, { sessionInstructions: true });
  writeFileSync(resolve(h.cwd, "BOT.md"), "CUSTOM_BOT_RULE");
  writeFileSync(resolve(h.cwd, "MEMORY.md"), "STABLE_MEMORY_FACT");
  await h.manager.ensureSession("1");
  const transport = h.transports[0]!, send = transport.send.bind(transport);
  t.mock.method(transport, "send", (frame: JsonRpcMessage, before?: () => boolean, sent?: () => void) => {
    if (frame.method !== "session/prompt") return send(frame, before, sent);
    // Simulate stdin failing after write starts but before acknowledgement.
    if (before && !before()) return Promise.resolve();
    return Promise.reject(new Error("write failed before delivery"));
  });
  await h.manager.prompt("1", "not delivered");
  await until(() => !h.client.connected && !h.manager.snapshot("1").turn);
  assert.equal(persisted(h), true);
  await h.manager.prompt("1", "retry");
  await until(() => pending(h) === undefined);
  const sent = h.sent.filter(f => f.method === "session/prompt");
  assert.equal(sent.length, 1);
  const text = JSON.stringify(sent[0]!.params);
  for (const marker of ["Telegram Bridge Session Instructions", "CUSTOM_BOT_RULE", "STABLE_MEMORY_FACT", "retry"]) assert.ok(text.includes(marker));
  assert.equal(persisted(h), undefined);
});
for (const failed of [false, true]) test("first write reserves instructions across steer, only its acknowledgement commits: failed=" + failed, async t => {
  const h = setup(t, { sessionInstructions: true }); await h.manager.ensureSession("1");
  const calls = delayed(t, h);
  await h.manager.prompt("1", "first"); await h.manager.prompt("1", "steer");
  assert.match(calls[0]!.text, header); assert.equal(calls[1]!.text, "steer");
  assert.equal(pending(h), true); assert.equal(persisted(h), true);
  assert.doesNotMatch(readFileSync(h.stateFile, "utf8"), /InFlight|Epoch|token|skillSnapshot/);
  // The later request cannot release another request's reservation.
  calls[1]!.reject(); await Promise.resolve();
  await h.manager.prompt("1", "more steer"); assert.equal(calls[2]!.text, "more steer");
  if (failed) {
    calls[0]!.reject(); await Promise.resolve();
    await h.manager.prompt("1", "retry"); assert.match(calls[3]!.text, header);
    calls[0]!.ack(); assert.equal(pending(h), true); // Stale token must not consume the retry.
    calls[3]!.ack();
  } else calls[0]!.ack();
  assert.equal(pending(h), undefined); assert.equal(persisted(h), undefined);
  await h.manager.prompt("1", "last"); assert.equal(calls.at(-1)!.text, "last");
  for (const call of calls) call.resolve();
});
test("prompt response before write acknowledgement does not release the instruction reservation", async t => {
  const h = setup(t, { sessionInstructions: true }); await h.manager.ensureSession("1");
  const calls = delayed(t, h);
  await h.manager.prompt("1", "first"); calls[0]!.resolve();
  await until(() => !h.manager.snapshot("1").turn);
  assert.equal(pending(h), true);
  await h.manager.prompt("1", "second"); assert.equal(calls[1]!.text, "second");
  calls[0]!.ack(); calls[1]!.resolve(); assert.equal(persisted(h), undefined);
});
for (const failure of ["none", "reject", "throw"] as const) test("synchronous onSent commits exactly once even if a later RPC fails: " + failure, async t => {
  const h = setup(t, { sessionInstructions: true }); await h.manager.ensureSession("1");
  let id = 9000; const captured: string[] = [];
  t.mock.method(h.client, "prompt", (...args: Parameters<typeof h.client.prompt>) => {
    captured.push(String(args[1])); args[2]!.onSent!(); args[2]!.onSent!();
    if (failure === "throw") throw new Error("after acknowledgement");
    return { rpcId: id++, promise: failure === "reject" ? Promise.reject(new Error("remote error")) : Promise.resolve({ stopReason: "end_turn" }) };
  });
  const submit = async (text: string) => failure === "throw" ? assert.rejects(h.manager.prompt("1", text)) : h.manager.prompt("1", text);
  await submit("first"); assert.equal(pending(h), undefined); assert.equal(persisted(h), undefined);
  await submit("next"); assert.equal(captured[1], "next");
});
test("onSent uses the live locale state and contains save failure without losing the skill baseline", async t => {
  const h = setup(t, { sessionInstructions: true }); await h.manager.ensureSession("1");
  const calls = delayed(t, h), logs: string[] = [];
  await h.manager.prompt("1", "first"); h.manager.setLocale("1", "zh");
  t.mock.method(console, "log", (value: unknown) => logs.push(String(value)));
  t.mock.method(h.store, "set", () => { throw new Error("private diagnostic"); });
  calls[0]!.ack(); calls[0]!.ack();
  assert.equal(pending(h), undefined); assert.equal(h.manager.snapshot("1").state.locale, "zh");
  assert.ok(h.manager["runtimes"].get("1")!.session?.skillSnapshot);
  assert.deepEqual(logs.map(line => JSON.parse(line).event), ["state_invalid"]);
  assert.doesNotMatch(logs.join(""), /private/);
  calls[0]!.resolve(); await h.manager.prompt("1", "next"); assert.equal(calls[1]!.text, "next"); calls[1]!.resolve();
});
for (const change of ["reset", "new", "resume", "delete"] as const) test("late instruction acknowledgements cannot mutate replaced/deleted sessions: " + change, async t => {
  const h = setup(t, { sessionInstructions: true }); await h.manager.ensureSession("1");
  const id = h.manager.snapshot("1").state.activeSessionId, calls = delayed(t, h);
  await h.manager.prompt("1", "old"); calls[0]!.resolve(); await until(() => !h.manager.snapshot("1").turn);
  if (change === "reset") { await h.client.forceReset("test"); await h.manager.ensureSession("1"); assert.equal(h.manager.snapshot("1").state.activeSessionId, id); }
  if (change === "new") await h.manager.newSession("1");
  if (change === "resume") await h.manager.resumeSession("1", { sessionId: "other-session", cwd: h.cwd });
  if (change === "delete") {
    await h.manager.deleteChat("1"); calls[0]!.ack();
    assert.equal(h.manager["runtimes"].has("1"), false); assert.equal(new StateStore(h.stateFile).get("1"), undefined); return;
  }
  const before = readFileSync(h.stateFile, "utf8"); calls[0]!.ack();
  assert.equal(readFileSync(h.stateFile, "utf8"), before);
  await h.manager.prompt("1", "current");
  if (change === "resume") assert.equal(calls[1]!.text, "current");
  else { assert.equal(pending(h), true); assert.match(calls[1]!.text, header); }
  calls[1]!.ack(); calls[1]!.resolve(); assert.equal(persisted(h), undefined);
});
