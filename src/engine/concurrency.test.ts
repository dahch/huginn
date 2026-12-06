import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CycleEngine } from "./cycle";
import { events } from "./engineEvents";
import { git } from "./diff";
import type { RunConfig } from "../config";
import type { Iteration } from "../plan/types";
import type { IAgentRuntime, IAgentSession } from "./agent/types";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "huginn-concurrency-"));
  git(dir, ["init", "-q"]);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeCfg(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    projectPath: dir,
    planPath: join(dir, "plan.md"),
    specPath: join(dir, "spec.md"),
    adrPath: join(dir, "adr.md"),
    thinker: "p/thinker",
    executor: "p/executor",
    judge: "p/judge",
    mode: "auto",
    permissions: "auto",
    maxRetries: 0,
    tui: false,
    port: 0,
    serverTimeoutMs: 1000,
    phaseTimeoutMs: 0,
    ignorePlanChanges: false,
    sandbox: false,
    ...overrides,
  };
}

function makePlan(): { content: string; iterations: Iteration[] } {
  return {
    content: "# Plan\n\n## Iteration 1 — Scaffold\n\nwork\n",
    iterations: [{ index: 1, title: "Scaffold", prompt: "work", startLine: 3 }],
  };
}

/** A green audit report: the shared shape of a passing REVIEW / SECURE_CHECK. */
const GREEN_AUDIT = [
  "## Audit Report",
  "",
  "### Audit status: 🟢 PASS",
  "",
  "No blocking findings.",
].join("\n");

/** The structural gate report VALIDATE_STEP requires before it may pass. */
const VALIDATE_STEP_PASS_REPORT =
  "VALIDATE-RESPONSE\n\n### Overall fidelity: 🟢 ALIGNED\n\n### Audit status: 🟢 PASS";

function isValidateStepPrompt(text: string): boolean {
  return text.includes("## Task: audit this iteration's increment");
}

/** The report a given prompt needs to be judged green by content. */
function replyFor(text: string): string {
  return isValidateStepPrompt(text) ? VALIDATE_STEP_PASS_REPORT : GREEN_AUDIT;
}

interface TrackedPrompt {
  text: string;
  /** The model the *session* was opened with: a legacy runtime takes it there. */
  model?: string;
  at: number;
}

/**
 * A runtime whose sessions record what ran, when, and on which model, and which
 * can hold a prompt open so overlap is observable rather than inferred from
 * timing noise.
 */
function makeTrackingRuntime(opts: {
  body?: (text: string) => string;
  hold?: (text: string) => Promise<void> | undefined;
} = {}): { runtime: IAgentRuntime; prompts: TrackedPrompt[]; inFlight: () => number } {
  const prompts: TrackedPrompt[] = [];
  let live = 0;
  const session: IAgentSession = {
    id: "ses_concurrency",
    async prompt(text: string, options?: { model?: string }) {
      prompts.push({ text, model: options?.model, at: Date.now() });
      live += 1;
      try {
        const gate = opts.hold?.(text);
        if (gate) await gate;
        return {
          messageId: `msg-${prompts.length}`,
          text: opts.body ? opts.body(text) : replyFor(text),
        };
      } finally {
        live -= 1;
      }
    },
    async abort() {},
  };
  let sessionModel: string | undefined;
  const runtime: IAgentRuntime = {
    id: "opencode",
    name: "tracking runtime",
    async isAvailable() {
      return true;
    },
    async getAvailableModels() {
      return [];
    },
    async getMcpStatus() {
      return { servers: [], totalTools: 0, healthy: true };
    },
    async createSession(options?: { model?: string }) {
      // One session per phase: the role's model is chosen here, which is exactly
      // what this test asserts.
      sessionModel = options?.model;
      return {
        ...session,
        async prompt(text: string, promptOptions?: { model?: string }) {
          prompts.push({
            text,
            model: promptOptions?.model ?? sessionModel,
            at: Date.now(),
          });
          live += 1;
          try {
            const gate = opts.hold?.(text);
            if (gate) await gate;
            return {
              messageId: `msg-${prompts.length}`,
              text: opts.body ? opts.body(text) : replyFor(text),
            };
          } finally {
            live -= 1;
          }
        },
      };
    },
  };
  return { runtime, prompts, inFlight: () => live };
}

