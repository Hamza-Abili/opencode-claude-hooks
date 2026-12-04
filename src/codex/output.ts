import type { ExecResult } from "../exec.ts";
import { type DecisionInput, mergeDecisions, type ParsedOutput, stripFences } from "../output.ts";
import type { Decision, HookEventName, RawHookOutput } from "../types.ts";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function readCodexOutput(value: unknown): RawHookOutput | undefined {
  if (!isObject(value)) return undefined;
  const specific = isObject(value.hookSpecificOutput) ? value.hookSpecificOutput : {};
  const permissionRaw = specific.permissionDecision ?? value.permissionDecision;
  const permission =
    permissionRaw === "allow" || permissionRaw === "ask" || permissionRaw === "deny"
      ? permissionRaw
      : undefined;
  const decisionRaw = value.decision;
  const decision = decisionRaw === "block" || decisionRaw === "approve" ? decisionRaw : undefined;
  return {
    continue: booleanValue(value.continue),
    stopReason: stringValue(value.stopReason),
    suppressOutput: booleanValue(value.suppressOutput),
    systemMessage: stringValue(value.systemMessage),
    decision,
    reason: stringValue(value.reason),
    permissionDecision: permission,
    permissionDecisionReason: stringValue(
      specific.permissionDecisionReason ?? value.permissionDecisionReason
    ),
    updatedInput: isObject(specific.updatedInput) ? specific.updatedInput : undefined,
    additionalContext: stringValue(specific.additionalContext ?? value.additionalContext),
  };
}

function parseCodexJson(text: string): RawHookOutput | undefined {
  const candidate = stripFences(text);
  if (candidate.length === 0) return {};
  try {
    return readCodexOutput(JSON.parse(candidate) as unknown) ?? {};
  } catch {
    return undefined;
  }
}

/**
 * Codex validates output fields per event. Reject fields that Codex would mark
 * as a failed hook instead of letting them block the host by accident.
 */
function validateCodexEventOutput(event: HookEventName, output: RawHookOutput): string | undefined {
  if (output.decision === "approve") {
    return "Codex does not support decision: approve";
  }
  if (output.permissionDecision !== undefined || output.updatedInput !== undefined) {
    if (event !== "PreToolUse") {
      return `Codex does not support permissionDecision/updatedInput on ${event}`;
    }
    if (output.permissionDecision === "ask") {
      return "Codex does not support permissionDecision: ask";
    }
    if (output.updatedInput !== undefined && output.permissionDecision !== "allow") {
      return "Codex requires permissionDecision: allow with updatedInput";
    }
  }
  if (output.suppressOutput !== undefined && (event === "PreToolUse" || event === "PostToolUse")) {
    return `Codex does not support suppressOutput on ${event}`;
  }
  if (
    event === "PreToolUse" &&
    (output.continue !== undefined || output.stopReason !== undefined)
  ) {
    return "Codex does not support continue/stopReason on PreToolUse";
  }
  if (output.decision === "block") {
    if (
      event !== "PreToolUse" &&
      event !== "PostToolUse" &&
      event !== "UserPromptSubmit" &&
      event !== "Stop" &&
      event !== "SubagentStop"
    ) {
      return `Codex does not support decision: block on ${event}`;
    }
  }
  return undefined;
}

/**
 * Parse Codex command-hook output. Codex keeps exit code 2 as a block or
 * continuation, uses exit 0 + JSON for structured decisions, and treats plain
 * stdout as additional context only for lifecycle events that support it.
 */
export function parseCodexCommandOutput(result: ExecResult, event: HookEventName): ParsedOutput {
  if (result.timedOut) {
    return {
      status: "timeout",
      message: `hook timed out${result.error === undefined ? "" : `: ${result.error}`}`,
    };
  }
  const feedbackEvent = event === "Stop" || event === "SubagentStop" || event === "PostToolUse";
  if (feedbackEvent && result.exitCode !== 0) {
    const reason = result.stderr.trim();
    if (result.exitCode === 2 && reason.length > 0) {
      return { status: "blocked", exitCode: 2, output: { decision: "block", reason } };
    }
    return {
      status: "error",
      exitCode: result.exitCode,
      message:
        result.error ??
        (result.exitCode === 2
          ? "Codex hook exited 2 without feedback on stderr"
          : `hook exited ${result.exitCode}`),
    };
  }
  if (result.exitCode === 2) {
    const reason = result.stderr.trim().length > 0 ? result.stderr.trim() : result.stdout.trim();
    return {
      status: "blocked",
      exitCode: 2,
      output: {
        decision: "block",
        reason: reason.length > 0 ? reason : "blocked by Codex hook (exit 2)",
      },
    };
  }

  const stdout = result.stdout.trim();
  if (result.stdoutTruncated && stdout.length > 0) {
    return { status: "error", exitCode: result.exitCode, message: "hook output was truncated" };
  }
  if (stdout.length > 0) {
    const output = parseCodexJson(stdout);
    if (output !== undefined) {
      if (
        feedbackEvent &&
        output.continue !== false &&
        output.decision === "block" &&
        !output.reason?.trim()
      ) {
        return { status: "error", exitCode: 0, message: "Codex block feedback requires a reason" };
      }
      const invalid = validateCodexEventOutput(event, output);
      if (invalid !== undefined)
        return { status: "error", exitCode: result.exitCode, message: invalid };
      return { status: "success", exitCode: result.exitCode, output };
    }
    if (result.exitCode !== 0) {
      return {
        status: "error",
        exitCode: result.exitCode,
        message: result.error ?? `hook exited ${result.exitCode}`,
      };
    }
    if (event === "Stop" || event === "SubagentStop") {
      return {
        status: "error",
        exitCode: 0,
        message: "Codex Stop hooks must return JSON; plain stdout is invalid",
      };
    }
    if (event === "SessionStart" || event === "UserPromptSubmit") {
      return { status: "success", exitCode: 0, output: { additionalContext: stdout } };
    }
    return { status: "success", exitCode: 0, output: {}, message: stdout };
  }

  if (result.error !== undefined && result.exitCode !== 0) {
    return { status: "error", exitCode: result.exitCode, message: result.error };
  }
  if (result.exitCode === 0) return { status: "success", output: {} };
  return {
    status: "error",
    exitCode: result.exitCode,
    message: result.stderr.trim() || `hook exited ${result.exitCode}`,
  };
}

/**
 * Codex `Stop`/`SubagentStop` give `continue: false` precedence over a
 * continuation requested by another matching hook.
 */
export function mergeCodexDecisions(
  event: HookEventName,
  inputs: readonly DecisionInput[]
): Decision {
  if (event === "PostToolUse") {
    const feedbackInputs = inputs.map((input) => {
      const output = input.output;
      if (output?.continue !== false) return input;
      const stopText = output.stopReason ?? "PostToolUse hook stopped execution";
      const reason = output.reason?.trim() || stopText;
      return { ...input, output: { ...output, decision: "block" as const, reason } };
    });
    const decision = mergeDecisions(event, feedbackInputs, "codex");
    decision.stop = false;
    return decision;
  }
  const decision = mergeDecisions(event, inputs, "codex");
  const firstStop = inputs.find((input) => input.output?.continue === false);
  if ((event === "Stop" || event === "SubagentStop") && firstStop !== undefined) {
    decision.blocked = false;
    decision.stop = true;
    if (decision.stopReason === undefined) {
      decision.stopReason =
        firstStop.output?.stopReason ?? firstStop.output?.reason ?? "stopped by Codex hook";
    }
  }
  return decision;
}
