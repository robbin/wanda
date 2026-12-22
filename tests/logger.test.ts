import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { BotError, GrammyError, HttpError, type Context } from "grammy";
import { systemLocale, t as text } from "../src/i18n.js";
import { extractSafeErrorCode, log, logTelegramError, redact } from "../src/logger.js";
import { redactDiagnostics } from "../src/core/diagnostics.js";
import { containsHighRiskSecret, redactHistory } from "../src/core/text-redaction.js";

test("archive, diagnostics, display and capture agree on credentials without sharing URL policy", () => {
  // Keep short forms below the shared streaming scanner's thresholds to exercise each boundary.
  const marker = "FAKEDATA99";
  const samples = [
    "sk-" + marker + "00", "AIza" + marker.repeat(2),
    ...[..."pousr"].map(letter => "gh" + letter + "_" + marker + "00"),
    "github_pat_" + marker + "00", ...[..."baprs"].map(letter => "xox" + letter + "-" + marker),
    "AKIA" + marker + "000000", "ASIA" + marker + "000000", "123456789:" + marker.repeat(2),
    "-----BEGIN PRIVATE KEY-----\n" + marker + "\n-----END PRIVATE KEY-----",
    ...["Bearer ", "passwd=", "private_key=", "private-key: ", "--token ", "--passwd "].map(prefix => prefix + marker),
  ];
  for (const input of samples) {
    assert.equal(containsHighRiskSecret(input), true, input);
    for (const mask of [redactHistory, redactDiagnostics, redact]) {
      const output = mask(input);
      assert.ok(!output.includes(marker), mask.name + " missed " + input);
      assert.match(output, /hidden|redacted/);
    }
  }
  const url = "https://example.org/notes?q=ordinary";
  assert.equal(containsHighRiskSecret(url), false);
  assert.equal(redactHistory(url), url);
  assert.equal(redactDiagnostics(url), url);
  assert.equal(redact(url), "[URL hidden]");
});

test("network codes survive grammY, fetch and AggregateError wrappers", () => {
  const fetchError = Object.assign(new Error("private URL"), { name: "FetchError", code: "ETIMEDOUT" });
  const http = new HttpError("private message", fetchError);
  assert.equal(extractSafeErrorCode(http), "ETIMEDOUT");
  assert.equal(extractSafeErrorCode(new BotError(http, {} as Context)), "ETIMEDOUT");
  const api = new GrammyError("private", { ok: false, error_code: 429, description: "private" }, "sendMessage", {});
  assert.equal(extractSafeErrorCode(api), "429");
  assert.equal(extractSafeErrorCode(new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } })), "UND_ERR_CONNECT_TIMEOUT");
  const aggregate = new AggregateError([{ code: "PRIVATE_TOKEN" }, { cause: { code: "ENETUNREACH" } }]);
  assert.equal(extractSafeErrorCode(aggregate), "ENETUNREACH");
  assert.equal(extractSafeErrorCode(Object.assign(aggregate, { code: "ECONNREFUSED" })), "ECONNREFUSED");
  for (const code of [400, 599, "EAI_AGAIN", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "UND_ERR_SOCKET"])
    assert.equal(extractSafeErrorCode({ code }), String(code));
  for (const error_code of [399, 600, 400.5, NaN, Infinity]) assert.equal(extractSafeErrorCode({ error_code }), undefined);
});

test("error traversal is cycle-safe, bounded and resilient to throwing properties", () => {
  const cycle: Record<string, unknown> = {};
  cycle.error = cycle.cause = cycle;
  assert.equal(extractSafeErrorCode(cycle), undefined);
  const hostile = { get code() { throw new Error("private"); } };
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.equal(extractSafeErrorCode(new AggregateError([cycle, hostile, revoked.proxy, { code: "EPIPE" }])), "EPIPE");
  let deep: unknown = { code: "ETIMEDOUT" };
  for (let i = 0; i < 100; i++) deep = { cause: deep };
  assert.equal(extractSafeErrorCode(deep), undefined);
  assert.equal(extractSafeErrorCode({ errors: [...Array(100), { code: "ETIMEDOUT" }] }), undefined);
});

