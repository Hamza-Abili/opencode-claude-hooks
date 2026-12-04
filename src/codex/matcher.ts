import { codexMatcherAliases } from "../tools.ts";

const REGEX_SYNTAX = /[^a-zA-Z0-9_|]/;

export function matchesCodexTool(matcher: string | undefined, toolName: string): boolean {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  const aliases = codexMatcherAliases(toolName);
  if (!REGEX_SYNTAX.test(matcher)) {
    const names = matcher.split("|");
    return aliases.some((alias) => names.includes(alias));
  }
  let pattern: RegExp;
  try {
    pattern = new RegExp(matcher);
  } catch {
    return false;
  }
  return aliases.some((alias) => pattern.test(alias));
}
