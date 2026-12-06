import type { UserConfig } from "../config";
import { isRuntimeSelection } from "./agent/registry.js";
import type { RoleName } from "./modelRouter";

/**
 * The (agent, model) pair a role runs on (ADR-80).
 *
 * Until this module the three roles were *models only*: every phase ran on the
 * one runtime the run selected, so "choose the judge" could never mean "review
 * this with a different agent". The requirement is the pair, and the pair is what
 * this module resolves — per role, from the same precedence the models use:
 *
 *   CLI flag → project config → user config → the run's own agent
 *
 * The fallback is deliberately the run's agent: a repository that never configured
 * a role agent must keep behaving exactly as it did (one runtime, three models),
 * not start one runtime per phase.
 */

/** One role's resolved runtime selection, with the layer it came from. */
export interface ResolvedRoleAgent {
  /** The runtime id the role runs on; undefined means "the run's own". */
  agent?: string;
  /** Where that choice came from, reported by `config show`. */
  source: "flag" | "project" | "user" | "default";
}

export interface RoleAgentSources {
  flagThinkerAgent?: string;
  flagExecutorAgent?: string;
  flagJudgeAgent?: string;
  projectConfig?: UserConfig;
  userConfig?: UserConfig;
}

/**
 * The config key a role's agent lives under.
 *
 * `agents` is a nested object — `{ "agents": { "judge": "claude" } }` — rather
 * than three top-level keys, so the role table stays one concept and a future
 * role does not add another key to the config surface.
 */
export const ROLE_AGENTS_KEY = "agents" as const;

/** Read one role's agent out of a config layer, ignoring an invalid value. */
export function roleAgentFromConfig(
  config: UserConfig | undefined,
  role: RoleName,
): string | undefined {
  const table = config?.[ROLE_AGENTS_KEY];
  if (!table || typeof table !== "object" || Array.isArray(table)) return undefined;
  const value = (table as Record<string, unknown>)[role];
  if (typeof value !== "string") return undefined;
  const candidate = value.trim().toLowerCase();
  // An unknown runtime would build a port with no driver; treat it as unset so
  // the run keeps its own agent instead of failing to start.
  return isRuntimeSelection(candidate) ? candidate : undefined;
}

/** Resolve one role's agent with the model precedence, reporting the layer. */
function resolveOne(
  flag: string | undefined,
  projectValue: string | undefined,
  userValue: string | undefined,
): ResolvedRoleAgent {
  const fromFlag = typeof flag === "string" ? flag.trim().toLowerCase() : "";
  if (fromFlag !== "" && isRuntimeSelection(fromFlag)) return { agent: fromFlag, source: "flag" };
  if (projectValue) return { agent: projectValue, source: "project" };
  if (userValue) return { agent: userValue, source: "user" };
  return { source: "default" };
}

/** Resolve all three role agents. Pure: the caller owns the layers and the flags. */
export function describeRoleAgents(sources: RoleAgentSources): Record<RoleName, ResolvedRoleAgent> {
  const project = sources.projectConfig;
  const user = sources.userConfig;
  return {
    thinker: resolveOne(
      sources.flagThinkerAgent,
      roleAgentFromConfig(project, "thinker"),
      roleAgentFromConfig(user, "thinker"),
    ),
    executor: resolveOne(
      sources.flagExecutorAgent,
      roleAgentFromConfig(project, "executor"),
      roleAgentFromConfig(user, "executor"),
    ),
    judge: resolveOne(
      sources.flagJudgeAgent,
      roleAgentFromConfig(project, "judge"),
      roleAgentFromConfig(user, "judge"),
    ),
  };
}

/** The per-role agent map the engine consumes (only the roles that differ). */
export function resolveRoleAgents(
  sources: RoleAgentSources,
): Partial<Record<RoleName, string>> {
  const described = describeRoleAgents(sources);
  const out: Partial<Record<RoleName, string>> = {};
  for (const role of ["thinker", "executor", "judge"] as const) {
    const agent = described[role].agent;
    if (agent) out[role] = agent;
  }
  return out;
}

/**
 * Validate an `agents` block, in words a user can act on.
 *
 * Used by the config sanitiser and by `doctor`: a role pointing at a runtime that
 * does not exist is the kind of typo that only shows up as a refused run.
 */
export function roleAgentProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ['"agents" must be an object keyed by role (for example "judge": "claude")'];
  }
  const problems: string[] = [];
  for (const [role, raw] of Object.entries(value as Record<string, unknown>)) {
    if (role !== "thinker" && role !== "executor" && role !== "judge") {
      problems.push("agents." + role + " is not a role; expected thinker, executor or judge");
      continue;
    }
    if (typeof raw !== "string" || raw.trim() === "") {
      problems.push("agents." + role + ' must be a runtime id (for example "claude")');
      continue;
    }
    if (!isRuntimeSelection(raw.trim().toLowerCase())) {
      problems.push(
        "agents." + role + ' names an unknown runtime "' + raw.trim() + '"; use "huginn runtime list" to see the valid ids',
      );
    }
  }
  return problems;
}
