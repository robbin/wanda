import type { SessionManager } from "../src/bridge/session/manager.js";

/** Drive only the idle clock, leaving backend/Telegram RPCs on their normal test fixtures. */
export function idleClock(manager: SessionManager) {
  let now = 0;
  manager["config"].sessionIdleTimeoutMs = 3000;
  manager["config"].idleTickMs = 1000;
  manager["now"] = () => now;
  manager["lastIdleTick"] = now;
  return async (ticks = 3) => {
    for (let i = 0; i < ticks; i++) {
      now += 1000; manager["idleTick"]();
      await Promise.all([...manager["queues"].values()]);
    }
  };
}
