import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parse } from "#toml";
import type { Discovered, HookSource, Options, Scope } from "../types.ts";
import { isDirectory, isInside, pathExists, readTextFile } from "../util.ts";
import { parseCodexHooksFile } from "./parse.ts";

export interface CodexDiscoverInput {
  readonly directory: string;
  readonly home: string;
  readonly options: Options;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Test seam; production uses the platform managed Codex directory. */
  readonly managedRoot?: string;
}

interface CodexFile {
  readonly path: string;
  readonly scope: Scope;
  readonly trusted: boolean;
  readonly label: string;
}

interface MutableDiscovered {
  sources: HookSource[];
  warnings: string[];
  unsupportedEvents: string[];
  unsupportedHandlers: string[];
  enabledPlugins: Record<string, boolean>;
  seenPaths: Set<string>;
}

function emptyDiscovered(): MutableDiscovered {
  return {
    sources: [],
    warnings: [],
    unsupportedEvents: [],
    unsupportedHandlers: [],
    enabledPlugins: {},
    seenPaths: new Set(),
  };
}

function defaultManagedRoot(): string {
  if (process.platform === "win32") {
    return join(process.env.ProgramData ?? "C:\\ProgramData", "OpenAI", "Codex");
  }
  return "/etc/codex";
}

async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

interface HookPolicy {
  enabled?: boolean;
  managedOnly: boolean;
  inline: boolean;
}

function table(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined || typeof value === "boolean") return value;
  throw new Error("expected a boolean hook policy setting");
}

async function readPolicy(
  path: string,
  featureRequirements = false
): Promise<HookPolicy | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      await lstat(path);
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw statError;
    }
    throw error;
  }
  const doc = parse(text);
  let features = doc.features;
  if (featureRequirements) {
    if (features !== undefined && doc.feature_requirements !== undefined) {
      throw new Error("duplicate features table");
    }
    features = features ?? doc.feature_requirements;
  }
  if (features !== undefined && !table(features)) throw new Error("invalid features table");
  const enabled = optionalBoolean(features?.hooks);
  const legacy = optionalBoolean(features?.codex_hooks);
  return {
    enabled: enabled === false || legacy === false ? false : (enabled ?? legacy),
    managedOnly: featureRequirements && optionalBoolean(doc.allow_managed_hooks_only) === true,
    inline: Object.hasOwn(doc, "hooks"),
  };
}

async function scopeFor(
  path: string,
  input: CodexDiscoverInput,
  managedRoot: string
): Promise<Scope> {
  const realPath = await canonical(path);
  const realManaged = await canonical(managedRoot);
  if (isInside(realManaged, realPath)) return "managed";
  const realHome = await canonical(input.home);
  // Only the documented default user location is auto-trusted. Arbitrary home
  // paths, other projects and parent workspace .codex directories stay project
  // scoped until the user explicitly trusts the fingerprint.
  if (isInside(join(realHome, ".codex"), realPath)) return "user";
  return "project";
}

function trustedScope(scope: Scope): boolean {
  return scope === "user" || scope === "managed";
}

async function addFile(file: CodexFile, output: MutableDiscovered): Promise<void> {
  const key = await canonical(file.path);
  if (output.seenPaths.has(key)) return;
  output.seenPaths.add(key);
  const text = await readTextFile(file.path);
  if (text === undefined) {
    output.warnings.push(`${file.path}: unreadable Codex hooks file`);
    return;
  }
  let data: unknown;
  try {
    data = JSON.parse(text) as unknown;
  } catch {
    output.warnings.push(`${file.path}: invalid Codex hooks JSON`);
    return;
  }
  const parsed = parseCodexHooksFile(data, basename(file.path));
  output.warnings.push(...parsed.warnings);
  output.unsupportedEvents.push(...parsed.unsupportedEvents);
  output.unsupportedHandlers.push(...parsed.unsupportedHandlers);
  if (parsed.entries.length === 0) return;
  const source: HookSource = {
    id: `codex:${file.scope}:${file.path}`,
    label: file.label,
    path: file.path,
    dialect: "codex",
    scope: file.scope,
    trustedByDefault: file.trusted,
    entries: parsed.entries,
    warnings: parsed.warnings,
  };
  output.sources.push(source);
}

async function addPath(
  path: string,
  input: CodexDiscoverInput,
  output: MutableDiscovered,
  label: string,
  managedRoot: string
): Promise<void> {
  const scope = await scopeFor(path, input, managedRoot);
  await addFile(
    {
      path,
      scope,
      trusted: trustedScope(scope),
      label,
    },
    output
  );
}

async function checkProjectConfig(directory: string, output: MutableDiscovered): Promise<boolean> {
  const candidates = [join(directory, "config.toml"), join(directory, ".codex", "config.toml")];
  for (const path of candidates) {
    let policy: HookPolicy | undefined;
    try {
      policy = await readPolicy(path);
    } catch {
      output.warnings.push(`${path}: invalid or unreadable Codex configuration; source skipped`);
      return false;
    }
    if (policy?.enabled === false) {
      output.warnings.push(`${path}: Codex hooks are disabled; source skipped`);
      return false;
    }
    if (policy?.inline) {
      output.warnings.push(
        `${path}: inline [hooks] in config.toml is not supported; use hooks.json`
      );
    }
  }
  return true;
}

/**
 * Codex discovery is deliberately conservative. Only the default `~/.codex`
 * user location is auto-trusted; a custom `CODEX_HOME`, a project `.codex`
 * directory and cross-project explicit sources stay project scoped until the
 * user trusts them. The platform managed root supplies policy and system
 * hooks, and unreadable or inline managed policy fails closed.
 */
