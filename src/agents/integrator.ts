import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";

/**
 * Universal Agent Integrator (REQ-15). Everything agent-specific lives in the
 * declarative `AGENT_REGISTRY`, so adding a new agent is a one-row change.
 */

/**
 * A **provisioning target** — somewhere `huginn setup`/`init`/`doctor` registers
 * the Muninn MCP server and injects the directive block.
 *
 * This union describes where memory is configured, *not* what the cycle runs.
 * Since M4b the two concepts are separate: a provisioning target that has no
 * dedicated driver is executed through the `generic` runtime (see
 * {@link RuntimeId} and {@link runtimeIdForTarget}).
 */
export type ProvisioningTarget =
  | "cursor"
  | "claude"
  | "opencode"
  | "devin"
  | "qwen"
  | "codex"
  | "agy"
  | "kimi"
  | "pi"
  | "commandcode"
  | "omp"
  | "mcode"
  | "mimo";

/**
 * Retained name for the provisioning-target union (it predates the M4b split).
 * New code should prefer {@link ProvisioningTarget} when it means "where Muninn
 * is registered"; `IAgentRuntime.id` still carries this shape for the legacy
 * CLI adapters during the transition.
 */
export type AgentTarget = ProvisioningTarget;

/**
 * The id of a **runtime** — what actually executes a prompt.
 *
 * Six drivers exist: five native SDK drivers (`pi`, `codex`, `claude`, `qwen`,
 * `kimi`), the opencode daemon (`opencode`) and one configured subprocess
 * bridge (`generic`). The seven remaining CLI-only provisioning targets
 * (`agy`, `commandcode`, `devin`, `mcode`, `mimo`, `omp`, `cursor`) are
 * served by `generic`: they keep their provisioning row, but are not separate
 * runtime classes.
 */
export type RuntimeId = "pi" | "opencode" | "codex" | "claude" | "qwen" | "kimi" | "generic" | "native";

/**
 * The one runtime that is **not** a provisioning target (ADR-77).
 *
 * `native` is huginn's own agent loop: it has no CLI, no MCP config file and no
 * vendor, so `huginn setup` has nothing to write for it. It is selectable because
 * it is a runtime, which is why it lives in {@link RUNTIME_IDS} and not in
 * `AGENT_TARGETS`.
 */
export const NATIVE_RUNTIME_ID = "native" as const;

/** True for a runtime id whose driver owns its loop in process. */
export function isNativeRuntime(id: string): id is typeof NATIVE_RUNTIME_ID {
  return id === NATIVE_RUNTIME_ID;
}

/**
 * What a user may select with `--agent` or persist in `agent`.
 *
 * A **provisioning target** (thirteen: where Muninn gets registered) plus the one
 * runtime that has nothing to provision, because huginn owns it. Keeping the two
 * unions distinct is what lets `huginn setup` keep meaning "write MCP config"
 * while `--agent native` means "run your own loop".
 */
export type RuntimeSelection = AgentTarget | typeof NATIVE_RUNTIME_ID;

/** Every selectable value, in the order the help and the error messages list them. */
export function runtimeSelectionList(): RuntimeSelection[] {
  return [NATIVE_RUNTIME_ID, ...AGENT_TARGETS];
}

/** Every runtime, in the order `huginn runtime list` shows them. */
export const RUNTIME_IDS: readonly RuntimeId[] = [
  "native",
  "pi",
  "codex",
  "claude",
  "opencode",
  "qwen",
  "kimi",
  "generic",
];

/**
 * Which runtime serves each provisioning target.
 *
 * The four targets with a dedicated driver keep their own runtime id; every
 * other target is driven by the configured generic bridge.
 */
export const AGENT_TARGET_RUNTIME: Record<ProvisioningTarget, RuntimeId> = {
  pi: "pi",
  opencode: "opencode",
  codex: "codex",
  claude: "claude",
  qwen: "qwen",
  kimi: "kimi",
  cursor: "generic",
  agy: "generic",
  commandcode: "generic",
  devin: "generic",
  mcode: "generic",
  mimo: "generic",
  omp: "generic",
};

