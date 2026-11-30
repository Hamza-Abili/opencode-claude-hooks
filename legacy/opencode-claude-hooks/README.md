# @hamzaabili/opencode-claude-hooks (compatibility shim)

This package is a thin compatibility shim for existing Claude-only installs.
It re-exports [`@hamzaabili/opencode-hooks`](https://www.npmjs.com/package/@hamzaabili/opencode-hooks),
which runs both Claude Code and Codex hooks in OpenCode V1 and V2.

Existing configuration keeps working, but new installs should use the new
package name:

```jsonc
{
  "plugins": [
    {
      "package": "@hamzaabili/opencode-hooks",
      "options": { "trust": "user" }
    }
  ]
}
```

The trust store filename, `claude_hooks_status` tool and `/claude-hooks` command
are retained by the new package, so approvals and workflow do not change.
