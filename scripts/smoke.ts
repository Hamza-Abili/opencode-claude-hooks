import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const rootPackage = JSON.parse(
  await readFile(join(import.meta.dir, "..", "package.json"), "utf8")
) as { version: string };
const legacyDir = join(import.meta.dir, "..", "legacy", "opencode-claude-hooks");
const legacyPath = join(legacyDir, "package.json");
let legacyDirExists = true;
try {
  await access(legacyDir);
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  legacyDirExists = false; // The published tarball omits the separate legacy package.
}
if (legacyDirExists) {
  // A present but unreadable/malformed shim must fail, not be skipped.
  const legacyPackage = JSON.parse(await readFile(legacyPath, "utf8")) as {
    version: string;
    dependencies?: Record<string, string>;
    bin?: Record<string, string>;
  };
  if (legacyPackage.version !== rootPackage.version) {
    throw new Error("legacy shim version must match the main package");
  }
  if (legacyPackage.dependencies?.["@hamzaabili/opencode-hooks"] !== rootPackage.version) {
    throw new Error("legacy shim must depend on the matching main package version");
  }
  if (legacyPackage.bin?.["opencode-claude-hooks"] === undefined) {
    throw new Error("legacy shim is missing its CLI bin");
  }
}

const directory = await mkdtemp(join(tmpdir(), "och-smoke-"));
const home = join(directory, "home");
await mkdir(join(directory, ".claude"), { recursive: true });
await mkdir(join(home, ".codex"), { recursive: true });
await writeFile(
  join(home, ".codex", "hooks.json"),
  `${JSON.stringify(
    {
      hooks: {
        PreToolUse: [
          {
            matcher: "^Bash$",
            hooks: [{ type: "command", command: "echo codex" }],
          },
        ],
      },
    },
    null,
    2
  )}\n`,
  "utf8"
);
await writeFile(
  join(directory, ".claude", "settings.json"),
  `${JSON.stringify(
    {
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "echo ok", if: "Bash(git *)" },
              { type: "http", url: "https://example.invalid/hook" },
            ],
          },
        ],
        Stop: [
          {
            hooks: [
              { type: "command", command: "echo done" },
              { type: "mcp_tool", server: "x", tool: "y" },
            ],
          },
        ],
      },
    },
    null,
    2
  )}\n`,
  "utf8"
);

const child = Bun.spawn(
  [
    "bun",
    join(import.meta.dir, "..", "src", "cli.ts"),
    "doctor",
    "--directory",
    directory,
    "--home",
    home,
    "--dialect",
    "claude-code",
    "--dialect",
    "codex",
    "--json",
  ],
  { stdout: "pipe", stderr: "pipe" }
);
const output = await new Response(child.stdout).text();
const error = await new Response(child.stderr).text();
const code = await child.exited;
if (code !== 0) {
  console.error(error);
  throw new Error(`doctor exited ${code}`);
}
const report = JSON.parse(output) as {
  sources: Array<{ dialect: string; events: Record<string, number> }>;
  unsupportedHandlers: string[];
};
if (report.sources.length !== 2) throw new Error("expected two sources");
if (!report.sources.some((source) => source.dialect === "claude-code")) {
  throw new Error("expected a Claude source");
}
if (!report.sources.some((source) => source.dialect === "codex")) {
  throw new Error("expected a Codex source");
}
if (report.unsupportedHandlers.length !== 1) throw new Error("expected one unsupported handler");

const cli = join(import.meta.dir, "..", "dist", "cli.mjs");
const runtimes: Array<{ label: string; path: string }> = [{ label: "bun", path: process.execPath }];
const node = Bun.which("node");
if (node !== null) runtimes.push({ label: "node", path: node });
for (const runtime of runtimes) {
  const check = Bun.spawn([runtime.path, cli, "version"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const version = await new Response(check.stdout).text();
  const versionError = await new Response(check.stderr).text();
  const versionCode = await check.exited;
  if (versionCode !== 0) {
    console.error(versionError);
    throw new Error(`${runtime.label} cli exited ${versionCode}`);
  }
  if (!version.includes("opencode-hooks")) {
    throw new Error(`${runtime.label} cli output is missing the version prefix`);
  }
}

const policyHome = join(directory, "policy-home");
await mkdir(join(policyHome, ".codex"), { recursive: true });
await writeFile(
  join(policyHome, ".codex", "hooks.json"),
  `${JSON.stringify(
    {
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "echo codex" }] }],
      },
    },
    null,
    2
  )}\n`,
  "utf8"
);
for (const check of [
  { name: "disabled", config: "[features]\nhooks = false\n", warning: "disabled" },
  { name: "malformed", config: "not = = toml\n", warning: "invalid or unreadable" },
]) {
  await writeFile(join(policyHome, ".codex", "config.toml"), check.config, "utf8");
  for (const runtime of runtimes) {
    const run = Bun.spawn(
      [
        runtime.path,
        cli,
        "doctor",
        "--directory",
        directory,
        "--home",
        policyHome,
        "--dialect",
        "codex",
        "--json",
      ],
      { stdout: "pipe", stderr: "pipe" }
    );
    const stdout = await new Response(run.stdout).text();
    const stderr = await new Response(run.stderr).text();
    const code = await run.exited;
    if (code !== 0) {
      console.error(stderr);
      throw new Error(`${runtime.label} ${check.name} policy doctor exited ${code}`);
    }
    const policyReport = JSON.parse(stdout) as {
      sources: Array<{ dialect: string; scope?: string }>;
      warnings: string[];
    };
    if (
      policyReport.sources.some(
        (source) => source.dialect === "codex" && source.scope !== "managed"
      )
    ) {
      throw new Error(`${runtime.label} ${check.name} policy: expected no user Codex sources`);
    }
    if (!policyReport.warnings.some((warning) => warning.includes(check.warning))) {
      throw new Error(`${runtime.label} ${check.name} policy: missing warning`);
    }
  }
}
console.log(
  `smoke ok (${report.sources.length} source, ${report.unsupportedHandlers.length} unsupported handler; cli ${runtimes.map((runtime) => runtime.label).join("+")})`
);
