import { watch, type FSWatcher } from "node:fs";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { registerSecret } from "../../logger.js";
import { historyLocation, type HistoryOptions } from "./history.js";
import { historyConnectionGuard, syncHistoryIndex } from "./history-index.js";

/** Watch the authority, not just bot-local calls: proxy and CLI writers also append here. */
function maintain(options: HistoryOptions) {
  registerSecret(process.env.GEMINI_API_KEY);
  registerSecret(process.env.GEMINI_FALLBACK_API_KEY);
  let archive: FSWatcher | undefined, parent: FSWatcher | undefined, timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        if (!archive) {
          const loc = historyLocation(options, false);
          archive = watch(loc.directory, (_, name) => { if (!name || name.endsWith(".jsonl")) schedule(); });
          archive.on("error", reset);
        }
      } catch { /* Missing archive or unsupported watcher. The periodic sweep can retry. */ }
      syncHistoryIndex(options);
    }, 350);
  };
  const reset = () => { archive?.close(); archive = undefined; schedule(); };
  try {
    parent = watch(options.defaultCwd, (_, name) => { if (!name || name === "history") reset(); });
    parent.on("error", () => parent?.close());
  } catch { /* Periodic sweep remains available. */ }
  const sweep = setInterval(reset, 5 * 60_000);
  schedule();
  parentPort!.once("message", () => { clearInterval(sweep); clearTimeout(timer); archive?.close(); parent?.close(); });
}
if (workerData?.wandaHistoryMaintenance) maintain(workerData.options);

export function startHistoryMaintenance(options: HistoryOptions): () => Promise<void> {
  if (options.historyArchiveEnabled !== false) {
    try {
      // In source checkouts Worker does not inherit tsx's ESM resolver. Production loads plain compiled JS.
      const entry = import.meta.url.endsWith(".ts") ? new URL("data:text/javascript," + encodeURIComponent(
        `import { register } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))}; register(); await import(${JSON.stringify(import.meta.url)});`)) : new URL(import.meta.url);
      const worker = new Worker(entry, { execArgv: [], workerData: { wandaHistoryMaintenance: true, historyConnectionGuard, options } });
      worker.on("error", () => { /* Optional cache; never propagate native diagnostics to the bot. */ });
      const exited = new Promise<void>(done => worker.once("exit", () => done()));
      worker.unref();
      return () => { worker.ref(); worker.postMessage("stop"); return exited; };
    } catch { /* Worker unavailable: consumers fall back to the archive. */ }
  }
  return async () => {};
}
