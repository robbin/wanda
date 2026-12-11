import test from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { MAX_OUTPUT_QUEUE_PER_CHAT, MAX_PENDING_DELIVERIES } from "../src/telegram/bot.js";
import { createSkillsUi } from "../src/telegram/skills-ui.js";
import type { TelegramUiHost } from "../src/telegram/ui-host.js";
import type { Update } from "grammy/types";
import { bridgeAbortSignal, type AbortSignalLike } from "../src/telegram/formatter.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { mockTelegram } from "./telegram-helpers.js";
import { sleep, until } from "./helpers.js";

for (const kind of ["notice", "progress", "typing", "final"] as const) test("shutdown aborts blocked " + kind + " API and bounds disposal", async t => {
  const signals: AbortSignal[] = [];
  const h = mockTelegram(t, {}, "normal", { api: (method, _payload, signal) => {
    if (method === "sendMessage" || method === "sendChatAction" || method === "editMessageText") {
      assert.ok(signal); signals.push(signal);
      return new Promise(() => {}); // Deliberately non-cooperative offline transport.
    }
  } });
  if (kind === "notice") h.manager["emit"]({ kind: "notice", chatKey: "1", code: "stallAborted" });
  else if (kind === "typing") h.manager["emit"]({ kind: "async-typing", chatKey: "1" });
  else {
    const turn = new TurnTracker(() => {}, () => {}).register("offline", 1);
    h.manager["emit"]({ kind: "turn-start", chatKey: "1", turn });
    if (kind === "final") h.manager["emit"]({ kind: "turn-end", chatKey: "1", turn, outcome: "completed" });
  }
  await until(() => signals.length > 0);
  const started = Date.now(); h.ui.abortPendingOperations();
  assert.ok(signals.every(signal => signal.aborted));
  await h.ui.dispose(50);
  assert.ok(Date.now() - started < 250);
  assert.deepEqual(h.ui.outputQueueStats(), { depths: new Map(), pending: 0, deliveries: 0 });
  const count = h.calls.length;
  h.manager["emit"]({ kind: "notice", chatKey: "1", code: "stallAborted" });
  await sleep(10); assert.equal(h.calls.length, count);
});

test("renderer dispose itself aborts a non-cooperative port and its in-flight wait", async () => {
  let signal: AbortSignal | undefined;
  const renderer = new ProgressRenderer({ send: (_text, _mode, input) => { signal = input; return new Promise(() => {}); }, edit: async () => {} },
    new TurnTracker(() => {}, () => {}).register("s", 1));
  assert.ok(signal); await renderer.dispose(); assert.equal(signal.aborted, true);
});

test("telegram dispose uses one unref total deadline even for an uncooperative inbound usage job", async t => {
  let entered = false, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const h = mockTelegram(t, { queryUsage: async () => { entered = true; await gate; throw new Error("offline stopped"); } });
  const keepAlive = setInterval(() => {}, 1000); t.after(() => { release(); clearInterval(keepAlive); });
  const operation = h.message("/usage"); await until(() => entered);
  const start = Date.now(); await h.ui.dispose(20);
  assert.ok(Date.now() - start < 250);
  release(); await operation;
});

for (const scope of ["chat", "global"] as const) test("slow Telegram keeps " + scope + " output queues strictly bounded before creating work", async t => {
  let logged = 0; t.mock.method(console, "log", () => { logged++; });
  const h = mockTelegram(t, {}, "normal", { api: method => method === "sendMessage" ? new Promise(() => {}) : undefined });
  for (let i = 0; i < 5000; i++) {
    h.manager["emit"]({ kind: "notice", chatKey: scope === "chat" ? "1" : "1:" + (10 + i % 16), code: "stallAborted" });
    const stats = h.ui.outputQueueStats();
    assert.ok(stats.deliveries <= MAX_PENDING_DELIVERIES);
    assert.ok(stats.pending <= MAX_PENDING_DELIVERIES);
    assert.ok([...stats.depths.values()].every(depth => depth <= MAX_OUTPUT_QUEUE_PER_CHAT));
  }
  await until(() => h.calls.some(call => call.method === "sendMessage"));
  await sleep(10);
  const stats = h.ui.outputQueueStats();
  assert.equal(stats.pending, scope === "chat" ? MAX_OUTPUT_QUEUE_PER_CHAT : MAX_PENDING_DELIVERIES);
  assert.ok(logged > 0);
  assert.ok(h.calls.length <= (scope === "chat" ? 1 : 16));
  await h.ui.dispose(50);
  assert.equal(h.ui.outputQueueStats().pending, 0);
  assert.equal(h.ui.outputQueueStats().deliveries, 0);
});