/** Map a provisioning target onto the runtime that executes it. */
export function runtimeIdForTarget(target: ProvisioningTarget): RuntimeId {
  return AGENT_TARGET_RUNTIME[target];
}

export type McpFormat = "mcpServers" | "opencode" | "toml";

/**
 * Targets that were once supported and have been **removed** (with their
 * successor where one exists). A persisted config naming one of them warns and
 * falls back instead of failing the run (AC-35.3); any other unknown value is
 * still rejected (SEC-001).
 *
 * `windsurf` is the Phase 3 rename of this target: the CLI is now the Devin
 * agent (its rule/runtime plumbing — `.windsurf/rules`, `--permission-mode
 * dangerous` — was carried over), so an old `"agent": "windsurf"` config maps to
 * `devin` through the same warn-and-detect path as `gemini` → `agy`.
 *
 * M4b retires the CLI-only **runtimes** — `agy`, `commandcode`, `devin`, `mcode`,
 * `mimo` and `omp` (qwen and kimi got native drivers afterwards) — which run
 * through the generic bridge and are no longer selectable from a persisted config. They stay in
 * {@link AGENT_TARGETS} (and therefore in `huginn setup --status`), and an
 * explicit `--agent <target>` still runs them through the generic bridge; only a
 * *stored* value warns and falls back to auto-detection.
 */
export const REMOVED_AGENT_TARGETS: ReadonlyMap<string, string> = new Map([
  ["gemini", "agy"],
  ["windsurf", "devin"],
  ["agy", "generic"],
  ["commandcode", "generic"],
  ["devin", "generic"],
  ["kimi", "generic"],
  ["mcode", "generic"],
  ["mimo", "generic"],
  ["omp", "generic"],
  ["qwen", "generic"],
]);

/**
 * Human-readable notice for a stored value found in
 * {@link REMOVED_AGENT_TARGETS}. Shared by the config reader and
 * `resolveAgent` so both explain the same migration the same way.
 */
export function removedAgentTargetNotice(target: string, where: string): string {
  const successor = REMOVED_AGENT_TARGETS.get(target) ?? "auto-detection";
  if (successor === "generic") {
    return (
      `[huginn] ⚠ the agent "${target}" in ${where} was removed as a built-in runtime ` +
      `(it remains a provisioning target and runs through the "generic" runtime); ` +
      `falling back to auto-detection.`
    );
  }
  return (
    `[huginn] ⚠ the agent "${target}" in ${where} was removed ` +
    `(superseded by "${successor}"); falling back to auto-detection.`
  );
}

/**
 * One row of the Muninn provisioning matrix (REQ-38 / AC-38.4): whether the
 * agent is installed and whether its config already registers Muninn.
 *
 * Muninn is Huginn's primary brain and is deliberately **agent-independent**:
 * the database is project-scoped, so provisioning the same server for several
 * agents shares one memory rather than forking it (AC-38.1).
 */
export interface MuninnProvisioningRow {
  id: AgentTarget;
  label: string;
  installed: boolean;
  registered: boolean;
  /** Config files that were inspected for a `muninn` entry. */
  paths: string[];
}

/**
 * Build the agent × (installed · muninn registered) matrix.
 *
 * `registersMuninn` is injected (rather than imported) to keep this module free
 * of a cycle with `commands/doctor.ts`, which owns the config parsing.
 */
export function describeMuninnProvisioning(opts: {
  projectPath: string;
  homeDir?: string;
  opencodeConfigDir?: string;
  env?: Record<string, string | undefined>;
  /** Availability from `detectAvailableAgents()`; omitted → treated as unknown. */
  detected?: Array<{ id: AgentTarget; available: boolean }>;
  registersMuninn: (filePath: string, format: McpFormat) => boolean;
}): MuninnProvisioningRow[] {
  const installedById = new Map(opts.detected?.map((d) => [d.id, d.available]));
  return listRegistry().map((spec) => {
    const paths = resolveMcpPaths(spec.id, {
      projectPath: opts.projectPath,
      homeDir: opts.homeDir ?? homedir(),
      opencodeConfigDir: opts.opencodeConfigDir,
      env: opts.env,
    });
    return {
      id: spec.id,
      label: spec.label,
      installed: installedById.get(spec.id) ?? true,
      registered: paths.some((p) => opts.registersMuninn(p, spec.format)),
      paths,
    };
  });
}

