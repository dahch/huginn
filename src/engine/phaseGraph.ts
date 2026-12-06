import type { PhaseName } from "./types";

/**
 * Phase concurrency (ADR-80).
 *
 * The cycle used to walk its `PipelineStep[]` strictly one step at a time. Two of
 * those steps are pure audits of the same increment — `SECURE_CHECK` and
 * `REVIEW` — and they are read-only by construction: each one hashes the working
 * tree before and after and fails closed if it moved (`readOnlyTreeViolation`).
 * Running them one after the other buys nothing and costs a full model turn of
 * wall-clock each.
 *
 * This module is the *policy* of what may overlap, kept pure and separate from
 * the engine so the rule is testable without a runtime. The engine only ever
 * consumes the stages it returns.
 */

/** The minimum a step must declare for the graph to decide anything about it. */
export interface ConcurrentStepShape {
  phase: PhaseName;
  readOnly?: boolean;
}

/**
 * Whether a step may run alongside its neighbours.
 *
 * Deliberately conservative and *structural*, not name-based:
 *
 * - It must be declared `readOnly` — that is the same flag whose violation is
 *   enforced at runtime, so a step cannot claim concurrency and then write.
 * - `VERIFY` is excluded even though it prompts no model: it runs the plan's own
 *   commands, and two test runs against one worktree contend for ports, temp
 *   directories and caches. Serializing it is the honest default.
 *
 * A step that writes is never parallel: the far cheaper failure mode is a slow
 * cycle, not two fix rounds racing on the same files.
 */
const NEVER_CONCURRENT: ReadonlySet<PhaseName> = new Set<PhaseName>(["VERIFY", "COMMIT_ALL"]);

export function isConcurrentStep(step: ConcurrentStepShape): boolean {
  if (!step.readOnly) return false;
  return !NEVER_CONCURRENT.has(step.phase);
}

/**
 * Split a pipeline into stages. A stage of one step runs sequentially exactly as
 * before; a stage of several runs concurrently and is *drained* (every verdict
 * collected) before the next stage starts.
 *
 * The grouping rule: a run of two or more *adjacent* concurrent steps becomes one
 * stage; a single concurrent step isolated between writers stays a stage of its
 * own rather than being hoisted, so the profile's order is preserved. This is what
 * makes "the orchestrator may parallelize, but never reorders the gates" true by
 * construction: nothing moves, adjacency is the only thing that overlaps.
 */
export function planStages<T extends ConcurrentStepShape>(steps: readonly T[]): T[][] {
  const stages: T[][] = [];
  let run: T[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    stages.push(run);
    run = [];
  };
  for (const step of steps) {
    if (isConcurrentStep(step)) {
      run.push(step);
      continue;
    }
    flush();
    stages.push([step]);
  }
  flush();
  return stages;
}

/**
 * The stages that are actually concurrent, for a one-line log and for the tests
 * that assert what overlaps.
 */
export function concurrentStages<T extends ConcurrentStepShape>(steps: readonly T[]): T[][] {
  return planStages(steps).filter((stage) => stage.length > 1);
}
