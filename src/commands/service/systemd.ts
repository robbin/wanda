import { clean } from "./environment.js";
import { type RenderOptions, persistentPath, validateRender } from "./render.js";

function systemdQuote(value: string, exec = false): string {
  // % specifiers apply to all these directives; $ expansion applies only to ExecStart.
  let escaped = clean(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  if (exec) escaped = escaped.replace(/\$/g, "$$$$");
  return '"' + escaped + '"';
}

function systemdPath(value: string): string {
  const escaped = clean(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return /[\s"\\]/.test(value) ? '"' + escaped + '"' : escaped;
}

export function renderSystemdUnit(o: RenderOptions): string {
  validateRender(o);
  return `[Unit]
Description=${clean(o.description ?? "Wanda").replace(/%/g, "%%")}
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=3

[Service]
Type=simple
WorkingDirectory=${systemdPath(o.repoRoot)}
ExecStart=${[o.nodePath, "--env-file=" + o.envFile, o.distEntry].map(s => systemdQuote(s, true)).join(" ")}
Environment=${systemdQuote("PATH=" + persistentPath(o.path))}
Restart=on-failure
RestartSec=10
TimeoutStopSec=15
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
`;
}