export interface AgentSpec {
  id: AgentTarget;
  label: string;
  format: McpFormat;
  /** Path templates; `{project}`, `{home}` and `{opencodeConfigDir}` expand. */
  mcpPaths: string[];
  rulesFile: string;
}

/**
 * The registry (SPEC.md AC-15.2). Paths are templates so the resolved location
 * can honour injected `homeDir`/`opencodeConfigDir` and env overrides.
 */
export const AGENT_REGISTRY: Record<AgentTarget, AgentSpec> = {
  cursor: {
    id: "cursor",
    label: "Cursor",
    format: "mcpServers",
    mcpPaths: ["{project}/.cursor/mcp.json", "{home}/.cursor/mcp.json"],
    rulesFile: ".cursorrules",
  },
  claude: {
    id: "claude",
    label: "Claude Code / Desktop",
    format: "mcpServers",
    mcpPaths: [
      "{project}/.mcp.json",
      "{home}/.claude.json",
      "{home}/.claude/claude_desktop_config.json",
    ],
    rulesFile: "CLAUDE.md",
  },
  opencode: {
    id: "opencode",
    label: "OpenCode",
    format: "opencode",
    mcpPaths: ["{opencodeConfigDir}/opencode.json"],
    rulesFile: "AGENTS.md",
  },
  devin: {
    id: "devin",
    label: "Devin",
    format: "mcpServers",
    // Verified against the CLI (`devin mcp add --scope …`): the scopes and their
    // files are project `.devin/mcp_config.json` and user
    // `~/.config/devin/mcp_config.json` (a third, uncommitted `local` scope at
    // `.devin/mcp_config.local.json` also exists; huginn writes the two above).
    mcpPaths: ["{project}/.devin/mcp_config.json", "{home}/.config/devin/mcp_config.json"],
    // `devin rules paths` reports the project rule directory as
    // `.windsurf/rules/*.md` (always-on) — the Devin CLI kept Windsurf's rules
    // root. Huginn appends its marked block to one dedicated file so it never
    // collides with the user's own rules. (Devin also loads `AGENTS.md`/
    // `CLAUDE.md` as always-on "Standard"/"Claude" rules.)
    rulesFile: ".windsurf/rules/muninn.md",
  },
  qwen: {
    id: "qwen",
    label: "Qwen Code",
    format: "mcpServers",
    mcpPaths: ["{home}/.qwen/settings.json"],
    rulesFile: "QWEN.md",
  },
  codex: {
    id: "codex",
    label: "OpenAI Codex CLI",
    format: "toml",
    mcpPaths: ["{home}/.codex/config.toml"],
    rulesFile: "AGENTS.md",
  },
  agy: {
    id: "agy",
    label: "Antigravity CLI (agy)",
    format: "mcpServers",
    mcpPaths: [
      "{home}/.gemini/config/mcp_config.json",
      "{project}/.agents/mcp_config.json",
    ],
    rulesFile: "AGENTS.md",
  },
  kimi: {
    id: "kimi",
    label: "Kimi Code CLI",
    format: "mcpServers",
    mcpPaths: ["{home}/.kimi-code/mcp.json", "{project}/.kimi/mcp.json"],
    rulesFile: "AGENTS.md",
  },
  pi: {
    id: "pi",
    label: "Pi coding agent",
    format: "mcpServers",
    mcpPaths: ["{home}/.pi/agent/mcp.json", "{project}/.pi/mcp.json"],
    rulesFile: "AGENTS.md",
  },
  commandcode: {
    id: "commandcode",
    label: "Command Code",
    format: "mcpServers",
    // Verified against Command Code 1.88: the `project` scope reads the root
    // `<project>/.mcp.json` (the same `mcpServers` container Claude Code and
    // mcode use), while the `user` scope is `~/.commandcode/mcp.json`. Writing
    // `.commandcode/mcp.json` inside the project made `cmd mcp list` blind to
    // the server.
    mcpPaths: ["{home}/.commandcode/mcp.json", "{project}/.mcp.json"],
    rulesFile: "AGENTS.md",
  },
  omp: {
    id: "omp",
    label: "Oh My Pi",
    format: "mcpServers",
    mcpPaths: ["{home}/.omp/mcp.json", "{project}/.omp/mcp.json"],
    rulesFile: "AGENTS.md",
  },
  mcode: {
    id: "mcode",
    label: "MiniMax Code",
    format: "mcpServers",
    // Phase 3B, deduced from the shipped CLI (`~/.minimax-code/…/@minimax-ai/
    // code` 0.5.8) and its README: `mcode` has **no** `mcp` command and reads
    // project-level MCP servers from `<workspace>/.mcp.json` only — the same
    // `mcpServers` container Claude Code uses, loaded for the interactive TUI,
    // `exec` and ACP alike ("Runtime 自动加载会话主工作目录的 .mcp.json"). Its
    // own loader also accepts the bare map form, and resolves `command`/`args`
    // as a stdio server, which is exactly what huginn writes. There is no
    // user-level MCP file: the runtime data dir is `~/.minimax` (config.yaml,
    // auth, caches) and declares no `mcp` key.
    mcpPaths: ["{project}/.mcp.json"],
    // `mcode init [directory]` "analyzes a repository and creates or improves
    // `AGENTS.md`" (README), and the runtime reads that root file as project
    // memory — so the Muninn block goes there.
    rulesFile: "AGENTS.md",
  },
  mimo: {
    id: "mimo",
    label: "MiMo Code",
    format: "opencode",
    // Phase 3B, deduced from the shipped CLI (`mimo` 0.1.15) and verified live:
    // the global config dir is `~/.config/mimocode/` (XDG), whose files the CLI
    // merges in precedence order `config.json`, `mimocode.json`,
    // `mimocode.jsonc` (later wins) — and `mimocode.json` is the file
    // `mimo mcp add` writes for the global scope when none exists, mirroring
    // opencode's `opencode.json`. Its MCP container is `mcp` with
    // `{"type":"local","command":[…]}` entries, i.e. opencode's own format.
    // Writing the plain-JSON `mimocode.json` (rather than the `.jsonc` seed) also
    // keeps huginn's strict-JSON reader — and its "malformed JSON" fail-closed
    // path — out of a file that legitimately allows comments.
    // (`mimo mcp list` merges these configs with Claude Code's `~/.claude.json`,
    // which is why its server sources read `opencode:<config dir>` and
    // `claude:~/.claude.json`; huginn never writes the latter.)
    mcpPaths: ["{home}/.config/mimocode/mimocode.json"],
    // MiMo Code discovers project instructions by walking up from the cwd for
    // `AGENTS.md` (then `CLAUDE.md`, `CONTEXT.md`), exactly like opencode.
    rulesFile: "AGENTS.md",
  },
};