test("best-effort typing overflow is silently skipped rather than queued", async t => {
  let logged = 0; t.mock.method(console, "log", () => { logged++; });
  const h = mockTelegram(t, {}, "normal", { api: method => method === "sendChatAction" ? new Promise(() => {}) : undefined });
  for (let i = 0; i < 2000; i++) h.manager["emit"]({ kind: "async-typing", chatKey: "1" });
  await until(() => h.calls.length > 0); await sleep(10);
  assert.equal(h.ui.outputQueueStats().pending, MAX_OUTPUT_QUEUE_PER_CHAT);
  assert.equal(h.calls.length, 1); assert.equal(logged, 0);
  await h.ui.dispose(50);
});

test("final progress edits receive the shutdown signal after initial progress was delivered", async t => {
  let signal: AbortSignal | undefined;
  const h = mockTelegram(t, {}, "normal", { api: (method, _payload, input) => {
    if (method === "editMessageText") { signal = input; return new Promise(() => {}); }
  } });
  const turn = new TurnTracker(() => {}, () => {}).register("s", 1);
  h.manager["emit"]({ kind: "turn-start", chatKey: "1", turn });
  await until(() => h.calls.some(c => c.method === "sendMessage"));
  turn.currentSegmentText = "finished";
  h.manager["emit"]({ kind: "turn-end", chatKey: "1", turn, outcome: "completed" });
  await until(() => signal); assert.equal(signal!.aborted, false);
  h.ui.abortPendingOperations(); assert.equal(signal!.aborted, true);
  await h.ui.dispose(50); assert.equal(h.ui.outputQueueStats().pending, 0);
});
test("ordinary file upload also receives global shutdown", async t => {
  let signal: AbortSignal | undefined;
  const h = mockTelegram(t, {}, "normal", { api: (method, _payload, input) => {
    if (method === "sendDocument") { signal = input; return new Promise(() => {}); }
  } });
  writeFileSync(resolve(h.cwd, "report.txt"), "offline");
  const operation = h.message("/send report.txt"); await until(() => signal);
  h.ui.abortPendingOperations(); assert.equal(signal!.aborted, true);
  await h.ui.dispose(50); await operation;
  assert.equal(h.calls.filter(c => c.method === "sendDocument").length, 1);
});
test("renderer-local disposal aborts the same combined signal passed to its edit port", async () => {
  let signal: AbortSignal | undefined;
  const turn = new TurnTracker(() => {}, () => {}).register("s", 1), parent = new AbortController();
  const renderer = new ProgressRenderer({ send: async () => 1, edit: (_id, _text, _mode, input) => {
    signal = input; return new Promise(() => {});
  } }, turn, 60000, "en", 0, Date.now, parent.signal);
  await renderer["work"]; turn.currentSegmentText = "intermediate"; renderer.flush();
  await Promise.resolve(); assert.ok(signal);
  await renderer.dispose(); assert.equal(signal.aborted, true); assert.equal(parent.signal.aborted, false);
});

