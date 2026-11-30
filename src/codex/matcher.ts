import { codexMatcherAliases } from "../tools.ts";

/**
 * Codex matchers are regular expressions (not Claude's exact/comma form).
 * `apply_patch` additionally matches the `Edit` and `Write` aliases, while the
 * hook payload still reports `tool_name: "apply_patch"`.
 */
export function matchesCodexTool(matcher: string | undefined, toolName: string): boolean {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  let pattern: RegExp;
  try {
    pattern = new RegExp(matcher);
  } catch {
    return false;
  }
  return codexMatcherAliases(toolName).some((alias) => {
    pattern.lastIndex = 0;
    return pattern.test(alias);
  });
}