export const AGENT_TARGETS: AgentTarget[] = Object.keys(AGENT_REGISTRY) as AgentTarget[];

export const MUNINN_RULES_START = "<!-- huginn:muninn-rules:start -->";
export const MUNINN_RULES_END = "<!-- huginn:muninn-rules:end -->";

const RULES_BLOCK = [
  MUNINN_RULES_START,
  "## Muninn memory directives",
  "",
  "This project is indexed by Muninn. Before designing any change, call",
  "`muninn_context` and `muninn_inspect_symbol` to load the relevant symbols and",
  "dependency paths. Before emitting any final code, call `muninn_verify_contract`.",
  "",
  "Do not emit final code that has not been contract-verified.",
  "",
  "When you settle something the project should remember — a convention, a",
  "tradeoff, a discovered constraint, or a bug that took real work — record it with",
  "`muninn_save`, keyed by `topicKey` when a later decision could replace it.",
  "",
  "If you need a decision from the user to proceed, ask with a marked block:",
  "`<<<HUGINN_QUESTION>>>` alone on a line, then one JSON array of",
  '`{"question", "options":[{"label","description"}]}` on the next, then',
  "`<<<END_HUGINN_QUESTION>>>` alone after it, and Huginn will present the choices.",
  MUNINN_RULES_END,
].join("\n");

