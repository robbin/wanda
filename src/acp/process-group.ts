import { captureProcessFingerprint, isSameProcess } from "../ops/process-fingerprint.js";
import { log } from "../logger.js";

export interface GroupStopOptions {
  expectedStartTime?: string;
  probeStartTime?: (pid: number) => string | undefined;
  graceMs?: number;
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  sleep?: (ms: number) => Promise<void>;
}
export async function stopProcessGroup(pid: number | undefined, options: GroupStopOptions = {}): Promise<void> {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1) return;
  const kill = options.kill ?? ((id, signal) => { process.kill(id, signal); });
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let gone = false, blocked = false;
  const safeIdentity = (): boolean => {
    if (options.expectedStartTime === undefined) return true;
    let startTime: string | undefined;
    try { startTime = (options.probeStartTime ?? (id => captureProcessFingerprint(id)?.startTime))(pid); }
    catch { /* An unavailable probe is not evidence that the leader exited. */ }
    if (isSameProcess({ pid, startTime: options.expectedStartTime }, startTime === undefined ? undefined : { pid, startTime })) return true;
    if (startTime === undefined) {
      try { kill(pid, 0); }
      catch (error) {
        // Only ESRCH proves the leader exited; EPERM/unknown failures must stop cleanup.
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      }
    }
    blocked = true;
    log("pid_reuse_avoided", { pid });
    return false;
  };
  const signal = async (sig: NodeJS.Signals | 0): Promise<"ok" | "gone" | "denied" | "blocked"> => {
    if (gone) return "gone"; // Never signal a potentially reused numeric group after ESRCH.
    if (blocked) return "blocked";
    for (let attempt = 0; attempt < 3; attempt++) {
      // Recheck after every await, including EPERM retries, not just before SIGTERM.
      if (sig !== 0 && !safeIdentity()) return "blocked";
      try { kill(-pid, sig); return "ok"; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ESRCH") { gone = true; return "gone"; }
        if (code !== "EPERM") return "denied";
        // macOS may report EPERM until SIGCHLD has reaped an exited leader.
        if (attempt < 2) await sleep(25);
      }
    }
    return "denied";
  };
  const term = await signal("SIGTERM");
  if (term === "gone" || term === "blocked") return;
  await sleep(options.graceMs ?? 1000);
  // Group leader may have exited while a worker is still alive.
  if (await signal(0) === "gone") return;
  if (await signal("SIGKILL") === "denied") throw new Error("process_group_cleanup_failed");
}