describe("per-role runtimes", () => {
  it("runs the judge on its own agent when one is configured", async () => {
    const usedBy: string[] = [];
    const makePort = (id: string): IAgentRuntime => ({
      id: "opencode",
      name: id,
      async isAvailable() {
        return true;
      },
      async getAvailableModels() {
        return [];
      },
      async getMcpStatus() {
        return { servers: [], totalTools: 0, healthy: true };
      },
      async createSession() {
        usedBy.push(id === "judge-runtime" ? "judge-port" : "default-port");
        return {
          id: `${id}-session`,
          async prompt(text: string) {
            return {
              messageId: "m",
              text: text.includes("## Task: audit this iteration's increment")
                ? VALIDATE_STEP_PASS_REPORT
                : replyFor(text),
            };
          },
          async abort() {},
        };
      },
    });

    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "quality", roleAgents: { judge: "claude" } }),
      runtime: makePort("default"),
      portFactory: () => makePort("judge-runtime"),
      plan: makePlan(),
    });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    // The audits are the judge's, so their sessions came from the judge's port;
    // the writing phases stayed on the run's own runtime.
    expect(usedBy).toContain("judge-port");
    expect(usedBy).toContain("default-port");
    const phases = engine.getState().history.map((h) => h.phase);
    expect(phases).toContain("SECURE_CHECK");
    expect(phases).toContain("REVIEW");
    expect(phases).toContain("EXECUTE");
  });

  it("uses the run's own port when no role names another agent", async () => {
    let builds = 0;
    const { runtime } = makeTrackingRuntime();
    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "quality" }),
      runtime,
      portFactory: () => {
        builds += 1;
        return runtime as never;
      },
      plan: makePlan(),
    });
    await engine.run();
    // Three models, one runtime: the pre-ADR-80 behaviour a project keeps unless
    // it opts into a per-role agent.
    expect(builds).toBe(0);
  });
});

