import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Update } from "grammy/types";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { DeletedTopicError } from "../src/telegram/ui-host.js";
import { sleep, until } from "./helpers.js";
import { mockTelegram } from "./telegram-helpers.js";

function makeTurn() {
  const tracker = new TurnTracker(() => {}, () => {});
  return { tracker, turn: tracker.register("s1", 1) };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("normal single-chunk reply without displacement edits in place without delete or resend", async () => {
  const { turn } = makeTurn();
  const sends: Array<{ id: number; text: string; mode?: "HTML" }> = [];
  const edits: Array<{ id: number; text: string; mode?: "HTML" }> = [];
  const deletes: number[] = [];
  let nextId = 10;
  let seq = 0, anchorSeq = 0;

  const renderer = new ProgressRenderer({
    send: async (text, mode) => {
      const id = nextId++;
      seq++;
      anchorSeq = seq;
      sends.push({ id, text, mode });
      return id;
    },
    edit: async (id, text, mode) => { edits.push({ id, text, mode }); },
    delete: async id => { deletes.push(id); return true; },
    isDisplaced: () => seq > anchorSeq,
  }, turn, 60000, "zh");

  await until(() => sends.length === 1);
  turn.currentSegmentText = "step 1";
  renderer.flush();
  await until(() => edits.length === 1);
  assert.equal(edits[0]!.id, 10);

  turn.currentSegmentText = "final short answer";
  await renderer.finish(turn, "completed");

  assert.equal(sends.length, 1);
  assert.deepEqual(deletes, []);
  assert.equal(edits.length, 2);
  assert.deepEqual(edits[1], { id: 10, text: "final short answer", mode: "HTML" });
});

test("displaced during execution re-anchors once at bottom and resumes in-place edits", async () => {
  const { turn } = makeTurn();
  const events: string[] = [];
  let nextId = 10;
  let seq = 0, anchorSeq = 0;

  const renderer = new ProgressRenderer({
    send: async text => {
      const id = nextId++;
      seq++;
      anchorSeq = seq;
      events.push(`send:${id}:${text.split("\n")[0]}`);
      return id;
    },
    edit: async (id, text) => { events.push(`edit:${id}:${text.split("\n")[0]}`); },
    delete: async id => { events.push(`delete:${id}`); return true; },
    isDisplaced: () => seq > anchorSeq,
  }, turn, 60000, "zh");

  await until(() => events.length === 1);
  assert.equal(events[0], "send:10:处理中…");

  // External message pushes the progress bar upward even when status text has not changed.
  seq++;
  renderer.flush();
  await until(() => events.length === 3);
  assert.deepEqual(events.slice(1, 3), ["delete:10", "send:11:处理中…"]);

  // Subsequent flush without new external messages edits the re-anchored message in place.
  turn.currentSegmentText = "working...";
  renderer.flush();
  await until(() => events.length === 4);
  assert.equal(events[3], "edit:11:处理中…");

  // Another flush with unchanged text is a no-op (no duplicate sends/edits).
  renderer.flush();
  await sleep(20);
  assert.equal(events.length, 4);

  // Finish while anchored edits the re-anchored message in place.
  await renderer.finish(turn, "completed");
  assert.equal(events.length, 5);
  assert.equal(events[4], "edit:11:working...");
});

test("delete failure during flush does not block re-anchoring at bottom", async () => {
  const { turn } = makeTurn();
  const sends: number[] = [];
  const deletes: number[] = [];
  let nextId = 20;
  let seq = 0, anchorSeq = 0;

  const renderer = new ProgressRenderer({
    send: async () => {
      const id = nextId++;
      seq++;
      anchorSeq = seq;
      sends.push(id);
      return id;
    },
    edit: async () => {},
    delete: async id => { deletes.push(id); return false; },
    isDisplaced: () => seq > anchorSeq,
  }, turn, 60000, "zh");

  await until(() => sends.length === 1);
  seq++;
  turn.currentSegmentText = "continued";
  renderer.flush();
  await until(() => sends.length === 2);

  assert.deepEqual(deletes, [20]);
  assert.deepEqual(sends, [20, 21]);
  await renderer.dispose();
});

for (const kind of ["approval", "question"] as const) {
  test(`does not re-anchor below card while waiting for ${kind}, then re-anchors once resolved`, async () => {
    const { turn } = makeTurn();
    const events: string[] = [];
    let nextId = 30;
    let seq = 0, anchorSeq = 0;

    const renderer = new ProgressRenderer({
      send: async () => {
        const id = nextId++;
        seq++;
        anchorSeq = seq;
        events.push(`send:${id}`);
        return id;
      },
      edit: async (id, text) => { events.push(`edit:${id}:${text.split("\n")[0]}`); },
      delete: async id => { events.push(`delete:${id}`); return true; },
      isDisplaced: () => seq > anchorSeq,
    }, turn, 60000, "zh");

    await until(() => events.length === 1);
    seq++;
    if (kind === "approval") turn.pendingApprovals.add("a1");
    else turn.pendingQuestions.add("q1");

    renderer.flush();
    await until(() => events.length === 2);
    assert.ok(events[1]!.startsWith("edit:30:"), `expected in-place edit while waiting for ${kind}, got ${events[1]}`);
    assert.ok(!events.some(e => e.startsWith("delete:")));

    // Once resolved, the next flush re-anchors below the card.
    turn.pendingApprovals.clear();
    turn.pendingQuestions.clear();
    turn.currentSegmentText = "resumed";
    renderer.flush();
    await until(() => events.length === 4);
    assert.deepEqual(events.slice(2, 4), ["delete:30", "send:31"]);
    await renderer.dispose();
  });
}

for (const deleteSucceeds of [true, false] as const) {
  test(`race: approval arriving during flush delete does not send progress bar below card (delete=${deleteSucceeds})`, async () => {
    const { turn } = makeTurn();
    const events: string[] = [];
    const gate = deferred<boolean>();
    let nextId = 35;
    let seq = 0, anchorSeq = 0;

    const renderer = new ProgressRenderer({
      send: async () => {
        const id = nextId++;
        seq++;
        anchorSeq = seq;
        events.push(`send:${id}`);
        return id;
      },
      edit: async (id, text) => { events.push(`edit:${id}:${text.split("\n")[0]}`); },
      delete: async id => {
        events.push(`delete-start:${id}`);
        return gate.promise;
      },
      isDisplaced: () => seq > anchorSeq,
    }, turn, 60000, "zh");

    await until(() => events.length === 1);
    seq++;
    renderer.flush();
    await until(() => events.includes("delete-start:35"));

    // Approval arrives while delete is in flight.
    turn.pendingApprovals.add("a1");
    seq++;
    gate.resolve(deleteSucceeds);
    await renderer["work"];

    // Must NOT have sent a new progress bar below the approval card.
    assert.equal(events.filter(e => e.startsWith("send:")).length, 1);
    if (!deleteSucceeds) {
      assert.ok(events.some(e => e.startsWith("edit:35:等待")));
    }

    // Another flush while still waiting must still defer creating a new progress bar.
    renderer.flush();
    await renderer["work"];
    assert.equal(events.filter(e => e.startsWith("send:")).length, 1);

    // Once approval resolves, next flush creates/re-anchors the progress bar below the card.
    turn.pendingApprovals.clear();
    turn.currentSegmentText = "after approval";
    renderer.flush();
    await renderer["work"];
    assert.equal(events.filter(e => e.startsWith("send:")).length, 2);
    await renderer.dispose();
  });
}

test("race: finish called during flush delete skips intermediate re-anchor send and delivers final once", async () => {
  const { turn } = makeTurn();
  const sends: Array<{ id: number; text: string; mode?: "HTML" }> = [];
  const edits: number[] = [];
  const gate = deferred<boolean>();
  let nextId = 38;
  let seq = 0, anchorSeq = 0;

  const renderer = new ProgressRenderer({
    send: async (text, mode) => {
      const id = nextId++;
      seq++;
      anchorSeq = seq;
      sends.push({ id, text, mode });
      return id;
    },
    edit: async id => { edits.push(id); },
    delete: () => gate.promise,
    isDisplaced: () => seq > anchorSeq,
  }, turn, 60000, "zh");

  await until(() => sends.length === 1);
  seq++;
  renderer.flush();
  await sleep(10);

  turn.currentSegmentText = "done now";
  const finishing = renderer.finish(turn, "completed");
  gate.resolve(true);
  await finishing;

  // Initial progress bar + single final reply only (no intermediate re-anchor bar).
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[1], { id: 39, text: "done now", mode: "HTML" });
  assert.deepEqual(edits, []);
});

