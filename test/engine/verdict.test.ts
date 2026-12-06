import { describe, expect, it } from "vitest";
import { normalizeStructuredVerdict, STRUCTURED_VERDICT_INSTRUCTION, VERDICT_JSON_SCHEMA } from "../../src/engine/verdict";
import { policyRuleNames } from "../../src/engine/policy";
import { parseValidateStepVerdict } from "../../src/engine/gate";
import { computeValidateVerdict } from "../../src/engine/phases";

/**
 * Structured verdicts (ADR-77).
 *
 * The point of the module is narrower than it looks: the gate already decides
 * correctly from prose, with heuristics that took several revisions to get right.
 * What the native runtime adds is a *field* instead of an interpretation — and the
 * migration must never make the gate more permissive. These cases pin both halves:
 * the schema accepts what a model can answer, and a bad answer still blocks.
 */

describe("structured verdicts: validation", () => {
  it("accepts the three verdicts the engine gates on", () => {
    for (const verdict of ["pass", "warning", "blocked"]) {
      const parsed = normalizeStructuredVerdict({ verdict, summary: "done", findings: [] });
      expect(parsed).toEqual({ verdict, summary: "done", findings: [] });
    }
  });

  it("refuses a verdict it cannot gate on", () => {
    expect(normalizeStructuredVerdict({ verdict: "skipped", summary: "x", findings: [] })).toBeNull();
    expect(normalizeStructuredVerdict({ verdict: "APPROVED", summary: "x", findings: [] })).toBeNull();
    expect(normalizeStructuredVerdict({ verdict: "pass", summary: "", findings: [] })).toBeNull();
    expect(normalizeStructuredVerdict({ verdict: "pass" })).toBeNull();
    expect(normalizeStructuredVerdict(null)).toBeNull();
    expect(normalizeStructuredVerdict("pass")).toBeNull();
  });

  it("downgrades a pass that carries findings, instead of trusting the label", () => {
    const parsed = normalizeStructuredVerdict({
      verdict: "pass",
      summary: "looks fine",
      findings: ["but the lint warning is still there"],
    });
    expect(parsed?.verdict).toBe("warning");
    expect(parsed?.findings).toHaveLength(1);
  });

  it("keeps a block that carries no findings: a block explains itself in the summary", () => {
    const parsed = normalizeStructuredVerdict({ verdict: "blocked", summary: "the contract fails", findings: [] });
    expect(parsed?.verdict).toBe("blocked");
  });

  it("drops non-string findings instead of passing them through", () => {
    const parsed = normalizeStructuredVerdict({
      verdict: "warning",
      summary: "s",
      findings: ["real", 42, null, "  ", " other "],
    });
    expect(parsed?.findings).toEqual(["real", "other"]);
  });

  it("publishes a JSON schema a provider can enforce", () => {
    expect(VERDICT_JSON_SCHEMA.required).toEqual(["verdict", "summary", "findings"]);
    expect(VERDICT_JSON_SCHEMA.properties.verdict.enum).toEqual(["pass", "warning", "blocked"]);
  });

  it("asks for the schema in the prompt, and says why", () => {
    expect(STRUCTURED_VERDICT_INSTRUCTION).toContain("structured_output");
    expect(STRUCTURED_VERDICT_INSTRUCTION).toContain("Never conclude with prose only");
  });
});

describe("structured verdicts: the gate never becomes more permissive", () => {
  it("accepts a structured report from a native run, where the marker lines are absent", () => {
    const report = '{"verdict":"pass","summary":"acceptance covered","findings":[]}';
    expect(computeValidateVerdict(report)).toBe("pass");
  });

  it("lets a structured block win over green marker lines", () => {
    const report = [
      "### Overall fidelity: 🟢",
      "### Audit status: 🟢 PASS",
      '{"verdict":"blocked","summary":"SAVE20 unimplemented","findings":["SAVE20 missing"]}',
    ].join("\n");
    expect(computeValidateVerdict(report)).toBe("blocked");
  });

  it("takes the structured answer as the gate when a native run emits no markers", () => {
    // A native gate phase answers in the schema and nothing else: the two marker
    // lines are the guest contract, and demanding them here would fail every
    // well-formed native audit. The schema is what replaces them.
    expect(computeValidateVerdict('{"verdict":"pass","summary":"fine","findings":[]}')).toBe("pass");
    // A report with neither markers nor a structured answer still fails closed.
    expect(computeValidateVerdict("nothing parseable here")).toBe("blocked");
  });

  it("treats a pass carrying findings as a warning through the gate", () => {
    const report = '{"verdict":"pass","summary":"ok","findings":["a lint warning"]}';
    expect(computeValidateVerdict(report)).toBe("warning");
  });

  it("keeps the prose parsers working for a guest report", () => {
    const report = "### Overall fidelity: 🟢\n### Overall gate: 🟢\n\n### Audit status: 🟢 PASS";
    expect(computeValidateVerdict(report)).toBe("pass");
    expect(parseValidateStepVerdict("🛑 BLOCKED")).toBe("blocked");
  });

  it("still blocks when neither path finds a verdict", () => {
    expect(computeValidateVerdict("")).toBe("blocked");
  });
});

describe("policy rules for the receipt", () => {
  it("lists only the rules that are actually in force", () => {
    expect(policyRuleNames({ workspaceRoot: "/w" })).toEqual([
      "workspace-containment",
      "unknown-tool",
      "command-denylist",
    ]);
  });
});
