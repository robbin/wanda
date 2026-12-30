import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { assessShellCommand, classifyAcpPermissionToolCall, type ApprovalRiskReason } from "../src/policy/permission-policy.js";
import { parseShellSegments } from "../src/policy/shell-lexer.js";
import { classify as claude } from "../src/backend/claude/approvals.js";
import { classify as codex, commandMethod, patchMethod, PatchIndex, mcpMethod } from "../src/backend/codex/approvals.js";
import { registerSecret } from "../src/core/secrets.js";
import { approvalDisplay } from "../src/bridge/session/approval-display.js";
import { formatApprovalReason } from "../src/i18n.js";
import { formatApprovalCard } from "../src/telegram/bot-events.js";
import { workspaceFixture } from "./fixture-helpers.js";
import { busySetup } from "./busy-helpers.js";

function shell(command: string) {
  const result = assessShellCommand(command);
  assert.ok(result.sensitive, command);
  return result.risk;
}

test("lexer records physical segment starts and bounded syntax failure reasons", () => {
  assert.deepEqual(parseShellSegments("# test\n echo 'a\nb'; pwd\n\\\n  echo x\n\nls").map(p => p.line), [2, 3, 5, 7]);
  for (const [input, subreason] of [
    ["cat <<EOF", "heredoc"], ["echo $((1+2))", "command_substitution"], ["echo `pwd`", "backtick"],
    ["cat <(pwd)", "process_substitution"], ["(pwd)", "subshell"], ["echo 'x\ny", "unclosed_quote"],
    ["env -S hidden", "wrapper_option"], ["eval hidden", "eval_or_case"], ["$hidden args", "dynamic_target"],
  ]) assert.deepEqual(shell("echo safe\n\n" + input), { category: "unsupported_shell_syntax", subreason, line: 3 });
  assert.deepEqual(shell("pwd\n".repeat(513)), { category: "unsupported_shell_syntax", subreason: "parse_budget", line: 513 });
  assert.equal(shell("x".repeat(65537)).subreason, "parse_budget");
  assert.equal(shell(" ").subreason, "missing_target");
});

test("quoted object keys in inline scripts and heredocs are not protected writes", () => {
  for (const command of [
    `python3 -c 'print(issue["state"])'`,
    `node -e 'console.log(obj["etc"])'`,
    `python3 - <<'PY'\nstatus = data["state"]\nPY`,
  ]) assert.deepEqual(assessShellCommand(command), { sensitive: false }, command);
});

test("quoted heredoc paths retain their risk category and physical line", () => {
  for (const [path, category] of [
    ["state/foo.json", "protected_write"], ["state\\foo.json", "protected_write"],
    ["/etc/hosts", "protected_write"], ["BOT.md", "protected_write"], [".env", "credential_access"],
  ] as const) {
    const hit = shell(`python3 - <<'PY'\nopen("${path}")\nPY`);
    assert.equal(hit.category, category, path);
    assert.equal(hit.line, 2, path);
  }
});

test("shell audit labels are static and omit arbitrary command text", () => {
  assert.deepEqual(shell("ls\nbash -lc 'pwd\n/private/rm -rf hidden'"), { category: "destructive_delete", operation: "rm", line: 3 });
  assert.deepEqual(shell("echo x | sh"), { category: "piped_shell", operation: "sh", line: 1 });
  assert.deepEqual(shell("sudo hidden"), { category: "privilege_escalation", operation: "sudo", line: 1 });
  assert.equal(shell("echo $PRIVATE_ACCESS_TOKEN").subreason, "credential_expansion");
  assert.equal(shell("printenv").subreason, "env_dump");
  assert.equal(shell("curl -o BOT.md url").category, "protected_write");
  assert.equal(shell("cd $where; touch file").subreason, "dynamic_target");
  for (const input of ["hidden .env", "mkfs.hidden arg", "hidden > BOT.md", "hidden $PRIVATE_ACCESS_TOKEN"]) {
    assert.doesNotMatch(JSON.stringify(shell(input)), /hidden|PRIVATE|env|BOT/);
  }
  for (const input of ["git push origin main", "git reset --soft HEAD~1", "git clean -nfd", "echo ok"]) {
    assert.deepEqual(assessShellCommand(input), { sensitive: false });
  }
});