test("race: dispose during flush delete stops cleanly without sending any replacement", async () => {
  const { turn } = makeTurn();
  const sends: number[] = [];
  const gate = deferred<boolean>();
  let nextId = 45;
  let seq = 0, anchorSeq = 0;

  const renderer = new ProgressRenderer({
    send: async () => {
      const id = nextId++;
      seq++;
      anchorSeq = seq;
      sends.push(id);
      return id;
    },
    edit: async () => {},
    delete: () => gate.promise,
    isDisplaced: () => seq > anchorSeq,
  }, turn, 60000, "zh");

  await until(() => sends.length === 1);
  seq++;
  renderer.flush();
  await sleep(10);

  await renderer.dispose();
  gate.resolve(true);
  await sleep(10);
  assert.deepEqual(sends, [45]);
});

test("displaced finish deletes old progress bar and sends single short reply at bottom (including HTML->plain retry)", async () => {
  const { turn } = makeTurn();
  const sends: Array<{ id: number; text: string; mode?: "HTML" }> = [];
  const edits: Array<{ id: number; text: string }> = [];
  const deletes: number[] = [];
  let nextId = 40;
  let seq = 0, anchorSeq = 0;
  let rejectFirstHtml = true;

  const renderer = new ProgressRenderer({
    send: async (text, mode) => {
      if (mode === "HTML" && rejectFirstHtml) {
        rejectFirstHtml = false;
        throw { error_code: 400, description: "Bad Request: can't parse entities" };
      }
      const id = nextId++;
      seq++;
      anchorSeq = seq;
      sends.push({ id, text, mode });
      return id;
    },
    edit: async (id, text) => { edits.push({ id, text }); },
    delete: async id => { deletes.push(id); return true; },
    isDisplaced: () => seq > anchorSeq,
  }, turn, 60000, "zh");

  await until(() => sends.length === 1);
  seq++;
  turn.currentSegmentText = "**done**";
  await renderer.finish(turn, "completed");

  assert.deepEqual(deletes, [40]);
  assert.deepEqual(edits, []);
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[1], { id: 41, text: "**done**", mode: undefined });
});

