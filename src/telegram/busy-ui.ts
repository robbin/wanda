import { InlineKeyboard, type Context } from "grammy";
import type { BridgeEvent } from "../bridge/session-manager.js";
import { validateCwd } from "../config.js";
import { UiError, UiErrorCode } from "../i18n.js";
import { redactSecrets } from "../logger.js";
import { extractOutboundFiles } from "../bridge/outbound-files.js";
import { renderTables, splitText } from "./formatter.js";
import type { TelegramUiHost } from "./ui-host.js";

export function createBusyUi(host: TelegramUiHost) {
  const queueNotices = new Map<string, Promise<unknown>>();
  const flights = new Set<{ chatKey: string; invalidated: boolean }>();
  const clearChat = (chatKey: string) => { for (const flight of flights) if (flight.chatKey === chatKey) flight.invalidated = true; };
  const formatted = async (chatKey: string, text: string) => {
    for (const chunk of splitText(renderTables(redactSecrets(text))))
      await host.sendFormatted(chunk, (body, mode) => host.sendText(chatKey, body, { parse_mode: mode }));
  };
  const showBackground = async (ctx: Context) => {
    const tasks = host.manager.listBackgroundTasks(host.key(ctx)), keyboard = new InlineKeyboard();
    for (const task of tasks) keyboard.text(host.ct(ctx, "bgCancel", { id: task.id }), "bg:c:" + task.id).row();
    await host.reply(ctx, tasks.length ? host.ct(ctx, "bgList") + "\n" + tasks.map(task =>
      `#${task.id} · ${Math.max(0, Math.round((Date.now() - task.startedAt) / 1000))}s · ${task.promptPreview}`).join("\n") : host.ct(ctx, "bgEmpty"), keyboard);
  };
  const queueKeyboard = (chatKey: string) => {
    const { items, paused } = host.manager.listQueue(chatKey), keyboard = new InlineKeyboard();
    items.forEach((item, i) => keyboard.text(host.tr(chatKey, "queueDelete", { n: i + 1 }), "qu:d:" + item.id).row());
    if (paused) keyboard.text(host.tr(chatKey, "queueResume"), "qu:r");
    if (items.length) keyboard.text(host.tr(chatKey, "queueClear"), "qu:c");
    return keyboard;
  };
  const showQueue = async (ctx: Context) => {
    const chatKey = host.key(ctx), { items, paused } = host.manager.listQueue(chatKey);
    await host.reply(ctx, items.length ? host.tr(chatKey, "queueTitle", { status: host.tr(chatKey, paused ? "queuePaused" : "queueWaiting") }) +
      "\n" + items.map((item, i) => `${i + 1}. ${item.preview}`).join("\n") : host.tr(chatKey, "queueEmpty"), queueKeyboard(chatKey));
  };
  const register = () => {
    host.bot.command("btw", host.safe(async ctx => {
      const question = host.argument(ctx), chatKey = host.key(ctx);
      if (!question) { await host.reply(ctx, host.ct(ctx, "btwUsage")); return; }
      const flight = { chatKey, invalidated: false }; flights.add(flight);
      try {
        const done = host.manager.runSideQuestion(chatKey, question);
        await host.ordered(chatKey, () => host.reply(ctx, host.ct(ctx, "btwWorking")));
        const result = await done;
        const final = host.getFinalJob(chatKey) ?? Promise.resolve(); await final.catch(() => {});
        await host.ordered(chatKey, async () => {
          if (flight.invalidated) return;
          const text = result.status === "ok" ? result.text : host.ct(ctx, result.errorKind === "tool_loop" ? "sideToolLoop" :
            result.status === "timeout" ? "sideTimeout" : result.status === "cancelled" ? "sideCancelled" : "sideFailed");
          await formatted(chatKey, host.ct(ctx, "btwHeader") + "\n\n" + text);
        });
      } finally { flights.delete(flight); }
    }));
    host.bot.command("bg", host.safe(async ctx => {
      const chatKey = host.key(ctx), arg = host.argument(ctx);
      if (!arg || arg === "list") return showBackground(ctx);
      const cancel = /^cancel\s+(#?[a-f0-9]{4}|all)$/i.exec(arg);
      if (cancel) { await host.reply(ctx, host.ct(ctx, "bgCancelResult", { count: host.manager.cancelBackgroundTask(chatKey, cancel[1]!.toLowerCase()) })); return; }
      await host.ordered(chatKey, async () => {
        const task = host.manager.startBackgroundTask(chatKey, arg);
        await host.reply(ctx, host.ct(ctx, "bgStarted", { id: task.id, preview: task.promptPreview }),
          new InlineKeyboard().text(host.ct(ctx, "bgCancel", { id: task.id }), "bg:c:" + task.id));
      });
    }));
    host.bot.callbackQuery(/^bg:c:[a-f0-9]{4}$/, host.safe(async ctx => {
      const count = host.manager.cancelBackgroundTask(host.key(ctx), ctx.callbackQuery!.data!.slice(5));
      await ctx.answerCallbackQuery({ text: host.ct(ctx, "bgCancelResult", { count }) });
    }));
    host.bot.command("queue", host.safe(async ctx => {
      const chatKey = host.key(ctx), arg = host.argument(ctx);
      if (!arg || arg === "list") return showQueue(ctx);
      if (arg === "clear") { host.manager.clearQueue(chatKey); return showQueue(ctx); }
      if (arg === "resume") { host.manager.resumeQueue(chatKey); return showQueue(ctx); }
      const del = /^(?:del|remove)\s+(\d+)$/.exec(arg);
      if (del) { host.manager.removeQueuedTask(chatKey, Number(del[1])); return showQueue(ctx); }
      const result = await host.manager.enqueueTask(chatKey, arg);
      if (result?.item) await host.reply(ctx, host.ct(ctx, "queueAdded", { position: result.position, preview: result.item.preview }),
        new InlineKeyboard().text(host.ct(ctx, "queueView"), "qu:l").text(host.ct(ctx, "queueDelete", { n: result.position }), "qu:d:" + result.item.id));
    }));
    host.bot.callbackQuery(/^qu:(?:[lrc]|d:[a-f0-9]{8})$/, host.safe(async ctx => {
      const key = host.key(ctx), data = ctx.callbackQuery!.data!;
      if (data === "qu:c") host.manager.clearQueue(key);
      else if (data === "qu:r") host.manager.resumeQueue(key);
      else if (data.startsWith("qu:d:")) host.manager.removeQueuedTask(key, data.slice(5));
      await ctx.answerCallbackQuery(); await showQueue(ctx);
    }));
  };
  const handleEvent = (e: BridgeEvent): boolean => {
    if (e.kind === "bg-done") {
      const flight = { chatKey: e.chatKey, invalidated: false }; flights.add(flight);
      const final = host.getFinalJob(e.chatKey) ?? Promise.resolve();
      const admitted = host.deliver(async () => {
        try {
          await final.catch(() => {});
          await host.ordered(e.chatKey, async () => {
            if (flight.invalidated) return;
            const { result, task } = e;
            const header = host.tr(e.chatKey, result.status === "ok" ? "bgDone" : result.status === "cancelled" ? "bgCancelled" :
              result.status === "timeout" ? "bgTimeout" : result.errorKind === "tool_loop" ? "bgToolLoop" : "bgError", { id: task.id, seconds: Math.round(result.durationMs / 1000) });
            const { text, requests, truncated } = extractOutboundFiles(redactSecrets(result.text));
            await formatted(e.chatKey, header + (text.trim() ? "\n\n" + text : ""));
            if (!flight.invalidated && result.status === "ok" && (requests.length || truncated)) {
              const paths = host.manager.memoryOptions();
              if (validateCwd(task.cwd, paths.allowedRoots, paths.stateFile) !== task.cwd) throw new UiError(UiErrorCode.CwdNotAllowed);
              await host.sendFiles(e.chatKey, requests, truncated, task.cwd);
            }
          });
        } finally { flights.delete(flight); }
      });
      if (!admitted) flights.delete(flight);
      return true;
    }
    if (e.kind !== "queue-paused" && e.kind !== "queue-dispatched") return false;
    const final = host.getFinalJob(e.chatKey) ?? Promise.resolve();
    host.deliver(() => {
      const job = final.catch(() => {}).then(() => host.ordered(e.chatKey, () => host.send(e.chatKey,
        e.kind === "queue-paused" ? host.tr(e.chatKey, "queuePausedNotice", { count: e.count }) :
          host.tr(e.chatKey, "queueDispatched", { preview: e.item.preview, remaining: e.remaining }),
        e.kind === "queue-paused" ? queueKeyboard(e.chatKey) : undefined)));
      const barrier = job.catch(() => {}); queueNotices.set(e.chatKey, barrier);
      void barrier.finally(() => { if (queueNotices.get(e.chatKey) === barrier) queueNotices.delete(e.chatKey); });
      return job;
    });
    return true;
  };
  return { register, handleEvent, clearChat, beforeTurnOutput: (chatKey: string) => queueNotices.get(chatKey) ?? Promise.resolve() };
}
