import type { PhaseName } from "./types";
import { planStages } from "./phaseGraph";
import type { ProfileName } from "./profiles";

/**
 * The thinker as *orchestrator* (ADR-80).
 *
 * Before this module the thinker had two jobs — drafting the documents and
 * diagnosing a blocked gate — and no say in how the iteration actually ran. The
 * pipeline was whatever the profile said, one step at a time, decided at build
 * time by a static array.
 *
 * The orchestrator is the missing decision layer, and it is deliberately a
 * **narrow** one:
 *
 * - It receives the iteration's shape (the stages the profile already defines)
 *   and says which *declared* concurrent stage it wants to overlap this time.
 * - It can never add, remove, reorder or skip a phase. The gate order comes out
 *   of `planStages` and is re-validated against it below, so a model that
 *   answers with a different order is corrected, not obeyed.
 * - When it is unavailable, refuses, or answers garbage, the static policy
 *   applies unchanged. An orchestrator that can only make the cycle *slower* is
 *   worse than no orchestrator.
 *
 * Keeping the decision here (and not in the engine) is what makes it testable:
 * the planner is a pure function of what the thinker said and what the profile
 * allows, with no runtime, no filesystem and no clock.
 */

/** One stage of the iteration, as the profile defines it. */
export interface StagePlan {
  /** The phases in this stage, in profile order. */
  phases: PhaseName[];
  /** True when the graph allows these phases to overlap (read-only, adjacent). */
  concurrent: boolean;
}

export interface OrchestrationPlan {
  stages: StagePlan[];
  /**
   * Which declared-concurrent stages the orchestrator wants to overlap. Empty
   * means "run everything sequentially", which is always a legal answer.
   */
  parallelStages: number[];
  /** Why, in the orchestrator's own words, for the log and the receipt. */
  rationale?: string;
  /** How the plan was decided: the thinker, or the static fallback. */
  decidedBy: "thinker" | "static";
}

/** The stage list a profile produces, with its concurrency policy applied. */
export function stagesFor<T extends { phase: PhaseName; readOnly?: boolean }>(
  steps: readonly T[],
): StagePlan[] {
  return planStages(steps).map((stage) => ({
    phases: stage.map((step) => step.phase),
    // `planStages` only groups a stage of more than one when every member is
    // concurrent, so a stage's own length is the policy's answer.
    concurrent: stage.length > 1,
  }));
}

/**
 * Read what the orchestrator answered.
 *
 * Tolerant in shape (a bare array, `{parallelStages}`, or `{stages}` with
 * indexes), strict in meaning: anything that does not survive
 * {@link applyOrchestration} becomes the static plan.
 */
export function parseOrchestrationAnswer(raw: unknown): {
  parallelStages?: number[];
  rationale?: string;
} {
  if (raw === null || raw === undefined) return {};
  if (Array.isArray(raw)) {
    return { parallelStages: raw.filter((value): value is number => Number.isInteger(value)) };
  }
  if (typeof raw !== "object") return {};
  const record = raw as Record<string, unknown>;
  const candidate =
    record.parallelStages ?? record.parallel_stages ?? record.parallel ?? record.stages;
  const rationale =
    typeof record.rationale === "string"
      ? record.rationale.replace(/\s+/g, " ").trim().slice(0, 400)
      : typeof record.reason === "string"
        ? record.reason.replace(/\s+/g, " ").trim().slice(0, 400)
        : undefined;
  if (candidate === undefined) return { ...(rationale ? { rationale } : {}) };
  const indexes = Array.isArray(candidate)
    ? candidate
        .map((value) =>
          typeof value === "number"
            ? value
            : typeof value === "object" && value !== null
              ? (value as Record<string, unknown>).index
              : undefined,
        )
        .filter((value): value is number => Number.isInteger(value as number))
    : [];
  return { parallelStages: indexes, ...(rationale ? { rationale } : {}) };
}