for (const mode of ["returns-false", "throws", "missing"] as const) {
  test(`displaced finish falls back to editing old progress bar to progressSummary when delete ${mode}`, async () => {
    const { turn } = makeTurn();
    const sends: Array<{ id: number; text: string; mode?: "HTML" }> = [];
    const edits: Array<{ id: number; text: string; mode?: "HTML" }> = [];
    let nextId = 50;
    let seq = 0, anchorSeq = 0;

    const renderer = new ProgressRenderer({
      send: async (text, parseMode) => {
        const id = nextId++;
        seq++;
        anchorSeq = seq;
        sends.push({ id, text, mode: parseMode });
        return id;
      },
      edit: async (id, text, parseMode) => { edits.push({ id, text, mode: parseMode }); },
      delete: mode === "missing" ? undefined : async () => {
        if (mode === "throws") throw Object.assign(new Error("Bad Request: message can't be deleted"), { error_code: 400 });
        return false;
      },
      isDisplaced: () => seq > anchorSeq,
    }, turn, 60000, "zh");

    await until(() => sends.length === 1);
    seq++;
    turn.currentSegmentText = "final bottom reply";
    await renderer.finish(turn, "completed");

    assert.equal(edits.length, 1);
    assert.equal(edits[0]!.id, 50);
    assert.match(edits[0]!.text, /已完成.*共 1 段输出/);
    assert.equal(edits[0]!.mode, undefined);
    assert.equal(sends.length, 2);
    assert.deepEqual(sends[1], { id: 51, text: "final bottom reply", mode: "HTML" });
  });
}