export interface ResolveOptions {
  projectPath: string;
  homeDir: string;
  opencodeConfigDir?: string;
  env?: Record<string, string | undefined>;
}

export interface RegistrationOptions extends ResolveOptions {
  force?: boolean;
  /**
   * Compute the exact same report but write **nothing** (AC-38.6). A preview flag
   * must never mutate third-party configs.
   */
  dryRun?: boolean;
}

export interface MCPRegistration {
  target: AgentTarget;
  path: string;
  format: McpFormat;
  changed: boolean;
  skipped: boolean;
}

export interface RulesInjection {
  target: AgentTarget;
  path: string;
  changed: boolean;
}

export interface SetupReport {
  registrations: MCPRegistration[];
  rules: RulesInjection[];
  portable: { path: string; changed: boolean };
}

function envFor(opts: ResolveOptions): Record<string, string | undefined> {
  return opts.env ?? process.env;
}

function opencodeConfigDirFor(opts: ResolveOptions): string {
  if (opts.opencodeConfigDir) return opts.opencodeConfigDir;
  const fromEnv = envFor(opts).HUGINN_OPENCODE_CONFIG_DIR;
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv;
  return join(opts.homeDir, ".config", "opencode");
}

function expandTemplate(template: string, opts: ResolveOptions): string {
  const expanded = template
    .replaceAll("{project}", opts.projectPath)
    .replaceAll("{home}", opts.homeDir)
    .replaceAll("{opencodeConfigDir}", opencodeConfigDirFor(opts));
  return normalize(expanded);
}

/**
 * Resolve the target's MCP config path(s): expand `{project}`/`{home}`/
 * `{opencodeConfigDir}` and, when `HUGINN_AGENT_<ID>_MCP_PATH` is set, use the
 * colon-separated override list instead (AC-15.7).
 */
export function resolveMcpPaths(target: AgentTarget, opts: ResolveOptions): string[] {
  const spec = AGENT_REGISTRY[target];
  const override = envFor(opts)[`HUGINN_AGENT_${target.toUpperCase()}_MCP_PATH`];
  const templates =
    override && override.trim().length > 0
      ? override
          .split(":")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
      : spec.mcpPaths;
  return templates.map((template) => expandTemplate(template, opts));
}

function resolveRulesPath(target: AgentTarget, opts: ResolveOptions): string {
  const spec = AGENT_REGISTRY[target];
  const env = envFor(opts);
  const override =
    env[`HUGINN_AGENT_${target.toUpperCase()}_RULES_PATH`] ?? env.HUGINN_AGENT_RULES_PATH;
  if (override && override.trim().length > 0) {
    const value = override.trim();
    return isAbsolute(value) ? normalize(value) : normalize(join(opts.projectPath, value));
  }
  return normalize(join(opts.projectPath, spec.rulesFile));
}

/** Order-insensitive structural comparison for parsed JSON/TOML values. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr || bArr) {
    if (!aArr || !bArr || a.length !== b.length) return false;
    return a.every((value, index) => deepEqual(value, b[index]));
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (key) => Object.prototype.hasOwnProperty.call(bObj, key) && deepEqual(aObj[key], bObj[key]),
  );
}

/**
 * Write `body` to `path` atomically with an exclusive, symlink-safe temp file
 * (AC-15.6): `wx` create with a random suffix, so a pre-existing symlink at the
 * temp name is never followed (EEXIST retries once), then rename into place.
 *
 * SEC-1001: an existing target keeps its current permission bits — a config the
 * user hardened to `0o600` is never widened. New files are created with
 * `defaultMode` (callers pass `0o600` for MCP configs, `0o644` for rules files).
 * Parent directories are created with `0o700`.
 */
