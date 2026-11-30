/**
 * Live compatibility check against a real OpenCode installation.
 *
 * Starts an ephemeral `opencode serve` with this plugin configured in an
 * isolated HOME/XDG and a temporary project. Asserts:
 *   1. the plugin is active in `/api/plugin`;
 *   2. setup discovered the project Claude settings and registered the
 *      `claude-hooks` slash command;
 *   3. an admitted prompt (without a model run) executes the SessionStart and
 *      UserPromptSubmit hooks.
 *
 * The model-dependent hook paths stay in the host-local `harness/run.ts`; this
 * check is intentionally model-free so CI can run it against a downloaded
 * OpenCode binary.
 *
 * Usage: bun run compat   (or OPENCODE_BIN=/path bun run compat)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PLUGIN_ROOT = process.env.PLUGIN_SPEC ?? path.resolve(import.meta.dir, "..");
const OPENCODE = process.env.OPENCODE_BIN ?? "opencode";
const PLUGIN_ID = "opencode-hooks";
const password = crypto.randomUUID();
const port = 50700 + (process.pid % 200);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "och-compat-"));
const project = path.join(root, "project");
const home = path.join(root, "home");
const config = path.join(root, "config");
const data = path.join(root, "data");
const cache = path.join(root, "cache");
const runtime = path.join(root, "runtime");
const trace = path.join(root, "trace.jsonl");
const hookLog = path.join(root, "hook.log");

// Minimal allowlist: never inherit unrelated credentials from the caller.
const env: NodeJS.ProcessEnv = {};
for (const key of [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "SHELL",
  "TERM",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
]) {
  if (process.env[key] !== undefined) env[key] = process.env[key];
}
env.HOME = home;
env.XDG_CONFIG_HOME = config;
env.XDG_DATA_HOME = data;
env.XDG_CACHE_HOME = cache;
env.XDG_RUNTIME_DIR = runtime;
env.OPENCODE_SERVER_PASSWORD = password;

for (const dir of [home, config, data, cache, project]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.mkdirSync(path.join(config, "opencode"), { recursive: true });
fs.writeFileSync(
  path.join(config, "opencode", "opencode.json"),
  JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    plugins: [
      {
        package: PLUGIN_ROOT,
        options: { trust: "all", trace, dialects: ["claude-code", "codex"] },
      },
    ],
  })
);

const marker = (text: string) => `printf '${text}\\n' >> ${JSON.stringify(hookLog)}`;
fs.mkdirSync(path.join(project, ".claude"), { recursive: true });
fs.writeFileSync(
  path.join(project, ".claude", "settings.json"),
  `${JSON.stringify(
    {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: marker("session-start") }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: marker("prompt") }] }],
      },
    },
    null,
    2
  )}\n`
);
const codexHome = path.join(home, ".codex");
fs.mkdirSync(codexHome, { recursive: true });
fs.writeFileSync(
  path.join(codexHome, "hooks.json"),
  `${JSON.stringify(
    {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: marker("codex-session-start") }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: marker("codex-prompt") }] }],
      },
    },
    null,
    2
  )}\n`
);

let child: Bun.Subprocess<"ignore", "ignore", "pipe">;
try {
  child = Bun.spawn({
    cmd: [OPENCODE, "serve", "--port", String(port)],
    cwd: project,
    env,
    stdout: "ignore",
    stderr: "pipe",
  });
} catch (error) {
  fs.rmSync(root, { recursive: true, force: true });
  throw error;
}

let stderrTail = "";
async function drain(stream: ReadableStream<Uint8Array>): Promise<void> {
  try {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        stderrTail = (stderrTail + decoder.decode()).slice(-8000);
        return;
      }
      stderrTail = (stderrTail + decoder.decode(value, { stream: true })).slice(-8000);
    }
  } catch {
    // server closed
  }
}
const drainDone = drain(child.stderr as ReadableStream<Uint8Array>);

function tail(text: string): string {
  return text.trim().split("\n").slice(-15).join("\n");
}

function redact(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1***:***@");
}

function fail(message: string): never {
  console.error(`FAIL: ${redact(message)}`);
  if (stderrTail.trim()) console.error(`opencode stderr (tail):\n${redact(tail(stderrTail))}`);
  if (fs.existsSync(trace)) {
    console.error(`hook trace (tail):\n${redact(tail(fs.readFileSync(trace, "utf8")))}`);
  }
  process.exit(1);
}

let stopped = false;
function stop(): void {
  if (stopped) return;
  stopped = true;
  try {
    child.kill();
  } catch {
    // already exited
  }
}

process.on("exit", () => {
  stop();
  if (process.env.CLAUDE_HOOKS_KEEP_COMPAT === "1") {
    console.error(`compat root kept at ${root}`);
    return;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;

async function request(
  pathname: string,
  init: RequestInit = {}
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    ...init,
    headers: {
      authorization: auth,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    signal: AbortSignal.timeout(5000),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
}

async function api(pathname: string): Promise<{ status: number; body: unknown }> {
  return await request(pathname);
}

async function waitFor<T>(
  label: string,
  probe: () => Promise<T | undefined>,
  timeoutMs = 45_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      await drainDone;
      fail(
        `OpenCode server exited before ${label}: ${stderrTail.trim() || `exit ${child.exitCode ?? child.signalCode}`}`
      );
    }
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    await Bun.sleep(500);
  }
  fail(`timed out waiting for ${label}`);
}

type PluginInfo = { id: string; state?: { status?: string; message?: string } };
const plugins = await waitFor("the plugin", async () => {
  const response = await api("/api/plugin");
  if (response.status !== 200) return undefined;
  const data = (response.body as { data?: PluginInfo[] }).data ?? [];
  return data.some((plugin) => plugin.id === PLUGIN_ID && plugin.state?.status === "active")
    ? data
    : undefined;
});
const plugin = plugins.find((candidate) => candidate.id === PLUGIN_ID);
console.log(`PASS plugin: ${plugin?.id} state=${plugin?.state?.status}`);

type CommandInfo = { name: string };
const commands = await waitFor("the claude-hooks command", async () => {
  const response = await api("/api/command");
  if (response.status !== 200) return undefined;
  const data = (response.body as { data?: CommandInfo[] }).data ?? [];
  return data.some((command) => command.name === "claude-hooks") ? data : undefined;
});
console.log(`PASS command: ${commands.find((command) => command.name === "claude-hooks")?.name}`);

const ready = await waitFor("the plugin ready log", async () => {
  const match = stderrTail.match(/\[opencode-hooks\] ready \(sources=(\d+), trust=all\)/);
  return match === null ? undefined : match;
});
if (Number(ready[1]) < 1) fail(`plugin discovered no hook sources: ${ready[0]}`);
console.log(`PASS setup: ${ready[0]}`);

const created = await request("/api/session", { method: "POST", body: "{}" });
if (created.status !== 200) fail(`session creation failed: ${created.status}`);
const sessionID = (created.body as { data?: { id?: string } }).data?.id;
if (sessionID === undefined) {
  fail(`session creation returned no id: ${JSON.stringify(created.body)}`);
}

const prompt = await request(`/api/session/${sessionID}/prompt`, {
  method: "POST",
  body: JSON.stringify({ text: "compat smoke", resume: false }),
});
if (prompt.status !== 200) {
  fail(`prompt admission failed: ${prompt.status} ${JSON.stringify(prompt.body)}`);
}
console.log("PASS prompt: admitted without a model run");

type TraceEntry = {
  event?: string;
  handler?: string;
  status?: string;
  source?: string;
  session?: string;
};
function readTrace(): TraceEntry[] {
  if (!fs.existsSync(trace)) return [];
  return fs
    .readFileSync(trace, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TraceEntry);
}

const entries = await waitFor("the Claude and Codex lifecycle hooks", async () => {
  const lines = readTrace();
  const claudeStarted = lines.find(
    (entry) =>
      entry.event === "SessionStart" &&
      entry.status === "success" &&
      entry.source?.includes(".claude/settings.json")
  );
  const claudeSubmitted = lines.find(
    (entry) =>
      entry.event === "UserPromptSubmit" &&
      entry.status === "success" &&
      entry.source?.includes(".claude/settings.json")
  );
  const codexStarted = lines.find(
    (entry) =>
      entry.event === "SessionStart" &&
      entry.status === "success" &&
      entry.source?.startsWith("codex:")
  );
  const codexSubmitted = lines.find(
    (entry) =>
      entry.event === "UserPromptSubmit" &&
      entry.status === "success" &&
      entry.source?.startsWith("codex:")
  );
  return claudeStarted === undefined ||
    claudeSubmitted === undefined ||
    codexStarted === undefined ||
    codexSubmitted === undefined
    ? undefined
    : lines;
});
const claudeStarted = entries.find(
  (entry) =>
    entry.event === "SessionStart" &&
    entry.status === "success" &&
    entry.source?.includes(".claude/settings.json")
);
const claudeSubmitted = entries.find(
  (entry) =>
    entry.event === "UserPromptSubmit" &&
    entry.status === "success" &&
    entry.source?.includes(".claude/settings.json")
);
const codexStarted = entries.find(
  (entry) =>
    entry.event === "SessionStart" &&
    entry.status === "success" &&
    entry.source?.startsWith("codex:")
);
const codexSubmitted = entries.find(
  (entry) =>
    entry.event === "UserPromptSubmit" &&
    entry.status === "success" &&
    entry.source?.startsWith("codex:")
);
if (claudeStarted?.handler !== "command") {
  fail(`unexpected Claude SessionStart handler: ${claudeStarted?.handler}`);
}
if (claudeSubmitted?.handler !== "command") {
  fail(`unexpected Claude UserPromptSubmit handler: ${claudeSubmitted?.handler}`);
}
if (codexStarted?.handler !== "command") {
  fail(`unexpected Codex SessionStart handler: ${codexStarted?.handler}`);
}
if (codexSubmitted?.handler !== "command") {
  fail(`unexpected Codex UserPromptSubmit handler: ${codexSubmitted?.handler}`);
}
if (!claudeStarted.source?.includes(".claude/settings.json")) {
  fail(`SessionStart did not come from the project settings: ${claudeStarted.source}`);
}
if (!claudeSubmitted.source?.includes(".claude/settings.json")) {
  fail(`UserPromptSubmit did not come from the project settings: ${claudeSubmitted.source}`);
}
if (!codexStarted.source?.startsWith("codex:")) {
  fail(`Codex SessionStart did not come from the Codex user source: ${codexStarted.source}`);
}
if (!codexSubmitted.source?.startsWith("codex:")) {
  fail(`Codex UserPromptSubmit did not come from the Codex user source: ${codexSubmitted.source}`);
}
if (
  claudeStarted.session !== sessionID ||
  claudeSubmitted.session !== sessionID ||
  codexStarted.session !== sessionID ||
  codexSubmitted.session !== sessionID
) {
  fail(
    `hook trace session mismatch: claude=${claudeStarted.session}/${claudeSubmitted.session} codex=${codexStarted.session}/${codexSubmitted.session} expected=${sessionID}`
  );
}

const markerLines = new Set(
  (fs.existsSync(hookLog) ? fs.readFileSync(hookLog, "utf8") : "").split(/\r?\n/)
);
if (!markerLines.has("session-start")) fail("Claude SessionStart hook command did not run");
if (!markerLines.has("prompt")) fail("Claude UserPromptSubmit hook command did not run");
if (!markerLines.has("codex-session-start")) fail("Codex SessionStart hook command did not run");
if (!markerLines.has("codex-prompt")) fail("Codex UserPromptSubmit hook command did not run");
console.log("PASS hooks: Claude and Codex SessionStart/UserPromptSubmit executed");

console.log(`PASS live compatibility against ${OPENCODE}`);

// The server keeps the event loop alive; exit explicitly for a clean CI job.
stop();
process.exit(0);
