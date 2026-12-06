import { describe, expect, it } from "bun:test";
import { concurrentStages, isConcurrentStep, planStages } from "./phaseGraph";
import { phasesForProfile } from "./profiles";
import type { PhaseName } from "./types";

/** The engine's own step flags, restated so the test reads a profile as the cycle does. */
const READ_ONLY: ReadonlySet<PhaseName> = new Set<PhaseName>(["SPEC_AUDIT", "VALIDATE_STEP", "SECURE_CHECK", "REVIEW"]);

function shape(phase: PhaseName) {
  return { phase, readOnly: READ_ONLY.has(phase) };
}

describe("phase concurrency policy", () => {
  it("never runs a writing step concurrently", () => {
    expect(isConcurrentStep({ phase: "EXECUTE" })).toBe(false);
    expect(isConcurrentStep({ phase: "DOC_SYNC" })).toBe(false);
    expect(isConcurrentStep({ phase: "COMMIT_ALL" })).toBe(false);
    expect(isConcurrentStep({ phase: "TEST_MODULE" })).toBe(false);
  });

  it("keeps VERIFY serial even though it prompts no model", () => {
    // Two suites over one worktree contend for ports, temp dirs and caches.
    expect(isConcurrentStep({ phase: "VERIFY", readOnly: true })).toBe(false);
  });

  it("allows the read-only audits to overlap", () => {
    expect(isConcurrentStep({ phase: "SECURE_CHECK", readOnly: true })).toBe(true);
    expect(isConcurrentStep({ phase: "REVIEW", readOnly: true })).toBe(true);
  });

  it("pairs the two audits of the default profile and leaves everything else alone", () => {
    const steps = phasesForProfile("huginn").map(shape);
    const stages = planStages(steps);
    // Nothing is dropped and nothing is reordered: the flatten is the input.
    expect(stages.flat().map((step) => step.phase)).toEqual(
      phasesForProfile("huginn").slice(),
    );
    const concurrent = concurrentStages(steps);
    expect(concurrent).toHaveLength(1);
    expect(concurrent[0]!.map((step) => step.phase)).toEqual(["SECURE_CHECK", "REVIEW"]);
  });

  it("does not hoist an isolated read-only step into a neighbour's stage", () => {
    // fast-tdd runs TEST before EXECUTE; the audit that follows a writer must not
    // jump ahead of it.
    const steps = [shape("SECURE_CHECK"), shape("EXECUTE"), shape("REVIEW")];
    expect(planStages(steps).map((stage) => stage.map((step) => step.phase))).toEqual([
      ["SECURE_CHECK"],
      ["EXECUTE"],
      ["REVIEW"],
    ]);
  });

  it("groups a run of three audits into one stage", () => {
    const steps = [shape("SPEC_AUDIT"), shape("SECURE_CHECK"), shape("REVIEW"), shape("EXECUTE")];
    expect(planStages(steps).map((stage) => stage.length)).toEqual([3, 1]);
  });

  it("is empty for an empty pipeline", () => {
    expect(planStages([])).toEqual([]);
    expect(concurrentStages([])).toEqual([]);
  });
});