test("displaced finish still delivers final reply when both delete and fallback edit fail (including 429 without stalling)", async () => {
  const { turn } = makeTurn();
  const sends: Array<{ id: number; text: string; mode?: "HTML" }> = [];
  let nextId = 60;
  let seq = 0, anchorSeq = 0;

  const renderer = new ProgressRenderer({
    send: async (text, mode) => {
      const id = nextId++;
      seq++;
      anchorSeq = seq;
      sends.push({ id, text, mode });
      return id;
    },
    edit: async () => {
      throw { error_code: 429, parameters: { retry_after: 60 }, description: "Too Many Requests" };
    },
    delete: async () => false,
    isDisplaced: () => seq > anchorSeq,
  }, turn, 60000, "zh");

  await until(() => sends.length === 1);
  seq++;
  turn.currentSegmentText = "still delivered";
  const started = Date.now();
  await renderer.finish(turn, "completed");

  assert.ok(Date.now() - started < 1000, "fallback edit 429 must not stall final delivery");
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[1], { id: 61, text: "still delivered", mode: "HTML" });
});

for (const length of [3800, 3801] as const) {
  test(`displaced finish 3800/3801 boundary: length=${length}`, async () => {
    const { turn } = makeTurn();
    const sends: string[] = [];
    const edits: string[] = [];
    const deletes: number[] = [];
    let nextId = 70;
    let seq = 0, anchorSeq = 0;

    const renderer = new ProgressRenderer({
      send: async text => {
        const id = nextId++;
        seq++;
        anchorSeq = seq;
        sends.push(text);
        return id;
      },
      edit: async (_id, text) => { edits.push(text); },
      delete: async id => { deletes.push(id); return true; },
      isDisplaced: () => seq > anchorSeq,
    }, turn, 60000, "zh");

    await until(() => sends.length === 1);
    seq++;
    turn.currentSegmentText = "a".repeat(length);
    await renderer.finish(turn, "completed");

    if (length === 3800) {
      assert.deepEqual(deletes, [70]);
      assert.deepEqual(edits, []);
      assert.equal(sends.length, 2);
    } else {
      assert.deepEqual(deletes, []);
      assert.equal(edits.length, 1);
      assert.match(edits[0]!, /已完成.*共 1 段输出/);
      assert.equal(sends.length, 2);
    }
  });
}

for (const phase of ["delete", "fallback-edit"] as const) {
  for (const kind of ["deleted-topic", "thread-not-found"] as const) {
    test(`terminal error (${kind}) during displaced finish ${phase} terminates without sending final reply`, async () => {
      const { turn } = makeTurn();
      const sends: string[] = [];
      let nextId = 80;
      let seq = 0, anchorSeq = 0;
      const err = kind === "deleted-topic"
        ? new DeletedTopicError()
        : { error_code: 400, description: "Bad Request: message thread not found" };

      const renderer = new ProgressRenderer({
        send: async text => {
          const id = nextId++;
          seq++;
          anchorSeq = seq;
          sends.push(text);
          return id;
        },
        edit: async () => { if (phase === "fallback-edit") throw err; },
        delete: async () => { if (phase === "delete") throw err; return false; },
        isDisplaced: () => seq > anchorSeq,
      }, turn, 60000, "zh");

      await until(() => sends.length === 1);
      seq++;
      turn.currentSegmentText = "must not be sent";
      await renderer.finish(turn, "completed");

      assert.equal(sends.length, 1);
      assert.equal(renderer["terminated"], true);
    });
  }
}

test("bot integration: normal single reply edits in place; mid-turn user message triggers delete and resend at bottom", async t => {
  const h = mockTelegram(t);

  await h.message("hello");
  await until(() => h.calls.some(c => c.method === "editMessageText" && String(c.payload.text).includes("hello-start-end")));
  assert.equal(h.calls.filter(c => c.method === "deleteMessage").length, 0);
  assert.equal(h.calls.filter(c => c.method === "sendMessage").length, 1);

  h.calls.length = 0;

  await h.message("A");
  await until(() => h.calls.some(c => c.method === "sendMessage") && h.manager.snapshot("1").turn?.currentSegmentText === "A-start");
  const initialProgressId = h.lastId();

  await h.message("B");
  await until(() => h.calls.some(c => c.method === "sendMessage" && String(c.payload.text).includes("B-start-end")));

  const deleted = h.calls.filter(c => c.method === "deleteMessage");
  assert.ok(deleted.some(c => c.payload.message_id === initialProgressId), "expected old progress bar to be deleted");
  const finalSend = h.calls.filter(c => c.method === "sendMessage").at(-1)!;
  assert.match(String(finalSend.payload.text), /A-start-end[\s\S]*B-start-end/);
});

