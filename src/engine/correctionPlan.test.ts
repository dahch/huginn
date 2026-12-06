import { describe, expect, it } from "bun:test";
import {
  formatCorrectionPlan,
  hasCorrectionPlan,
  parseCorrectionPlan,
} from "./correctionPlan";

describe("judge correction plan", () => {
  it("reads the documented plan shape", () => {
    const plan = parseCorrectionPlan({
      status: "blocked",
      summary: "two blocking issues",
      correctionPlan: [
        { action: "make parse() reject an empty id", files: ["src/parse.ts"], verification: "bun test parse" },
        { action: "document the new failure mode", files: ["README.md"] },
      ],
    });
    expect(plan?.steps).toHaveLength(2);
    expect(plan?.summary).toBe("two blocking issues");
    expect(plan?.steps[0]).toEqual({
      action: "make parse() reject an empty id",
      files: ["src/parse.ts"],
      verification: "bun test parse",
    });
  });

  it("accepts the alternate keys a model actually emits", () => {
    const plan = parseCorrectionPlan({
      plan: [{ change: "rename the flag", path: "src/cli.ts" }],
    });
    expect(plan?.steps[0]).toEqual({ action: "rename the flag", files: ["src/cli.ts"] });
  });

  it("accepts a bare list of strings", () => {
    const plan = parseCorrectionPlan(["fix the typo", " rerun the suite "]);
    expect(plan?.steps.map((step) => step.action)).toEqual(["fix the typo", "rerun the suite"]);
  });

  it("collapses newlines so one item is one instruction", () => {
    const plan = parseCorrectionPlan(["wrap\nthe   call"]);
    expect(plan?.steps[0]?.action).toBe("wrap the call");
  });

  it("drops items with no action and returns null when nothing survives", () => {
    expect(parseCorrectionPlan({ correctionPlan: [{ files: ["a.ts"] }, 42, ""] })).toBeNull();
    expect(parseCorrectionPlan(undefined)).toBeNull();
    expect(parseCorrectionPlan({ status: "pass" })).toBeNull();
  });

  it("bounds an untrusted plan", () => {
    const many = Array.from({ length: 40 }, (_, index) => `item ${index}`);
    expect(parseCorrectionPlan(many)?.steps).toHaveLength(12);
    const long = parseCorrectionPlan(["x".repeat(5000)]);
    expect(long?.steps[0]?.action.length).toBe(600);
  });

  it("renders the plan as the operative prompt block", () => {
    const block = formatCorrectionPlan({
      summary: "the parser is the problem",
      steps: [{ action: "reject empty ids", files: ["src/a.ts"], verification: "bun test a" }],
    });
    expect(block).toContain("## Correction Plan (decided by the Judge)");
    expect(block).toContain("1. reject empty ids [files: src/a.ts] [verify: bun test a]");
    expect(block).toContain("the parser is the problem");
    expect(formatCorrectionPlan(undefined)).toBe("");
  });

  it("hasCorrectionPlan is the guard the engine branches on", () => {
    expect(hasCorrectionPlan(null)).toBe(false);
    expect(hasCorrectionPlan({ steps: [] })).toBe(false);
    expect(hasCorrectionPlan({ steps: [{ action: "x" }] })).toBe(true);
  });
});