// A structurally compatible cross-realm/polyfill signal, deliberately not a native instance.
class ForeignSignal implements AbortSignalLike {
  aborted = false;
  listeners = new Set<() => void>();
  addEventListener(_type: "abort", listener: () => void) { this.listeners.add(listener); }
  removeEventListener(_type: "abort", listener: () => void) { this.listeners.delete(listener); }
  abort() { this.aborted = true; for (const listener of [...this.listeners]) listener(); }
}
test("signal bridge supports native and foreign signals and cleans both sides on every exit", () => {
  const shutdown = new AbortController();
  assert.equal(bridgeAbortSignal(shutdown.signal).signal, shutdown.signal);
  const native = new AbortController(), combined = bridgeAbortSignal(shutdown.signal, native.signal);
  native.abort(); assert.equal(combined.signal.aborted, true); combined.cleanup();
  for (const ending of ["cleanup", "input", "shutdown", "input-before", "shutdown-before"] as const) {
    const parent = new AbortController(), foreign = new ForeignSignal();
    if (ending === "input-before") foreign.abort();
    if (ending === "shutdown-before") parent.abort();
    const bridge = bridgeAbortSignal(parent.signal, foreign);
    assert.ok(bridge.signal instanceof AbortSignal);
    if (ending.endsWith("-before")) assert.equal(bridge.signal.aborted, true);
    else {
      assert.equal(foreign.listeners.size, 1);
      assert.equal(getEventListeners(parent.signal, "abort").length, 1);
    }
    if (ending === "input") foreign.abort();
    if (ending === "shutdown") parent.abort();
    if (ending !== "cleanup") assert.equal(bridge.signal.aborted, true);
    bridge.cleanup(); bridge.cleanup();
    assert.equal(foreign.listeners.size, 0);
    assert.equal(getEventListeners(parent.signal, "abort").length, 0);
  }
});
test("API signal bridge finally cleans polyfill listeners on success, rejection and synchronous throw", async t => {
  const h = mockTelegram(t), transformer = h.ui.bot.api.config.installedTransformers()[0]!;
  for (const ending of ["success", "reject", "throw", "abort", "pre-abort"] as const) {
    const foreign = new ForeignSignal();
    if (ending === "pre-abort") foreign.abort();
    let native: AbortSignal | undefined;
    const operation = transformer(((_prevMethod, _payload, signal) => {
      native = signal as unknown as AbortSignal;
      assert.ok(native instanceof AbortSignal);
      if (ending === "throw") throw new Error("offline sync");
      if (ending === "reject") return Promise.reject(new Error("offline async"));
      if (ending === "abort") return new Promise(() => {});
      return Promise.resolve({ ok: true, result: true });
    }) as Parameters<typeof transformer>[0], "deleteWebhook", {}, foreign as unknown as Parameters<typeof transformer>[3]);
    if (ending === "abort") foreign.abort();
    if (ending === "success") await operation;
    else await assert.rejects(operation, ending.includes("abort") ? { name: "AbortError" } : /offline/);
    assert.equal(foreign.listeners.size, 0, ending);
    if (native) assert.equal(getEventListeners(native, "abort").length, 0, ending);
  }
});
for (const stop of ["bot.stop", "shutdown"] as const)
  test("real grammY bot.start accepts polyfill polling signals and cleans them after " + stop, { timeout: 3000 }, async t => {
    let pollingSignal: AbortSignal | undefined, shutdownSignal: AbortSignal | undefined;
    const h = mockTelegram(t, {}, "normal", { api: (method, payload, signal) => {
      assert.ok(signal instanceof AbortSignal, method + " must receive a native bridged signal");
      if (method === "getMe") shutdownSignal = signal;
      if (method === "getUpdates") {
        if (payload.limit === 1) return []; // bot.stop's final offset acknowledgement.
        pollingSignal = signal;
        return new Promise(() => {}); // Offline, deliberately non-cooperative long polling.
      }
    } });
    h.ui.bot["me"] = undefined; // Exercise real start-time getMe as well as deleteWebhook.
    const transformer = h.ui.bot.api.config.installedTransformers()[0]!;
    const tracked = new Map<AbortSignalLike, Set<() => void>>();
    // mockTelegram installs a terminal mock ABOVE production's transformer. Reapply that exact
    // production transformer above the mock so this test cannot bypass the regression.
    h.ui.bot.api.config.use((prev, method, payload, signal) => {
      if (signal) {
        assert.equal(signal instanceof AbortSignal, false, method + " uses grammY's actual polyfill");
        if (!tracked.has(signal)) {
          const listeners = new Set<() => void>();
          tracked.set(signal, listeners);
          const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
          t.mock.method(signal, "addEventListener", ((type: "abort", listener: () => void) => {
            listeners.add(listener); add(type, listener);
          }) as typeof signal.addEventListener);
          t.mock.method(signal, "removeEventListener", ((type: "abort", listener: () => void) => {
            listeners.delete(listener); remove(type, listener);
          }) as typeof signal.removeEventListener);
        }
      }
      return transformer(prev, method, payload, signal);
    });
    const started = h.ui.bot.start({ onStart: () => {
      assert.ok(h.calls.some(c => c.method === "getMe"));
      assert.ok(h.calls.some(c => c.method === "deleteWebhook"));
      assert.ok([...tracked.values()].every(listeners => listeners.size === 0));
    } });
    void started.catch(() => {}); // Observe failures immediately; assertions still await the real result.
    t.after(async () => { h.ui.abortPendingOperations(); await h.ui.bot.stop().catch(() => {}); await started.catch(() => {}); });
    await until(() => pollingSignal);
    assert.equal(tracked.size, 1);
    assert.equal([...tracked.values()][0]!.size, 1);
    assert.ok(shutdownSignal);
    const stopping = stop === "bot.stop" ? h.ui.bot.stop() : (() => {
      h.ui.abortPendingOperations();
      assert.equal(pollingSignal!.aborted, true); // Global stop propagates before bot.stop touches the polyfill.
      return h.ui.bot.stop();
    })();
    // Global shutdown intentionally cancels the final offset API too; it must be AbortError, not TypeError.
    if (stop === "shutdown") await assert.rejects(stopping, { name: "AbortError" }); else await stopping;
    await started;
    assert.equal(h.ui.bot.isRunning(), false); assert.equal(pollingSignal!.aborted, true);
    assert.ok([...tracked.values()].every(listeners => listeners.size === 0));
    assert.equal(getEventListeners(shutdownSignal, "abort").length, 0);
    assert.equal(getEventListeners(pollingSignal!, "abort").length, 0);
    const count = h.calls.length; h.ui.abortPendingOperations(); await h.ui.dispose(50);
    await sleep(10); assert.equal(h.calls.length, count);
  });

