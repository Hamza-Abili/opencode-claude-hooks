/**
 * Codex uses the same JSON stdin channel and most of the same field names as
 * Claude. Keep the shared payload builders, but project the fields Codex
 * expects to be nullable rather than an empty string.
 */
export function codexize(payload: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return { ...payload, transcript_path: null };
}
