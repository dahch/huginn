import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_PROFILE,
  isProfileName,
  phasesForProfile,
  profilePreamble,
  profileSpec,
  PROFILE_NAMES,
  PROFILE_PHASES,
  validateProfilePhases,
  type ProfileName,
} from "../../src/engine/profiles.js";
import { buildIterationReceipt, writeIterationReceipt } from "../../src/engine/receipts.js";
import { concurrentStages } from "../../src/engine/phaseGraph.js";
import type { PhaseName } from "../../src/engine/types.js";

/** Every ordering of `items` (small inputs only: the profiles have ≤ 9 phases). */
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  const out: T[][] = [];
  const seen = new Set<T>();
  for (let index = 0; index < items.length; index += 1) {
    const head = items[index]!;
    if (seen.has(head)) continue;
    seen.add(head);
    const rest = [...items.slice(0, index), ...items.slice(index + 1)];
    for (const tail of permutations(rest)) out.push([head, ...tail]);
  }
  return out;
}

/** Every phase the engine can actually run today. */
const IMPLEMENTED: PhaseName[] = [
  "SPEC_AUDIT",
  "EXECUTE",
  "VALIDATE_STEP",
  "TEST_MODULE",
  "VERIFY",
  "SECURE_CHECK",
  "REVIEW",
  "DOC_SYNC",
  "COMMIT_ALL",
];

describe("methodology profiles (REQ-36 / ADR-35)", () => {
  it("defaults to the Huginn Cycle and runs the deterministic VERIFY phase", () => {
    expect(DEFAULT_PROFILE).toBe("huginn");
    // The default profile is the Huginn Cycle plus the deterministic increment
    // verification that runs before the commit.
    expect(phasesForProfile(undefined)).toEqual([
      "SPEC_AUDIT",
      "EXECUTE",
      "VERIFY",
      "VALIDATE_STEP",
      "TEST_MODULE",
      "SECURE_CHECK",
      "REVIEW",
      "DOC_SYNC",
      "COMMIT_ALL",
    ]);
    expect(profileSpec(undefined).name).toBe("Huginn Cycle");
  });

  it("defines the four alternative methodologies over the existing vocabulary", () => {
    expect(PROFILE_NAMES).toEqual(["huginn", "sdd", "odd", "rdd", "strict-tdd", "quality", "lite"]);

    // ODD: lightweight — no heavy gates, but the increment is still verified.
    expect(phasesForProfile("odd")).toEqual(["EXECUTE", "TEST_MODULE", "VERIFY", "COMMIT_ALL"]);

    // SDD: spec-first and archived through the docs.
    expect(phasesForProfile("sdd")[0]).toBe("SPEC_AUDIT");
    expect(phasesForProfile("sdd")).toContain("DOC_SYNC");

    // QUALITY: the gates that a delta change still needs, minus the whole-spec audit.
    expect(phasesForProfile("quality")).toEqual([
      "EXECUTE",
      "VERIFY",
      "TEST_MODULE",
      "VALIDATE_STEP",
      "SECURE_CHECK",
      "REVIEW",
      "DOC_SYNC",
      "COMMIT_ALL",
    ]);

    // RDD: verification produces a receipt.
    expect(phasesForProfile("rdd")).toEqual([
      "EXECUTE",
      "TEST_MODULE",
      "VALIDATE_STEP",
      "VERIFY",
      "COMMIT_ALL",
    ]);
    expect(profileSpec("rdd").evidence).toBe("receipt");

    // Strict TDD: tests come *first*, and the gate re-runs them after EXECUTE.
    const tdd = phasesForProfile("strict-tdd");
    expect(tdd[0]).toBe("TEST_MODULE");
    expect(tdd.filter((p) => p === "TEST_MODULE")).toHaveLength(2);
    expect(profileSpec("strict-tdd").evidence).toBe("snapshot");

    // LITE: the cheapest loop that still leaves a receipt.
    expect(phasesForProfile("lite")).toEqual(["EXECUTE", "VERIFY", "COMMIT_ALL"]);
    expect(profileSpec("lite").evidence).toBe("receipt");
    // It is offered, never the CLI default (the Huginn Cycle stays the default).
    expect(DEFAULT_PROFILE).toBe("huginn");
  });

  it("only ever names runnable phases, and fails closed on one it cannot (AC-36.6)", () => {
    for (const name of PROFILE_NAMES) {
      expect(validateProfilePhases(name, new Set(IMPLEMENTED))).toEqual({ ok: true });
      // `--only-phase` validation and the progress renderer read this list.
      for (const phase of phasesForProfile(name)) expect(PROFILE_PHASES).toContain(phase);
    }
    // A profile that names something the engine cannot run must not degrade to the
    // default silently — it must error.
    const bogus = validateProfilePhases("sdd" as ProfileName, new Set(["EXECUTE"]));
    expect(bogus.ok).toBe(false);
    if (!bogus.ok) expect(bogus.missing.length).toBeGreaterThan(0);
  });

  it("carries the methodology instruction only for the profiles that need one", () => {
    expect(profilePreamble("huginn")).toBe("");
    expect(profilePreamble("odd")).toMatch(/small and direct/i);
    expect(profilePreamble("strict-tdd")).toMatch(/test-first/i);
    expect(profilePreamble("sdd")).toMatch(/spec-first/i);
  });

  it("recognises only real profile ids", () => {
    expect(isProfileName("huginn")).toBe(true);
    expect(isProfileName("strict-tdd")).toBe(true);
    expect(isProfileName("madness")).toBe(false);
  });
});

