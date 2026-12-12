import { mkdirSync, chmodSync, readFileSync, writeFileSync, renameSync, lstatSync, openSync, closeSync, fsyncSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { Locale } from "../i18n.js";
import { AGENT_BACKENDS, type AgentBackendKind } from "../backend/types.js";
import { redactSecrets } from "../logger.js";
export type FrontendProvider = "subscription" | "gemini_api";
const providerSchema = z.enum(["subscription", "gemini_api"]);
export interface ChatState {
  activeSessionBackend?: AgentBackendKind;
  locale?: Locale;
  footerEnabled?: boolean;
  sessionInstructionsPending?: boolean;
  activeSessionId?: string; activeSessionCwd?: string; activeSessionProvider?: FrontendProvider; defaultCwd: string;
  apiPreferredModel?: string; apiPreferredEffort?: string;
  preferredModeBackend?: AgentBackendKind;
  preferredModel?: string; preferredEffort?: string; preferredMode?: string; updatedAt: string;
}
/** Untagged v1 sessions belong to agy, regardless of the configured default. Never rewrite them on read. */
export function sessionBackend(state: ChatState): AgentBackendKind {
  return state.activeSessionBackend ?? "agy";
}
export interface PersistedState { version: 1; activeProvider?: FrontendProvider; chats: Record<string, ChatState> }
const chatSchema = z.object({
  activeSessionBackend: z.enum(AGENT_BACKENDS).optional(),
  locale: z.enum(["zh", "en"]).optional(),
  footerEnabled: z.boolean().optional(),
  sessionInstructionsPending: z.boolean().optional(),
  activeSessionProvider: providerSchema.optional(),
  apiPreferredModel: z.string().optional(), apiPreferredEffort: z.string().optional(),
  activeSessionId: z.string().optional(), activeSessionCwd: z.string().optional(), defaultCwd: z.string(),
  preferredModeBackend: z.enum(AGENT_BACKENDS).optional(),
  preferredModel: z.string().optional(), preferredEffort: z.string().optional(), preferredMode: z.string().optional(),
  updatedAt: z.string(),
});
const stateSchema = z.object({ version: z.literal(1), activeProvider: providerSchema.optional(), chats: z.record(z.string(), chatSchema) });
export class StateStore {
  private state: PersistedState;
  constructor(readonly file: string) {
    try {
      if (!lstatSync(file).isFile()) throw new Error("invalid_state");
      this.state = stateSchema.parse(JSON.parse(readFileSync(file, "utf8")));
      chmodSync(dirname(file), 0o700); chmodSync(file, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("状态文件无效，已拒绝覆盖；请在本机检查");
      this.state = { version: 1, chats: {} };
    }
  }
  activeProvider(): FrontendProvider { return this.state.activeProvider ?? "subscription"; }
  setActiveProvider(provider: FrontendProvider): void { this.write({ ...this.state, activeProvider: provider }); }
  get(chatKey: string): ChatState | undefined { const value = this.state.chats[chatKey]; return value ? { ...value } : undefined; }
  entries(): Array<[string, ChatState]> { return Object.entries(this.state.chats).map(([key, state]) => [key, { ...state }]); }
  set(chatKey: string, value: ChatState): void {
    this.write({ ...this.state, chats: { ...this.state.chats, [chatKey]: { ...value } } });
  }
  delete(chatKey: string): boolean {
    if (!Object.hasOwn(this.state.chats, chatKey)) return false;
    const chats = { ...this.state.chats };
    delete chats[chatKey];
    this.write({ ...this.state, chats });
    return true;
  }
  private write(next: PersistedState): void {
    const serialized = JSON.stringify(next, null, 2) + "\n";
    // Reject rather than rewrite identifiers/preferences: redacted IDs cannot be resumed safely.
    if (redactSecrets(serialized) !== serialized) throw new Error("sensitive_state_rejected");
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    chmodSync(dirname(this.file), 0o700);
    const temp = this.file + ".tmp." + process.pid;
    // Exclusive creation avoids following a stale/malicious temporary-file symlink.
    let created = false;
    try {
      const fd = openSync(temp, "wx", 0o600);
      created = true;
      try { writeFileSync(fd, serialized); fsyncSync(fd); }
      finally { closeSync(fd); }
      renameSync(temp, this.file);
      const dir = openSync(dirname(this.file), "r");
      try { fsyncSync(dir); } finally { closeSync(dir); }
      this.state = next;
    } finally {
      if (created) { try { unlinkSync(temp); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("状态临时文件清理失败"); } }
    }
  }
}
