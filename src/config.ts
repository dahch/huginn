import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { PhaseName } from "./engine/types";
import {
  AGENT_TARGETS,
  NATIVE_RUNTIME_ID,
  REMOVED_AGENT_TARGETS,
  removedAgentTargetNotice,
} from "./agents/integrator";
import { DEFAULT_PROFILE, isProfileName, PROFILE_NAMES, type ProfileName } from "./engine/profiles";

/**
 * Huginn's `--permissions` modes (Phase 2C). `auto` auto-approves, `ask` and
 * `deny` require a channel back to huginn mid-turn. A single alias reused by the
 * config, the CLI flag parser and the agent registry so the allowlist exists
 * once (REV-2C-004).
 */
export type PermissionMode = "auto" | "ask" | "deny";

export interface RunConfig {
  projectPath: string;
  planPath: string;
  specPath: string;
  adrPath: string;
  thinker: string;
  executor: string;
  /**
   * The model `REVIEW`/`SECURE_CHECK` run on. Blank (the default) makes the
   * judge follow the executor, which is where those phases ran before the role
   * existed (ADR-80).
   */
  judge?: string;
  /**
   * The thinking-effort id per role, when the chosen model accepts one (ADR-80).
   *
   * Kept next to the model rather than inside it so an unset effort simply means
   * "the model's own default", which is what every runtime does when the field
   * is absent.
   */
  reasoning?: Partial<Record<"thinker" | "executor" | "judge", string>>;
  /**
   * The runtime each role runs on, when it should differ from the run's own
   * (ADR-80): `{ "judge": "claude" }`. Absent means every role uses the run's
   * agent, which is how huginn behaved before the roles became a pair.
   */
  agents?: Partial<Record<"thinker" | "executor" | "judge", string>>;
  agent?: string;
  mode: "auto" | "supervised";
  /** Execution methodology (REQ-36 / ADR-35); undefined means the Huginn Cycle. */
  profile?: ProfileName;
  /** How the increment is committed (REQ-63); undefined means the profile's. */
  commit?: "agent" | "deterministic";
  permissions: PermissionMode;
  maxRetries: number;
  fromIteration?: number;
  onlyPhase?: PhaseName;
  tui: boolean;
  port: number;
  serverTimeoutMs: number;
  phaseTimeoutMs: number;
  ignorePlanChanges: boolean;
  chooseModel?: boolean;
  sandbox: boolean;
  /** Run the plan's `Verification:` commands before promoting an increment. */
  verify?: boolean;
  /**
   * Whether the thinker decides which declared-concurrent stages overlap
   * (ADR-80). `false` keeps the profile's own policy, which is the behaviour a
   * run had before the orchestrator existed.
   */
  orchestrate?: boolean;
  /**
   * The runtime each role runs on, when it should differ from the run's own
   * (ADR-80). Absent entries use `agent`, which keeps a one-runtime setup
   * byte-identical to before the roles became a pair.
   */
  roleAgents?: Partial<Record<"thinker" | "executor" | "judge", string>>;
}

/**
 * Persistent user/project configuration (REQ-14). The three documented keys are
 * typed; unknown keys are preserved verbatim so forward-compatible configs and
 * third-party tooling never lose data on a round-trip.
 */