/**
 * Where the profiles can actually run phases in parallel (ADR-80).
 *
 * The orchestrator only gets a turn when a profile declares **two or more**
 * concurrent stages (`cycle.ts`: `choices < 2`), and a stage is only concurrent
 * when it is a run of adjacent `readOnly` phases. Within today's read-only
 * vocabulary (`SPEC_AUDIT`, `VALIDATE_STEP`, `SECURE_CHECK`, `REVIEW`) that is a
 * property of each profile's **phase set**, and it does not move under
 * reordering: `planStages` groups a *contiguous* run, so a set with N read-only
 * phases can form at most ONE concurrent stage however it is ordered.
 *
 * These numbers are the contract the orchestrator's "is this decision worth a
 * model turn?" rule rests on. If a profile is edited to add or drop a read-only
 * phase, the expectation below has to change in the same commit — silently
 * gaining or losing a concurrent stage changes what the cycle costs.
 */
describe("concurrent stages per profile (ADR-80)", () => {
  const READ_ONLY: ReadonlySet<PhaseName> = new Set<PhaseName>([
    "SPEC_AUDIT",
    "VALIDATE_STEP",
    "SECURE_CHECK",
    "REVIEW",
  ]);
  const stepsFor = (name: ProfileName): Array<{ phase: PhaseName; readOnly: boolean }> =>
    phasesForProfile(name).map((phase) => ({ phase, readOnly: READ_ONLY.has(phase) }));

  it("groups each profile's contiguous read-only run into exactly one stage", () => {
    const map = Object.fromEntries(
      PROFILE_NAMES.map((name) => [
        name,
        concurrentStages(stepsFor(name)).map((stage) => stage.map((step) => step.phase)),
      ]),
    );
    expect(map).toEqual({
      // The pair ADR-80 shipped: two audits of the same increment.
      huginn: [["SECURE_CHECK", "REVIEW"]],
      // The widest stage in the product, because VALIDATE_STEP is adjacent too.
      quality: [["VALIDATE_STEP", "SECURE_CHECK", "REVIEW"]],
      // SDD runs the suite before the fidelity audit (the order `quality`
      // already shipped), which leaves its two read-only audits adjacent.
      sdd: [["VALIDATE_STEP", "REVIEW"]],
      rdd: [],
      odd: [],
      lite: [],
      "strict-tdd": [],
    });
  });

  it("cannot reach two concurrent stages without moving a gate across EXECUTE", () => {
    // Two concurrent stages need two *separate* contiguous read-only runs. Within
    // a profile's declared order that is impossible (one run at most), so the
    // only way to get a second one is to put a read-only phase on the other side
    // of EXECUTE — which is the reordering the cycle forbids, because an audit
    // before EXECUTE audits code the increment has not produced yet.
    //
    // The sole permutation that *would* produce two stages is the one that
    // separates the auditors with a writer; assert it explicitly so a future
    // "just reorder the profile" idea fails here instead of shipping.
    for (const name of PROFILE_NAMES) {
      const phases = phasesForProfile(name);
      const readOnly = phases.filter((phase) => READ_ONLY.has(phase));
      if (readOnly.length < 2) continue;
      const doubleRuns = permutations(phases).filter(
        (order) =>
          concurrentStages(order.map((phase) => ({ phase, readOnly: READ_ONLY.has(phase) }))).length >= 2,
      );
      for (const order of doubleRuns) {
        // Every such ordering splits the auditors across a non-read-only phase:
        // there is a writer that sits BETWEEN two read-only phases. "Reordering"
        // therefore always means moving an audit past EXECUTE, never regrouping
        // the ones the profile already declares next to each other.
        const firstRead = order.findIndex((phase) => READ_ONLY.has(phase));
        const lastRead = order.map((phase, index) => (READ_ONLY.has(phase) ? index : -1)).reduce((a, b) => Math.max(a, b), -1);
        const between = order.slice(firstRead, lastRead).filter((phase) => !READ_ONLY.has(phase));
        expect(between.length).toBeGreaterThan(0);
      }
    }
  });

  it("keeps every SDD gate that used to gate, gating", () => {
    // The sdd reorder exists to put VALIDATE_STEP and REVIEW next to each other
    // (ADR-80). It must not have quietly moved a gate past the thing it guards:
    // the suite still runs before the review that reads it, every audit still
    // runs after the code exists, and nothing runs after the commit.
    const phases = phasesForProfile("sdd");
    const at = (phase: PhaseName): number => phases.indexOf(phase);
    expect(at("SPEC_AUDIT")).toBe(0);
    expect(at("EXECUTE")).toBeLessThan(at("TEST_MODULE"));
    expect(at("EXECUTE")).toBeLessThan(at("VALIDATE_STEP"));
    expect(at("EXECUTE")).toBeLessThan(at("REVIEW"));
    // The suite the review is judging has actually run before that review.
    expect(at("TEST_MODULE")).toBeLessThan(at("REVIEW"));
    expect(at("VERIFY")).toBeLessThan(at("COMMIT_ALL"));
    // Same gate set as before the reorder: nothing was dropped to buy adjacency.
    expect([...phases].sort()).toEqual(
      [
        "COMMIT_ALL",
        "DOC_SYNC",
        "EXECUTE",
        "REVIEW",
        "SPEC_AUDIT",
        "TEST_MODULE",
        "VALIDATE_STEP",
        "VERIFY",
      ].sort(),
    );
  });

  it("gives the orchestrator at most one legal overlap, so its turn is currently a switch", () => {
    // `choices >= 2` is what makes `CycleEngine.orchestrate` spend a thinker
    // turn. Every profile today leaves one legal answer or none, which is why the
    // orchestrator either is not asked or can only say "on" or "off".
    for (const name of PROFILE_NAMES) {
      const stages = concurrentStages(stepsFor(name));
      expect(stages.length, name).toBeLessThanOrEqual(1);
      // A stage only exists when the profile declares at least two read-only
      // phases — with one, no ordering can overlap anything.
      if (phasesForProfile(name).filter((phase) => READ_ONLY.has(phase)).length < 2) {
        expect(stages, name).toEqual([]);
      }
    }
  });
});

