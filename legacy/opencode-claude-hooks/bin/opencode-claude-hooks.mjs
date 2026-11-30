#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let cli;
try {
  cli = require.resolve("@hamzaabili/opencode-hooks/cli");
} catch {
  console.error(
    "opencode-claude-hooks is a compatibility shim. Install @hamzaabili/opencode-hooks and run its CLI."
  );
  process.exit(1);
}
const result = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], {
  stdio: "inherit",
});
process.exit(result.status ?? 1);