test("logger reads only known fields once, isolating throwing and mutating getters", t => {
  const lines: string[] = []; t.mock.method(console, "log", (line: string) => lines.push(line));
  const fields = { pid: 12, attempt: 1, count: 3, version: "1.2.3", code: "ETIMEDOUT" };
  const reads = new Set<PropertyKey>();
  log("started", new Proxy(fields, { get(target, key) {
    if (reads.has(key)) return "PRIVATE_TOKEN";
    reads.add(key);
    return Reflect.get(target, key);
  } }));
  const { time, event, ...logged } = JSON.parse(lines[0]!);
  assert.deepEqual(logged, fields);
  assert.deepEqual(reads, new Set(Object.keys(fields)));
  for (const key of Object.keys(fields)) {
    log("started", new Proxy(fields, { get(target, name) {
      if (name === key) throw new Error("PRIVATE_TOKEN");
      return Reflect.get(target, name);
    } }));
    const line = JSON.parse(lines.at(-1)!);
    assert.equal(line.event, "started");
    assert.equal(key in line, false);
    assert.equal(line.code, key === "code" ? undefined : "ETIMEDOUT");
  }
  assert.doesNotMatch(lines.join(""), /PRIVATE_TOKEN/);
});

test("strict policy hints use the requested locale without logging it and tolerate throwing getters", t => {
  const lines: string[] = []; t.mock.method(console, "log", (line: string) => lines.push(line));
  for (const locale of ["en", "zh"] as const) {
    log("deprecated_permission_policy_strict", { locale });
    const { time, ...entry } = JSON.parse(lines.at(-1)!);
    assert.deepEqual(entry, { event: "deprecated_permission_policy_strict", hint: text(locale, "deprecatedPermissionPolicyStrictHint") });
  }
  let reads = 0;
  log("deprecated_permission_policy_strict", { get locale(): never { reads++; throw new Error("PRIVATE_TOKEN"); } });
  assert.equal(reads, 1);
  assert.equal(JSON.parse(lines.at(-1)!).hint, text(systemLocale(), "deprecatedPermissionPolicyStrictHint"));
  assert.doesNotMatch(lines.join(""), /PRIVATE_TOKEN/);
});

test("startup failure hints localize backend versions and omit missing or corrupt manifests", t => {
  const lines: string[] = []; t.mock.method(console, "log", (line: string) => lines.push(line));
  const read = fs.readFileSync;
  let manifest: string | undefined;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (!String(args[0]).endsWith("/versions.json")) return read(...args);
    if (manifest === undefined) throw new Error("PRIVATE_TOKEN");
    return manifest;
  });
  syncBuiltinESMExports();
  try {
    const withBackends = (backends: Record<string, string>) => JSON.stringify({
      current: "1.0.0", versions: ["1.0.0"], requirements: { backends },
    });
    const valid = withBackends({ agy: ">=1.2.3", pi: ">=4.5.6" });
    for (manifest of [valid, undefined, "invalid JSON", withBackends({}), withBackends({ agy: "PRIVATE_TOKEN" })]) {
      for (const locale of ["en", "zh"] as const) {
        log("startup_failed", { code: "ECONNRESET", locale });
        const { time, ...entry } = JSON.parse(lines.at(-1)!);
        const versions = manifest !== valid ? "" : locale === "zh" ? "（agy >=1.2.3、pi >=4.5.6）" : " (agy >=1.2.3, pi >=4.5.6)";
        assert.deepEqual(entry, { event: "startup_failed", code: "ECONNRESET", hint: text(locale, "startupFailureHint", { versions }) });
        assert.match(entry.hint, /Telegram/);
        assert.doesNotMatch(entry.hint, /PRIVATE_TOKEN|\(\)|（）/);
      }
    }
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("logger revalidates codes and never prints arbitrary fields, messages, URLs or tokens", t => {
  const lines: string[] = []; t.mock.method(console, "log", (line: string) => lines.push(line));
  const token = "123456789:TEST_ONLY_PRIVATE_BOT_TOKEN";
  const url = "https://api.telegram.org/bot" + token + "/sendMessage";
  for (const code of ["PRIVATE_TOKEN", url, token, "ETIMEDOUT\n", "399", "600", "429.0", " 500", "500\n"]) {
    assert.equal(extractSafeErrorCode({ code, error_code: code, safeCode: code, message: "ETIMEDOUT" }), undefined);
    log("telegram_error", { code });
  }
  logTelegramError({ message: url, stack: token, payload: { code: "ETIMEDOUT" }, description: "ECONNRESET" });
  for (const line of lines) assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ["event", "time"]);
  logTelegramError(new HttpError(url, { code: "ECONNRESET", message: token }));
  logTelegramError({ error_code: 503, description: url });
  assert.equal(JSON.parse(lines.at(-2)!).code, "ECONNRESET");
  assert.equal(JSON.parse(lines.at(-1)!).code, "503");
  assert.doesNotMatch(lines.join("\n"), /PRIVATE|TEST_ONLY|api\.telegram|ETIMEDOUT/);
});