describe("frozen iteration evidence (AC-36.4)", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it("produces no receipt for the profiles that do not require evidence", () => {
    expect(
      buildIterationReceipt({
        profile: "odd",
        iteration: 1,
        title: "x",
        projectPath: "/tmp/does-not-matter",
        verdicts: [],
      }),
    ).toBeUndefined();
    // The default profile now freezes a receipt too.
    expect(
      buildIterationReceipt({
        profile: "huginn",
        iteration: 1,
        title: "x",
        projectPath: "/tmp/does-not-matter",
        verdicts: [],
      })?.evidence,
    ).toBe("receipt");
  });

  it("freezes a receipt for rdd and a pre-EXECUTE snapshot for strict-tdd", () => {
    const rdd = buildIterationReceipt({
      profile: "rdd",
      iteration: 3,
      title: "Add receipts",
      projectPath: process.cwd(),
      verdicts: [{ phase: "TEST_MODULE", verdict: "pass" }],
    });
    expect(rdd).toBeDefined();
    expect(rdd!.evidence).toBe("receipt");
    expect(rdd!.verdicts).toEqual([{ phase: "TEST_MODULE", verdict: "pass" }]);
    expect(rdd!.preExecuteTree).toBeUndefined();

    const tdd = buildIterationReceipt({
      profile: "strict-tdd",
      iteration: 4,
      title: "Tests first",
      projectPath: process.cwd(),
      verdicts: [],
      preExecuteTree: "deadbeef",
    });
    expect(tdd!.evidence).toBe("snapshot");
    expect(tdd!.preExecuteTree).toBe("deadbeef");
  });

  it("never omits usage: measured tokens, or the explicit unavailable", () => {
    const measured = buildIterationReceipt({
      profile: "lite",
      iteration: 1,
      title: "measured",
      projectPath: process.cwd(),
      verdicts: [],
      usage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.02 },
    })!;
    expect(measured.usage).toEqual({ inputTokens: 1200, outputTokens: 300, costUsd: 0.02 });

    // No measurement is a stated condition, never an absent field.
    const unmeasured = buildIterationReceipt({
      profile: "lite",
      iteration: 2,
      title: "unmeasured",
      projectPath: process.cwd(),
      verdicts: [],
    })!;
    expect(unmeasured.usage).toBe("unavailable");
  });

  it("writes the receipt to .huginn/receipts and never throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "huginn-receipt-"));
    dirs.push(dir);
    const receipt = buildIterationReceipt({
      profile: "rdd",
      iteration: 2,
      title: "receipt",
      projectPath: dir,
      verdicts: [],
    })!;

    const path = writeIterationReceipt(dir, receipt);
    expect(path).toBe(join(dir, ".huginn", "receipts", "iter-2.json"));
    expect(JSON.parse(readFileSync(path!, "utf8")).profile).toBe("rdd");

    // A path that cannot be created is a silent no-op, never a failed iteration.
    // A regular file used as a path component makes `mkdir` fail with ENOTDIR
    // instantly on every platform. Do NOT use a `/proc/...` path here: Node's
    // recursive `mkdirSync` spins forever on procfs (which answers EPERM),
    // hanging the whole run on Linux runners.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "");
    expect(writeIterationReceipt(join(blocker, "nested"), receipt)).toBeUndefined();
  });
});