export async function discoverCodex(input: CodexDiscoverInput): Promise<Discovered> {
  const output = emptyDiscovered();
  const autoUser = input.options.dialects.includes("codex");
  if (!autoUser && input.options.codexSources.length === 0) {
    return output;
  }

  const env = input.env ?? {};
  const managedRoot = input.managedRoot ?? defaultManagedRoot();
  const configuredHome = env.CODEX_HOME?.trim();
  const root =
    configuredHome === undefined || configuredHome.length === 0
      ? join(input.home, ".codex")
      : configuredHome === "~"
        ? input.home
        : configuredHome.startsWith("~/")
          ? join(input.home, configuredHome.slice(2))
          : resolve(configuredHome);

  const managedRequirementsPath = join(managedRoot, "requirements.toml");
  const managedConfigPath = join(managedRoot, "config.toml");
  const legacyManagedPath = join(managedRoot, "managed_config.toml");
  let requirements: HookPolicy | undefined;
  let managedConfig: HookPolicy | undefined;
  let legacyManaged: HookPolicy | undefined;
  let policyPath = managedRequirementsPath;
  try {
    requirements = await readPolicy(policyPath, true);
    policyPath = managedConfigPath;
    managedConfig = await readPolicy(policyPath);
    policyPath = legacyManagedPath;
    legacyManaged = await readPolicy(policyPath);
  } catch {
    output.warnings.push(
      `${policyPath}: managed policy is invalid or unreadable; no Codex sources loaded`
    );
    return output;
  }
  if (requirements?.inline || managedConfig?.inline || legacyManaged?.inline) {
    output.warnings.push(
      `${managedRoot}: managed inline hooks are not supported; no Codex sources loaded`
    );
    return output;
  }

  // Codex precedence is: requirements pin > legacy managed_config.toml > user
  // config.toml > system config.toml. Requirements are enforced constraints;
  // the other three are ordinary config layers.
  const requiredHooks = requirements?.enabled;
  if (requiredHooks === false) {
    output.warnings.push(
      `${managedRequirementsPath}: managed Codex policy disables hooks; no Codex sources loaded`
    );
    return output;
  }
  if (requiredHooks === undefined && legacyManaged?.enabled === false) {
    output.warnings.push(
      `${legacyManagedPath}: managed Codex policy disables hooks; no Codex sources loaded`
    );
    return output;
  }

  const configPath = join(root, "config.toml");
  let config: HookPolicy | undefined;
  let userConfigInvalid = false;
  try {
    config = await readPolicy(configPath);
  } catch {
    userConfigInvalid = true;
    output.warnings.push(
      `${configPath}: invalid or unreadable Codex configuration; user and project sources skipped`
    );
  }
  if (config?.inline) {
    output.warnings.push(
      `${configPath}: inline [hooks] in config.toml is not supported; use hooks.json`
    );
  }

  const configuredHooks = legacyManaged?.enabled ?? config?.enabled ?? managedConfig?.enabled;
  const managedHooks = requiredHooks ?? configuredHooks;
  if (managedHooks === false) {
    if (config?.enabled === false) {
      output.warnings.push(
        `${configPath}: Codex hooks are disabled ([features] hooks = false); user and project sources skipped`
      );
    } else {
      output.warnings.push(
        `${managedConfigPath}: managed Codex policy disables hooks; no Codex sources loaded`
      );
    }
    return output;
  }

  const systemHooks = join(managedRoot, "hooks.json");
  if (await pathExists(systemHooks)) {
    await addPath(
      systemHooks,
      input,
      output,
      `codex managed: ${basename(systemHooks)}`,
      managedRoot
    );
  }

  if (requirements?.managedOnly === true) {
    if (input.options.codexSources.length > 0) {
      output.warnings.push(
        `${managedRequirementsPath}: allow_managed_hooks_only ignores explicit codexSources`
      );
    }
    if (output.sources.length === 0) {
      output.warnings.push(
        `${managedRequirementsPath}: allow_managed_hooks_only is set, but no supported managed hooks.json was found`
      );
    }
    return output;
  }

  if (userConfigInvalid) return output;

  const userHooksPath = join(root, "hooks.json");
  if (autoUser && (await pathExists(userHooksPath))) {
    const scope = await scopeFor(userHooksPath, input, managedRoot);
    if (!trustedScope(scope)) {
      output.warnings.push(
        `${userHooksPath}: CODEX_HOME is not the default ~/.codex user location; hooks are loaded as untrusted ${scope} sources`
      );
    }
    await addPath(
      userHooksPath,
      input,
      output,
      `codex ${scope}: ${basename(userHooksPath)}`,
      managedRoot
    );
  }

  for (const path of input.options.codexSources) {
    if (await isDirectory(path)) {
      const candidates = [join(path, "hooks.json"), join(path, ".codex", "hooks.json")];
      for (const candidate of candidates) {
        if (!(await pathExists(candidate))) continue;
        if (!(await checkProjectConfig(dirname(candidate), output))) continue;
        const scope = await scopeFor(candidate, input, managedRoot);
        await addPath(
          candidate,
          input,
          output,
          `codex ${scope}: ${basename(candidate)}`,
          managedRoot
        );
      }
      continue;
    }
    if (!(await pathExists(path))) {
      output.warnings.push(`${path}: Codex source not found`);
      continue;
    }
    if (!(await checkProjectConfig(dirname(path), output))) continue;
    const scope = await scopeFor(path, input, managedRoot);
    await addPath(path, input, output, `codex ${scope}: ${basename(path)}`, managedRoot);
  }

  return output;
}
