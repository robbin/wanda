import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_REACTION_EMOJIS, extractReactionDirectives, normalizeReactionEmoji, parseAgentOutput, resolveTurnReaction, turnToolCount,
  type TurnReactionContext,
} from "../src/bridge/agent-output.js";

const turn: TurnReactionContext = { origin: "interactive", outcome: "completed", toolCount: 0, steerCount: 0 };
const only = "[[react:👍]]";

test("reaction normalization only removes optional presentation selectors for allowed emoji", () => {
  assert.deepEqual(DEFAULT_REACTION_EMOJIS, ["👍", "❤", "🔥", "👏", "🎉", "😁", "🤣", "🥰", "🤗", "🙏", "👌", "💯", "🤝", "🫡", "🤔"]);
  for (const emoji of DEFAULT_REACTION_EMOJIS) assert.equal(normalizeReactionEmoji(emoji), emoji);
  assert.equal(normalizeReactionEmoji("❤️"), "❤");
  for (const raw of ["💀", "😂", "😅", "👍🏻", "👍👍", "❤️‍🔥", "❤\uFE0E", "❤️\uFE0F", "👍!", ""]) {
    assert.equal(normalizeReactionEmoji(raw), undefined);
  }
  const allowed = new Set(["😂", "❤"]);
  assert.equal(normalizeReactionEmoji("❤️", allowed), "❤");
  assert.equal(normalizeReactionEmoji("👍", allowed), undefined);
  const parsed = parseAgentOutput("[[react:😂]]\n" + only, { allowedReactions: allowed });
  assert.equal(parsed.reaction.invalid, 1);
  assert.equal(resolveTurnReaction(parsed, turn).reaction, "😂");
  assert.equal(extractReactionDirectives(only, { allowed: new Set() }).invalid, 1);
});

test("standalone reactions preserve surrounding text and unrelated whitespace", () => {
  for (const [source, text] of [
    [only, ""], [" \r\n  [[REACT:  👍  ]] \r\n\t", ""],
    [only + "\nFirst", "First"], ["Last\n" + only, "Last\n"],
    ["A\r\n" + only + "\r\nB", "A\r\nB"],
    ["A\n\n\nB\n\n" + only + "\n\n\nC", "A\n\n\nB\n\nC"],
  ] as const) {
    assert.deepEqual(extractReactionDirectives(source), { text, emoji: "👍", truncated: 0, invalid: 0, hadDirective: true });
  }
  for (const source of ["", "Hi " + only, only + " example", "`" + only + "`", "[[react:👍]"]) {
    assert.deepEqual(extractReactionDirectives(source), { text: source, emoji: undefined, truncated: 0, invalid: 0, hadDirective: false });
  }
});

test("all invalid and duplicate directives disappear; last valid reaction wins", () => {
  const source = [only, only, "[[react:💀]]", "Answer", "[[react:❤️]]", "[[react:😂]]", "[[react:😅]]", "[[react:]]", "[[react:   ]]"].join("\n");
  assert.deepEqual(extractReactionDirectives(source), { text: "Answer\n", emoji: "❤", truncated: 2, invalid: 5, hadDirective: true });
});

test("shorter, mismatched and unclosed fences keep reaction examples inert", () => {
  for (const marker of ["`", "~"]) {
    const other = marker === "~" ? "````" : "~~~~";
    const open = [marker.repeat(4) + "text", only, marker.repeat(3), only, other, "[[react:bad]]"].join("\r\n");
    const code = open + "\r\n" + marker.repeat(5) + "\r\n";
    assert.equal(extractReactionDirectives(open).text, open);
    assert.equal(extractReactionDirectives(open).hadDirective, false);
    assert.deepEqual(extractReactionDirectives(code + "[[react:🔥]]"), {
      text: code, emoji: "🔥", truncated: 0, invalid: 0, hadDirective: true,
    });
  }
});

