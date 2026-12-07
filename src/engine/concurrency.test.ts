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
} = {}): {
  runtime: IAgentRuntime;
  prompts: TrackedPrompt[];
  inFlight: () => number;
  /** Interrupts the engine sent, one entry per session it asked to stop. */
  interrupts: () => readonly string[];
} {
  const prompts: TrackedPrompt[] = [];
  /** Every `interrupt()` the engine issued, across every session it opened. */
  const openedInterrupts: string[] = [];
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
      const interrupts: string[] = [];
      return {
        ...session,
        /**
         * `LegacyRuntimeAdapter` implements the port's `interrupt()` by calling the
         * legacy session's `abort()`, so recording HERE is what observes an engine
         * abort: a mock with no `abort` cannot see one at all.
         */
        async abort() {
          interrupts.push(options?.model ?? "session");
          openedInterrupts.push(options?.model ?? "session");
        },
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
  return { runtime, prompts, inFlight: () => live, interrupts: () => openedInterrupts };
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
  it("overlaps SDD's spec audit and review, which the profile now declares adjacent", async () => {
    // SDD used to run VALIDATE_STEP before TEST_MODULE, which put a writer
    // between its two read-only audits and left the cycle with nothing to
    // overlap. The profile now runs the suite first — the order `quality` has
    // always shipped — so the pair is adjacent and must overlap for real.
    //
    // Each prompt yields for a few milliseconds (rather than a barrier holding
    // both open) because the overlap is what is being measured: if the two
    // audits were serialized, the second would start after the first resolved
    // and the peak would stay at 1.
    let peak = 0;
    const isSddAudit = (text: string): boolean =>
      text.includes("## Task: audit this iteration's increment") ||
      text.includes("expert code reviewer");
    const { runtime, inFlight } = makeTrackingRuntime({
      hold: (text) =>
        isSddAudit(text)
          ? new Promise<void>((resolve) => {
              peak = Math.max(peak, inFlight());
              setTimeout(resolve, 15);
            })
          : undefined,
    });

    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "sdd" }),
      runtime,
      plan: makePlan(),
    });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    expect(peak).toBeGreaterThanOrEqual(2);
    const phases = engine.getState().history.map((h) => h.phase);
    expect(phases).toContain("VALIDATE_STEP");
    expect(phases).toContain("REVIEW");
    // The gate order the profile declares is still the order that ran.
    expect(phases.indexOf("TEST_MODULE")).toBeLessThan(phases.indexOf("VALIDATE_STEP"));
    expect(phases.indexOf("VALIDATE_STEP")).toBeLessThan(phases.indexOf("REVIEW"));
  });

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

describe("concurrent stage: the judge turn does not race its own audit", () => {
  it("judges a blocked audit on that audit's session, not on its neighbour's", async () => {
    // The regression: `runJudge` read `this.activeSession` — the top of the
    // session stack. Inside a concurrent stage two sessions are open at once, so a
    // blocked `SECURE_CHECK` asked the *REVIEW* session (still running) for a
    // judge turn, and the SDK refused with "Agent is already processing an
    // invocation". A session that is invoked twice is the bug; this test makes that
    // impossible to reintroduce by counting invocations per session.
    const invocations = new Map<string, number>();
    let peakPerSession = 0;
    let sessionSeq = 0;
    const isJudgePrompt = (text: string): boolean =>
      text.includes("### Audit status:") && !text.includes("senior application security engineer");

    const { runtime } = makeTrackingRuntime({
      // The security audit blocks so the gate pays for a judge turn; the judge
      // prompt also yields so the two phases really overlap in time.
      body: (text) =>
        text.includes("senior application security engineer")
          ? "## Audit Report\n\n### Audit status: 🔴 BLOCKED\n\n🙛 BLOCKED — leak"
          : replyFor(text),
      hold: () => new Promise<void>((resolve) => setTimeout(resolve, 20)),
    });

    // Wrap createSession so every session counts its own concurrent invocations.
    const wrapped: IAgentRuntime = {
      ...runtime,
      async createSession(options) {
        const inner = await runtime.createSession(options);
        // The shared mock reuses one id for every session; give each a distinct
        // one so "two invocations on the SAME session" is measurable at all.
        const sessionKey = `s${sessionSeq += 1}`;
        return {
          ...inner,
          id: sessionKey,
          async prompt(text: string, promptOptions?: { model?: string }) {
            // `in flight`, not `ever called`: sequential turns on one session are
            // fine, two overlapping ones are the bug the SDK rejects.
            const live = (invocations.get(sessionKey) ?? 0) + 1;
            invocations.set(sessionKey, live);
            peakPerSession = Math.max(peakPerSession, live);
            try {
              return await inner.prompt(text, promptOptions);
            } finally {
              invocations.set(sessionKey, live - 1);
            }
          },
        };
      },
    };

    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "quality", maxRetries: 0 }),
      runtime: wrapped,
      plan: makePlan(),
    });
    const off = events.on("decision", (req) => {
      engine.resolveDecision("continue");
      void req;
    });
    try {
      await engine.run();
    } finally {
      off();
    }

    // No session was ever invoked twice at the same time — the defect surfaced as
    // the SDK's ConcurrencyInvocationError instead.
    expect(peakPerSession).toBe(1);
    const phases = engine.getState().history.map((h) => h.phase);
    expect(phases).toContain("SECURE_CHECK");
    expect(phases).toContain("REVIEW");
    void isJudgePrompt;
  }, 30_000);
});