test("bot race #1: user message arriving while initial progress sendMessage is in flight is not swallowed by anchorSeq", async t => {
  const sendGate = deferred<void>();
  let progressSendStarted = false;
  const h = mockTelegram(t, {}, "phase2", {
    api: async method => {
      if (method === "sendMessage" && !progressSendStarted) {
        progressSendStarted = true;
        await sendGate.promise;
      }
      return undefined;
    },
  });

  await h.message("A");
  await until(() => progressSendStarted);

  // User sends steer message while initial progress sendMessage HTTP call is still awaiting response.
  await h.message("B");
  sendGate.resolve();

  await until(() => h.calls.some(c => c.method === "sendMessage" && String(c.payload.text).includes("B-start-end")));
  const sends = h.calls.filter(c => c.method === "sendMessage");
  assert.ok(sends.length >= 2, "final reply must be sent at the bottom rather than editing above the steer message");
  assert.equal(h.calls.filter(c => c.method === "deleteMessage").length, 1);
});

test("bot race #2: in-flight ordered notice ahead of finish() triggers bottom resend instead of stale in-place edit", async t => {
  const noticeGate = deferred<void>();
  let noticeInFlight = false;
  let progressId = 0;

  const h = mockTelegram(t, {}, "phase2", {
    api: async (method, payload) => {
      if (method === "sendMessage" && progressId > 0 && !noticeInFlight) {
        noticeInFlight = true;
        await noticeGate.promise;
      }
      return undefined;
    },
  });

  await h.message("hold");
  await until(() => h.calls.some(c => c.method === "sendMessage") && Boolean(h.manager.snapshot("1").turn?.currentSegmentText));
  progressId = h.lastId();

  // Queue an ordered bot notice on the same chat whose HTTP response is still in flight.
  h.manager["emit"]({ kind: "notice", chatKey: "1", code: "authNotice" });
  await until(() => noticeInFlight);

  // Finish the turn while the notice is still in flight (chatActivity has not incremented yet).
  const sid = h.manager.snapshot("1").state.activeSessionId!;
  await h.transports.at(-1)!.send({ jsonrpc: "2.0", id: "finish-race2", method: "test/finish", params: { sessionId: sid } });
  await until(() => !h.manager.snapshot("1").turn && (h.ui.outputQueueStats().depths.get("1") ?? 0) >= 2);

  // Release the notice; finish() must re-evaluate displacement inside ordered() and resend at the bottom.
  noticeGate.resolve();
  await until(() => h.calls.some(c => c.method === "deleteMessage" && c.payload.message_id === progressId));
  await until(() => h.calls.filter(c => c.method === "sendMessage").length >= 3);

  const sends = h.calls.filter(c => c.method === "sendMessage");
  assert.equal(String(sends.at(-1)!.payload.text), "partial");
  assert.ok(!h.calls.some(c => c.method === "editMessageText" && c.payload.message_id === progressId && String(c.payload.text).includes("partial")));
});

