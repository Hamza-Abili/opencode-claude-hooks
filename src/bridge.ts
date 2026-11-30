import { codexize } from "./codex/payload.ts";
import type { HookRuntime } from "./runtime.ts";
import type { DialectID, HookEventName, RunResult, RunScope } from "./types.ts";

export interface HostPayloads {
  readonly claude: Record<string, unknown>;
  readonly codex?: Record<string, unknown>;
}

/**
 * Small host-facing seam: build one Claude payload and, when a Codex source is
 * enabled, the equivalent Codex payload. The runtime selects the payload per
 * source dialect and merges the decisions.
 */
export function runHooks(
  runtime: HookRuntime,
  events: HookEventName | Partial<Record<DialectID, HookEventName>>,
  payloads: HostPayloads,
  scope: RunScope
): Promise<RunResult> {
  const codex =
    payloads.codex === undefined || !runtime.hasDialect("codex")
      ? undefined
      : codexize(payloads.codex);
  return runtime.runDialects(
    events,
    {
      "claude-code": payloads.claude,
      ...(codex === undefined ? {} : { codex }),
    },
    scope
  );
}