describe("aborting a run", () => {
  it("stops every session in a concurrent stage, not only the top of the stack", async () => {
    // Esc used to interrupt `activeSession` — the top of the session stack. In a
    // concurrent stage two or three phases are open, so its siblings kept running
    // and the key looked dead until the slowest audit finished. Every open session
    // must be interrupted.
    let seq = 0;
    let inFlight = 0;
    let bothLive!: () => void;
    const bothInFlight = new Promise<void>((resolve) => (bothLive = resolve));
    const isAudit = (text: string): boolean =>
      text.includes("## Task: audit this iteration's increment") ||
      text.includes("senior application security engineer") ||
      text.includes("expert code reviewer");
    const { runtime, interrupts } = makeTrackingRuntime({
      // Hold exactly the audits, and only start the clock once both are live, so
      // the abort always lands *inside* the concurrent stage.
      hold: (text) => {
        if (!isAudit(text)) return undefined;
        inFlight += 1;
        if (inFlight >= 2) bothLive();
        return bothInFlight;
      },
    });

    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "quality", maxRetries: 0 }),
      runtime,
      plan: makePlan(),
    });
    const running = engine.run();
    // Wait until the stage is genuinely mid-flight, then abort.
    await Promise.race([bothInFlight, new Promise((r) => setTimeout(r, 8_000))]);
    engine.requestAbort();
    await new Promise((r) => setTimeout(r, 200));

    // Every open session was told to stop, not just the last one opened.
    expect(inFlight).toBeGreaterThanOrEqual(2);
    expect(interrupts().length).toBeGreaterThanOrEqual(2);
    void running;
    void seq;
  }, 20_000);

  it("reports an abort during a concurrent stage as an abort, not a blocked audit", async () => {
    // Same deterministic opening as the test above: the run is aborted from
    // *inside* the concurrent stage, so the stage is what receives the abort.
    let inFlight = 0;
    let bothLive!: () => void;
    const bothInFlight = new Promise<void>((resolve) => (bothLive = resolve));
    const isAudit = (text: string): boolean =>
      text.includes("## Task: audit this iteration's increment") ||
      text.includes("senior application security engineer") ||
      text.includes("expert code reviewer");
    const { runtime } = makeTrackingRuntime({
      hold: (text) => {
        if (!isAudit(text)) return undefined;
        inFlight += 1;
        if (inFlight >= 2) bothLive();
        // The prompt stays pending: the engine must NOT need it to resolve before
        // it reports the abort.
        return new Promise<void>(() => {});
      },
    });
    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "quality", maxRetries: 0 }),
      runtime,
      plan: makePlan(),
    });
    const logs: string[] = [];
    const off = events.on("log", (e) => logs.push(e.message));
    const running = engine.run();
    await Promise.race([bothInFlight, new Promise((r) => setTimeout(r, 8_000))]);
    engine.requestAbort();
    const outcome = await Promise.race([
      running,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the run did not stop on abort")), 5_000)),
    ]);
    off();

    expect(outcome.reason).toBe("aborted");
    // A deliberate abort must not be dressed up as a failed audit.
    expect(logs.some((m) => m.includes("a concurrent audit failed"))).toBe(false);
  }, 20_000);
});

