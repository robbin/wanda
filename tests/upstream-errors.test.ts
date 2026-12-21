import test from "node:test";
import assert from "node:assert/strict";
import { BackendRpcError, type BackendErrorKind } from "../src/backend/types.js";
import { loadConfig } from "../src/config.js";
import { t as text, type Locale } from "../src/i18n.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { mockTelegram } from "./telegram-helpers.js";
import { setup, temp, until } from "./helpers.js";

const env = { TELEGRAM_BOT_TOKEN: "test-only", TELEGRAM_ALLOWED_USER_IDS: "1" };
test("stall configuration defaults, boundaries, booleans and strict integer validation", t => {
  const root = temp(t), config = loadConfig(env, root);
  assert.equal(config.stallRecoveryEnabled, false);
  assert.equal(config.stallTimeoutMs, 300_000); assert.equal(config.stallMaxRetries, 3);
  for (const enabled of ["true", "false"]) assert.equal(loadConfig({ ...env, STALL_RECOVERY_ENABLED: enabled }, root).stallRecoveryEnabled, enabled === "true");
  for (const value of ["10", "3600"]) assert.equal(loadConfig({ ...env, STALL_TIMEOUT_SECONDS: value }, root).stallTimeoutMs, Number(value) * 1000);
  for (const value of ["0", "10"]) assert.equal(loadConfig({ ...env, STALL_MAX_RETRIES: value }, root).stallMaxRetries, Number(value));
  for (const [key, values] of Object.entries({
    STALL_RECOVERY_ENABLED: ["", "1", "TRUE", " false ", "yes"],
    STALL_TIMEOUT_SECONDS: ["", "9", "3601", "10.5", "-10", "NaN", "Infinity", "1e2", "0x10", " 10 "],
    STALL_MAX_RETRIES: ["", "-1", "11", "0.5", "NaN", "Infinity", "1e1", " 0 "],
  })) for (const value of values) assert.throws(() => loadConfig({ ...env, [key]: value }, root), { message: text("en", "invalidEnvConfig") });
});
const categories: Array<[BackendErrorKind, string[]]> = [
  ["overloaded", ["503", "UNAVAILABLE", "no capacity available", "Overloaded", "service unavailable", "503 429", "HTTP 503: insufficient credits"]],
  ["rate_limited", ["429", "RESOURCE_EXHAUSTED", "rate limit", "rate-limit", "ratelimit", "quota exceeded", "quota reached", "too many requests", "HTTP 429: payment required"]],
  ["payment_required", ["HTTP 402", "HTTP/1.1 402", "HTTP/2 402", "status: 402", "Status Code=402", "Payment Required", "payment_required", "payment-required",
    "Insufficient credits", "insufficient_credit", "insufficient-balance", "insufficient funds"]],
  ["unknown", ["other failure", "15030", "14290", "UNAVAILABLE_EXTRA", "RESOURCE_EXHAUSTED_EXTRA",
    "HTTP/1.1 4020", "402:15",
    "1402", "4020", "HTTP 4020", "port 402", "port 4020", "error at line 402", "12:34:56.402", "402.5 ms", "prepayment required", "insufficient funding"]],
];
test("bare 402 requires a status or SDK response, including in serialized error details", () => {
  for (const message of ["402", '402 {"error":"failed"}', "402: failed", "402 - failed", "402 error", "402 payment needed"]) {
    assert.equal(BackendRpcError.from(-1, message).kind, "payment_required", message);
    assert.equal(BackendRpcError.from(-1, "", { detail: message }).kind, "payment_required", message);
  }
  for (const message of ["402 ms elapsed", "402 bytes read", "402 seconds remaining"]) {
    assert.equal(BackendRpcError.from(-1, message).kind, "unknown", message);
    assert.equal(BackendRpcError.from(-1, "", { message }).kind, "unknown", message);
  }
});
test("RPC payment errors recognize SDK messages and explicit statuses without retaining the response", () => {
  for (const message of ['402 "gateway_failed"', "402 status code", "402 quota exceeded"]) {
    const error = BackendRpcError.from(-32000, message + " secret=PRIVATE");
    assert.equal(error.kind, "payment_required");
    assert.equal(error.authenticationRequired, false);
    assert.doesNotMatch(JSON.stringify(error) + error.stack, /gateway_failed|PRIVATE/);
  }
  assert.equal(BackendRpcError.from(402, "quota exceeded").kind, "payment_required");
  assert.equal(BackendRpcError.from(429, "insufficient credits").kind, "rate_limited");
  assert.equal(BackendRpcError.from(503, "payment required").kind, "overloaded");
  assert.equal(BackendRpcError.from(-1, "", { status: 402 }).kind, "payment_required");
  assert.equal(BackendRpcError.from(-1, "", { statusCode: "402" }).kind, "payment_required");
  assert.equal(BackendRpcError.from(-1, "", { line: 402, port: 402 }).kind, "unknown");
});
test("RPC classification scans message and serialized data without retaining bodies, URLs or credentials", async t => {
  const h = setup(t); await h.client.ensureConnected();
  for (const [kind, hints] of categories) for (const hint of hints) for (const field of ["message", "data"]) {
    const params = { message: field === "message" ? hint + " DO_NOT_ECHO https://upstream.invalid/private?token=SECRET" : "DO_NOT_ECHO",
      data: field === "data" ? { nested: [hint], credential: "SECRET" } : undefined };
    await assert.rejects(h.client["request"]("test/error", params).promise, error => {
      assert.ok(error instanceof BackendRpcError);
      assert.equal(error.code, -32603); assert.equal(error.kind, kind);
      assert.equal(error.message, "Backend RPC failed (-32603)");
      assert.doesNotMatch(JSON.stringify(error) + error.stack, /DO_NOT_ECHO|SECRET|https:|upstream.invalid/);
      return true;
    });
  }
});
for (const locale of ["en", "zh", "zh-TW"] as Locale[]) for (const [hint, kind, key] of [
  ["503", "overloaded", "failedOverloaded"], ["429", "rate_limited", "failedRateLimited"],
  ["402", "payment_required", "failedPaymentRequired"], ["unknown", "unknown", "failed"],
] as const) test(`failed prompt preserves partial output and renders safe ${locale} ${kind} notice without replay`, async t => {
  const logs: string[] = []; t.mock.method(console, "log", (...args: unknown[]) => logs.push(JSON.stringify(args)));
  const diagnostics: string[] = [];
  t.mock.method(process.stderr, "write", ((line: string) => { diagnostics.push(line); return true; }) as typeof process.stderr.write);
  const h = setup(t, { stallRecoveryEnabled: true });
  await h.manager.prompt("1", "error:" + hint);
  await until(() => h.events.some(e => e.kind === "turn-end"));
  const end = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(end.outcome, "failed"); assert.equal(end.turn.failureKind, kind);
  const rendered: string[] = [];
  const renderer = new ProgressRenderer({ send: async body => { rendered.push(body); return 1; },
    edit: async (_, body) => { rendered.push(body); } }, end.turn, 1500, locale);
  await renderer.finish(end.turn, end.outcome);
  assert.ok(rendered.at(-1)!.includes(text(locale, key)));
  assert.ok(rendered.at(-1)!.includes("partial safe output"));
  if (kind !== "unknown") { assert.ok(text(locale, key).includes(hint)); assert.ok(text(locale, key).includes("/model")); }
  assert.doesNotMatch(JSON.stringify(rendered) + logs.join(""), /DO_NOT_ECHO|SECRET|https:|upstream.invalid/);
  assert.deepEqual(diagnostics, []);
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 1);
});
for (const locale of ["en", "zh"] as const) test("real Telegram event path renders numeric recovery notices: " + locale, async t => {
  const h = mockTelegram(t); h.manager.setLocale("1", locale);
  for (const code of ["stallCancelOnly", "stallExhausted", "stallRecovering", "stallContinuing", "stallAborted"] as const) {
    const values = { seconds: 300, attempt: 2, max: 3 };
    h.manager["emit"]({ kind: "notice", chatKey: "1", code, values });
    await until(() => h.calls.some(c => c.method === "sendMessage" && c.payload.text === text(locale, code, values)));
  }
  assert.doesNotMatch(JSON.stringify(h.calls), /\{seconds\}|\{attempt\}|\{max\}/);
});