test("bot integration: approval card stays at bottom across refresh, then final reply deletes old progress bar and sends below card", async t => {
  const h = mockTelegram(t);

  await h.message("permission");
  await until(() => h.calls.filter(c => c.method === "sendMessage").length >= 2);

  const progressMsgId = h.lastId() - 1;
  const approvalMsgId = h.lastId();
  const approvalSend = h.calls.filter(c => c.method === "sendMessage")[1]!;
  const buttons = (approvalSend.payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
  const approveData = buttons[0]![0]!.callback_data;

  // Wait past one 1.5s flush tick while approval is pending to prove progress bar does NOT re-anchor below the card.
  await until(() => h.calls.some(c => c.method === "editMessageText" && c.payload.message_id === progressMsgId), 2500);
  assert.equal(h.calls.filter(c => c.method === "deleteMessage").length, 0);
  assert.equal(h.calls.filter(c => c.method === "sendMessage").length, 2);

  await h.callback(approveData, approvalMsgId);
  await until(() => h.calls.some(c => c.method === "sendMessage" && String(c.payload.text) === "approved"));

  assert.ok(h.calls.some(c => c.method === "deleteMessage" && c.payload.message_id === progressMsgId));
  const sends = h.calls.filter(c => c.method === "sendMessage");
  assert.equal(String(sends.at(-1)!.payload.text), "approved");
});

test("bot integration: callback_query, typing, unauthorized, and service messages do not displace anchored progress bar", async t => {
  const h = mockTelegram(t);

  await h.message("hold");
  await until(() => h.calls.some(c => c.method === "sendMessage") && Boolean(h.manager.snapshot("1").turn?.currentSegmentText));
  const progressId = h.lastId();

  // 1. Callback query that only answers (no new message sent).
  await h.callback("unknown:noop", progressId);
  // 2. Unauthorized message targeting the SAME chat id (1) with a disallowed sender.
  await h.ui.bot.handleUpdate({
    update_id: 99998,
    message: {
      message_id: 99998,
      date: 0,
      chat: { id: 1, type: "private" },
      from: { id: 999, is_bot: false, first_name: "intruder" },
      text: "intruder",
    },
  } as Update);
  // 3. Service message (e.g. forum_topic_created).
  await h.ui.bot.handleUpdate({
    update_id: 99999,
    message: {
      message_id: 99999,
      date: 0,
      chat: { id: 1, type: "private" },
      from: { id: 1, is_bot: false, first_name: "test" },
      forum_topic_created: { name: "t", icon_color: 0 },
    },
  } as Update);
  // 4. Async typing indicator.
  h.manager["emit"]({ kind: "async-typing", chatKey: "1" });
  await until(() => h.calls.some(c => c.method === "sendChatAction"));

  const sid = h.manager.snapshot("1").state.activeSessionId!;
  await h.transports.at(-1)!.send({ jsonrpc: "2.0", id: "finish-negative", method: "test/finish", params: { sessionId: sid } });
  await until(() => !h.manager.snapshot("1").turn);
  await until(() => h.calls.some(c => c.method === "editMessageText" && c.payload.message_id === progressId && String(c.payload.text) === "partial"));

  assert.equal(h.calls.filter(c => c.method === "deleteMessage").length, 0);
  assert.equal(h.calls.filter(c => c.method === "sendMessage").length, 1);
});

for (const mediaCase of ["document", "photo", "audio", "photo-fallback"] as const) {
  test(`bot integration: sendFiles (${mediaCase}) itself bumps chatActivity after progress anchor`, async t => {
    const uploadGate = deferred<void>();
    let uploadStarted = false;
    const expectedMethod = mediaCase === "audio" ? "sendAudio" : mediaCase === "photo" ? "sendPhoto" : "sendDocument";
    const h = mockTelegram(t, {}, "phase2", {
      api: async method => {
        if (mediaCase === "photo-fallback" && method === "sendPhoto") {
          throw { error_code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" };
        }
        if (method === expectedMethod && !uploadStarted) {
          uploadStarted = true;
          await uploadGate.promise;
        }
        return undefined;
      },
    });
    const filename = mediaCase === "document" ? "note.txt" : mediaCase === "audio" ? "clip.mp3" : "pic.png";
    writeFileSync(join(h.cwd, filename), "dummy-bytes", "utf8");

    // Trigger /send and pause its media upload before completion.
    const sendCmd = h.message(`/send ${filename}`);
    await until(() => uploadStarted);

    // Start a turn directly via manager.prompt (no user message) so progress anchors AFTER the /send command.
    await h.manager.prompt("1", "hold");
    await until(() => h.calls.some(c => c.method === "sendMessage") && Boolean(h.manager.snapshot("1").turn?.currentSegmentText));
    const progressId = h.lastId();

    // Release ONLY the media upload (no user message and no sendMessage occur after progressId).
    uploadGate.resolve();
    await sendCmd;

    const sid = h.manager.snapshot("1").state.activeSessionId!;
    await h.transports.at(-1)!.send({ jsonrpc: "2.0", id: "finish-media-" + mediaCase, method: "test/finish", params: { sessionId: sid } });
    await until(() => !h.manager.snapshot("1").turn);
    await until(() => h.calls.some(c => c.method === "deleteMessage" && c.payload.message_id === progressId));
    assert.ok(h.calls.some(c => c.method === expectedMethod));
  });
}

test("bot integration: deleteMessage 400 degrades gracefully to progressSummary edit and still sends final reply at bottom", async t => {
  const h = mockTelegram(t, {}, "phase2", {
    api: method => {
      if (method === "deleteMessage") {
        throw { error_code: 400, description: "Bad Request: message can't be deleted for everyone" };
      }
      return undefined;
    },
  });

  await h.message("A");
  await until(() => h.calls.some(c => c.method === "sendMessage") && h.manager.snapshot("1").turn?.currentSegmentText === "A-start");
  const initialProgressId = h.lastId();

  await h.message("B");
  await until(() => h.calls.some(c => c.method === "sendMessage" && String(c.payload.text).includes("B-start-end")));

  const summaryEdit = h.calls.find(c => c.method === "editMessageText" &&
    c.payload.message_id === initialProgressId && /已完成.*共 1 段输出/.test(String(c.payload.text)));
  assert.ok(summaryEdit, "expected fallback progressSummary edit on old progress message");

  const finalSend = h.calls.filter(c => c.method === "sendMessage").at(-1)!;
  assert.match(String(finalSend.payload.text), /A-start-end[\s\S]*B-start-end/);
});

test("bot integration: cross-topic isolation prevents displacement in another topic", async t => {
  const h = mockTelegram(t, {}, "phase2", { hasTopicsEnabled: true });
  const sampleFile = join(h.cwd, "note.txt");
  writeFileSync(sampleFile, "hello file", "utf8");

  await h.message("hold", 1, "private", 200);
  await until(() => h.calls.some(c => c.method === "sendMessage" && c.payload.message_thread_id === 200) &&
    Boolean(h.manager.snapshot("1:200").turn?.currentSegmentText));
  const topicProgressId = h.lastId();

  // Activity in main chat must NOT displace topic 200's progress bar.
  await h.message("/send note.txt", 1, "private");
  await until(() => h.calls.some(c => c.method === "sendDocument"));

  const topicSid = h.manager.snapshot("1:200").state.activeSessionId!;
  await h.transports.at(-1)!.send({ jsonrpc: "2.0", id: "finish-topic", method: "test/finish", params: { sessionId: topicSid } });
  await until(() => !h.manager.snapshot("1:200").turn);
  await until(() => h.calls.some(c => c.method === "editMessageText" && c.payload.message_id === topicProgressId));

  assert.equal(h.calls.filter(c => c.method === "deleteMessage").length, 0);
});

test("bot race #3: media upload completing while finish() in-place edit is in flight triggers delete and bottom resend", async t => {
  const uploadGate = deferred<void>();
  const editGate = deferred<void>();
  let uploadStarted = false;
  let editStarted = false;
  let progressId = 0;

  const h = mockTelegram(t, {}, "phase2", {
    api: async (method, payload) => {
      if (method === "sendDocument" && !uploadStarted) {
        uploadStarted = true;
        await uploadGate.promise;
      }
      if (method === "editMessageText" && progressId > 0 && payload.message_id === progressId && !editStarted) {
        editStarted = true;
        await editGate.promise;
      }
      return undefined;
    },
  });
  writeFileSync(join(h.cwd, "late.txt"), "late upload", "utf8");

  // 1. Start /send upload and pause it before sendDocument resolves.
  const sendCmd = h.message("/send late.txt");
  await until(() => uploadStarted);

  // 2. Start turn directly so progress bar anchors AFTER /send user command.
  await h.manager.prompt("1", "hold");
  await until(() => h.calls.some(c => c.method === "sendMessage") && Boolean(h.manager.snapshot("1").turn?.currentSegmentText));
  progressId = h.lastId();

  // 3. Finish turn: finish() acquires output lock, sees not displaced, and begins in-place editMessageText.
  const sid = h.manager.snapshot("1").state.activeSessionId!;
  await h.transports.at(-1)!.send({ jsonrpc: "2.0", id: "finish-race3", method: "test/finish", params: { sessionId: sid } });
  await until(() => editStarted);

  // 4. Upload completes while in-place edit is in flight (bumps chatActivity below progressId).
  uploadGate.resolve();
  await sendCmd;

  // 5. Release the edit; finish() must detect post-edit displacement, delete progressId, and send final reply at bottom.
  editGate.resolve();
  await until(() => h.calls.some(c => c.method === "deleteMessage" && c.payload.message_id === progressId));
  await until(() => h.calls.filter(c => c.method === "sendMessage").length >= 2);

  const sends = h.calls.filter(c => c.method === "sendMessage");
  assert.equal(String(sends.at(-1)!.payload.text), "partial");
});

test("bot integration: flush() 429 retry does not hold chat output queue or block subsequent notices", async t => {
  let edit429Triggered = false;
  const h = mockTelegram(t, {}, "phase2", {
    api: method => {
      if (method === "editMessageText" && !edit429Triggered) {
        edit429Triggered = true;
        throw { error_code: 429, parameters: { retry_after: 5 }, description: "Too Many Requests" };
      }
      return undefined;
    },
  });

  await h.message("hold");
  await until(() => h.calls.some(c => c.method === "sendMessage") && Boolean(h.manager.snapshot("1").turn?.currentSegmentText));

  // Wait for the first periodic flush edit to hit 429 (sleeping 5s outside ordered queue).
  await until(() => edit429Triggered, 2500);

  // A queued notice must be delivered promptly without waiting for the 5s 429 sleep.
  const started = Date.now();
  h.manager["emit"]({ kind: "notice", chatKey: "1", code: "authNotice" });
  await until(() => h.calls.filter(c => c.method === "sendMessage").length >= 2, 1000);
  assert.ok(Date.now() - started < 1000, "notice must not be head-of-line blocked by flush 429 retry");
});

for (const kind of ["approval", "question"] as const) {
  test(`race: re-anchor send hitting 429 does not create progress bar below ${kind} card arriving during backoff`, async () => {
    const { turn } = makeTurn();
    const sends: number[] = [];
    const deletes: number[] = [];
    let nextId = 90;
    let seq = 0, anchorSeq = 0;
    let trigger429 = true;
    let hit429 = false;

    const renderer = new ProgressRenderer({
      send: async () => {
        if (sends.length === 1 && trigger429) {
          trigger429 = false;
          hit429 = true;
          throw { error_code: 429, parameters: { retry_after: 0.05 }, description: "Too Many Requests" };
        }
        const id = nextId++;
        seq++;
        anchorSeq = seq;
        sends.push(id);
        return id;
      },
      edit: async () => {},
      delete: async id => { deletes.push(id); return true; },
      isDisplaced: () => seq > anchorSeq,
    }, turn, 60000, "zh");

    await until(() => sends.length === 1);
    seq++;
    renderer.flush();
    await until(() => hit429);

    // Card arrives during the 50ms 429 retry backoff.
    seq++;
    if (kind === "approval") turn.pendingApprovals.add("a1");
    else turn.pendingQuestions.add("q1");

    await renderer["work"];
    assert.deepEqual(deletes, [90]);
    assert.deepEqual(sends, [90], `must not send replacement progress bar below pending ${kind} card after 429 retry`);

    // Once pending state clears, the next flush creates the replacement progress bar cleanly below the card.
    turn.pendingApprovals.clear();
    turn.pendingQuestions.clear();
    turn.currentSegmentText = "resumed after card";
    renderer.flush();
    await renderer["work"];
    assert.deepEqual(sends, [90, 91]);
    await renderer.dispose();
  });
}

test("race: finish() called during re-anchor 429 backoff skips stale streaming send and delivers final once", async () => {
  const { turn } = makeTurn();
  const sends: Array<{ id: number; text: string; mode?: "HTML" }> = [];
  const deletes: number[] = [];
  let nextId = 95;
  let seq = 0, anchorSeq = 0;
  let trigger429 = true;
  let hit429 = false;

  const renderer = new ProgressRenderer({
    send: async (text, mode) => {
      if (sends.length === 1 && trigger429) {
        trigger429 = false;
        hit429 = true;
        throw { error_code: 429, parameters: { retry_after: 0.05 }, description: "Too Many Requests" };
      }
      const id = nextId++;
      seq++;
      anchorSeq = seq;
      sends.push({ id, text, mode });
      return id;
    },
    edit: async () => {},
    delete: async id => { deletes.push(id); return true; },
    isDisplaced: () => seq > anchorSeq,
  }, turn, 60000, "zh");

  await until(() => sends.length === 1);
  seq++;
  renderer.flush();
  await until(() => hit429);

  // Turn finishes while re-anchor send is sleeping on 429 retry.
  turn.currentSegmentText = "final after 429";
  await renderer.finish(turn, "completed");

  assert.deepEqual(deletes, [95]);
  assert.equal(sends.length, 2, "must not send an obsolete streaming replacement bar before final reply");
  assert.deepEqual(sends[1], { id: 96, text: "final after 429", mode: "HTML" });
});
