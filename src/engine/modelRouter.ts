import type { ModelRef } from "./types";

/**
 * The three roles a cycle turn can belong to (REQ-14 / ADR-80).
 *
 * - `thinker` plans and orchestrates: it drafts the plan, diagnoses a blocked
 *   gate, and decides what the iteration runs and what can run concurrently.
 * - `executor` does the work: it writes the code, the tests and the docs.
 * - `judge` decides what is wrong and says how to fix it, without touching the
 *   tree. It is the role `REVIEW` (and `SECURE_CHECK`) belongs to, and the plan
 *   it emits is what the executor applies.
 *
 * The role is a separate axis from the *agent*: the same cycle can run the
 * thinker on one runtime and the judge on another, which is why
 * {@link RoleModel} carries an optional `agent` next to the model.
 */
export type RoleName = "thinker" | "executor" | "judge";

/** Every role, in the order the CLI, the config and the pickers list them. */
export const ROLE_NAMES: readonly RoleName[] = ["thinker", "executor", "judge"];

/**
 * One role's configured model, plus the runtime it should run on when that is
 * not the cycle's own.
 *
 * `reasoning` is the provider's own effort id (e.g. `high`, `medium`), and is
 * only meaningful when the catalog reported it for this model; a runtime that
 * does not support it ignores it rather than failing (ADR-80).
 */
export interface RoleModel {
  model: ModelRef;
  agent?: string;
  reasoning?: string;
}

/**
 * The per-role models a cycle runs with.
 *
 * `judge` is optional so a state file or config written before the role existed
 * keeps working: it falls back to the executor, which is exactly what `REVIEW`
 * used to run on.
 */
export interface Models {
  thinker: ModelRef;
  executor: ModelRef;
  judge: ModelRef;
}

/** The model a source names for one role, if it names one. */
export type PartialModels = Partial<Record<RoleName, ModelRef>>;

export function formatModel(m: ModelRef): string {
  return `${m.providerID}/${m.modelID}`;
}

export function resolveModel(s: string): ModelRef {
  const idx = s.indexOf("/");
  if (idx <= 0 || idx === s.length - 1) {
    throw new Error(`Invalid model "${s}". Expected "provider/model" (e.g. opencode/gpt-5.1-codex).`);
  }
  return { providerID: s.slice(0, idx), modelID: s.slice(idx + 1) };
}

/**
 * Resolve the three role models.
 *
 * `judge` falls back to `executor` when it is omitted or blank: before ADR-80
 * `REVIEW` ran on the executor, so an unset judge must keep behaving exactly
 * that way instead of inventing a default of its own.
 */
export function resolveModels(thinker: string, executor: string, judge?: string): Models {
  const executorRef = resolveModel(executor);
  const judgeText = judge?.trim();
  return {
    thinker: resolveModel(thinker),
    executor: executorRef,
    judge: judgeText ? resolveModel(judgeText) : executorRef,
  };
}

/** Re-resolve the models of a run, keeping the roles the caller did not change. */
export function updateModels(
  current: Models,
  next: Partial<Record<RoleName, string>>,
): Models {
  const thinker = next.thinker ?? formatModel(current.thinker);
  const executor = next.executor ?? formatModel(current.executor);
  // An explicitly cleared judge follows the executor again; an omitted one is
  // only preserved while the executor did not move under it.
  const judge =
    next.judge ?? (next.executor === undefined ? formatModel(current.judge) : undefined);
  return resolveModels(thinker, executor, judge);
}
