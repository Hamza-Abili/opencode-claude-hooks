# Hook conformance evidence

The [catalog](catalog.json) comes from [OpenCode Harness Hooks](https://github.com/j-256/opencode-harness-hooks/tree/main/conformance). Its paths refer to that repository, where the [runner and evidence guide](https://github.com/j-256/opencode-harness-hooks/blob/main/conformance/README.md) describe how to repeat the comparisons. The catalog records the original engine's requirements, host profiles, and open questions. Support in this plugin is documented in its [compatibility table](../../README.md#compatibility).

The [Claude Stop cases](claude-stop.json) preserve command output and observed model-request counts from the [Claude Code 2.1.318 loopback fixture](https://github.com/j-256/opencode-harness-hooks/blob/main/test/fixtures/claude-stop-output-oracle.json). A second model request in this fixture means that the native hook caused a continuation. The bridge test checks its decision against that observation. The original runner also recorded transcript and UI details.

Run `bun test tests/conformance.test.ts` to exercise the bridge against those observations, the [Codex matcher contract](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/hooks/src/engine/matcher.rs), and host patch argument shapes. Codex 0.167.0 and 0.172.0 share the matcher implementation. These tests run in process. The catalog records the original engine's accepted V1 Stop exception and its outstanding V2 Stop requirement. Observing idle, injecting a continuation, and intercepting completion with queued human input require separate host checks.

The Codex feedback tests follow the native [Stop handler](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/hooks/src/events/stop.rs) and [PostToolUse handler](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/hooks/src/events/post_tool_use.rs). The V1 and V2 adapter tests exercise command hooks with simulated hosts to check the model-facing result and accompanying context.

The imported corpus is available under the [MIT License](LICENSE).
