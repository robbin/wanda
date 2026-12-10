import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { busySetup } from "./busy-helpers.js";
import { until } from "./helpers.js";
import { idleClock } from "./hibernation-helpers.js";
import { UiErrorCode } from "../src/i18n.js";
for (const kind of ["agy", "pi"] as const) {
  test(`${kind}: pending flush blocks hibernation and queue waits for actual compaction`, async t => {
    const h = busySetup(t, kind), idle = idleClock(h.manager);
    await h.manager.resumeSession("1", { sessionId: "existing", cwd: h.cwd });
    const done = h.manager.compact("1"); await until(() => h.prompts.length === 1);
    await h.manager.enqueueTask("1", "after compact"); await idle(4);
    assert.equal(h.manager.snapshot("1").loaded, true); assert.equal(h.prompts.length, 1);
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); await done;
    if (kind === "agy") { assert.equal(h.prompts[1]!.text, "/compact"); h.prompts[1]!.resolve({ stopReason: "end_turn" }); }
    await until(() => h.prompts.some(p => p.text === "after compact"));
  });
  test(`${kind}: tool loop during flush aborts entire compaction`, async t => {
    const h = busySetup(t, kind); await h.manager.resumeSession("1", { sessionId: "existing", cwd: h.cwd });
    const done = h.manager.compact("1"); await until(() => h.prompts.length === 1);
    for (let i = 0; i < 5; i++) h.update("existing", { sessionUpdate: "tool_call", toolCallId: String(i), name: "memory_write", rawInput: { changes: [] } });
    await done; assert.equal(h.compacts.length, 0); assert.ok(!h.prompts.some(p => p.text.startsWith("/compact")));
  });
  test(`${kind}: compact flush awaits outside lock and then compacts, without archive`, async t => {
    const h = busySetup(t, kind);
    await h.manager.resumeSession("1", { sessionId: "existing", cwd: h.cwd });
    const done = h.manager.compact("1", "keep facts");
    await until(() => h.prompts.length);
    assert.match(h.prompts[0]!.text, /Memory Flush/);
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); await done;
    if (kind === "pi") assert.deepEqual(h.compacts, ["keep facts"]);
    else assert.equal(h.prompts[1]!.text, "/compact keep facts");
    assert.equal(existsSync(resolve(h.cwd, "history")), false);
  });
  for (const stop of ["cancel", "error", "delete", "input"] as const) test(`${kind}: ${stop} fences flush continuation`, async t => {
    const h = busySetup(t, kind);
    await h.manager.resumeSession("1", { sessionId: "existing", cwd: h.cwd });
    const done = h.manager.compact("1"); await until(() => h.prompts.length);
    if (stop === "cancel") await h.manager.cancel("1");
    else if (stop === "delete") await h.manager.deleteChat("1", true);
    else if (stop === "error") h.prompts[0]!.reject(new Error("failure"));
    else { h.manager.userInput("1"); h.prompts[0]!.resolve({ stopReason: "end_turn" }); }
    await done; assert.equal(h.compacts.length, 0); assert.equal(h.prompts.length, 1);
  });
  test(`${kind}: busy rejected; fresh sessions and explicit skip bypass flush`, async t => {
    const h = busySetup(t, kind); await h.manager.prompt("1", "task");
    await assert.rejects(h.manager.compact("1"), { code: UiErrorCode.CompactBusy });
    await h.manager.compact("2");
    assert.ok(!h.prompts.some(p => p.text.includes("Memory Flush")));
    await h.manager.resumeSession("3", { sessionId: "existing", cwd: h.cwd });
    await h.manager.compact("3", undefined, { skipFlush: true });
    assert.ok(!h.prompts.some(p => p.text.includes("Memory Flush")));
  });
}