export interface UserConfig {
  thinker?: string;
  executor?: string;
  /** The role `REVIEW`/`SECURE_CHECK` run on; unset follows `executor` (ADR-80). */
  judge?: string;
  /**
   * Per-role thinking effort: `{ "thinker": "high", "judge": "medium" }`.
   *
   * Only written when the picked model reported the levels; a value for a model
   * that does not accept one is harmless (the driver drops it) but the pickers
   * never offer it.
   */
  reasoning?: Partial<Record<"thinker" | "executor" | "judge", string>>;
  /** Per-role runtime ids (ADR-80); unset roles use the run's own agent. */
  agents?: Partial<Record<"thinker" | "executor" | "judge", string>>;
  agent?: string;
  mode?: "auto" | "supervised";
  profile?: ProfileName;
  /** `agent` restores the model-authored semantic commit (REQ-63). */
  commit?: "agent" | "deterministic";
  /** `false` disables running the plan's `Verification:` commands. */
  verify?: boolean;
  /**
   * Provider definitions for the native runtime, keyed by provider id.
   *
   * The native runtime ships no provider of its own, so this is the block that
   * makes "any OpenAI-compatible endpoint" true without a code change:
   * `{ "providers": { "mygateway": { "baseUrl": "https://…/v1", "apiKeyEnv": "MY_KEY" } } }`.
   * Typed loosely here and validated by `providerConfigProblems()` where it is used,
   * so a bad entry is reported with a path instead of silently dropped.
   */
  providers?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Injectable inputs for model resolution. All layers are optional so the
 * resolver stays pure and unit-testable without touching the environment.
 */
export interface ModelSources {
  flagThinker?: string;
  flagExecutor?: string;
  flagJudge?: string;
  flagAgent?: string;
  projectConfig?: UserConfig;
  userConfig?: UserConfig;
  env?: Record<string, string | undefined>;
}

export const DEFAULT_THINKER_MODEL = "anthropic/claude-opus-4-5";
export const DEFAULT_EXECUTOR_MODEL = "opencode/gpt-5.1-codex";
/**
 * No judge default of its own (ADR-80): before the role existed, `REVIEW` ran on
 * the executor, so an unset judge must keep meaning exactly that rather than
 * silently switching a repository to a second paid model.
 */
export const DEFAULT_JUDGE_MODEL = "";

export const ENV_THINKER_MODEL = "HUGINN_THINKER_MODEL";
export const ENV_EXECUTOR_MODEL = "HUGINN_EXECUTOR_MODEL";
export const ENV_JUDGE_MODEL = "HUGINN_JUDGE_MODEL";
export const DEFAULT_AGENT = "opencode";
export const ENV_AGENT = "HUGINN_AGENT";

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

/** Which precedence layer supplied a resolved model value (REQ-14.2). */
export type ModelSourceName = "flag" | "project" | "user" | "env" | "default";

/** A resolved model value paired with the layer it came from. */
export interface ResolvedModel {
  value: string;
  source: ModelSourceName;
}

/** Per-role source attribution returned by {@link describeModelSources}. */
export interface ModelSourceDescriptions {
  thinker: ResolvedModel;
  executor: ResolvedModel;
  /** Empty `value` + source `default` means "follow the executor" (ADR-80). */
  judge: ResolvedModel;
}

/**
 * Single source of truth for the REQ-14.2 precedence. Every candidate is
 * normalised through {@link firstNonEmpty} so blank strings fall through, then
 * the first non-empty layer wins and the caller learns *which* layer it was.
 * Both the value resolver and the source descriptor are built on this so the
 * precedence is never duplicated.
 */
function resolveModelWithSource(
  flag: string | undefined,
  projectValue: string | undefined,
  userValue: string | undefined,
  envValue: string | undefined,
  fallback: string,
): ResolvedModel {
  const fromFlag = firstNonEmpty(flag);
  if (fromFlag !== undefined) return { value: fromFlag, source: "flag" };
  const fromProject = firstNonEmpty(projectValue);
  if (fromProject !== undefined) return { value: fromProject, source: "project" };
  const fromUser = firstNonEmpty(userValue);
  if (fromUser !== undefined) return { value: fromUser, source: "user" };
  const fromEnv = firstNonEmpty(envValue);
  if (fromEnv !== undefined) return { value: fromEnv, source: "env" };
  return { value: fallback, source: "default" };
}

/**
 * Resolve the thinker/executor model strings with the REQ-14.2 precedence:
 * CLI flag → project config → user config → environment → documented default,
 * reporting the winning layer for each role. Pure: when `sources.env` is
 * omitted `process.env` is read; otherwise the environment is never touched.
 */
export function describeModelSources(sources: ModelSources): ModelSourceDescriptions {
  const env = sources.env ?? process.env;
  return {
    thinker: resolveModelWithSource(
      sources.flagThinker,
      sources.projectConfig?.thinker,
      sources.userConfig?.thinker,
      env[ENV_THINKER_MODEL],
      DEFAULT_THINKER_MODEL,
    ),
    executor: resolveModelWithSource(
      sources.flagExecutor,
      sources.projectConfig?.executor,
      sources.userConfig?.executor,
      env[ENV_EXECUTOR_MODEL],
      DEFAULT_EXECUTOR_MODEL,
    ),
    judge: resolveModelWithSource(
      sources.flagJudge,
      sources.projectConfig?.judge,
      sources.userConfig?.judge,
      env[ENV_JUDGE_MODEL],
      DEFAULT_JUDGE_MODEL,
    ),
  };
}

/**
 * Resolve the effective thinker/executor model strings with the REQ-14.2
 * precedence (see {@link describeModelSources} for the layer attribution).
 */
export function resolveModelsFromConfig(sources: ModelSources): {
  thinker: string;
  executor: string;
  /** Blank when unset, which makes `REVIEW` run on the executor (ADR-80). */
  judge: string;
} {
  const described = describeModelSources(sources);
  return {
    thinker: described.thinker.value,
    executor: described.executor.value,
    judge: described.judge.value,
  };
}

/** Absolute path of the project config file: `<project>/.huginn/config.json`. */
export function getProjectConfigPath(projectPath: string): string {
  return join(projectPath, ".huginn", "config.json");
}

/** Absolute path of the user config file: `<home>/.huginn/config.json`. */
export function getUserConfigPath(homeDir?: string): string {
  const base = homeDir || process.env.HUGINN_HOME || homedir();
  return join(base, ".huginn", "config.json");
}

/**
 * Keys that could mutate the prototype chain instead of sitting as inert data
 * properties (SEC-902). JSON.parse happily produces an own `__proto__` key, so
 * they must never be copied onto the returned config object.
 */
const DANGEROUS_CONFIG_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Runtime-validate a parsed config value. Known keys are type-checked (and
 * warned about when invalid); unknown keys pass through untouched. The result
 * is built on a null prototype and dangerous keys are rejected outright so a
 * malicious `__proto__`/`constructor` key can never pollute the prototype
 * (SEC-902).
 */
function sanitizeConfig(value: unknown, path: string): UserConfig {
  const out = Object.create(null) as UserConfig;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    console.warn(`[huginn] config ${path} is not a JSON object; ignoring`);
    return out;
  }
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (DANGEROUS_CONFIG_KEYS.has(key)) {
      console.warn(`[huginn] config ${path}: refusing dangerous key "${key}"`);
      continue;
    }
    if (key === "thinker" || key === "executor" || key === "judge") {
      if (typeof raw === "string") out[key] = raw;
      else console.warn(`[huginn] config ${path}: "${key}" must be a string; ignoring`);
    } else if (key === "reasoning") {
      // Per-role effort ids; an unknown role is dropped with a warning rather
      // than silently stored where nothing reads it.
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const efforts: Record<string, string> = {};
        for (const role of ["thinker", "executor", "judge"] as const) {
          const value = (raw as Record<string, unknown>)[role];
          if (typeof value === "string" && value.trim() !== "") efforts[role] = value.trim();
          else if (value !== undefined)
            console.warn(`[huginn] config ${path}: "reasoning.${role}" must be a non-empty string; ignoring`);
        }
        out.reasoning = efforts;
      } else {
        console.warn(`[huginn] config ${path}: "reasoning" must be an object keyed by role; ignoring`);
      }
    } else if (key === "agents") {
      // The per-role runtime table (ADR-80). Validated here so a typo names the
      // role it belongs to, and only accepted roles are stored.
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const roles: Record<string, string> = {};
        for (const role of ["thinker", "executor", "judge"] as const) {
          const value = (raw as Record<string, unknown>)[role];
          if (value === undefined) continue;
          const candidate = typeof value === "string" ? value.trim().toLowerCase() : "";
          if (candidate === "") {
            console.warn(`[huginn] config ${path}: "agents.${role}" must be a runtime id; ignoring`);
            continue;
          }
          roles[role] = candidate;
        }
        out.agents = roles;
      } else {
        console.warn(
          `[huginn] config ${path}: "agents" must be an object keyed by role; ignoring`,
        );
      }
    } else if (key === "agent") {
      const candidate = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      // REMOVED first: an M4b-retired runtime (e.g. `kimi`) is still an
      // `AGENT_TARGETS` member for provisioning, but a persisted config must
      // warn and fall back instead of selecting a runtime that no longer exists.
      if (REMOVED_AGENT_TARGETS.has(candidate)) {
        console.warn(removedAgentTargetNotice(candidate, `config ${path}`));
      } else if (candidate === NATIVE_RUNTIME_ID || (AGENT_TARGETS as readonly string[]).includes(candidate)) {
        // `native` has no provisioning row and no binary to detect, so it can only
        // ever be selected explicitly — here or with `--agent` (ADR-77).
        out.agent = candidate;
      } else {
        console.warn(
          `[huginn] config ${path}: "agent" must be one of [${[NATIVE_RUNTIME_ID, ...AGENT_TARGETS].join(", ")}]; ignoring`,
        );
      }
    } else if (key === "mode") {
      if (raw === "auto" || raw === "supervised") out.mode = raw;
      else console.warn(`[huginn] config ${path}: "mode" must be "auto" or "supervised"; ignoring`);
    } else if (key === "profile") {
      const candidate = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      if (isProfileName(candidate)) out.profile = candidate;
      else
        console.warn(
          `[huginn] config ${path}: "profile" must be one of [${PROFILE_NAMES.join(", ")}]; ignoring (using "${DEFAULT_PROFILE}")`,
        );
    } else if (key === "providers") {
      // Validated by the native runtime, which is the only consumer; the config
      // reader keeps the object verbatim so a warning can name the exact field.
      if (raw && typeof raw === "object" && !Array.isArray(raw)) out.providers = raw as Record<string, unknown>;
      else console.warn(`[huginn] config ${path}: "providers" must be an object keyed by provider id; ignoring`);
    } else if (key === "commit") {
      if (raw === "agent" || raw === "deterministic") out.commit = raw;
      else
        console.warn(
          `[huginn] config ${path}: "commit" must be "agent" or "deterministic"; ignoring`,
        );
    } else {
      out[key] = raw;
    }
  }
  return out;
}