/**
 * Apply the orchestrator's wishes to the profile's stages.
 *
 * This is the guarantee the requirement is about, expressed once:
 *
 * 1. The stage list is **always** the profile's. Only the `concurrent` flag can
 *    change, so no answer can add, drop, or reorder a gate.
 * 2. A stage the graph does not mark concurrent can never be turned on — a
 *    writing stage that overlapped another would be two fix rounds racing on one
 *    worktree.
 * 3. Indexes outside the stage list are dropped silently rather than rejected:
 *    a model that counts from 1 is a rounding error, not a reason to fail a run.
 */
export function applyOrchestration(
  stages: readonly StagePlan[],
  answer: { parallelStages?: number[]; rationale?: string },
  decidedBy: "thinker" | "static",
): OrchestrationPlan {
  // An answer that never named the field is not a decision — it is a model that
  // did not engage with the question (or a transport that returned prose). The
  // profile's own policy stands, exactly as it would with no orchestrator at
  // all; treating the absence as "nothing may overlap" would let one bad turn
  // silently disable the cycle's concurrency for good.
  if (answer.parallelStages === undefined) return staticPlan(stages);

  const allowed = new Set(
    stages
      .map((stage, index) => ({ stage, index }))
      .filter(({ stage }) => stage.concurrent)
      .map(({ index }) => index),
  );
  const requested = answer.parallelStages.filter((index) => allowed.has(index));
  const parallel = [...new Set(requested)].sort((a, b) => a - b);
  return {
    stages: stages.map((stage) => ({ ...stage })),
    parallelStages: parallel,
    ...(answer.rationale ? { rationale: answer.rationale } : {}),
    decidedBy,
  };
}

/** The plan a profile produces with no orchestrator input at all. */
export function staticPlan(stages: readonly StagePlan[]): OrchestrationPlan {
  return {
    stages: stages.map((stage) => ({ ...stage })),
    // The static policy keeps what the graph already grouped: that is what huginn
    // did before the role existed, and an absent orchestrator must not slow it.
    parallelStages: stages
      .map((stage, index) => ({ stage, index }))
      .filter(({ stage }) => stage.concurrent)
      .map(({ index }) => index),
    decidedBy: "static",
  };
}

/** One-line summary for the log, so a run says what it decided and why. */
export function describeOrchestration(plan: OrchestrationPlan, profile?: ProfileName): string {
  const parallel = plan.parallelStages
    .map((index) => plan.stages[index]?.phases.join("+") ?? "?")
    .filter(Boolean);
  const where = profile ? ` (${profile})` : "";
  if (parallel.length === 0) {
    return `orchestrator${where}: everything sequential [${plan.decidedBy}]`;
  }
  return `orchestrator${where}: overlapping ${parallel.join(", ")} [${plan.decidedBy}]`;
}

/**
 * The prompt the thinker answers (ADR-80).
 *
 * Written as a *constrained choice* rather than an open plan: the model is given
 * the stages it may overlap and their indexes, and is told in the same breath
 * that it cannot reorder or skip. Asking an LLM for "a plan" invites it to edit
 * the pipeline; asking it which of three legal switches to flip does not.
 */
export function orchestrationPrompt(
  stages: readonly StagePlan[],
  context: { iteration: number; title: string; goal?: string; profile?: ProfileName },
): string {
  const lines = stages.map((stage, index) => {
    const phases = stage.phases.join(" + ");
    return stage.concurrent
      ? `  [${index}] ${phases}  <- READ-ONLY, may overlap`
      : `  [${index}] ${phases}  (serial; cannot be overlapped)`;
  });
  return [
    "You are the ORCHESTRATOR of a gated build cycle.",
    "",
    `Iteration ${context.iteration}: ${context.title}` +
      (context.goal ? `\nGoal: ${context.goal}` : "") +
      (context.profile ? `\nMethodology profile: ${context.profile}` : ""),
    "",
    "The pipeline below is fixed: you cannot add, remove, reorder or skip a phase,",
    "and you cannot turn a serial stage into a concurrent one. Your only decision is",
    "which of the read-only stages should actually run its phases at the same time.",
    "",
    "Stages:",
    ...lines,
    "",
    'Answer with ONLY a JSON object: {"parallelStages": [<index>, ...], "rationale": "<one sentence>"}',
    "An empty list means run everything sequentially, which is always a valid answer.",
  ].join("\n");
}