test("approval callback invokes manager.approve synchronously once routed and never after abortPendingOperations", async t => {
  const sendProbe = (h: ReturnType<typeof mockTelegram>, onRead?: (count: number) => void) => {
    let reads = 0;
    const update = {
      update_id: 9000,
      callback_query: {
        id: "cb-probe", chat_instance: "test",
        from: { id: 1, is_bot: false, first_name: "test", language_code: "en" },
        get data() {
          reads++;
          onRead?.(reads);
          return "p:deadbeef:0";
        },
        message: { message_id: 1, date: 0, chat: { id: 1, type: "private" }, text: "approval" },
      },
    } as unknown as Update;
    return { promise: h.ui.bot.handleUpdate(update), reads: () => reads };
  };
  // Positive control: without cancellation, approve is called once and callback is acknowledged.
  const control = mockTelegram(t);
  let controlApproveCalls = 0;
  t.mock.method(control.manager, "approve", async () => { controlApproveCalls++; return true; });
  const baseline = sendProbe(control);
  await baseline.promise;
  assert.equal(controlApproveCalls, 1);
  assert.ok(control.calls.some(c => c.method === "answerCallbackQuery"));
  const totalReads = baseline.reads();
  assert.ok(totalReads >= 2);
  // Deterministic barrier at every callback_query.data read, including handler entry right before domain routers.
  for (let targetRead = 1; targetRead <= totalReads; targetRead++) {
    const h = mockTelegram(t);
    let aborted = false, approvedAfterAbort = false, approveCalls = 0;
    t.mock.method(h.manager, "approve", async () => {
      approveCalls++;
      if (aborted) approvedAfterAbort = true;
      return true;
    });
    let abortScheduled = Promise.resolve();
    const probe = sendProbe(h, count => {
      if (count === targetRead) {
        abortScheduled = new Promise<void>(resolve => queueMicrotask(() => {
          aborted = true;
          h.ui.abortPendingOperations();
          resolve();
        }));
      }
    });
    await Promise.all([probe.promise, abortScheduled]);
    assert.equal(approvedAfterAbort, false, `approve ran after abort triggered at data read #${targetRead}/${totalReads}`);
    if (targetRead === totalReads) {
      // The final read occurs inside callback_query:data right before domain dispatch; synchronous routing
      // reaches manager.approve on the same turn, before the queued microtask aborts.
      assert.equal(approveCalls, 1, "expected synchronous dispatch on the final data read");
    }
  }
});

test("rejected skill-nudge deliveries do not execute or retain pending delivery work or flights when queue is full", async t => {
  const host = {
    shutdownSignal: new AbortController().signal,
    isTopicDeleted: () => false,
    getFinalJob: () => undefined,
    deliver: () => false,
  } as unknown as TelegramUiHost;
  const skillsUi = createSkillsUi(host, {
    skillProposals: { list: () => ({ kind: "ok", proposals: [] }), show: () => ({ kind: "error", error: "missing", message: "" }), approve: () => ({ kind: "error", error: "missing", message: "" }), reject: () => ({ kind: "error", error: "missing", message: "" }) },
  });
  for (let i = 0; i < 200; i++) {
    skillsUi.handleNudgeEvent({ kind: "skill-nudge", chatKey: "1", sessionId: "s1", reason: "complex_workflow", completedTools: 6, failedTools: 0 });
  }
  assert.equal(skillsUi.inFlightCount(), 0);
  t.mock.method(console, "log", () => {});
  const h = mockTelegram(t, {}, "normal", { api: method => method === "sendMessage" ? new Promise(() => {}) : undefined });
  for (let i = 0; i < MAX_PENDING_DELIVERIES; i++) {
    h.manager["emit"]({ kind: "notice", chatKey: "1:" + (10 + i % 16), code: "stallAborted" });
  }
  await until(() => h.ui.outputQueueStats().deliveries === MAX_PENDING_DELIVERIES);
  const snapshotSpy = t.mock.method(h.manager, "snapshot");
  for (let i = 0; i < 200; i++) {
    h.manager["emit"]({ kind: "skill-nudge", chatKey: "1", sessionId: "s1", reason: "complex_workflow", completedTools: 6, failedTools: 0 });
  }
  assert.equal(snapshotSpy.mock.callCount(), 0);
  assert.equal(h.ui.outputQueueStats().deliveries, MAX_PENDING_DELIVERIES);
  await h.ui.dispose(50);
  assert.equal(h.ui.outputQueueStats().deliveries, 0);
});