test("power and service control commands request privileged system control in both locales", () => {
  for (const operation of ["launchctl", "systemctl", "service", "shutdown", "reboot", "halt", "poweroff"]) {
    const risk = shell(operation);
    assert.deepEqual(risk, { category: "privilege_escalation", operation, line: 1 });
    assert.match(formatApprovalReason(risk, "en"), /Requests elevated privileges or system control/);
    assert.match(formatApprovalReason(risk, "zh"), /请求提权或系统控制/);
  }
});

test("ACP attributes risk to the vetoing field, not the displayed command or an unrelated duplicate", () => {
  const classify = classifyAcpPermissionToolCall;
  const hidden = classify({ name: "bash", rawInput: { command: "pwd" }, args: { command: "pwd\nrm -rf PRIVATE" } });
  assert.equal(hidden.reason, "sensitive_command");
  assert.deepEqual(hidden.risk, { category: "destructive_delete", operation: "rm", subreason: "conflicting_input" });
  assert.equal(classify({ name: "bash", rawInput: { command: "sudo x" }, args: { description: "sudo x" } }).risk?.line, 1);
  assert.equal(classify({ name: "write", rawInput: { path: "note" }, args: { path: "BOT.md" } }).risk?.subreason, "conflicting_input");
  assert.equal(classify({ name: "read", locations: [{ path: ".env" }] }).risk?.category, "credential_access");
  assert.equal(classify({ name: "edit", rawInput: { file_path: "x", extraDir: "state" } }).risk?.category, "protected_write");
  assert.equal(classify({ name: "edit", rawInput: { file_path: "x" }, args: { hiddenPath: ".env" } }).risk?.subreason, "conflicting_input");
  assert.equal(classify({ name: "bash", rawInput: {} }).risk?.subreason, "missing_target");
  const malformed = classify({ name: "bash", rawInput: { command: "pwd" }, args: { command: [] } });
  assert.equal(malformed.reason, "malformed_input");
  assert.equal(malformed.risk?.subreason, "conflicting_input");
  assert.equal(classify({ name: "delete_file" }).risk?.subreason, "delete_tool");
});

test("native adapters distinguish state, credentials, path uncertainty, command actions and destructive patches", t => {
  const { cwd } = workspaceFixture(t);
  const brain = { defaultCwd: cwd, allowedCwdRoots: [cwd], stateFile: resolve(cwd, "local.db") };
  const patches = new PatchIndex();
  const risk = (verdict: string | { risk: ApprovalRiskReason }) => {
    assert.ok(typeof verdict === "object");
    return verdict.risk;
  };
  const bash = (command: string, extra = {}) => risk(codex(commandMethod, { command, itemId: "c", ...extra }, patches, cwd, "default", brain));
  const native = (name: string, input: Record<string, unknown>) => risk(claude(name, input, "default", cwd, brain));
  const command = "pwd\nbash -c 'cat local.db'";
  assert.deepEqual(bash(command), { category: "protected_state", operation: "cat", line: 2 });
  assert.deepEqual(native("Bash", { command }), bash(command));
  assert.equal(native("Read", { file_path: "local.db" }).category, "protected_state");
  assert.equal(native("Grep", { path: ".env", pattern: "x" }).category, "credential_access");
  assert.equal(native("Glob", { pattern: "../*" }).category, "unverified_target");
  assert.equal(native("Write", { file_path: "../note", content: "" }).category, "unverified_target");
  assert.equal(native("NotebookEdit", { notebook_path: "MEMORY.md", new_source: "" }).category, "protected_write");
  assert.equal(bash("ls", { cwd: resolve(cwd, "missing") }).subreason, "unverified_cwd");
  assert.equal(bash("ls", { commandActions: [{ type: "unexpected" }] }).subreason, "unverified_action");
  assert.equal(bash("ls", { commandActions: [{ type: "read", path: "local.db" }] }).category, "protected_state");
  assert.equal(bash("rm -f x").operation, "rm");
  for (const [path, category] of [["local.db", "protected_state"], [".env", "credential_access"], ["BOT.md", "protected_write"], ["delete", "destructive_delete"]] as const) {
    patches.observe({ type: "fileChange", id: path, changes: [{ path, kind: { type: path === "delete" ? "delete" : "add" }, diff: "" }] }, false);
    assert.equal(risk(codex(patchMethod, { itemId: path }, patches, cwd, "default", brain)).category, category);
  }
  assert.equal(risk(codex(mcpMethod, { mode: "form", serverName: "wanda-brain", _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "unknown" } }, patches, cwd, "default", brain)).category, "tool_approval");
});

