import { describe, expect, it } from "bun:test";
import {
  applyOrchestration,
  describeOrchestration,
  orchestrationPrompt,
  parseOrchestrationAnswer,
  stagesFor,
  staticPlan,
  type StagePlan,
} from "./orchestrator";
import { phasesForProfile } from "./profiles";
import type { PhaseName } from "./types";

const READ_ONLY: ReadonlySet<PhaseName> = new Set<PhaseName>([
  "SPEC_AUDIT",
  "VALIDATE_STEP",
  "SECURE_CHECK",
  "REVIEW",
]);

function huginnStages(): StagePlan[] {
  return stagesFor(
    phasesForProfile("huginn").map((phase) => ({ phase, readOnly: READ_ONLY.has(phase) })),
  );
}

describe("orchestrator planning", () => {
  it("reads the stages the profile defines, and marks only the read-only run", () => {
    const stages = huginnStages();
    expect(stages.flatMap((stage) => stage.phases)).toEqual(phasesForProfile("huginn").slice());
    const concurrent = stages.filter((stage) => stage.concurrent);
    expect(concurrent).toHaveLength(1);
    expect(concurrent[0]!.phases).toEqual(["SECURE_CHECK", "REVIEW"]);
  });

  it("cannot add, drop or reorder a gate, whatever the thinker answers", () => {
    const stages = huginnStages();
    const plan = applyOrchestration(stages, { parallelStages: [5, 1, 1, 99, -3] }, "thinker");
    expect(plan.stages.map((stage) => stage.phases)).toEqual(stages.map((stage) => stage.phases));
    expect(plan.parallelStages).toEqual([5]);
    expect(plan.decidedBy).toBe("thinker");
  });

  it("never turns a serial stage into a concurrent one", () => {
    const stages = huginnStages();
    const plan = applyOrchestration(stages, { parallelStages: [0, 1, 2, 3] }, "thinker");
    expect(plan.parallelStages).toEqual([]);
  });

  it("lets the thinker narrow the static policy but not widen it", () => {
    const stages = huginnStages();
    const off = applyOrchestration(stages, { parallelStages: [] }, "thinker");
    expect(off.parallelStages).toEqual([]);
    expect(off.decidedBy).toBe("thinker");
    const on = applyOrchestration(stages, { parallelStages: [5] }, "thinker");
    expect(on.parallelStages).toEqual([5]);
  });

  it("keeps the profile policy when the answer names no decision", () => {
    const stages = huginnStages();
    const plan = applyOrchestration(stages, {}, "thinker");
    expect(plan.parallelStages).toEqual(staticPlan(stages).parallelStages);
    expect(plan.decidedBy).toBe("static");
  });

  it("reads the shapes a model actually answers with", () => {
    expect(parseOrchestrationAnswer({ parallelStages: [1, 2] }).parallelStages).toEqual([1, 2]);
    expect(parseOrchestrationAnswer({ parallel_stages: [3] }).parallelStages).toEqual([3]);
    expect(parseOrchestrationAnswer([2]).parallelStages).toEqual([2]);
    expect(parseOrchestrationAnswer({ stages: [{ index: 4 }] }).parallelStages).toEqual([4]);
    expect(parseOrchestrationAnswer({ rationale: "cheap" }).parallelStages).toBeUndefined();
    expect(parseOrchestrationAnswer(null).parallelStages).toBeUndefined();
    expect(parseOrchestrationAnswer({ parallelStages: ["x", 2, null] }).parallelStages).toEqual([2]);
  });

  it("bounds and flattens the rationale", () => {
    const long = "x".repeat(900);
    const parsed = parseOrchestrationAnswer({ parallelStages: [], rationale: long });
    expect(parsed.rationale?.length).toBe(400);
    expect(parseOrchestrationAnswer({ rationale: "a" + String.fromCharCode(10) + " b   c" }).rationale).toBe("a b c");
  });

  it("describes what it decided", () => {
    const stages = huginnStages();
    const on = applyOrchestration(stages, { parallelStages: [5] }, "thinker");
    expect(describeOrchestration(on, "huginn")).toContain("SECURE_CHECK+REVIEW");
    expect(describeOrchestration(on, "huginn")).toContain("[thinker]");
    const off = applyOrchestration(stages, { parallelStages: [] }, "thinker");
    expect(describeOrchestration(off)).toContain("everything sequential");
  });

  it("gives the thinker a constrained choice, not an open plan", () => {
    const prompt = orchestrationPrompt(huginnStages(), {
      iteration: 2,
      title: "Add the flag",
      goal: "the flag exists",
      profile: "huginn",
    });
    expect(prompt).toContain("ORCHESTRATOR");
    expect(prompt).toContain("[5] SECURE_CHECK + REVIEW");
    expect(prompt).toContain("cannot be overlapped");
    expect(prompt).toContain("cannot add, remove, reorder or skip");
    expect(prompt).toContain("parallelStages");
    expect(prompt).toContain("huginn");
    expect(prompt).toContain("the flag exists");
  });

  it("has nothing to orchestrate in the four profiles that declare no overlap", () => {
    // The documented decision (README/DESIGN/AGENTS): `rdd`, `odd`, `lite` and
    // `strict-tdd` each declare one read-only phase, so they offer zero
    // concurrent stages and `CycleEngine.orchestrate` never spends a thinker
    // turn on them. This is the assertion that keeps that "by design" honest.
    for (const name of ["rdd", "odd", "lite", "strict-tdd"] as const) {
      const stages = stagesFor(
        phasesForProfile(name).map((phase) => ({ phase, readOnly: READ_ONLY.has(phase) })),
      );
      expect(stages.filter((stage) => stage.concurrent), name).toEqual([]);
    }
  });

  it("offers sdd's new pair as the one declared overlap", () => {
    const stages = stagesFor(
      phasesForProfile("sdd").map((phase) => ({ phase, readOnly: READ_ONLY.has(phase) })),
    );
    const concurrent = stages.filter((stage) => stage.concurrent);
    expect(concurrent).toHaveLength(1);
    expect(concurrent[0]!.phases).toEqual(["VALIDATE_STEP", "REVIEW"]);
    // Still a single legal answer, so the thinker is not asked unless forced.
    expect(staticPlan(stages).parallelStages).toHaveLength(1);
  });

  it("has nothing to orchestrate in a profile with no concurrent run", () => {
    const stages = stagesFor(
      phasesForProfile("lite").map((phase) => ({ phase, readOnly: READ_ONLY.has(phase) })),
    );
    expect(stages.every((stage) => !stage.concurrent)).toBe(true);
    expect(staticPlan(stages).parallelStages).toEqual([]);
  });
});
