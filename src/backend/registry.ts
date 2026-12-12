import type { Config } from "../config.js";
import { checkAgyVersion } from "./agy/version.js";
import { checkPiVersion } from "./pi/version.js";
import type { AgentBackendKind } from "./types.js";

interface BackendCli {
  minimum: string;
  doctorDryRun: string;
  // Doctor can still probe a binary when the rest of the configuration is invalid.
  binary(config?: Config, env?: NodeJS.ProcessEnv): string;
  checkVersion(binary: string, probe?: (binary: string) => Promise<string>): Promise<string>;
}

export const backendCli: Readonly<Record<AgentBackendKind, BackendCli>> = {
  agy: {
    minimum: "1.5.15", checkVersion: checkAgyVersion,
    doctorDryRun: "Check: agy --version (deferred in doctor dry-run)",
    binary: (config, env) => config?.agyBinary ?? (env?.AGY_BINARY || "agy"),
  },
  pi: {
    minimum: "1.8.0", checkVersion: checkPiVersion,
    doctorDryRun: "Check: pi --version (>= 1.8.0; deferred in doctor dry-run)",
    binary: (config, env) => config?.piBinary ?? (env?.PI_BINARY?.trim() || "pi"),
  },
};