test("proposal, file and reaction extraction share one clean body without a compatibility emoji", () => {
  const parsed = parseAgentOutput("[[skill-proposal:abcdef12]]\n" + only + "\n[[send-file: report.txt | Results]]\nBody");
  assert.deepEqual(parsed.proposals.proposalIds, ["abcdef12"]);
  assert.deepEqual(parsed.outbound, { text: "Body", requests: [{ rawPath: "report.txt", caption: "Results" }], truncated: 0 });
  assert.equal(parsed.reaction.emoji, "👍");
  assert.equal(parsed.reaction.text, "Body");
  assert.equal(parseAgentOutput(only).outbound.text, "");
});

test("only eligible reactions can supply display text, never a replacement body", () => {
  const resolve = (text: string) => resolveTurnReaction(parseAgentOutput(text), turn);
  assert.deepEqual(resolve(only), { text: "", displayText: "👍", reaction: "👍", reactionOnly: true, invalidReactionOnly: false });
  assert.deepEqual(resolve(only + "\n  Body  "), {
    text: "  Body  ", displayText: "  Body  ", reaction: "👍", reactionOnly: false, invalidReactionOnly: false,
  });
  assert.deepEqual(resolve("[[react:unknown]]"), {
    text: "", displayText: "", reaction: undefined, reactionOnly: false, invalidReactionOnly: true,
  });
  assert.equal(resolve(" \t").invalidReactionOnly, false);
  assert.equal(resolve("[[react:unknown]]\nBody").invalidReactionOnly, false);
  assert.equal(resolve(only + "\n[[react:🤔]]").displayText, "🤔");
});

test("tool evidence survives missing IDs, overflow and turn-end cleanup", () => {
  const stats = { activeTools: new Map(), completedTools: 0, failedTools: 0, cancelledTools: 0, launchedAgents: 0 };
  assert.equal(turnToolCount(stats), 0);
  for (const evidence of [{ hadToolCalls: true }, { activeToolsOverflow: true }, { brainWriteReceipts: [{}] }, { brainWriteReceiptsOverflow: true }]) {
    assert.equal(turnToolCount({ ...stats, ...evidence }), 1);
  }
  assert.equal(turnToolCount({ ...stats, activeTools: { size: 2 }, completedTools: 1, failedTools: 2, cancelledTools: 1, launchedAgents: 1 }), 7);
});

test("turn gates suppress only the reaction even if the directive is valid", () => {
  const blocked: Partial<TurnReactionContext>[] = [
    { origin: undefined }, { origin: "review" }, { origin: "memory_consolidation" }, { origin: "background" }, { origin: "scheduled" },
    { outcome: "failed" }, { outcome: "cancelled" }, { terminationReason: "permission_denied" }, { terminationReason: "upstream_aborted" },
    { terminationReason: "authentication_required" }, { terminationReason: "future_reason" },
    { cancelSource: "user" }, { cancelSource: "lifecycle" }, { abnormalStop: true }, { hadPermissionDenial: true }, { steerAttempted: true },
    { toolCount: 1 }, { steerCount: 1 }, { loopAborted: true }, { textTruncated: true },
  ];
  for (const gate of blocked) {
    const context = { ...turn, ...gate };
    assert.deepEqual(resolveTurnReaction(parseAgentOutput(only), context), {
      text: "", displayText: "", reaction: undefined, reactionOnly: false, invalidReactionOnly: true,
    });
    assert.deepEqual(resolveTurnReaction(parseAgentOutput(only + "\nBody"), context), {
      text: "Body", displayText: "Body", reaction: undefined, reactionOnly: false, invalidReactionOnly: false,
    });
  }
});

test("files and skill proposals block reactions even if only overflow is reported", () => {
  for (const directive of ["[[send-file:a.txt]]", "[[skill-proposal:12345678]]"]) {
    const parsed = parseAgentOutput(only + "\n" + directive);
    assert.equal(resolveTurnReaction(parsed, turn).invalidReactionOnly, true);
  }
  for (const key of ["outbound", "proposals"] as const) {
    const parsed = parseAgentOutput(only);
    parsed[key].truncated = 1;
    assert.equal(resolveTurnReaction(parsed, turn).invalidReactionOnly, true);
  }
});
