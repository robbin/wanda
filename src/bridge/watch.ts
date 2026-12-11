export interface WatchOptions {
  cancelTimeoutMs?: number; quietNoticeMs?: number; now?: () => number;
  onTimeout: (sessionId: string) => void; onQuiet?: (sessionId: string) => void;
  stallTimeoutMs?: number; onStall?: (sessionId: string) => void;
}
interface Entry { activity: number; cancelAt?: number; busy: boolean; quietSent: boolean; stallSent: boolean; recoverySuspended: boolean }
export class Watch {
  private entries = new Map<string, Entry>();
  private lastTick: number;
  private timer?: ReturnType<typeof setInterval>;
  private now: () => number;
  constructor(private options: WatchOptions) {
    this.now = options.now ?? Date.now;
    this.lastTick = this.now();
  }
  start(): void { this.timer ??= setInterval(() => this.tick(), 250); this.timer.unref(); }
  track(id: string): void { this.entries.set(id, { activity: this.now(), busy: false, quietSent: false, stallSent: false, recoverySuspended: false }); }
  activity(id: string, busy = false): void {
    const entry = this.entries.get(id);
    if (entry) { entry.activity = this.now(); entry.busy = busy; entry.quietSent = false; entry.stallSent = false; }
  }
  suspendStall(id: string): void { const e = this.entries.get(id); if (e) e.recoverySuspended = true; }
  // Rearm reporting only; user suspension lasts until the next track().
  clearStall(id: string): void { const e = this.entries.get(id); if (e) e.stallSent = false; }
  setBusy(id: string, busy: boolean): void { const e = this.entries.get(id); if (e) e.busy = busy; }
  cancel(id: string): void {
    const entry = this.entries.get(id);
    if (entry && entry.cancelAt === undefined) entry.cancelAt = this.now();
  }
  finish(id: string): void { this.entries.delete(id); }
  tick(): void {
    const now = this.now(), jump = now - this.lastTick;
    this.lastTick = now;
    if (jump > 5000 || jump < 0) {
      for (const e of this.entries.values()) {
        e.activity = now;
        if (e.cancelAt !== undefined) e.cancelAt = now;
      }
      return;
    }
    for (const [id, e] of this.entries) {
      if (e.cancelAt !== undefined && now - e.cancelAt >= (this.options.cancelTimeoutMs ?? 5000)) {
        this.entries.delete(id); this.options.onTimeout(id); continue;
      }
      if (e.cancelAt === undefined && !e.busy && !e.recoverySuspended && !e.stallSent &&
        (this.options.stallTimeoutMs ?? 0) > 0 && now - e.activity >= this.options.stallTimeoutMs!) {
        e.stallSent = true; this.options.onStall?.(id);
      }
      if (e.cancelAt === undefined && !e.busy && !e.quietSent &&
        (this.options.quietNoticeMs ?? 0) > 0 && now - e.activity >= this.options.quietNoticeMs!) {
        e.quietSent = true; this.options.onQuiet?.(id);
      }
    }
  }
  dispose(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; this.entries.clear(); }
}
