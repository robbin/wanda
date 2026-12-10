import test from "node:test";
import assert from "node:assert/strict";
import { busySetup } from "./busy-helpers.js";
import { until } from "./helpers.js";
import { UiErrorCode } from "../src/i18n.js";
for (const kind of ["agy", "pi"] as const) {
  test(`${kind}: immediately completed queued turns continue draining; listener cancellation cannot dispatch stale work`, async t => {
    const h = busySetup(t, kind); await h.manager.prompt("1", "first");
    for (let i = 0; i < 3; i++) await h.manager.enqueueTask("1", `queued ${i}`);
    const original = h.client.prompt.bind(h.client);
    t.mock.method(h.client, "prompt", (...args: Parameters<typeof h.client.prompt>) => {
      const request = original(...args); h.prompts.at(-1)!.resolve({ stopReason: "end_turn" }); return request;
    });
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); await until(() => h.prompts.length === 4);
    await until(() => !h.manager.snapshot("1").turn);
    assert.equal(h.manager.listQueue("1").items.length, 0);
  });
  test(`${kind}: queue-dispatched reentrancy cannot override a synchronous cancel`, async t => {
    const h = busySetup(t, kind); await h.manager.prompt("1", "first"); await h.manager.enqueueTask("1", "next");
    let cancellation: Promise<boolean> | undefined;
    h.manager.onEvent(e => { if (e.kind === "queue-dispatched") cancellation = h.manager.cancel("1"); });
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); await until(() => !!cancellation); await cancellation;
    assert.equal(h.prompts.length, 1); assert.equal(h.manager.listQueue("1").paused, true);
    assert.equal(h.manager.listQueue("1").items.length, 1);
  });
  test(`${kind}: idle queue starts normally, busy queue is bounded FIFO and never steers`, async t => {
    const h = busySetup(t, kind);
    assert.equal((await h.manager.enqueueTask("1", "first"))?.position, 0);
    const revision = h.manager["runtimes"].get("1")!.inputRevision;
    for (let i = 0; i < 10; i++) assert.equal((await h.manager.enqueueTask("1", `next ${i}`))?.position, i + 1);
    assert.equal(h.manager["runtimes"].get("1")!.inputRevision, revision);
    await assert.rejects(h.manager.enqueueTask("1", "overflow"), { code: UiErrorCode.QueueFull });
    assert.equal(h.prompts.length, 1); assert.equal(h.steers.length, 0);
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); await until(() => h.prompts.length === 2);
    assert.equal(h.prompts[1]!.text, "next 0"); assert.equal(h.manager.listQueue("1").items.length, 9);
  });
  for (const cause of ["cancel", "error", "disconnect", "loop"] as const) test(`${kind}: ${cause} pauses, explicit resume drains exactly once`, async t => {
    const h = busySetup(t, kind); await h.manager.prompt("1", "task"); await h.manager.enqueueTask("1", "followup");
    if (cause === "cancel") await h.manager.cancel("1");
    else if (cause === "error") h.prompts[0]!.reject(new Error("failure"));
    else if (cause === "disconnect") h.disconnect(h.prompts[0]!.id);
    else for (let i = 0; i < 5; i++) h.update(h.prompts[0]!.id, { sessionUpdate: "tool_call", toolCallId: String(i), name: "read", rawInput: {} });
    await until(() => !h.manager.snapshot("1").turn);
    assert.equal(h.manager.listQueue("1").paused, true); assert.equal(h.manager.listQueue("1").items.length, 1);
    const before = h.prompts.length;
    h.manager.resumeQueue("1"); h.manager.resumeQueue("1"); await until(() => h.prompts.length > before);
    assert.equal(h.prompts.length, before + 1); assert.equal(h.manager.listQueue("1").items.length, 0);
  });
  test(`${kind}: list never wakes, stable deletes scoped to chat, new/resume clear queue`, async t => {
    const h = busySetup(t, kind); assert.deepEqual(h.manager.listQueue("none"), { items: [], paused: false });
    assert.equal(h.sessions.length, 0);
    await h.manager.prompt("1", "task"); const queued = await h.manager.enqueueTask("1", "next");
    assert.equal(h.manager.removeQueuedTask("2", queued!.item!.id), false);
    assert.equal(h.manager.removeQueuedTask("1", queued!.item!.id), true);
    await h.manager.enqueueTask("1", "next"); await h.manager.cancel("1");
    assert.equal(h.manager.listQueue("1").paused, true);
    assert.equal(h.manager.removeQueuedTask("1", 1), true);
    assert.deepEqual(h.manager.listQueue("1"), { items: [], paused: false });
    assert.equal((await h.manager.enqueueTask("1", "immediate after delete"))?.position, 0);
    await h.manager.cancel("1");
    await h.manager.newSession("1"); assert.equal(h.manager.listQueue("1").items.length, 0);
    await h.manager.prompt("1", "task"); await h.manager.enqueueTask("1", "next"); await h.manager.cancel("1");
    await h.manager.resumeSession("1", { sessionId: "older", cwd: h.cwd }); assert.equal(h.manager.listQueue("1").items.length, 0);
  });
}