/**
 * Read and validate a single JSON config file. Missing → `{}`; malformed JSON
 * or unreadable files warn and yield `{}` (fail-open on reads, never throws).
 */
function readConfigFile(path: string): UserConfig {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.warn(`[huginn] could not read config ${path}: ${(err as Error).message}; ignoring`);
    }
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn(`[huginn] malformed JSON in ${path}: ${(err as Error).message}; ignoring`);
    return {};
  }
  return sanitizeConfig(parsed, path);
}

/**
 * Read the user and project config layers *separately* (no merging) so callers
 * such as `huginn config show` can attribute a resolved value to the exact file
 * it came from. Both files fail open to `{}`.
 */
export function loadConfigLayers(
  projectPath: string,
  homeDir?: string,
): { user: UserConfig; project: UserConfig } {
  return {
    user: readConfigFile(getUserConfigPath(homeDir)),
    project: readConfigFile(getProjectConfigPath(projectPath)),
  };
}

/**
 * Load the effective config for a project: user config first, then the project
 * config overriding it key-by-key (REQ-14.1). Malformed files are ignored with
 * a warning so a broken project file falls back to the user config.
 */
export function loadUserConfig(projectPath: string, homeDir?: string): UserConfig {
  const { user, project } = loadConfigLayers(projectPath, homeDir);
  return { ...user, ...project };
}