test("approval event is a bounded projection: redact before clipping, never expose hidden args or full request", async t => {
  const h = busySetup(t);
  await h.manager.prompt("1", "hold");
  const sessionId = h.prompts[0]!.id;
  const command = "pwd\n" + "echo ok\n".repeat(220) + "sudo echo --token 'PRIVATE" + "x ".repeat(900) + "'\n" + "echo after\n".repeat(180);
  const request = { sessionId, rpcId: "card", toolCall: { title: "Run\n\u202ecmd", name: "bash", rawInput: { command, nested: "PRIVATE" }, args: { hidden: "PRIVATE" } },
    options: [{ optionId: "PRIVATE", kind: "allow_once", name: "Allow" }] };
  h.permission(request);
  const a = h.events.find(e => e.kind === "approval")!.approval;
  assert.doesNotMatch(JSON.stringify(a), /PRIVATE|\u202e/);
  assert.equal(a.risk?.line, 222);
  assert.ok(a.omittedBefore && a.omittedAfter);
  assert.equal(a.text.split("\n").length - 1 + a.omittedBefore + a.omittedAfter, command.split("\n").length);
  assert.match(a.text, /sudo echo \[sensitive argument hidden\]/);
  assert.ok(a.text.length <= 1561);
  assert.match(formatApprovalCard(a, "en"), /^Tool: Run cmd\nReason: .*sudo · line 222\n.*omitted/);
  assert.match(formatApprovalCard(a, "zh"), /^工具：Run cmd\n审批原因：.*sudo · 第 222 行\n.*省略/);
  assert.equal(request.toolCall.rawInput.command, command);
  await h.manager.approve("1", a.token, 0);
  assert.deepEqual(h.permissions, [{ id: "card", outcome: { outcome: "selected", optionId: "PRIVATE" } }]);
});

test("direct trash approval uses only the exact path, never a prepared summary or a hidden target", () => {
  registerSecret("path: notes/label-boundary.md");
  for (const name of ["mcp__wanda_fs__fs_trash", "mcp__wanda-fs__fs_trash"]) {
    const display = (rawInput: unknown) => approvalDisplay({ sessionId: "s", rpcId: 1,
      toolCall: { name, rawInput }, options: [], summary: "wrong" });
    for (const path of ["notes/a%2Fb.md", "notes/a%zz  b.md"]) {
      assert.deepEqual(display({ path }), { text: "wanda-fs.fs_trash\npath: " + path, truncated: false });
    }
    for (const marker of ["URL", "credential", "sensitive field", "sensitive argument"])
      assert.equal(display({ path: `notes/[${marker} hidden].md` }), undefined);
    assert.equal(display({ path: "notes/label-boundary.md" }), undefined);
    for (const input of [undefined, {}, { path: "one", file_path: "two" }, { path: "a\rname" }, { path: "x".repeat(501) }])
      assert.equal(display(input), undefined);
  }
});

test("unverified line mappings use a prefix; long single lines and redaction across the cutoff stay bounded", () => {
  const display = (command: string, line: number, commandLineCount?: number) => approvalDisplay({ sessionId: "s", rpcId: 1,
    toolCall: { rawInput: { command } }, options: [], commandLineCount }, line);
  const result = display("echo start\n" + "echo ok\n".repeat(250) + "echo --token 'PRIVATE\nHIDDEN'\nsudo ls", 254);
  assert.ok(result);
  assert.equal(result.omittedBefore, undefined);
  assert.ok(result.truncated && result.text.includes("echo start"));
  const native = display("echo start\n" + "echo ok\n".repeat(250) + "sudo ls", 252, 253);
  assert.ok(native);
  assert.equal(native.omittedBefore, undefined);
  const single = display("sudo echo " + "x ".repeat(680) + "--token 'PRIVATE" + " y".repeat(1000) + "'" + " z".repeat(500), 1);
  assert.ok(single?.truncated && single.text.length <= 1401);
  assert.doesNotMatch(single.text, /PRIVATE/);
});
