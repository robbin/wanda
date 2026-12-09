import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { readFileSync } from "node:fs";

export interface ProcessFingerprint { readonly pid: number; readonly startTime: string }
export interface ProcessFingerprintDependencies {
  platform?: NodeJS.Platform;
  readFile?: (path: string) => string;
  execFile?: (file: string, args: string[], options: ExecFileSyncOptionsWithStringEncoding) => string;
}

/** Best-effort, synchronous capture immediately after spawn; never propagates OS diagnostics. */
export function captureProcessFingerprint(pid: number | undefined, deps: ProcessFingerprintDependencies = {}): ProcessFingerprint | undefined {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") return undefined;
  if (platform === "linux") {
    try {
      const stat = (deps.readFile ?? (path => readFileSync(path, "utf8")))(`/proc/${pid}/stat`);
      // comm can contain spaces, newlines and ')' characters. Only the final ')' terminates it.
      const end = stat.lastIndexOf(")");
      if (!stat.startsWith(`${pid} (`) || end < 0) return undefined;
      const fields = stat.slice(end + 1).trim().split(/\s+/);
      const startTime = fields[19]; // tail starts at field 3 (state), starttime is field 22.
      if (!startTime || !/^\d+$/.test(startTime) || !/^[A-Za-z]$/.test(fields[0] ?? "")) return undefined;
      return { pid, startTime: BigInt(startTime).toString() };
    } catch { /* No procfs (or unreadable process): try the bounded POSIX fallback. */ }
  }
  try {
    const output = (deps.execFile ?? ((file, args, options) => execFileSync(file, args, options)))(
      "/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8", timeout: 2000, maxBuffer: 4096, shell: false,
        stdio: ["ignore", "pipe", "ignore"],
        // Fixed locale/timezone; never pass credentials or dynamic-loader/Node options.
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC", NODE_V8_COVERAGE: undefined },
      });
    const startTime = output.trim().replace(/\s+/g, " ");
    if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(startTime)) return undefined;
    return { pid, startTime };
  } catch { return undefined; }
}

export function isSameProcess(expected: ProcessFingerprint | undefined, current: ProcessFingerprint | undefined): boolean {
  return !!expected && !!current && expected.pid === current.pid &&
    typeof expected.startTime === "string" && expected.startTime.trim().length > 0 && expected.startTime === current.startTime;
}

// Cache even a failed capture: lock writes must not spawn ps repeatedly or adopt a later identity.
const ownFingerprint = captureProcessFingerprint(process.pid);
if (ownFingerprint) Object.freeze(ownFingerprint);
export function getOwnProcessFingerprint(): ProcessFingerprint | undefined { return ownFingerprint; }