/**
 * Write `body` to `path` atomically with an exclusive, symlink-safe temp file
 * (SEC-901): the temp is created in the same directory with a random suffix
 * and the `wx` (O_CREAT|O_EXCL) flag so a pre-existing symlink at that name is
 * never followed — `openSync` fails with EEXIST and we retry once with a new
 * suffix. The write is then `renameSync`d into place, replacing the name rather
 * than following any symlink already pointing at `path`.
 */
function writeFileAtomic(path: string, body: string, mode: number): void {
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
    try {
      chmodSync(tmp, mode);
    } catch {
      // best-effort: some filesystems/platforms reject explicit modes
    }
    renameSync(tmp, path);
    return;
  }
  throw new Error(`[huginn] could not create a unique temp file for ${path}: ${String(lastErr)}`);
}

/**
 * Atomically persist a config file at an explicit path (REQ-14.3): create the
 * containing directory (`.huginn/`) with mode `0o700`, refuse a symlinked
 * directory (SEC-901), merge with existing keys (unknown keys preserved), write
 * an exclusive temp with mode `0o600`, then `renameSync` into place. Shared by
 * the project- and user-scoped savers below.
 */
function writeConfigAtomic(path: string, config: UserConfig): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink()) {
    throw new Error(`[huginn] refusing to write config: ${dir} is a symlink`);
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best-effort: some filesystems/platforms reject explicit modes
  }
  const merged: UserConfig = { ...readConfigFile(path), ...config };
  writeFileAtomic(path, `${JSON.stringify(merged, null, 2)}\n`, 0o600);
}

/**
 * Atomically persist the project config (REQ-14.3) to
 * `<project>/.huginn/config.json`, preserving unknown keys.
 */
export function saveUserConfig(projectPath: string, config: UserConfig): void {
  writeConfigAtomic(getProjectConfigPath(projectPath), config);
}

/**
 * Atomically persist the user-scoped config (REQ-14.3, `config set --global`)
 * to `<home>/.huginn/config.json`, with the same symlink-safe hardening and
 * unknown-key preservation as {@link saveUserConfig}.
 */
export function saveGlobalUserConfig(config: UserConfig, homeDir?: string): void;
export function saveGlobalUserConfig(homeDir: string | undefined, config: UserConfig): void;
export function saveGlobalUserConfig(
  arg1?: UserConfig | string,
  arg2?: string | UserConfig,
): void {
  let homeDir: string | undefined;
  let config: UserConfig = {};

  if (typeof arg1 === "string" || arg1 === undefined) {
    // Legacy / alternate signature: saveGlobalUserConfig(homeDir?: string, config?: UserConfig)
    homeDir = arg1;
    if (typeof arg2 === "object" && arg2 !== null) {
      config = arg2 as UserConfig;
    }
  } else if (typeof arg1 === "object" && arg1 !== null) {
    // Primary signature: saveGlobalUserConfig(config: UserConfig, homeDir?: string)
    config = arg1;
    if (typeof arg2 === "string") {
      homeDir = arg2;
    }
  }

  writeConfigAtomic(getUserConfigPath(homeDir), config);
}
