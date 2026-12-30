import { redactSettledSecrets, redactStreamingBatch, type SecretStreamState } from "../../core/secrets.js";
import { joinOutputSegments } from "../agent-output.js";
import type { SessionUpdate } from "../../backend/types.js";

export interface AsyncOutputOptions {
  textSettleMs?: number;
  usageSettleMs?: number;
  thoughtSettleMs?: number;
  typingIntervalMs?: number;
  maxBufferChars?: number;
}
export interface AsyncOutputCallbacks {
  onOutput: (chatKey: string, sessionId: string, text: string) => void;
  onTyping?: (chatKey: string) => void;
}
interface PendingOutput {
  sessionId: string;
  currentSegmentText: string;
  completedSegments: string[];
  chars: number;
  holdingTail?: boolean;
  truncated?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
const MAX_SECRET_LOOKAHEAD = 8192;
export const MAX_ASYNC_ACTIVE_TOOLS = 512;
interface SessionMemory extends SecretStreamState {
  sessionId: string;
  activeTools: Map<string, string>;
  toolsOverflowed: boolean;
  seenMessageIds: Set<string>;
  retiredToolIds: Set<string>;
  lastTyping?: number;
}
const terminal = (status: string) => ["completed", "failed", "cancelled", "canceled"].includes(status);
function remember(ids: Set<string>, id: string, limit: number): void {
  ids.add(id);
  if (ids.size > limit) ids.delete(ids.values().next().value!);
}
function textContent(update: SessionUpdate): string {
  const content = update.content as { type?: unknown; text?: unknown } | undefined;
  return content?.type === "text" && typeof content.text === "string" ? content.text : "";
}

// Independent of TurnTracker/Watch/Recovery: no synthetic prompt or turn is ever created.
export class AsyncOutputBuffer {
  private pending = new Map<string, PendingOutput>();
  private sessions = new Map<string, SessionMemory>();
  private stopped = false;
  private options: Required<AsyncOutputOptions>;
  constructor(private callbacks: AsyncOutputCallbacks, options: AsyncOutputOptions = {}) {
    this.options = {
      textSettleMs: options.textSettleMs ?? 2500, usageSettleMs: options.usageSettleMs ?? 1200,
      thoughtSettleMs: options.thoughtSettleMs ?? 4000, typingIntervalMs: options.typingIntervalMs ?? 4000,
      maxBufferChars: options.maxBufferChars ?? 256 * 1024,
    };
  }
  private memory(chatKey: string, sessionId: string): SessionMemory {
    let memory = this.sessions.get(chatKey);
    if (memory?.sessionId !== sessionId) {
      memory = { sessionId, carryTail: "", inPemBlock: false, seenMessageIds: new Set(), retiredToolIds: new Set(), activeTools: new Map(), toolsOverflowed: false };
      this.sessions.set(chatKey, memory);
    }
    return memory;
  }
  recordTurnUpdate(chatKey: string, sessionId: string, update: SessionUpdate): void {
    if (this.stopped) return;
    const memory = this.memory(chatKey, sessionId);
    if (["agent_message_chunk", "agent_thought_chunk"].includes(update.sessionUpdate) &&
      typeof update.messageId === "string" && update.messageId.length)
      remember(memory.seenMessageIds, update.messageId, 256);
    if (["tool_call", "tool_call_update"].includes(update.sessionUpdate) && update.toolCallId && terminal(update.status ?? "")) {
      memory.activeTools.delete(update.toolCallId);
      remember(memory.retiredToolIds, update.toolCallId, 512);
      const pending = this.pending.get(chatKey);
      if (pending && !this.hasActiveTools(chatKey, sessionId) && this.hasText(pending)) this.settle(chatKey, pending, this.options.textSettleMs);
    }
  }
  private buffer(chatKey: string, sessionId: string): PendingOutput {
    let pending = this.pending.get(chatKey);
    if (!pending) {
      pending = { sessionId, currentSegmentText: "", completedSegments: [], chars: 0 };
      this.pending.set(chatKey, pending);
    }
    return pending;
  }
  private typing(chatKey: string, memory: SessionMemory): void {
    const now = Date.now();
    if (memory.lastTyping !== undefined && now - memory.lastTyping < this.options.typingIntervalMs) return;
    memory.lastTyping = now;
    this.callbacks.onTyping?.(chatKey);
  }
  private settle(chatKey: string, pending: PendingOutput, ms: number): void {
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = setTimeout(() => this.drain(chatKey, false), ms);
    pending.timer.unref();
  }
  private hasText(pending: PendingOutput): boolean {
    return pending.completedSegments.length > 0 || pending.currentSegmentText.trim().length > 0;
  }
  observe(chatKey: string, sessionId: string, update: SessionUpdate): void {
    if (this.stopped || !["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "usage_update"].includes(update.sessionUpdate)) return;
    const previous = this.pending.get(chatKey);
    if (previous && previous.sessionId !== sessionId) this.flush(chatKey);
    if (this.stopped || (update.sessionUpdate === "usage_update" && !this.pending.has(chatKey))) return;
    const memory = this.memory(chatKey, sessionId);
    let pending = this.pending.get(chatKey);
    if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
      if (typeof update.messageId === "string" && memory.seenMessageIds.has(update.messageId)) return;
      const text = textContent(update);
      if (!text) return;
      if (update.sessionUpdate === "agent_message_chunk") {
        pending = this.buffer(chatKey, sessionId);
        if (!pending.truncated) {
          pending.currentSegmentText += text; pending.chars += text.length;
        }
        if (!pending.holdingTail && pending.chars > this.options.maxBufferChars) {
          // A size-based flush is not an end-of-message boundary. If it
          // would split a key, keep bounded lookahead until settlement.
          const batch = redactStreamingBatch(joinOutputSegments(pending));
          if (batch !== undefined) {
            // Forced batches must also learn and apply session-local Bearer values.
            this.drain(chatKey, false);
            return;
          }
          pending.holdingTail = true;
        }
        const excess = pending.chars - this.options.maxBufferChars - MAX_SECRET_LOOKAHEAD;
        if (excess > 0) {
          pending.currentSegmentText = pending.currentSegmentText.slice(0, -excess);
          pending.chars -= excess;
          pending.truncated = true;
        }
        if (!this.hasActiveTools(chatKey, sessionId)) this.settle(chatKey, pending, this.options.textSettleMs);
      } else if (pending && !this.hasActiveTools(chatKey, sessionId)) this.settle(chatKey, pending, this.options.thoughtSettleMs);
      this.typing(chatKey, memory);
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const id = update.toolCallId;
      if (!id || memory.retiredToolIds.has(id)) return;
      const status = update.status ?? memory.activeTools.get(id) ?? "pending";
      if (terminal(status)) {
        memory.activeTools.delete(id); remember(memory.retiredToolIds, id, 512);
        if (pending && !this.hasActiveTools(chatKey, sessionId)) {
          if (this.hasText(pending)) this.settle(chatKey, pending, this.options.textSettleMs);
          else this.drain(chatKey, false);
        }
      } else {
        pending = this.buffer(chatKey, sessionId);
        if (!memory.activeTools.has(id) && memory.activeTools.size >= MAX_ASYNC_ACTIVE_TOOLS) memory.toolsOverflowed = true;
        else memory.activeTools.set(id, status);
        if (pending.timer) clearTimeout(pending.timer);
        pending.timer = undefined;
        this.typing(chatKey, memory);
      }
    } else if (pending) {
      if (pending.currentSegmentText.trim()) {
        pending.completedSegments.push(pending.currentSegmentText); pending.currentSegmentText = "";
      }
      if (!this.hasActiveTools(chatKey, sessionId) && this.hasText(pending)) this.settle(chatKey, pending, this.options.usageSettleMs);
    }
  }
  hasPending(chatKey: string, sessionId?: string): boolean {
    const pending = this.pending.get(chatKey);
    return (!!pending && (sessionId === undefined || pending.sessionId === sessionId)) || this.hasActiveTools(chatKey, sessionId);
  }
  hasActiveTools(chatKey: string, sessionId?: string): boolean {
    const memory = this.sessions.get(chatKey);
    return !!memory && (sessionId === undefined || memory.sessionId === sessionId) && (memory.toolsOverflowed || memory.activeTools.size > 0);
  }
  flush(chatKey: string): void { this.drain(chatKey, true); }
  private drain(chatKey: string, final: boolean) {
    const pending = this.pending.get(chatKey);
    if (!pending) {
      // An idle timer can drain all text before the next prompt ends the
      // stream. Only an explicit final flush releases the overflow guard.
      const memory = this.sessions.get(chatKey);
      if (final && memory?.blockedUntilFinal) memory.blockedUntilFinal = false;
      return;
    }
    const memory = this.memory(chatKey, pending.sessionId);
    // Usage events add display separators, not credential boundaries.
    const parts = [...pending.completedSegments];
    if (pending.currentSegmentText) parts.push(pending.currentSegmentText);
    const text = parts.map((part, i) => {
      // Whitespace may be part of an exact secret or PEM delimiter even
      // when it would not produce a standalone message.
      const safe = redactSettledSecrets(part, memory, final && !pending.truncated && i === parts.length - 1);
      return part.trim() && safe.trim() ? safe : "";
    }).filter(Boolean).join("\n\n");
    if (final) memory.blockedUntilFinal = false; // Also covers truncated or empty batches.
    this.deliver(chatKey, pending, text);
  }
  private deliver(chatKey: string, pending: PendingOutput, text: string): void {
    if (pending.timer) clearTimeout(pending.timer);
    this.pending.delete(chatKey); // Clear first: callbacks may synchronously observe/reset/dispose.
    if (text) this.callbacks.onOutput(chatKey, pending.sessionId, text + (pending.truncated ? "\n\n[output truncated]" : ""));
  }
  resetSession(chatKey: string): void {
    const pending = this.pending.get(chatKey);
    if (pending?.timer) clearTimeout(pending.timer);
    this.pending.delete(chatKey); this.sessions.delete(chatKey);
  }
  dispose(): void {
    this.stopped = true;
    for (const chatKey of this.pending.keys()) this.resetSession(chatKey);
    this.sessions.clear();
  }
}