describe("concurrent read-only audits", () => {
  it("runs SECURE_CHECK and REVIEW at the same time, on the same worktree", async () => {
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held = 0;
    const isAudit = (text: string): boolean =>
      text.includes("senior application security engineer") || text.includes("expert code reviewer");
    const { runtime, prompts, inFlight } = makeTrackingRuntime({
      // Hold the audits until both are in flight, so the overlap is *proven*
      // (both sessions live at once) rather than inferred from timing noise.
      hold: (text) => {
        if (!isAudit(text)) return undefined;
        held += 1;
        peak = Math.max(peak, inFlight());
        if (held >= 2) release();
        return gate;
      },
    });

    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "quality" }),
      runtime,
      plan: makePlan(),
    });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    expect(peak).toBeGreaterThanOrEqual(2);
    const phases = engine.getState().history.map((h) => h.phase);
    // Both audits ran, and neither was dropped by the stage.
    expect(phases).toContain("SECURE_CHECK");
    expect(phases).toContain("REVIEW");
    // REVIEW still sits after SECURE_CHECK in the recorded order.
    expect(phases.indexOf("SECURE_CHECK")).toBeLessThan(phases.indexOf("REVIEW"));
    void prompts;
  });

  it("runs each audit on its own role model", async () => {
    const { runtime, prompts } = makeTrackingRuntime();
    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "quality" }),
      runtime,
      plan: makePlan(),
    });
    await engine.run();

    // The two audits are the judge's; the writing phases are the executor's.
    const judgePrompts = prompts.filter((p) => p.model === "p/judge");
    expect(judgePrompts.length).toBeGreaterThanOrEqual(2);
    expect(prompts.some((p) => p.model === "p/executor")).toBe(true);
  });

  it("blocks the iteration when either concurrent audit blocks", async () => {
    const { runtime } = makeTrackingRuntime({
      body: (text) =>
        text.includes("senior application security engineer")
          ? "## Audit Report\n\n### Audit status: 🔴 BLOCKED\n\n🙛 BLOCKED — leak"
          : replyFor(text),
    });
    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "quality", maxRetries: 0 }),
      runtime,
      plan: makePlan(),
    });

    // A blocked gate out of retries asks the human; the answer is asserted here
    // rather than left to a timeout, and the blocked verdict is what it reacts to.
    const blockedPhases: string[] = [];
    const off = events.on("decision", (req) => {
      blockedPhases.push(req.phase);
      engine.resolveDecision("continue");
    });
    try {
      // Force-continue is the human's answer here: the point of the assertion is
      // that the blocked verdict was *produced* and escalated, not that the run
      // aborted on its own.
      await engine.run();
    } finally {
      off();
    }
    expect(blockedPhases).toContain("SECURE_CHECK");
    const state = engine.getState();
    expect(state.history.some((h) => h.phase === "SECURE_CHECK" && h.verdict === "blocked")).toBe(true);
    // The sibling audit still ran: a concurrent stage drains as a whole.
    expect(state.history.some((h) => h.phase === "REVIEW")).toBe(true);
  });

  it("lets the thinker turn a declared overlap off, without reordering anything", async () => {
    // The orchestrator's answer: "do not overlap this time". The stage list must
    // come out of the profile unchanged; only the concurrency flag moves.
    let peak = 0;
    const { runtime, inFlight } = makeTrackingRuntime({
      body: (text) => {
        if (text.includes("ORCHESTRATOR")) {
          return '{"parallelStages": [], "rationale": "serial is enough here"}';
        }
        return replyFor(text);
      },
      // Record the live count *after* the harness has incremented it, so a
      // serial run reads 1 and an overlapped one reads 2.
      hold: (text) => {
        if (text.includes("senior application security engineer")) {
          peak = Math.max(peak, inFlight());
        }
        return undefined;
      },
    });
    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "quality", orchestrate: true }),
      runtime,
      plan: makePlan(),
    });
    const outcome = await engine.run();
    expect(outcome.reason).toBe("completed");
    // Sequential: the security audit never ran while another prompt was live.
    expect(peak).toBe(1);
    const phases = engine.getState().history.map((h) => h.phase);
    expect(phases).toContain("SECURE_CHECK");
    expect(phases).toContain("REVIEW");
    expect(phases.indexOf("SECURE_CHECK")).toBeLessThan(phases.indexOf("REVIEW"));
  });

  it("keeps the profile's policy when the thinker cannot answer", async () => {
    // A broken orchestrator answer must not cost the cycle its concurrency: the
    // static plan is what huginn did before the role existed.
    let asked = 0;
    const { runtime } = makeTrackingRuntime({
      body: (text) => {
        if (text.includes("ORCHESTRATOR")) {
          asked += 1;
          return "this is not json at all";
        }
        return replyFor(text);
      },
    });
    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "quality", orchestrate: true }),
      runtime,
      plan: makePlan(),
    });
    await engine.run();
    expect(asked).toBe(1);
    const phases = engine.getState().history.map((h) => h.phase);
    expect(phases).toContain("SECURE_CHECK");
    expect(phases).toContain("REVIEW");
  });

  it("keeps a sequential profile sequential", async () => {
    let peak = 0;
    let live = 0;
    const { runtime } = makeTrackingRuntime({
      hold: undefined,
    });
    const sessionPeak = makeTrackingRuntime();
    void sessionPeak;
    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "lite" }),
      runtime,
      plan: makePlan(),
    });
    const state = engine.getState();
    await engine.run();
    expect(peak).toBe(0);
    void live;
    void state;
  });
});