function writeAtomic(path: string, body: string, defaultMode: number, dryRun = false): void {
  if (dryRun) return;
  let mode = defaultMode;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {
    // target does not exist yet → default for a new file
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    let fd: number;
    try {
      fd = openSync(tmp, "wx", mode);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        lastErr = err;
        continue;
      }
      throw err;
    }
    try {
      writeSync(fd, body, null, "utf8");
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
      try {
        unlinkSync(tmp);
      } catch {
        // best-effort cleanup
      }
      throw err;
    }
    closeSync(fd);
    renameSync(tmp, path);
    return;
  }
  throw new Error(`could not create a unique temp file for ${path}: ${String(lastErr)}`);
}

function readJsonIfExists(path: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`could not read ${path}: ${(err as Error).message}`);
  }
  if (raw.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`malformed JSON in ${path}: ${(err as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} does not contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function mergeJsonFile(
  path: string,
  containerKey: string,
  desired: Record<string, unknown>,
  force: boolean,
  dryRun = false,
): { changed: boolean; skipped: boolean } {
  const root = readJsonIfExists(path);
  const existingContainer = root[containerKey];
  if (
    existingContainer !== undefined &&
    (typeof existingContainer !== "object" ||
      existingContainer === null ||
      Array.isArray(existingContainer))
  ) {
    throw new Error(`"${containerKey}" in ${path} is not an object`);
  }
  const container: Record<string, unknown> = existingContainer
    ? { ...(existingContainer as Record<string, unknown>) }
    : {};
  const existing = container.muninn;
  if (existing !== undefined && deepEqual(existing, desired)) {
    return { changed: false, skipped: false };
  }
  if (existing !== undefined && !force) {
    return { changed: false, skipped: true };
  }
  container.muninn = desired;
  root[containerKey] = container;
  writeAtomic(path, `${JSON.stringify(root, null, 2)}\n`, 0o600, dryRun);
  return { changed: true, skipped: false };
}

interface TomlSection {
  header: string;
  body: string[];
}

function isTomlTableHeader(line: string): boolean {
  return /^\s*\[/.test(line);
}

/**
 * Parse `[mcp_servers.muninn]` structurally and return its `command`/`args`
 * values. Returns `ok: false` when a line cannot be parsed as `key = value`.
 */
function parseMuninnTable(body: string[]): { ok: boolean; command?: string; args?: string[] } {
  const out: { ok: boolean; command?: string; args?: string[] } = { ok: true };
  for (const line of body) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) {
      out.ok = false;
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (key === "command" || key === "args") {
      try {
        const parsed = JSON.parse(value) as unknown;
        if (key === "command" && typeof parsed === "string") out.command = parsed;
        else if (key === "args" && Array.isArray(parsed)) out.args = parsed as string[];
        else out.ok = false;
      } catch {
        out.ok = false;
      }
    }
  }
  return out;
}

/**
 * Merge `[mcp_servers.muninn]` into an existing TOML document while preserving
 * every other table/line byte-for-byte. Throws on a malformed muninn table
 * rather than writing a half-parsed file.
 */
function mergeToml(
  content: string,
  projectPath: string | undefined,
  force: boolean,
): { content: string; changed: boolean; skipped: boolean } {
  const lines = content.length === 0 ? [] : content.split("\n");
  const desiredArgs = projectPath
    ? ["mcp", "run", "--project", projectPath]
    : ["mcp", "run"];
  const desiredBody = ['command = "huginn"', `args = ${JSON.stringify(desiredArgs)}`];

  let start = -1;
  let end = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\[mcp_servers\.muninn\]\s*$/.test(lines[i])) {
      start = i;
      end = i + 1;
      while (end < lines.length && !isTomlTableHeader(lines[end])) end++;
      break;
    }
  }

  if (start !== -1) {
    const existing = parseMuninnTable(lines.slice(start + 1, end));
    if (!existing.ok) {
      throw new Error("malformed [mcp_servers.muninn] table");
    }
    if (
      existing.command === "huginn" &&
      Array.isArray(existing.args) &&
      deepEqual(existing.args, desiredArgs)
    ) {
      return { content, changed: false, skipped: false };
    }
    if (!force) return { content, changed: false, skipped: true };
    const next = [
      ...lines.slice(0, start),
      "[mcp_servers.muninn]",
      ...desiredBody,
      ...lines.slice(end),
    ];
    return { content: ensureTrailingNewline(next.join("\n")), changed: true, skipped: false };
  }

  const next = [...lines];
  while (next.length > 0 && next[next.length - 1].trim() === "") next.pop();
  if (next.length > 0) next.push("");
  next.push("[mcp_servers.muninn]", ...desiredBody);
  return { content: `${next.join("\n")}\n`, changed: true, skipped: false };
}

function ensureTrailingNewline(content: string): string {
  return content.endsWith("\n") ? content : `${content}\n`;
}

function registerTomlPath(
  target: AgentTarget,
  path: string,
  projectPath: string | undefined,
  force: boolean,
  dryRun = false,
): MCPRegistration {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      content = "";
    } else {
      throw new Error(
        `[huginn] setup ${target}: could not read ${path}: ${(err as Error).message}`,
      );
    }
  }
  let merged: { content: string; changed: boolean; skipped: boolean };
  try {
    merged = mergeToml(content, projectPath, force);
  } catch (err) {
    throw new Error(
      `[huginn] setup ${target}: ${(err as Error).message} in ${path}; file left untouched`,
    );
  }
  if (merged.changed) writeAtomic(path, merged.content, 0o600, dryRun);
  return { target, path, format: "toml", changed: merged.changed, skipped: merged.skipped };
}

function registerJsonPath(
  target: AgentTarget,
  path: string,
  containerKey: string,
  desired: Record<string, unknown>,
  force: boolean,
  dryRun = false,
): MCPRegistration {
  let result: { changed: boolean; skipped: boolean };
  try {
    result = mergeJsonFile(path, containerKey, desired, force, dryRun);
  } catch (err) {
    throw new Error(
      `[huginn] setup ${target}: ${(err as Error).message}; file left untouched`,
    );
  }
  return {
    target,
    path,
    format: AGENT_REGISTRY[target].format,
    changed: result.changed,
    skipped: result.skipped,
  };
}

/**
 * Whether an MCP config path belongs to the project rather than the user.
 * A user-global config (`~/.claude.json`, `~/.codex/config.toml`,
 * `~/.config/opencode/...`) must not bake in one project's absolute path: it
 * would be copied into every project the user opens.
 */
function isProjectScopedPath(path: string, projectPath: string): boolean {
  const rel = relative(projectPath, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function desiredJsonEntry(
  format: McpFormat,
  projectPath: string,
  includeProject = true,
): Record<string, unknown> {
  const args = includeProject ? ["mcp", "run", "--project", projectPath] : ["mcp", "run"];
  if (format === "opencode") {
    return {
      type: "local",
      command: ["huginn", ...args],
      enabled: true,
    };
  }
  return { command: "huginn", args };
}

/**
 * Register the `muninn` MCP server in each of the target's resolved config
 * paths. Idempotent and atomic; without `force` a differing existing `muninn`
 * entry is left untouched and reported as `skipped`.
 */
export function registerMcpForTarget(
  target: AgentTarget,
  opts: RegistrationOptions,
): MCPRegistration[] {
  const spec = AGENT_REGISTRY[target];
  const force = opts.force === true;
  return resolveMcpPaths(target, opts).map((path) => {
    // The `--project` flag is only meaningful in a project-local config. A
    // user-global file is shared by every project, so huginn resolves the
    // database from `process.cwd()` there instead of pinning one path.
    const includeProject = isProjectScopedPath(path, opts.projectPath);
    if (spec.format === "toml") {
      return registerTomlPath(
        target,
        path,
        includeProject ? opts.projectPath : undefined,
        force,
        opts.dryRun === true,
      );
    }
    const containerKey = spec.format === "opencode" ? "mcp" : "mcpServers";
    const desired = desiredJsonEntry(spec.format, opts.projectPath, includeProject);
    return registerJsonPath(target, path, containerKey, desired, force, opts.dryRun === true);
  });
}

/** Always write the standard `mcpServers` portable fallback (AC-15.3). */
export function writePortableMcpConfig(
  opts: RegistrationOptions,
): { path: string; changed: boolean } {
  const path = join(opts.homeDir, ".huginn", "mcp.json");
  // Portable fallback under `$HOME`: user-global, so it must not pin a project.
  const desired = desiredJsonEntry("mcpServers", opts.projectPath, false);
  const result = mergeJsonFile(path, "mcpServers", desired, opts.force === true, opts.dryRun);
  return { path, changed: result.changed };
}

function injectRulesBlock(existing: string | undefined): { content: string; changed: boolean } {
  const original = existing ?? "";
  const startIndex = original.indexOf(MUNINN_RULES_START);
  const endIndex = original.indexOf(MUNINN_RULES_END);
  if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
    const before = original.slice(0, startIndex);
    const after = original.slice(endIndex + MUNINN_RULES_END.length);
    const content = `${before}${RULES_BLOCK}${after}`;
    return { content, changed: content !== original };
  }
  if (original.trim().length === 0) {
    return { content: `${RULES_BLOCK}\n`, changed: true };
  }
  const separator = original.endsWith("\n") ? "\n" : "\n\n";
  return { content: `${original}${separator}${RULES_BLOCK}\n`, changed: true };
}

/**
 * Insert or replace the marked Muninn directive block in the target's rules
 * file (AC-15.5). Surrounding user content is preserved and re-running is
 * idempotent.
 */
export function injectRulesForTarget(
  target: AgentTarget,
  opts: RegistrationOptions,
): { path: string; changed: boolean } {
  const path = resolveRulesPath(target, opts);
  let existing: string | undefined;
  try {
    existing = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      existing = undefined;
    } else {
      throw new Error(
        `[huginn] setup ${target}: could not read rules file ${path}: ${(err as Error).message}`,
      );
    }
  }
  const { content, changed } = injectRulesBlock(existing);
  if (changed) writeAtomic(path, content, 0o644, opts.dryRun);
  return { path, changed };
}

/** The registry as an ordered list, for `huginn setup --list`. */
export function listRegistry(): AgentSpec[] {
  return AGENT_TARGETS.map((id) => AGENT_REGISTRY[id]);
}

/**
 * Register and inject for one target or `all`, plus the portable fallback.
 * Malformed existing config fails closed with a descriptive error (AC-15.6).
 */
export function setup(opts: {
  agent: AgentTarget | "all";
  projectPath: string;
  homeDir?: string;
  force?: boolean;
  dryRun?: boolean;
  opencodeConfigDir?: string;
  env?: Record<string, string | undefined>;
}): SetupReport {
  const targets: AgentTarget[] = opts.agent === "all" ? AGENT_TARGETS : [opts.agent];
  const base: RegistrationOptions = {
    projectPath: opts.projectPath,
    homeDir: opts.homeDir ?? homedir(),
    opencodeConfigDir: opts.opencodeConfigDir,
    env: opts.env,
    force: opts.force,
    dryRun: opts.dryRun,
  };

  const registrations: MCPRegistration[] = [];
  const rules: RulesInjection[] = [];
  for (const target of targets) {
    registrations.push(...registerMcpForTarget(target, base));
    const rule = injectRulesForTarget(target, base);
    rules.push({ target, path: rule.path, changed: rule.changed });
  }
  const portable = writePortableMcpConfig(base);
  return { registrations, rules, portable };
}
