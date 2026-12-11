import { runProxy } from "./backend/agy/proxy.js";
import { log, setLogStream } from "./logger.js";

setLogStream("stderr");
try {
  const result = await runProxy(process.argv.slice(2));
  if (result.signal) process.kill(process.pid, result.signal);
  else process.exitCode = result.code ?? 1;
} catch {
  log("startup_failed");
  process.exitCode = 1;
}
