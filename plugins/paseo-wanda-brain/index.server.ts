import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  loadProviderBinding,
  type LoadBindingOptions,
  type ResolvedProviderBinding,
} from "./server/config.js";
import {
  defaultWandaCliRunner,
  type WandaCliRunner,
} from "./server/wanda-cli.js";

const BRAIN_MCP_NAME = "wanda-brain";
const MAX_TRACKED_AGENTS = 512;
const MAX_ARCHIVED_KEYS = 2048;
const MAX_TIMELINE_PAGES = 3;
const TIMELINE_PAGE_LIMIT = 8;
const MAX_ARCHIVE_INPUT_CHARS = 256 * 1024;
const MAX_ARCHIVE_JSON_TEXT_BYTES = 480 * 1024;

interface FrozenAgentBinding {
  providerId: string;
  binding: ResolvedProviderBinding;
  defaultCwd: string;
  archiveHistory: boolean;
  proxySource: string;
}

export interface ContributionOptions extends LoadBindingOptions {
  cli?: WandaCliRunner;
}

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function boundedRemember(set: Set<string>, key: string, limit: number): void {
  set.delete(key);
  set.add(key);
  if (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

function boundText(text: string): string {
  let out = text.length <= MAX_ARCHIVE_INPUT_CHARS ? text : text.slice(0, MAX_ARCHIVE_INPUT_CHARS);
  while (Buffer.byteLength(JSON.stringify(out), "utf8") > MAX_ARCHIVE_JSON_TEXT_BYTES && out.length > 0) {
    out = out.slice(0, Math.floor(out.length * 0.75));
  }
  return out;
}

interface TimelineEntryLike {
  turnId?: string;
  item: {
    type: string;
    text?: string;
  };
}

interface TimelinePageLike {
  entries: readonly TimelineEntryLike[];
  hasOlder: boolean;
  startCursor: { epoch: string; seq: number } | null;
}

function collectTurnEntries(
  entries: readonly TimelineEntryLike[],
  turnId: string,
): { matched: boolean; userParts: string[]; assistantParts: string[] } {
  const userParts: string[] = [];
  const assistantParts: string[] = [];
  let matched = false;

  for (const entry of entries) {
    if (entry.turnId !== turnId) continue;
    matched = true;
    const { item } = entry;
    if (typeof item.text !== "string" || !item.text.trim()) continue;
    if (item.type === "user_message") userParts.push(item.text.trim());
    else if (item.type === "assistant_message") assistantParts.push(item.text.trim());
  }

  return { matched, userParts, assistantParts };
}

async function fetchTurnMessages(
  refetch: (options: {
    direction: "tail" | "before";
    cursor?: { epoch: string; seq: number };
    limit: number;
    wholeTurns: boolean;
  }) => Promise<TimelinePageLike>,
  turnId: string,
): Promise<{ userText: string; assistantText: string } | undefined> {
  let page = await refetch({ direction: "tail", limit: TIMELINE_PAGE_LIMIT, wholeTurns: true });

  for (let attempt = 0; attempt < MAX_TIMELINE_PAGES; attempt++) {
    const collected = collectTurnEntries(page.entries, turnId);
    if (collected.matched) {
      return {
        userText: collected.userParts.join("\n\n"),
        assistantText: collected.assistantParts.join("\n\n"),
      };
    }
    if (!page.hasOlder || !page.startCursor) return undefined;
    page = await refetch({
      direction: "before",
      cursor: page.startCursor,
      limit: TIMELINE_PAGE_LIMIT,
      wholeTurns: true,
    });
  }

  const finalCollected = collectTurnEntries(page.entries, turnId);
  if (!finalCollected.matched) return undefined;
  return {
    userText: finalCollected.userParts.join("\n\n"),
    assistantText: finalCollected.assistantParts.join("\n\n"),
  };
}

function classifyErrorCode(error: unknown): string {
  const msg = error instanceof Error ? error.message : "";
  if (/^[a-z0-9_]+$/.test(msg)) return msg;
  return "unexpected_error";
}

export function createContribution(options: ContributionOptions = {}) {
  const cli = options.cli ?? defaultWandaCliRunner;

  return function contribute(server: PluginServerContext) {
    const agentBindings = new Map<string, FrozenAgentBinding>();
    const archivedKeys = new Set<string>();
    const inFlightKeys = new Set<string>();

    const removeOpen = server.addHook("agent.open.before", async ({ request }, { signal }) => {
      if (request.purpose === "history" || request.background) return;

      const lookup = loadProviderBinding(request.provider, options);
      if (lookup.kind === "unbound") return;
      // Global config errors (corrupt/oversize/unsafe paseo-providers.json) must not block unrelated
      // built-in providers such as native pi, codex, or claude; skip injection and log cleanly.
      if (lookup.kind === "config_error") {
        console.error(
          `[paseo-wanda-brain] Skipping injection for "${request.provider}" due to global config error (${lookup.reason}).`,
        );
        return;
      }
      if (lookup.kind === "invalid_binding") {
        throw new Error(`Invalid Wanda provider binding for "${request.provider}" (${lookup.reason}).`);
      }

      const { binding } = lookup;
      const brain = await cli.fetchBrainContext(binding, request.cwd, signal);

      // Bot-level opt-out always wins; mapping can only further disable.
      const archiveHistory = brain.historyArchiveEnabled && binding.archiveHistory !== false;
      const shouldMountMcp = brain.mcpEnabled && binding.mcpEnabled !== false && brain.mcpServer !== null;
      const proxySource = binding.proxySource ?? brain.proxySource;

      boundedSet(
        agentBindings,
        request.agentId,
        {
          providerId: request.provider,
          binding,
          defaultCwd: brain.defaultCwd,
          archiveHistory,
          proxySource,
        },
        MAX_TRACKED_AGENTS,
      );

      // Paseo reports static capabilities.mcpServers=false for Pi during agent.open.before
      // because Pi probes MCP support dynamically at session creation. Pass wanda-brain when
      // enabled for an explicitly bound provider so Pi mounts it (and fails closed if unsupported).
      const nextPrompt = brain.instructions
        ? [...(request.appendSystemPrompt ?? []), brain.instructions]
        : request.appendSystemPrompt;

      const nextMcpServers =
        shouldMountMcp && brain.mcpServer
          ? {
              ...request.mcpServers,
              [brain.mcpServer.name || BRAIN_MCP_NAME]: {
                type: "stdio" as const,
                command: brain.mcpServer.command,
                args: brain.mcpServer.args,
                env: brain.mcpServer.env,
              },
            }
          : request.mcpServers;

      return {
        ...request,
        appendSystemPrompt: nextPrompt,
        mcpServers: nextMcpServers,
      };
    });

    const removeTurnAfter = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo, signal }) => {
      if (agent.background || !turnId) return;

      // Never guess bot ownership from live config when the frozen session snapshot is absent.
      const frozen = agentBindings.get(agent.id);
      if (!frozen || frozen.providerId !== agent.provider || !frozen.archiveHistory) return;

      const isLiveBindingAuthorized = (): boolean => {
        if (agentBindings.get(agent.id) !== frozen) return false;
        const liveLookup = loadProviderBinding(agent.provider, options);
        return (
          liveLookup.kind === "bound" &&
          liveLookup.binding.bindingKey === frozen.binding.bindingKey &&
          liveLookup.binding.wandaHome === frozen.binding.wandaHome &&
          liveLookup.binding.wandaBinary === frozen.binding.wandaBinary &&
          liveLookup.binding.archiveHistory !== false
        );
      };

      // Re-verify live config before timeline fetch: stop archiving if binding was removed, corrupted, revoked, or changed.
      if (!isLiveBindingAuthorized()) {
        console.error(
          `[paseo-wanda-brain] Skipping history archive for provider "${agent.provider}": binding revoked, invalid, or changed.`,
        );
        return;
      }

      let turnMessages: { userText: string; assistantText: string } | undefined;
      try {
        const ref = paseo.agents.ref(agent.id);
        turnMessages = await fetchTurnMessages((opts) => ref.timeline.refetch(opts), turnId);
      } catch (error) {
        console.error(
          `[paseo-wanda-brain] Timeline fetch failed for "${agent.provider}" (${classifyErrorCode(error)}).`,
        );
        return;
      }
      if (!turnMessages) return;

      const pairs: Array<{ role: "user" | "assistant"; kind: "message" | "partial"; text: string }> = [];
      if (turnMessages.userText) {
        pairs.push({ role: "user", kind: "message", text: boundText(turnMessages.userText) });
      }
      if (turnMessages.assistantText) {
        pairs.push({
          role: "assistant",
          kind: outcome.kind === "completed" ? "message" : "partial",
          text: boundText(turnMessages.assistantText),
        });
      }

      for (const item of pairs) {
        // Re-verify authorization right before every write (covers revocations during timeline fetch or mid-turn).
        if (!isLiveBindingAuthorized()) {
          console.error(
            `[paseo-wanda-brain] Stopping history archive for provider "${agent.provider}": binding revoked or changed.`,
          );
          break;
        }
        const idempotencyKey = `paseo:${agent.id}:${turnId}:${item.role}`;
        if (archivedKeys.has(idempotencyKey) || inFlightKeys.has(idempotencyKey)) continue;
        inFlightKeys.add(idempotencyKey);
        try {
          const result = await cli.appendHistory(
            frozen.binding,
            {
              role: item.role,
              kind: item.kind,
              origin: "interactive",
              chatKey: frozen.proxySource,
              sessionId: agent.id,
              cwd: agent.cwd,
              expectedDefaultCwd: frozen.defaultCwd,
              text: item.text,
              idempotencyKey,
            },
            signal,
          );
          if (result.status === "target_mismatch") {
            console.error(
              `[paseo-wanda-brain] Stopping history archive for provider "${agent.provider}": target brain directory changed.`,
            );
            break;
          }
          if (result.kind === "error" || result.status === "failed") {
            console.error(
              `[paseo-wanda-brain] History append failed for "${agent.provider}" (${item.role}).`,
            );
            continue;
          }
          boundedRemember(archivedKeys, idempotencyKey, MAX_ARCHIVED_KEYS);
        } catch (error) {
          console.error(
            `[paseo-wanda-brain] History append threw for "${agent.provider}" (${item.role}, ${classifyErrorCode(error)}).`,
          );
        } finally {
          inFlightKeys.delete(idempotencyKey);
        }
      }
    });

    const removeClose = server.addHook("agent.close.after", async ({ agent }) => {
      agentBindings.delete(agent.id);
    });

    const removeArchive = server.addHook("agent.archive.after", async ({ agent }) => {
      agentBindings.delete(agent.id);
    });

    return () => {
      agentBindings.clear();
      archivedKeys.clear();
      inFlightKeys.clear();
      removeOpen();
      removeTurnAfter();
      removeClose();
      removeArchive();
    };
  };
}

export default createContribution();
