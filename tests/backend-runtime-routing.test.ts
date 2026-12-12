import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildBackendChildEnv } from "../src/backend/child-environment.js";
import { ClaudeCodeClient } from "../src/backend/claude/client.js";
import { CodexAppServerClient } from "../src/backend/codex/client.js";
import { StdioTransport } from "../src/backend/agy/transport.js";
import { createGeminiApiTransport } from "../src/backend/agy/gemini-profile.js";
import { loadConfig, sanitizeChildEnv, WANDA_CONFIG_KEYS } from "../src/config.js";
import { encodeRuntimeRouting } from "../src/runtime-routing.js";
import { temp, until } from "./helpers.js";

const unresolved = { kind: "unresolved" } as const;
const stale = { WANDA_RUNTIME_ROUTE: "stale", WANDA_PROFILE: "old", WANDA_BOT: "old", AGY_BOT_ENV_FILE: "old", WANDA_ENV_FILE: "old" };
const external = { CODEX_HOME: "/codex", OPENAI_API_KEY: "mock-openai", ANTHROPIC_API_KEY: "mock-anthropic", WANDA_PASEO_PROVIDERS_FILE: "/providers", PATH: "/bin", HTTPS_PROXY: "https://example.invalid" };

test("schema-based cleaning never mutates the caller, invents WANDA_HOME, or drops external configuration", () => {
  const env = Object.freeze({ ...Object.fromEntries([...WANDA_CONFIG_KEYS].map(k => [k, "old"])), ...external, ...stale,
    HOME: "/home/user", CLAUDE_CONFIG_DIR: "/config", GEMINI_API_KEY: "mock", GEMINI_OTHER_API_KEY: "mock", ACP_PROXY_SOURCE: "old" });
  assert.deepEqual(buildBackendChildEnv(env), sanitizeChildEnv(env));
  assert.deepEqual(buildBackendChildEnv(env, unresolved), { ...external, HOME: env.HOME, CLAUDE_CONFIG_DIR: "/config", WANDA_RUNTIME_ROUTE: encodeRuntimeRouting(unresolved) });
  assert.equal(env.WANDA_RUNTIME_ROUTE, "stale");
  assert.equal(buildBackendChildEnv({ ...env, WANDA_HOME: "~/install" }, unresolved).WANDA_HOME, "/home/user/install");
});

for (const backend of ["claude", "codex"]) test(`${backend}: actual session spawn replaces stale route after applying its auth policy`, async t => {
  const home = temp(t), trace = resolve(home, "trace");
  const env = Object.freeze({ ...external, ...stale, HOME: home, TELEGRAM_BOT_TOKEN: "mock", GEMINI_FALLBACK_API_KEY: "mock", GEMINI_API_KEY: "mock",
    DEFAULT_CWD: "old", ACP_PROXY_SOURCE: "old", WANDA_HOME: "~/install" });
  let captured: NodeJS.ProcessEnv | undefined;
  const options = { env, runtimeRouting: unresolved, spawn: ((_bin: string, args: string[], options: Parameters<typeof spawn>[2]) => {
    captured = options!.env;
    return spawn(process.execPath, [resolve(`tests/fixture-${backend}.mjs`), trace, "normal", ...args], options);
  }) as typeof spawn };
  const client = backend === "claude" ? new ClaudeCodeClient(options) : new CodexAppServerClient(options);
  t.after(() => client.dispose());
  if (backend === "claude") await client.newSession(home, { ephemeral: true });
  else await client.ensureConnected();
  const allowed = backend === "claude" ? { PATH: external.PATH, HTTPS_PROXY: external.HTTPS_PROXY, ANTHROPIC_API_KEY: external.ANTHROPIC_API_KEY } : external;
  assert.deepEqual(captured, { ...allowed, HOME: home, WANDA_HOME: resolve(home, "install"), WANDA_RUNTIME_ROUTE: encodeRuntimeRouting(unresolved) });
});

for (const mode of ["agy", "gemini", "proxy"]) test(`${mode}: real child receives only routing and the dedicated fallback key when requested`, async t => {
  const home = temp(t), cwd = resolve(home, "work"), binary = resolve(home, "probe.mjs"), report = resolve(home, "report");
  mkdirSync(cwd);
  // Report only presence/equality flags, never subprocess environment values or credentials.
  writeFileSync(binary, `#!${process.execPath}
import { writeFileSync } from 'node:fs';
const env = process.env, route = JSON.parse(env.WANDA_RUNTIME_ROUTE);
writeFileSync(${JSON.stringify(report)}, JSON.stringify({
  kind: route.kind, file: route.envFile, fallback: env.GEMINI_API_KEY === 'explicit-test-only',
  leaked: ['TELEGRAM_ALLOWED_USER_IDS','TELEGRAM_BOT_TOKEN','GEMINI_FALLBACK_API_KEY','AGY_BINARY','STATE_FILE','DEFAULT_CWD','ACP_PROXY_SOURCE','WANDA_ENV_FILE','WANDA_PROFILE','AGY_BOT_ENV_FILE'].some(k => k in env),
  external: !!env.WANDA_PASEO_PROVIDERS_FILE && !!env.OPENAI_API_KEY,
  inherited: env.GEMINI_API_KEY === 'old',
}));\n`, { mode: 0o700 });
  const env = { ...external, ...stale, HOME: home, DEFAULT_CWD: cwd, STATE_FILE: resolve(home, "state/state.json"),
    TELEGRAM_BOT_TOKEN: "mock", TELEGRAM_ALLOWED_USER_IDS: "123", AGY_BINARY: binary, GEMINI_API_KEY: "old", GEMINI_FALLBACK_API_KEY: "explicit-test-only", ACP_PROXY_SOURCE: "old" };
  const file = resolve(home, "proxy.env");
  if (mode === "proxy") {
    writeFileSync(file, `DEFAULT_CWD=${cwd}\nSTATE_FILE=${env.STATE_FILE}\nAGY_BINARY=${binary}\nAUTO_SEED_SKILL_MANAGER=false\nACP_PROXY_SOURCE=fixture\n`);
    const proxy = spawn(process.execPath, ["--import", "tsx", "src/acp-proxy.ts", "--env-file", file, "acp", "--", "--env-file", "literal"], {
      env: { HOME: home, ...external, WANDA_RUNTIME_ROUTE: "old" }, stdio: ["pipe", "ignore", "ignore"], timeout: 15000,
    });
    assert.equal((await once(proxy, "exit"))[0], 0);
  } else {
    const transport = mode === "agy" ? new StdioTransport({ binary, env, cwd, runtimeRouting: unresolved })
      : createGeminiApiTransport(loadConfig(env, home), unresolved, env);
    t.after(() => transport.close());
    await until(() => existsSync(report));
  }
  assert.deepEqual(JSON.parse(readFileSync(report, "utf8")), { kind: mode === "proxy" ? "env-file" : "unresolved",
    ...(mode === "proxy" ? { file } : {}), fallback: mode === "gemini", leaked: false, external: true, inherited: false });
});
