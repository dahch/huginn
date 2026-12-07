import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { OpencodeClient } from "@opencode-ai/sdk";
import {
  CycleEngine,
  readOnlyTreeViolation,
  resolveStructuralVerdict,
  gateDecision,
  mergeAuditVerdict,
  specAuditNeeded,
} from "./cycle";
import { events } from "./engineEvents";
import { phasesForProfile, PROFILE_NAMES, type ProfileName } from "./profiles";
import type { PhaseName } from "./types";
import { git } from "./diff";
import { treeHash } from "./receipts";
import { WorktreeManager, sandboxPath, type Sandbox, type PromoteResult } from "./worktree";
import type { RuntimePort } from "./agent/port.js";
import { freshState } from "../state/store";
import { MemoryService } from "@dahch/muninn";
import type { RunConfig } from "../config";
import type { Iteration } from "../plan/types";
import type { IAgentRuntime, IAgentSession } from "./agent/types";
import { createPiSdkPort } from "./agent/drivers/pi-sdk";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "huginn-cycle-"));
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
    thinker: "opencode-go/deepseek-v4-pro",
    executor: "opencode-go/deepseek-v4-flash",
    mode: "auto",
    permissions: "auto",
    maxRetries: 3,
    tui: false,
    port: 0,
    serverTimeoutMs: 1000,
    phaseTimeoutMs: 0,
    ignorePlanChanges: false,
    sandbox: false,
    ...overrides,
  };
}

/**
 * A passing report for the huginn-orchestrated `VALIDATE_STEP` gate (REQ-7). The
 * gate is one increment audit, and huginn imposes the canonical gate line and
 * handoff marker itself (REQ-60).
 */
const GATE_PASS_REPORT =
  "## Validation Gate Report\n\n### Overall gate: 🟢 PASS\n\n✅ AUTO-APPROVED — no action required, continuing to next step.";

/** The single increment audit's reply: both mandatory conclusion lines. */
const VALIDATE_STEP_PASS_REPORT =
  "VALIDATE-RESPONSE\n\n### Overall fidelity: 🟢 ALIGNED\n\n### Audit status: 🟢 PASS";

function isValidateStepPrompt(text: string): boolean {
  return text.includes("## Task: audit this iteration's increment");
}

function makeClient(promptImpl: () => Promise<unknown>): OpencodeClient {
  return {
    session: {
      create: async () => ({ id: "ses_test" }),
      get: async () => ({}),
      abort: async () => {},
      // Never issued by the pipeline anymore (REQ-7); kept so the stub matches
      // the OpencodeClient session shape.
      command: async () => ({ info: { id: "msg", error: undefined }, parts: [{ type: "text", text: GATE_PASS_REPORT }] }),
      prompt: async (params: { body?: { parts?: Array<{ text?: string }> } }) => {
        const text = params?.body?.parts?.[0]?.text ?? "";
        if (isValidateStepPrompt(text)) {
          return { info: { id: "msg_gate", error: undefined }, parts: [{ type: "text", text: VALIDATE_STEP_PASS_REPORT }] };
        }
        return promptImpl();
      },
    },
  } as unknown as OpencodeClient;
}

/**
 * Client stub that records the raw SDK params for `session.create`,
 * `session.prompt` and `session.command` so tests can assert the sandbox
 * `directory` query parameter (REQ-17).
 */
function makeCapturingClient(): {
  client: OpencodeClient;
  calls: {
    create: Array<Record<string, unknown>>;
    prompt: Array<Record<string, unknown>>;
    command: Array<Record<string, unknown>>;
  };
} {
  const calls = {
    create: [] as Array<Record<string, unknown>>,
    prompt: [] as Array<Record<string, unknown>>,
    command: [] as Array<Record<string, unknown>>,
  };
  const client = {
    session: {
      create: async (params: Record<string, unknown>) => {
        calls.create.push(params);
        return { id: "ses_test" };
      },
      get: async () => ({}),
      abort: async () => {},
      command: async (params: Record<string, unknown>) => {
        calls.command.push(params);
        return {
          info: { id: "msg", error: undefined },
          parts: [{ type: "text", text: "### Overall gate: 🟢" }],
        };
      },
      prompt: async (params: Record<string, unknown>) => {
        calls.prompt.push(params);
        const body = params.body as { parts?: Array<{ text?: string }> } | undefined;
        const text = body?.parts?.[0]?.text ?? "";
        const reply = isValidateStepPrompt(text)
          ? VALIDATE_STEP_PASS_REPORT
          : '{"status":"pass","summary":"ok","actionItems":[]}';
        return {
          info: { id: "msg", error: undefined },
          parts: [{ type: "text", text: reply }],
        };
      },
    },
  } as unknown as OpencodeClient;
  return { client, calls };
}

function makePlan(): { content: string; iterations: Iteration[] } {
  return {
    content: "# Plan\n\n## Iteration 1 — Scaffold\n\nwork\n",
    iterations: [{ index: 1, title: "Scaffold", prompt: "work", startLine: 3 }],
  };
}

interface MockRuntime {
  runtime: IAgentRuntime;
  prompts: string[];
}

/**
 * A minimal {@link IAgentRuntime} whose single session routes prompt replies by
 * content. Exercises the full cycle through `ctx.session` — with no OpenCode
 * client at all — so the run never depends on the SDK path (REQ-7).
 *
 * Routing is deliberately specific so the qa (AUDIT-ONLY) and security
 * sub-prompts are distinguished from the ordinary TEST_MODULE / SECURE_CHECK
 * phases (whose roles also mention those words).
 */
function makeMockRuntime(onPrompt?: (text: string) => void): MockRuntime {
  const prompts: string[] = [];
  const session: IAgentSession = {
    id: "ses_mock",
    async prompt(text: string) {
      prompts.push(text);
      onPrompt?.(text);
      if (isValidateStepPrompt(text)) {
        return { messageId: "gate", text: VALIDATE_STEP_PASS_REPORT };
      }
      return { messageId: "default", text: '{"status":"pass","summary":"ok","actionItems":[]}' };
    },
    async abort() {},
  };
  const runtime: IAgentRuntime = {
    id: "opencode",
    name: "mock runtime",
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
      return session;
    },
  };
  return { runtime, prompts };
}

describe("CycleEngine run loop", () => {
  it("marks an aborted mid-iteration run as aborted without advancing currentIteration", async () => {
    let markPromptStarted!: () => void;
    const promptStarted = new Promise<void>((res) => (markPromptStarted = res));
    let rejectPrompt!: (e: Error) => void;
    const controlled = new Promise<unknown>((_, rej) => (rejectPrompt = rej));
    let abortCalls = 0;

    // EXECUTE is the only gated-by-nothing prompt; SPEC_AUDIT is skipped on
    // this empty repo, so the first prompt call is the iteration's EXECUTE.
    const client = makeClient(async () => {
      markPromptStarted();
      return controlled;
    });
    (client.session.abort as unknown as () => Promise<void>) = async () => {
      abortCalls++;
    };

    const engine = new CycleEngine({ cfg: makeCfg(), client, plan: makePlan() });
    const runPromise = engine.run();

    await promptStarted; // EXECUTE's agent request is now pending
    engine.requestAbort();
    rejectPrompt(new Error("aborted by test"));

    const outcome = await runPromise;
    const state = engine.getState();

    expect(outcome.reason).toBe("aborted");
    expect(state.aborted).toBe(true);
    // Regression: an aborted iteration must NOT be marked complete, otherwise
    // a resume skips it entirely (the bug fixed in runLoop).
    expect(state.currentIteration).toBe(1);
    // requestAbort must interrupt the in-flight server request, otherwise a
    // stuck agent prompt keeps the run alive until the phase timeout.
    expect(abortCalls).toBe(1);
    // SPEC_AUDIT still recorded its greenfield skip before the abort.
    expect(state.history.some((h) => h.phase === "SPEC_AUDIT" && h.verdict === "skipped")).toBe(true);
  });

  it("clears a stale aborted flag when a resumed run completes (REV-004)", async () => {
    const client = makeClient(async () => ({
      info: { id: "msg", error: undefined },
      parts: [{ type: "text", text: '{"status":"pass","summary":"ok","actionItems":[]}' }],
    }));
    const cfg = makeCfg();
    const state = freshState({
      planHash: "resume-aborted",
      planPath: cfg.planPath,
      specPath: cfg.specPath,
      adrPath: cfg.adrPath,
      thinker: cfg.thinker,
      executor: cfg.executor,
      mode: cfg.mode,
    });
    // The prior run was aborted; this resume finishes the plan.
    state.aborted = true;

    const engine = new CycleEngine({ cfg, client, plan: makePlan(), state });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    // ASSERTED ABORTED ONLY FOR A GENUINE ABORT (AC-49.3).
    expect(engine.getState().aborted).not.toBe(true);
  });

  it("records a write outside the project during the phase that made it", async () => {
    // The sandbox cannot prevent an agent from writing under $HOME; it can name
    // the file and the phase. This is the tripwire that turns the incident into
    // a line in PROGRESS.md.
    const home = mkdtempSync(join(tmpdir(), "huginn-homeguard-home-"));
    const previous = process.env.HUGINN_HOME;
    process.env.HUGINN_HOME = home;
    try {
      let wrote = false;
      const client = makeClient(async () => {
        if (!wrote) {
          wrote = true;
          writeFileSync(join(home, ".claude.json"), '{"mcpServers":{"muninn":{}}}\n');
        }
        return {
          info: { id: "msg", error: undefined },
          parts: [{ type: "text", text: '{"status":"pass","summary":"ok","actionItems":[]}' }],
        };
      });

      const engine = new CycleEngine({ cfg: makeCfg(), client, plan: makePlan() });
      const outcome = await engine.run();
      expect(outcome.reason).toBe("completed");

      const changes = engine.getState().worldChanges ?? [];
      const claude = changes.find((change) => change.path === join(home, ".claude.json"));
      expect(claude).toBeDefined();
      expect(claude?.detail).toContain("created");
      expect(claude?.iteration).toBe(1);
      // PROGRESS.md carries the trail, not just the event log.
      const progress = readFileSync(join(dir, ".harness", "PROGRESS.md"), "utf8");
      expect(progress).toContain("Writes outside the project");
      expect(progress).toContain(".claude.json");
    } finally {
      if (previous === undefined) delete process.env.HUGINN_HOME;
      else process.env.HUGINN_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("advances currentIteration after a normally completed iteration", async () => {
    // prompt feeds EXECUTE (gate none) and the judge passes (TEST_MODULE /
    // SECURE_CHECK / REVIEW); command feeds VALIDATE_STEP, which needs the
    // parseable "Overall gate" marker to pass instead of failing closed.
    const client = makeClient(async () => ({
      info: { id: "msg", error: undefined },
      parts: [{ type: "text", text: '{"status":"pass","summary":"ok","actionItems":[]}' }],
    }));

    const engine = new CycleEngine({ cfg: makeCfg(), client, plan: makePlan() });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    expect(engine.getState().currentIteration).toBe(2);
  });

  it("runs a profile that does not start with SPEC_AUDIT instead of silently doing nothing (REV-001)", async () => {
    // The resume cursor used to be keyed off `currentPhase`, which starts at
    // SPEC_AUDIT every iteration — so a profile beginning elsewhere matched no
    // step and ran zero phases while reporting success. `sandbox: false` is the
    // path where that happened.
    const client = makeClient(async () => ({
      info: { id: "msg", error: undefined },
      parts: [{ type: "text", text: '{"status":"pass","summary":"ok","actionItems":[]}' }],
    }));

    const engine = new CycleEngine({ cfg: makeCfg({ profile: "odd" }), client, plan: makePlan() });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    const phases = engine.getState().history.map((h) => h.phase);
    // ODD is EXECUTE → TEST_MODULE → COMMIT_ALL: every step must have run.
    expect(phases).toContain("EXECUTE");
    expect(phases).toContain("TEST_MODULE");
    expect(phases).toContain("COMMIT_ALL");
    expect(phases).not.toContain("SPEC_AUDIT");
  });

  it("completes a lite iteration and writes a receipt with measured usage", async () => {
    // The `lite` contract end to end: one agent turn (EXECUTE), one deterministic
    // VERIFY, one commit — and a receipt that states what the increment cost.
    // The injected pi port reports cumulative stats, so this exercises the real
    // usage path, not a stub receipt field.
    let turns = 0;
    const port = createPiSdkPort({
      async createSession() {
        return {
          id: "pi-lite",
          async prompt() {
            turns += 1;
            writeFileSync(join(dir, "feature.ts"), "export const answer = 42;\n");
            return "implemented";
          },
          async setModel() {},
          async interrupt() {},
          async dispose() {},
          usage() {
            return { inputTokens: 1200, outputTokens: 300, costUsd: 0.02 };
          },
        };
      },
      async listModels() {
        return [];
      },
    });

    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "lite" }),
      runtime: port,
      plan: makePlan(),
    });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    expect(turns).toBe(1);
    const phases = engine.getState().history.map((h) => h.phase);
    expect(phases).toEqual(["EXECUTE", "VERIFY", "COMMIT_ALL"]);
    // The increment really reached a commit.
    expect(git(dir, ["rev-list", "--count", "HEAD"]).stdout.trim()).toBe("1");

    const receipt = JSON.parse(
      readFileSync(join(dir, ".huginn", "receipts", "iter-1.json"), "utf8"),
    ) as { profile: string; usage: unknown };
    expect(receipt.profile).toBe("lite");
    expect(receipt.usage).toEqual({ inputTokens: 1200, outputTokens: 300, costUsd: 0.02 });
  });

  it("records the native runtime's tool ledger in the receipt (ADR-77)", async () => {
    // The v3 block: a runtime that owns its loop reports every call, including the
    // ones huginn refused. A guest runtime cannot fill this, which is why the block
    // is absent rather than empty when there is no ledger.
    const port = createPiSdkPort({
      async createSession() {
        return {
          id: "native-lite",
          async prompt() {
            writeFileSync(join(dir, "feature.ts"), "export const answer = 42;\n");
            return "implemented";
          },
          async setModel() {},
          async interrupt() {},
          async dispose() {},
          usage() {
            return { inputTokens: 800, outputTokens: 100, costUsd: 0.01 };
          },
        };
      },
      async listModels() {
        return [];
      },
    });
    // The port's session is the seam the engine reads; attach the ledger methods a
    // native driver provides.
    const wrapped: RuntimePort = {
      ...port,
      async createSession(options) {
        const session = await port.createSession(options);
        // One ledger per session, as a real driver reports: the engine accumulates
        // them across the phases, so COMMIT_ALL must not inherit EXECUTE's calls.
        const isExecute = String(options?.title ?? "").toUpperCase().includes("EXECUTE");
        return Object.assign(session, {
          toolLedger: () => isExecute ? [
            { name: "read_file", detail: "src/a.ts", outcome: "ok" as const, durationMs: 2 },
            { name: "write_file", detail: "src/b.ts", outcome: "ok" as const, durationMs: 3 },
            {
              name: "run_command",
              detail: "git push",
              outcome: "denied" as const,
              rule: "command-denied",
            },
          ] : [],
          toolPolicy: () => ["workspace-containment", "command-denylist"],
        });
      },
    };

    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "lite" }),
      runtime: wrapped,
      plan: makePlan(),
    });
    const outcome = await engine.run();
    expect(outcome.reason).toBe("completed");

    const receipt = JSON.parse(
      readFileSync(join(dir, ".huginn", "receipts", "iter-1.json"), "utf8"),
    ) as {
      version: number;
      tools?: { counts: { ok: number; error: number; denied: number }; rules: string[]; calls: unknown[] };
    };
    expect(receipt.version).toBe(3);
    expect(receipt.tools?.calls).toHaveLength(3);
    expect(receipt.tools?.counts).toEqual({ ok: 2, error: 0, denied: 1 });
    expect(receipt.tools?.rules).toEqual(["workspace-containment", "command-denylist"]);
  });

  it("runs strict-tdd's tests before AND after EXECUTE (REV-002)", async () => {
    const client = makeClient(async () => ({
      info: { id: "msg", error: undefined },
      parts: [{ type: "text", text: '{"status":"pass","summary":"ok","actionItems":[]}' }],
    }));

    const engine = new CycleEngine({
      cfg: makeCfg({ profile: "strict-tdd" }),
      client,
      plan: makePlan(),
    });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    const history = engine.getState().history;
    const testRuns = history.filter((h) => h.phase === "TEST_MODULE");
    // Tests first, then the gate re-runs them: the failing-first run must not
    // have been "fixed" before EXECUTE, so both occurrences are recorded.
    expect(testRuns.length).toBeGreaterThanOrEqual(2);
    expect(history.map((h) => h.phase)).toContain("EXECUTE");
  });

  it("fails closed instead of passing when EXECUTE returns an empty report", async () => {
    // `session.prompt` can resolve on a step boundary (reasoning-only turn)
    // with no text parts; that must never record a pass.
    const client = makeClient(async () => ({
      info: { id: "msg", error: undefined },
      parts: [],
    }));

    const engine = new CycleEngine({ cfg: makeCfg({ maxRetries: 0 }), client, plan: makePlan() });
    const off = events.on("decision", () => engine.resolveDecision("abort"));
    try {
      const outcome = await engine.run();
      expect(outcome.reason).toBe("aborted");
    } finally {
      off();
    }

    const exe = engine.getState().history.find((h) => h.phase === "EXECUTE");
    // The phase THREW — no gate ran — so it records an error, not a verdict. It used
    // to say `blocked`, which invented a judgment out of a runtime failure and, with
    // retries, produced four identical "blocked" entries from one failing call.
    expect(exe?.verdict).toBeUndefined();
    expect(exe?.summary).toMatch(/errored/);
    expect(exe?.summary).not.toBe("");
  });

  it("runs a full cycle through an IAgentRuntime (ctx.session) with ONE VALIDATE_STEP prompt", async () => {
    const { runtime, prompts } = makeMockRuntime();

    const engine = new CycleEngine({ cfg: makeCfg(), runtime, plan: makePlan() });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    expect(engine.getState().history.some((h) => h.phase === "VALIDATE_STEP" && h.verdict === "pass")).toBe(true);

    // One increment audit carries both mandatory contracts; qa and security are
    // their own phases (TEST_MODULE / SECURE_CHECK), not sub-prompts.
    const audits = prompts.filter((p) => isValidateStepPrompt(p));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain("### Overall fidelity:");
    expect(audits[0]).toContain("### Audit status:");
    expect(prompts.some((p) => p.includes("AUDIT-ONLY MODE — do NOT write"))).toBe(false);
    expect(prompts.some((p) => p.includes("scope restriction"))).toBe(false);
  });

  it("blocks a read-only phase that modifies the working tree (REV-001)", async () => {
    // Simulate a misbehaving auditor: the VALIDATE_STEP synthesis prompt writes
    // a repository file. Read-only enforcement must catch it and fail closed.
    const { runtime } = makeMockRuntime((text) => {
      if (isValidateStepPrompt(text)) {
        writeFileSync(join(dir, "sneaky.ts"), "export const x: number = 1;\n");
      }
    });

    const engine = new CycleEngine({ cfg: makeCfg({ maxRetries: 0 }), runtime, plan: makePlan() });
    const off = events.on("decision", () => engine.resolveDecision("abort"));
    try {
      await engine.run();
    } finally {
      off();
    }

    const validate = engine.getState().history.find((h) => h.phase === "VALIDATE_STEP");
    expect(validate?.verdict).toBe("blocked");
    expect(validate?.summary).toContain("read-only phase modified the working tree");
  });

  it("does not spend fix rounds on a read-only violation (REV-001)", async () => {
    // A fix round replays the executor against the same auditor that wrote; the
    // violation is produced by the auditor, so it cannot be fixed. The iteration
    // must fail once instead of burning the retry budget.
    const { runtime } = makeMockRuntime((text) => {
      if (isValidateStepPrompt(text)) {
        writeFileSync(join(dir, "sneaky.ts"), "export const x: number = 1;\n");
      }
    });
    const engine = new CycleEngine({ cfg: makeCfg({ maxRetries: 2 }), runtime, plan: makePlan() });
    const off = events.on("decision", () => engine.resolveDecision("abort"));
    try {
      await engine.run();
    } finally {
      off();
    }

    const history = engine.getState().history;
    const validate = history.find((h) => h.phase === "VALIDATE_STEP");
    expect(validate?.verdict).toBe("blocked");
    expect(history.some((h) => String(h.phase).startsWith("FIX_"))).toBe(false);
  });

  it("blocks when the tree signature disappears mid-phase (fail closed)", async () => {
    // The "after" hash is unreadable: `treeHash` returns `undefined` and the
    // guard must treat that as a violation ("cannot prove nothing changed"),
    // never as "unchanged".
    const { runtime } = makeMockRuntime((text) => {
      if (isValidateStepPrompt(text)) {
        rmSync(join(dir, ".git"), { recursive: true, force: true });
      }
    });

    const engine = new CycleEngine({ cfg: makeCfg({ maxRetries: 0 }), runtime, plan: makePlan() });
    const off = events.on("decision", () => engine.resolveDecision("abort"));
    try {
      await engine.run();
    } finally {
      off();
    }

    const validate = engine.getState().history.find((h) => h.phase === "VALIDATE_STEP");
    expect(validate?.verdict).toBe("blocked");
  });

  it("does not block a read-only phase that only reads and writes ignored artifacts (REV-104)", async () => {
    // A real audit runs the test suite, which writes coverage output, caches and
    // its own report — none of that is a repository mutation and must never
    // fail the guard. The phase also reads the repository normally.
    writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Iteration 1 — Scaffold\n\nwork\n");
    const { runtime } = makeMockRuntime((text) => {
      if (!isValidateStepPrompt(text)) return;
      expect(readFileSync(join(dir, "plan.md"), "utf8")).toContain("Iteration 1");
      writeFileSync(join(dir, ".harness", "reports-qa.md"), "report\n");
      mkdirSync(join(dir, "coverage"), { recursive: true });
      writeFileSync(join(dir, "coverage", "lcov.info"), "TN:\n");
      mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
      writeFileSync(join(dir, "node_modules", "dep", "index.js"), "1;\n");
    });

    const engine = new CycleEngine({ cfg: makeCfg(), runtime, plan: makePlan() });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    const validate = engine.getState().history.find((h) => h.phase === "VALIDATE_STEP");
    expect(validate?.verdict).toBe("pass");
    expect(validate?.summary).not.toContain("read-only");
  });

  it("does not block a read-only phase for build/test artifact writes (REV-103/REV-104)", async () => {
    // `tsc --incremental`, `pytest`, `eslint --cache`, a JUnit reporter and a Rust
    // build all write into the repository during an audit. None of that is a
    // repository mutation, so the read-only guard must tolerate it.
    writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Iteration 1 — Scaffold\n\nwork\n");
    writeFileSync(join(dir, "tsconfig.tsbuildinfo"), "{}\n"); // pre-existing: rewrite it
    writeFileSync(join(dir, ".eslintcache"), "[]\n");
    const { runtime } = makeMockRuntime((text) => {
      if (!isValidateStepPrompt(text)) return;
      writeFileSync(join(dir, "tsconfig.tsbuildinfo"), '{"version":1}\n');
      writeFileSync(join(dir, ".eslintcache"), '[{"filePath":"x"}]\n');
      writeFileSync(join(dir, "junit.xml"), "<testsuite/>\n");
      mkdirSync(join(dir, ".pytest_cache"), { recursive: true });
      writeFileSync(join(dir, ".pytest_cache", "CACHEDIR.TAG"), "x\n");
      mkdirSync(join(dir, "__pycache__"), { recursive: true });
      writeFileSync(join(dir, "__pycache__", "module.cpython-311.pyc"), "x\n");
      mkdirSync(join(dir, "target", "debug"), { recursive: true });
      writeFileSync(join(dir, "target", "debug", "app"), "x\n");
    });

    const engine = new CycleEngine({ cfg: makeCfg(), runtime, plan: makePlan() });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    const validate = engine.getState().history.find((h) => h.phase === "VALIDATE_STEP");
    expect(validate?.verdict).toBe("pass");
    expect(validate?.summary).not.toContain("read-only");
  });

  it("does not block a read-only phase for a real repository write it still has to catch (REV-001)", async () => {
    // The artifacts above must not have widened the filter into uselessness.
    const { runtime } = makeMockRuntime((text) => {
      if (!isValidateStepPrompt(text)) return;
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "hidden.ts"), "export const x: number = 1;\n");
    });

    const engine = new CycleEngine({ cfg: makeCfg({ maxRetries: 0 }), runtime, plan: makePlan() });
    const off = events.on("decision", () => engine.resolveDecision("abort"));
    try {
      await engine.run();
    } finally {
      off();
    }

    const validate = engine.getState().history.find((h) => h.phase === "VALIDATE_STEP");
    expect(validate?.verdict).toBe("blocked");
    expect(validate?.summary).toContain("read-only phase modified the working tree");
  });

  it("warns (instead of failing silently) when an iteration receipt cannot be written", async () => {
    // A regular file where the receipt directory belongs: `mkdirSync` fails, so
    // `writeIterationReceipt` returns undefined. The iteration has no frozen
    // evidence then, and that must be visible in the log stream.
    writeFileSync(join(dir, ".huginn"), "not a directory\n");

    const logs: string[] = [];
    const off = events.on("log", (e) => logs.push(e.message));
    let outcome: { reason: string } = { reason: "not-run" };
    try {
      const client = makeClient(async () => ({
        info: { id: "msg", error: undefined },
        parts: [{ type: "text", text: '{"status":"pass","summary":"ok","actionItems":[]}' }],
      }));
      // `rdd` is a receipt-carrying profile; the default one writes no receipt.
      const engine = new CycleEngine({ cfg: makeCfg({ profile: "rdd" }), client, plan: makePlan() });
      outcome = await engine.run();
    } finally {
      off();
    }

    expect(outcome.reason).toBe("completed");
    expect(logs.some((m) => m.includes("[huginn] receipt could not be written (iteration 1)"))).toBe(
      true,
    );
    expect(existsSync(join(dir, ".huginn", "receipts"))).toBe(false);
  });

  it("sanitizes the history summary and the persisted report text (SEC-004)", async () => {
    // A phase report that echoes an agent's terminal output: neither the summary
    // persisted in `.harness/state.json` nor the report file may carry escapes.
    const hostile = "EXECUTE output \u001b[2J\u001b]0;pwned\u0007 body";
    const session: IAgentSession = {
      id: "ses_hostile",
      async prompt(text: string) {
        if (isValidateStepPrompt(text)) {
          return { messageId: "gate", text: VALIDATE_STEP_PASS_REPORT };
        }
        if (text.includes("Execute the following iteration")) {
          return { messageId: "exe", text: hostile };
        }
        return { messageId: "other", text: '{"status":"pass","summary":"ok","actionItems":[]}' };
      },
      async abort() {},
    };
    const runtime: IAgentRuntime = {
      id: "opencode",
      name: "hostile runtime",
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
        return session;
      },
    };

    const engine = new CycleEngine({ cfg: makeCfg(), runtime, plan: makePlan() });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    const exe = engine.getState().history.find((h) => h.phase === "EXECUTE");
    expect(exe).toBeDefined();
    expect(exe?.summary).not.toContain("\u001b");
    expect(exe?.summary).not.toContain("\u0007");
    expect(exe?.summary).toContain("body");
    const report = readFileSync(exe!.reportPath!, "utf8");
    expect(report).not.toContain("\u001b");
    expect(report).not.toContain("\u0007");
    expect(report).toContain("body");
  });

  it("sanitizes the plan-derived iteration title before it reaches the log/UI (SEC-004)", async () => {
    const hostile = "Scaffold \u001b[2J\u001b]0;pwned\u0007 iteration";
    const client = makeClient(async () => ({
      info: { id: "msg", error: undefined },
      parts: [{ type: "text", text: '{"status":"pass","summary":"ok","actionItems":[]}' }],
    }));
    const seen: string[] = [];
    const offStart = events.on("iterationStart", (e) => seen.push(e.title));
    const offLog = events.on("log", (e) => seen.push(e.message));
    try {
      const engine = new CycleEngine({
        cfg: makeCfg(),
        client,
        plan: {
          content: "# Plan\n",
          iterations: [{ index: 1, title: hostile, prompt: "work", startLine: 3 }],
        },
      });
      await engine.run();
    } finally {
      offStart();
      offLog();
    }

    const titled = seen.filter((s) => s.includes("Scaffold"));
    expect(titled.length).toBeGreaterThan(0);
    for (const entry of titled) {
      expect(entry).not.toContain("\u001b");
      expect(entry).not.toContain("\u0007");
    }
  });
});

describe("read-only guard semantics (REV-103)", () => {
  it("fails closed when either signature is unavailable", () => {
    expect(readOnlyTreeViolation(undefined, undefined)).toBe(true);
    expect(readOnlyTreeViolation(undefined, "abc")).toBe(true);
    expect(readOnlyTreeViolation("abc", undefined)).toBe(true);
    // The regression this guards: `undefined !== before` is false when BOTH are
    // undefined, which used to read as "the tree did not change".
    expect(readOnlyTreeViolation(undefined, "abc")).not.toBe(false);
  });

  it("passes only when both signatures are present and equal", () => {
    expect(readOnlyTreeViolation("abc", "abc")).toBe(false);
    expect(readOnlyTreeViolation("abc", "abd")).toBe(true);
  });

  it("treats a non-repo directory (no signature at all) as a violation", () => {
    const outside = mkdtempSync(join(tmpdir(), "huginn-not-a-repo-"));
    try {
      expect(treeHash(outside)).toBeUndefined();
      expect(readOnlyTreeViolation(treeHash(outside), treeHash(outside))).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("structural gate verdicts (REV-101)", () => {
  it("prefers huginn's structural verdict over re-parsing the report text", () => {
    // `validateStep` returns `authoritativeVerdict`; the engine gates on it and
    // never has to read the report's prose again.
    expect(resolveStructuralVerdict({ authoritativeVerdict: "pass" })).toBe("pass");
    expect(resolveStructuralVerdict({ authoritativeVerdict: "warning" })).toBe("warning");
    expect(resolveStructuralVerdict({ authoritativeVerdict: "blocked" })).toBe("blocked");
    // No structural verdict → the caller falls back to parsing (spec-audit).
    expect(resolveStructuralVerdict({})).toBeUndefined();
  });

  it("lets a read-only violation outrank the phase's own verdict", () => {
    expect(
      resolveStructuralVerdict({ forcedVerdict: "blocked", authoritativeVerdict: "pass" }),
    ).toBe("blocked");
  });
});

describe("CycleEngine sandbox integration (AC-17.6)", () => {
  /** An empty commit keeps the repo greenfield but gives `createSandbox` a HEAD. */
  function commitEmpty(repo: string): void {
    git(repo, ["config", "user.email", "t@t"]);
    git(repo, ["config", "user.name", "t"]);
    expect(git(repo, ["commit", "--allow-empty", "-m", "init", "--no-gpg-sign"]).code).toBe(0);
  }

  interface SpiedWorktrees {
    manager: WorktreeManager;
    created: Sandbox[];
    attached: Sandbox[];
    promoted: Sandbox[];
    checkpointed: Sandbox[];
    discarded: Sandbox[];
    cleaned: { count: number; keep: Array<number | undefined> };
  }

  /** Real WorktreeManager with its public methods spied for assertions. */
  function spyWorktrees(root: string): SpiedWorktrees {
    const real = new WorktreeManager(root);
    const created: Sandbox[] = [];
    const attached: Sandbox[] = [];
    const promoted: Sandbox[] = [];
    const checkpointed: Sandbox[] = [];
    const discarded: Sandbox[] = [];
    const cleaned = { count: 0, keep: [] as Array<number | undefined> };
    const manager = {
      createSandbox: (r: string, iteration: number): Sandbox => {
        const s = real.createSandbox(r, iteration);
        created.push(s);
        return s;
      },
      attachSandbox: (r: string, iteration: number): Sandbox | null => {
        const s = real.attachSandbox(r, iteration);
        if (s) attached.push(s);
        return s;
      },
      listSandboxes: () => real.listSandboxes(),
      promoteSandbox: (s: Sandbox) => {
        promoted.push(s);
        return real.promoteSandbox(s);
      },
      commitPendingChanges: (s: Sandbox, message: string) => {
        checkpointed.push(s);
        return real.commitPendingChanges(s, message);
      },
      discardSandbox: (s: Sandbox) => {
        discarded.push(s);
        real.discardSandbox(s);
      },
      cleanupAll: (keep?: number) => {
        cleaned.count++;
        cleaned.keep.push(keep);
        return real.cleanupAll(keep);
      },
    } as unknown as WorktreeManager;
    return { manager, created, attached, promoted, checkpointed, discarded, cleaned };
  }

  it("creates a sandbox, runs phases against its path and promotes on success", async () => {
    commitEmpty(dir);
    const spy = spyWorktrees(dir);

    const validatePrompts: string[] = [];
    const client = makeClient(async () => ({
      info: { id: "msg", error: undefined },
      parts: [{ type: "text", text: '{"status":"pass","summary":"ok","actionItems":[]}' }],
    }));
    const routedPrompt = client.session.prompt as unknown as (params: {
      body?: { parts?: Array<{ text?: string }> };
    }) => Promise<unknown>;
    (client.session.prompt as unknown) = async (params: {
      body?: { parts?: Array<{ text?: string }> };
    }) => {
      const text = params.body?.parts?.[0]?.text ?? "";
      if (isValidateStepPrompt(text)) validatePrompts.push(text);
      return routedPrompt(params);
    };

    const engine = new CycleEngine({
      cfg: makeCfg({ sandbox: true }),
      client,
      plan: makePlan(),
      worktrees: spy.manager,
    });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    // Pre-run cleanup reclaimed stale sandboxes.
    expect(spy.cleaned.count).toBeGreaterThanOrEqual(1);
    // Exactly one sandbox was created for iteration 1, at the derived path.
    expect(spy.created).toHaveLength(1);
    const sandbox = spy.created[0];
    expect(sandbox.path).toBe(sandboxPath(dir, 1));

    // The phase context operated on the sandbox: the validate-step synthesis
    // prompt received the sandbox-rooted spec path rather than the primary
    // project's.
    expect(validatePrompts).toHaveLength(1);
    expect(validatePrompts[0]).toContain(join(sandbox.path, "spec.md"));
    expect(validatePrompts[0]).not.toContain(join(dir, "spec.md"));

    // Success promoted the sandbox and never discarded it.
    expect(spy.promoted).toEqual([sandbox]);
    // The deterministic checkpoint ran before promotion (even when clean).
    expect(spy.checkpointed).toEqual([sandbox]);
    expect(spy.discarded).toHaveLength(0);
    // Promotion removed the worktree from disk.
    expect(existsSync(sandbox.path)).toBe(false);
  });

  it("keeps the interrupted sandbox and its resume cursor when the iteration aborts", async () => {
    commitEmpty(dir);
    const spy = spyWorktrees(dir);

    let markPromptStarted!: () => void;
    const promptStarted = new Promise<void>((res) => (markPromptStarted = res));
    let rejectPrompt!: (e: Error) => void;
    const controlled = new Promise<unknown>((_, rej) => (rejectPrompt = rej));

    // SPEC_AUDIT is skipped on the greenfield sandbox, so the first prompt is
    // the iteration's EXECUTE; hold it pending to abort mid-iteration.
    const client = makeClient(async () => {
      markPromptStarted();
      return controlled;
    });
    (client.session.abort as unknown as () => Promise<void>) = async () => {};

    const engine = new CycleEngine({
      cfg: makeCfg({ sandbox: true }),
      client,
      plan: makePlan(),
      worktrees: spy.manager,
    });
    const runPromise = engine.run();

    await promptStarted;
    engine.requestAbort();
    rejectPrompt(new Error("aborted by test"));

    const outcome = await runPromise;

    expect(outcome.reason).toBe("aborted");
    expect(spy.created).toHaveLength(1);
    const sandbox = spy.created[0]!;
    // ADR-56: the interrupted iteration is never promoted, and its sandbox is
    // kept (committed) so the next run can restart the step — discarding it would
    // throw away the work the user already paid for.
    expect(spy.promoted).toHaveLength(0);
    expect(spy.discarded).toHaveLength(0);
    expect(existsSync(sandbox.path)).toBe(true);
    expect(spy.checkpointed).toContainEqual(sandbox);

    // The cursor names the step that was in flight, not the last one that finished.
    const cursor = engine.getState().resume;
    expect(cursor).toMatchObject({
      iteration: 1,
      phase: "EXECUTE",
      sandboxBranch: "huginn/task-iter-1",
      sandboxPath: sandbox.path,
    });
    expect(engine.getState().currentIteration).toBe(1);
  });

  it("reattaches the kept sandbox and restarts the interrupted step (ADR-56)", async () => {
    commitEmpty(dir);
    const spy = spyWorktrees(dir);

    // A previous run aborted at VALIDATE_STEP: its worktree and branch survived,
    // with EXECUTE's work already committed in it.
    const kept = new WorktreeManager(dir).createSandbox(dir, 1);
    writeFileSync(join(kept.path, "src.ts"), "export const x = 1;\n");
    git(kept.path, ["add", "-A"]);
    expect(git(kept.path, ["commit", "-m", "work", "--no-gpg-sign"]).code).toBe(0);

    const client = makeClient(async () => ({
      info: { id: "msg", error: undefined },
      parts: [{ type: "text", text: '{"status":"pass","summary":"ok","actionItems":[]}' }],
    }));

    const cfg = makeCfg({ sandbox: true });
    const state = freshState({
      planHash: "resume-test",
      planPath: cfg.planPath,
      specPath: cfg.specPath,
      adrPath: cfg.adrPath,
      thinker: cfg.thinker,
      executor: cfg.executor,
      mode: cfg.mode,
    });
    state.currentIteration = 1;
    state.currentPhase = "EXECUTE";
    state.resume = {
      iteration: 1,
      phase: "VALIDATE_STEP",
      at: new Date().toISOString(),
      sandboxBranch: kept.branch,
      sandboxPath: kept.path,
    };

    const engine = new CycleEngine({ cfg, client, plan: makePlan(), worktrees: spy.manager, state });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    // The kept sandbox was reattached, never recreated.
    expect(spy.attached).toHaveLength(1);
    expect(spy.created).toHaveLength(0);
    // The pre-run sweep left the resumable sandbox alone.
    expect(spy.cleaned.keep).toContain(1);
    // The interrupted step restarted: EXECUTE (already done) did not run again,
    // and VALIDATE_STEP did.
    expect(engine.getState().history.some((h) => h.phase === "EXECUTE")).toBe(false);
    expect(engine.getState().history.some((h) => h.phase === "VALIDATE_STEP")).toBe(true);
    // The increment promoted, so there is no resume point left.
    expect(spy.promoted).toHaveLength(1);
    expect(engine.getState().resume).toBeUndefined();
    expect(engine.getState().currentIteration).toBe(2);
  });

  it("drops a resume cursor that no longer matches the iteration to run", async () => {
    commitEmpty(dir);
    const spy = spyWorktrees(dir);
    const client = makeClient(async () => ({
      info: { id: "msg", error: undefined },
      parts: [{ type: "text", text: '{"status":"pass","summary":"ok","actionItems":[]}' }],
    }));

    const cfg = makeCfg({ sandbox: true });
    const state = freshState({
      planHash: "stale-cursor",
      planPath: cfg.planPath,
      specPath: cfg.specPath,
      adrPath: cfg.adrPath,
      thinker: cfg.thinker,
      executor: cfg.executor,
      mode: cfg.mode,
    });
    // The state advanced past iteration 1 but the cursor still names it.
    state.currentIteration = 2;
    state.resume = {
      iteration: 1,
      phase: "EXECUTE",
      at: new Date().toISOString(),
      sandboxBranch: "huginn/task-iter-1",
    };

    const engine = new CycleEngine({ cfg, client, plan: makePlan(), worktrees: spy.manager, state });
    await engine.run();

    expect(engine.getState().resume).toBeUndefined();
    expect(spy.created).toHaveLength(0);
    expect(spy.attached).toHaveLength(0);
  });

  it("scopes the agent session, prompts and commands to the sandbox directory (REQ-17)", async () => {
    commitEmpty(dir);
    const spy = spyWorktrees(dir);
    const { client, calls } = makeCapturingClient();

    const engine = new CycleEngine({
      cfg: makeCfg({ sandbox: true }),
      client,
      plan: makePlan(),
      worktrees: spy.manager,
    });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    const sandbox = spy.created[0];
    expect(sandbox).toBeDefined();

    // Every phase opens its own clean session, and every one is bound to the
    // sandbox directory (never the primary tree).
    expect(calls.create.length).toBeGreaterThan(1);
    for (const call of calls.create) {
      expect((call.query as { directory?: string }).directory).toBe(sandbox.path);
    }

    // Phase prompts (EXECUTE etc.) carry the sandbox directory; judge prompts
    // (issued outside PhaseContext) may omit it but must never name another dir.
    const promptDirs = calls.prompt.map(
      (c) => (c.query as { directory?: string } | undefined)?.directory,
    );
    expect(promptDirs[0]).toBe(sandbox.path);
    expect(promptDirs.every((d) => d === undefined || d === sandbox.path)).toBe(true);

    // No slash commands are issued anymore (REQ-7): every step — including the
    // validate gate — is an injected prompt, so `session.command` is never used.
    expect(calls.command).toHaveLength(0);
  });

  it("finishes as an error (not completed) when promotion conflicts and preserves the branch", async () => {
    commitEmpty(dir);
    let promotedCount = 0;
    const real = new WorktreeManager(dir);
    const manager = {
      createSandbox: (root: string, iteration: number): Sandbox => real.createSandbox(root, iteration),
      promoteSandbox: (): PromoteResult => {
        promotedCount++;
        return { promoted: false, method: "cherry-pick", commits: ["deadbeef"] };
      },
      commitPendingChanges: () => ({ pending: false }),
      discardSandbox: () => {},
      cleanupAll: () => 0,
    } as unknown as WorktreeManager;

    const client = makeClient(async () => ({
      info: { id: "msg", error: undefined },
      parts: [{ type: "text", text: '{"status":"pass","summary":"ok","actionItems":[]}' }],
    }));

    const engine = new CycleEngine({
      cfg: makeCfg({ sandbox: true }),
      client,
      plan: makePlan(),
      worktrees: manager,
    });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("error");
    expect(outcome.error).toMatch(/conflict/i);
    expect(promotedCount).toBe(1);
    // The run is an error, so the iteration is not marked complete.
    expect(engine.getState().currentIteration).toBe(1);
    // ADR-48 / AC-49.3: a promotion failure is recorded as itself — the preserved
    // branch is named and the run is NOT reported as an abort.
    expect(engine.getState().aborted).not.toBe(true);
    expect(engine.getState().promotion).toEqual({
      status: "conflict",
      branch: "huginn/task-iter-1",
    });
  });

  it("records a *failed* promotion and never discards the sandbox (AC-49.2/AC-49.3, NFR-15)", async () => {
    commitEmpty(dir);
    let discarded = 0;
    const real = new WorktreeManager(dir);
    const manager = {
      createSandbox: (root: string, iteration: number): Sandbox => real.createSandbox(root, iteration),
      // huginn could not park a colliding file: it must report a failure, keep
      // the branch, and never discard the iteration's commits.
      promoteSandbox: (): PromoteResult => ({
        promoted: false,
        method: "cherry-pick",
        commits: ["deadbeef"],
        failure: "failed",
        detail: "could not park untracked file(s)",
      }),
      commitPendingChanges: () => ({ pending: false }),
      discardSandbox: () => {
        discarded++;
      },
      cleanupAll: () => 0,
    } as unknown as WorktreeManager;

    const client = makeClient(async () => ({
      info: { id: "msg", error: undefined },
      parts: [{ type: "text", text: '{"status":"pass","summary":"ok","actionItems":[]}' }],
    }));

    const engine = new CycleEngine({
      cfg: makeCfg({ sandbox: true }),
      client,
      plan: makePlan(),
      worktrees: manager,
    });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("error");
    expect(engine.getState().aborted).not.toBe(true);
    expect(engine.getState().promotion).toEqual({
      status: "failed",
      branch: "huginn/task-iter-1",
      detail: "could not park untracked file(s)",
    });
    // The preserved branch is never deleted by the engine's cleanup.
    expect(discarded).toBe(0);
  });

  it("runs in-place (no sandbox) when the repo has no HEAD and sandbox is requested", async () => {
    // No commit: `headCommit` is null, so `createSandbox` would throw. The run
    // must fall back to in-place execution for this run.
    const spy = spyWorktrees(dir);
    const { client, calls } = makeCapturingClient();

    const engine = new CycleEngine({
      cfg: makeCfg({ sandbox: true }),
      client,
      plan: makePlan(),
      worktrees: spy.manager,
    });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    expect(spy.created).toHaveLength(0);
    expect(spy.promoted).toHaveLength(0);
    expect(spy.discarded).toHaveLength(0);
    // Pre-run cleanup is skipped for an in-place run.
    expect(spy.cleaned.count).toBe(0);
    // Every phase session is scoped to the primary project root, not a sandbox.
    expect(calls.create.length).toBeGreaterThan(1);
    for (const call of calls.create) {
      expect((call.query as { directory?: string }).directory).toBe(dir);
    }
  });

  it("persists indexed symbols to the PRIMARY database across sandbox promotion (memory durability)", async () => {
    commitEmpty(dir);
    const spy = spyWorktrees(dir);
    const sandboxDir = sandboxPath(dir, 1);

    // The build agent's EXECUTE turn writes a source file inside the sandbox
    // and commits it there, exactly as a real build would before promotion.
    const client = {
      session: {
        create: async () => ({ id: "ses_test" }),
        get: async () => ({}),
        abort: async () => {},
        command: async () => ({
          info: { id: "msg", error: undefined },
          parts: [{ type: "text", text: "### Overall gate: 🟢" }],
        }),
        prompt: async (params: {
          body?: { agent?: string; parts?: Array<{ text?: string }> };
          query?: { directory?: string };
        }) => {
          if (params?.body?.agent === "build" && params?.query?.directory === sandboxDir) {
            writeFileSync(
              join(sandboxDir, "feature.ts"),
              "export class DurableFeatureService {\n  public run(): void {}\n}\n",
            );
            git(sandboxDir, ["config", "user.email", "t@t"]);
            git(sandboxDir, ["config", "user.name", "t"]);
            git(sandboxDir, ["add", "-A"]);
            git(sandboxDir, ["commit", "-m", "feature", "--no-gpg-sign"]);
          }
          const text = params?.body?.parts?.[0]?.text ?? "";
          return {
            info: { id: "msg", error: undefined },
            parts: [
              {
                type: "text",
                text: isValidateStepPrompt(text)
                  ? VALIDATE_STEP_PASS_REPORT
                  : '{"status":"pass","summary":"ok","actionItems":[]}',
              },
            ],
          };
        },
      },
    } as unknown as OpencodeClient;

    const engine = new CycleEngine({
      cfg: makeCfg({ sandbox: true }),
      client,
      plan: makePlan(),
      worktrees: spy.manager,
    });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    // The sandbox was promoted (worktree removed) — its local state is gone...
    expect(spy.promoted).toHaveLength(1);
    expect(existsSync(sandboxDir)).toBe(false);
    // ...so the indexed symbols must have been written to the PRIMARY database,
    // not the ephemeral worktree's.
    const primaryDbPath = join(dir, ".huginn", "muninn.db");
    expect(existsSync(primaryDbPath)).toBe(true);

    const mem = new MemoryService({ projectRoot: dir, dbPath: primaryDbPath });
    try {
      const rows = mem.db
        .prepare("SELECT identifier, project_id FROM entities WHERE identifier LIKE ?")
        .all("%DurableFeatureService%") as Array<{ identifier: string; project_id: string }>;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows[0].identifier).toContain("feature.ts");
      // Attributed to the PRIMARY project record (not a throwaway worktree root).
      expect(rows[0].project_id).toBe(mem.currentProject.id);
      expect(mem.currentProject.root_path).toBe(dir);
    } finally {
      mem.close?.();
    }
  });
});

describe("escalating FIX_*: thinker diagnosis → executor application", () => {
  interface RecordedPrompt {
    text: string;
    model?: string;
    agent?: string;
  }

  const BLOCKED_JUDGE =
    '{"status":"blocked","summary":"tests fail","actionItems":["fix the failing assertion"]}';
  const PASS_JUDGE = '{"status":"pass","summary":"ok","actionItems":[]}';

  function makeFixRuntime(opts: {
    judge: (call: number) => string;
    diagnose?: () => void;
  }): { runtime: IAgentRuntime; prompts: RecordedPrompt[] } {
    let judgeCalls = 0;
    const prompts: RecordedPrompt[] = [];
    const session: IAgentSession = {
      id: "ses_fix",
      async prompt(text: string, options?: { model?: string; agent?: string }) {
        prompts.push({ text, model: options?.model, agent: options?.agent });
        if (text.includes("You are a strict validation judge")) {
          judgeCalls += 1;
          return { messageId: `judge-${judgeCalls}`, text: opts.judge(judgeCalls) };
        }
        if (text.includes("Lead Architect / Diagnostician")) {
          opts.diagnose?.();
          return {
            messageId: "diagnosis",
            text: "### Root Cause\nbad\n\n### Step-by-Step Edits for Executor\nEdit src/a.ts",
          };
        }
        if (text.includes("flagged as BLOCKING")) {
          return { messageId: "fix", text: "applied the fix" };
        }
        return { messageId: "default", text: "TESTS OK" };
      },
      async abort() {},
    };
    const runtime: IAgentRuntime = {
      id: "opencode",
      name: "fix runtime",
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
        return session;
      },
    };
    return { runtime, prompts };
  }

  function commit(repo: string): void {
    git(repo, ["config", "user.email", "t@t"]);
    git(repo, ["config", "user.name", "t"]);
    expect(git(repo, ["commit", "--allow-empty", "-m", "init", "--no-gpg-sign"]).code).toBe(0);
  }

  function runOnlyTestModule(runtime: IAgentRuntime) {
    return new CycleEngine({
      cfg: makeCfg({ maxRetries: 2, onlyPhase: "TEST_MODULE" }),
      runtime,
      plan: makePlan(),
    });
  }

  it("attempt 1 is a direct executor fix; attempt 2 diagnoses with the thinker first", async () => {
    commit(dir);
    const { runtime, prompts } = makeFixRuntime({
      judge: (call) => (call <= 2 ? BLOCKED_JUDGE : PASS_JUDGE),
    });
    const engine = runOnlyTestModule(runtime);
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    const diagnoses = prompts.filter((p) => p.text.includes("Lead Architect / Diagnostician"));
    const fixes = prompts.filter((p) => p.text.includes("flagged as BLOCKING"));

    // The tactical first attempt skips the architect; the repeat failure diagnoses.
    expect(diagnoses).toHaveLength(1);
    expect(fixes).toHaveLength(2);

    // The judge's structured action items reach the direct fix.
    expect(fixes[0]!.text).toContain("fix the failing assertion");
    expect(fixes[0]!.text).not.toContain("Remediation Plan");
    // The diagnosed fix follows the architect's plan.
    expect(fixes[1]!.text).toContain("Remediation Plan");
    expect(fixes[1]!.text).toContain("Edit src/a.ts");

    // FIX_* never runs the thinker with the build agent's write toolset.
    expect(diagnoses[0]!.model).toBe("opencode-go/deepseek-v4-pro");
    expect(diagnoses[0]!.agent).toBeUndefined();
    expect(fixes.every((f) => f.model === "opencode-go/deepseek-v4-flash")).toBe(true);
    expect(fixes.every((f) => f.agent === "build")).toBe(true);

    // History names both real models.
    const fixHistory = engine.getState().history.filter((h) => h.phase === "FIX_TEST");
    expect(
      fixHistory.some(
        (h) =>
          h.model === "opencode-go/deepseek-v4-pro" && h.summary.startsWith("Diagnosis:"),
      ),
    ).toBe(true);
    expect(fixHistory.some((h) => h.model === "opencode-go/deepseek-v4-flash")).toBe(true);
  });

  it("discards the remediation plan when the thinker mutates the tree (read-only guard)", async () => {
    commit(dir);
    const { runtime, prompts } = makeFixRuntime({
      judge: (call) => (call <= 2 ? BLOCKED_JUDGE : PASS_JUDGE),
      diagnose: () => writeFileSync(join(dir, "tampered.txt"), "should not exist\n"),
    });
    const engine = runOnlyTestModule(runtime);
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    const fixes = prompts.filter((p) => p.text.includes("flagged as BLOCKING"));
    // The violation discards the plan: the executor falls back to the report.
    expect(fixes[1]!.text).not.toContain("Remediation Plan");

    const diagnosis = engine
      .getState()
      .history.find(
        (h) => h.phase === "FIX_TEST" && h.summary.startsWith("Diagnosis:"),
      );
    expect(diagnosis?.summary).toContain("read-only violation");
    // The diagnosis is still persisted for auditability.
    expect(existsSync(join(dir, ".harness", "reports", "01-FIX_TEST-2-diagnosis.md"))).toBe(true);
  });
});

describe("gateDecision", () => {
  it("never pays for a judge on a green audit status", () => {
    expect(gateDecision({ gate: "audit-status", blocking: true, auditStatus: "pass" })).toEqual({
      verdict: "pass",
      judge: false,
    });
  });

  it("trusts the report's own marker instead of re-asking the model", () => {
    // The role already runs on the judge model (ADR-80): asking it to confirm its
    // own verdict is a second call that can only make the verdict worse, and a
    // warning paid a full turn for it — the turn where a run was seen hanging with
    // its report already written. Structured remediation comes from the thinker
    // diagnosing a BLOCKED gate, not from a second opinion on the marker.
    for (const marker of ["pass", "warning", "blocked"] as const) {
      expect(gateDecision({ gate: "audit-status", blocking: true, auditStatus: marker })).toEqual({
        verdict: marker,
        judge: false,
      });
    }
  });


  it("pays the second call only where it buys an independent read", () => {
    // The judge role already writes REVIEW/SECURE_CHECK, so a second call there
    // asks the author to grade itself. TEST_MODULE runs on the EXECUTOR, so the
    // same call is a different model reading the author's work — and it can
    // escalate the marker (mergeAuditVerdict takes the more severe of the two).
    expect(gateDecision({ gate: "audit-status", blocking: true, auditStatus: "warning", role: "judge" })).toEqual({
      verdict: "warning",
      judge: false,
    });
    expect(gateDecision({ gate: "audit-status", blocking: true, auditStatus: "blocked", role: "judge" })).toEqual({
      verdict: "blocked",
      judge: false,
    });
    expect(gateDecision({ gate: "audit-status", blocking: true, auditStatus: "warning", role: "executor" })).toEqual({
      verdict: "warning",
      judge: true,
    });
    // A missing marker always costs a turn: nothing was stated at all.
    expect(gateDecision({ gate: "audit-status", blocking: true, auditStatus: null, role: "judge" })).toEqual({
      verdict: "blocked",
      judge: true,
    });
  });
  it("fails closed on a missing marker", () => {
    expect(gateDecision({ gate: "audit-status", blocking: true, auditStatus: null })).toEqual({
      verdict: "blocked",
      judge: true,
    });
  });

  it("never judges a non-blocking test-first run (its action items are unconsumable)", () => {
    expect(gateDecision({ gate: "audit-status", blocking: false, auditStatus: "blocked" })).toEqual({
      verdict: "blocked",
      judge: false,
    });
  });

  it("lets huginn's structural verdict win over both the marker and the judge", () => {
    expect(
      gateDecision({ gate: "audit-status", blocking: true, structural: "blocked", auditStatus: "pass" }),
    ).toEqual({ verdict: "blocked", judge: false });
  });

  it("keeps the deterministic parsers for the gate's own phases", () => {
    expect(gateDecision({ gate: "spec-audit", blocking: true, parsed: "warning" })).toEqual({
      verdict: "warning",
      judge: false,
    });
    expect(gateDecision({ gate: "spec-audit", blocking: true, parsed: null }).verdict).toBe("blocked");
  });
});

describe("mergeAuditVerdict", () => {
  it("may only escalate the role's marker", () => {
    expect(mergeAuditVerdict("warning", "pass")).toBe("warning");
    expect(mergeAuditVerdict("pass", "blocked")).toBe("blocked");
    expect(mergeAuditVerdict(null, "warning")).toBe("warning");
  });
});

describe("judge turn elision", () => {
  it("runs no judge prompt when every audit ends on a green status line", async () => {
    const judgePrompts: string[] = [];
    const client = {
      session: {
        create: async () => ({ id: "ses_test" }),
        get: async () => ({}),
        abort: async () => {},
        prompt: async (params: Record<string, unknown>) => {
          const body = params.body as { parts?: Array<{ text?: string }> } | undefined;
          const text = body?.parts?.[0]?.text ?? "";
          let reply = "REPORT\n\n### Audit status: 🟢 PASS";
          if (isValidateStepPrompt(text)) {
            reply = VALIDATE_STEP_PASS_REPORT;
          } else {
            if (text.includes("strict validation judge")) {
              judgePrompts.push(text);
              reply = '{"status":"pass","summary":"ok","actionItems":[]}';
            }
          }
          return { info: { id: "msg", error: undefined }, parts: [{ type: "text", text: reply }] };
        },
      },
    } as unknown as OpencodeClient;

    const engine = new CycleEngine({ cfg: makeCfg(), client, plan: makePlan() });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    expect(judgePrompts).toHaveLength(0);
    for (const phase of ["TEST_MODULE", "SECURE_CHECK", "REVIEW"] as const) {
      expect(engine.getState().history.some((h) => h.phase === phase && h.verdict === "pass")).toBe(true);
    }
  });
});

describe("specAuditNeeded", () => {
  const base = {
    force: false,
    hasImplementationCode: true,
    docHash: "h1",
    last: { docHash: "h1" },
  };

  it("greenfield wins even under --only-phase", () => {
    expect(specAuditNeeded({ ...base, force: true, hasImplementationCode: false })).toEqual({
      run: false,
      reason: "greenfield",
    });
  });

  it("forces a real audit for --only-phase", () => {
    expect(specAuditNeeded({ ...base, force: true })).toEqual({ run: true, reason: "forced" });
  });

  it("runs on the first iteration", () => {
    expect(specAuditNeeded({ ...base, last: undefined })).toEqual({ run: true, reason: "first" });
  });

  it("re-runs when the documents changed", () => {
    expect(specAuditNeeded({ ...base, docHash: "h2" })).toEqual({ run: true, reason: "changed" });
  });

  it("reuses an unchanged audit", () => {
    expect(specAuditNeeded(base)).toEqual({ run: false, reason: "unchanged" });
  });
});

describe("SPEC_AUDIT cadence", () => {
  it("audits the whole spec once per cycle and reuses it on later iterations", async () => {
    // A non-doc source file makes the repo non-greenfield.
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "impl.ts"), "export const x: number = 1;\n");

    const auditPrompts: string[] = [];
    const client = {
      session: {
        create: async () => ({ id: "ses_test" }),
        get: async () => ({}),
        abort: async () => {},
        prompt: async (params: Record<string, unknown>) => {
          const body = params.body as { parts?: Array<{ text?: string }> } | undefined;
          const text = body?.parts?.[0]?.text ?? "";
          let reply = "REPORT\n\n### Audit status: 🟢 PASS";
          if (text.includes("## Task: audit the repository's fidelity to the spec")) {
            auditPrompts.push(text);
            reply = "SPEC-AUDIT\n\n### Overall fidelity: 🟢 ALIGNED";
          } else if (isValidateStepPrompt(text)) {
            reply = VALIDATE_STEP_PASS_REPORT;
          }
          return { info: { id: "msg", error: undefined }, parts: [{ type: "text", text: reply }] };
        },
      },
    } as unknown as OpencodeClient;

    const plan = {
      content: "# Plan\n\n## Iteration 1 — A\n\nwork\n\n## Iteration 2 — B\n\nmore\n",
      iterations: [
        { index: 1, title: "A", prompt: "work", startLine: 3 },
        { index: 2, title: "B", prompt: "more", startLine: 6 },
      ],
    };
    const engine = new CycleEngine({ cfg: makeCfg(), client, plan });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    expect(auditPrompts).toHaveLength(1);
    const audits = engine.getState().history.filter((h) => h.phase === "SPEC_AUDIT");
    expect(audits.map((h) => h.verdict)).toEqual(["pass", "skipped"]);
    expect(engine.getState().specAudit?.iteration).toBe(1);
  });
});

describe("COMMIT_ALL mode", () => {
  it("commits deterministically by default: no model turn for the commit", async () => {
    const { runtime, prompts } = makeMockRuntime();
    const engine = new CycleEngine({ cfg: makeCfg(), runtime, plan: makePlan() });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    // The agent commit instruction never reached the model.
    expect(prompts.some((p) => p.includes("Group") && p.includes("atomic commits"))).toBe(false);
    const commit = engine.getState().history.find((h) => h.phase === "COMMIT_ALL");
    expect(commit?.messageId).toBe("deterministic-commit");
  });

  it("keeps the agent commit available with --commit agent", async () => {
    const { runtime, prompts } = makeMockRuntime();
    const engine = new CycleEngine({ cfg: makeCfg({ commit: "agent" }), runtime, plan: makePlan() });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    expect(prompts.some((p) => p.includes("atomic commits"))).toBe(true);
  });

  it("stops retrying a phase that fails the same way twice", async () => {
    // Found live: four REVIEW attempts 30 ms apart, all "Tool result has empty
    // content". The retry budget is for a transient provider fault; an error that
    // reproduces in milliseconds only multiplies failure entries and billed calls.
    let calls = 0;
    const client = makeClient(async () => {
      calls += 1;
      throw new Error("Tool result has empty content");
    });

    const engine = new CycleEngine({
      cfg: makeCfg({ maxRetries: 4, onlyPhase: "TEST_MODULE" }),
      client,
      plan: makePlan(),
    });
    const off = events.on("decision", () => engine.resolveDecision("abort"));
    try {
      await engine.run();
    } finally {
      off();
    }

    // Two attempts, not five: the second proved the failure is deterministic.
    expect(calls).toBe(2);
  }, 20_000);
});

describe("deferred findings", () => {
  it("keeps the findings of a warning that let the run continue", async () => {
    // A warning does not block, so nothing would ever read what it complained
    // about: the findings lived in the report prose and died there. They now ride
    // on the history entry, which is what `PROGRESS.md` renders as "deferred".
    const client = {
      session: {
        create: async () => ({ id: "ses_test" }),
        get: async () => ({}),
        abort: async () => {},
        prompt: async (params: Record<string, unknown>) => {
          const body = params.body as { parts?: Array<{ text?: string }> } | undefined;
          const text = body?.parts?.[0]?.text ?? "";
          let reply = "REPORT\n\n### Audit status: 🟢 PASS";
          if (isValidateStepPrompt(text)) {
            reply = VALIDATE_STEP_PASS_REPORT;
          } else if (/code review/i.test(text)) {
            reply = [
              "REVIEW",
              "",
              "### Findings",
              "- [MINOR] the validator does not anchor its regex",
              "- [MINOR] two docs still describe the old install path",
              "",
              "### Audit status: 🟡 WARNING",
            ].join("\n");
          }
          return { info: { id: "msg", error: undefined }, parts: [{ type: "text", text: reply }] };
        },
      },
    } as unknown as OpencodeClient;

    const engine = new CycleEngine({ cfg: makeCfg(), client, plan: makePlan() });
    const outcome = await engine.run();

    expect(outcome.reason).toBe("completed");
    const entry = engine.getState().history.find((h) => h.phase === "REVIEW");
    expect(entry?.verdict).toBe("warning");
    expect(entry?.findings).toEqual([
      "[MINOR] the validator does not anchor its regex",
      "[MINOR] two docs still describe the old install path",
    ]);
  }, 20_000);
});

describe("every profile runs, not only huginn", () => {
  // The cycle was exercised on huginn; a change to the gate, to the diagnosis or to
  // the read-only rule has to hold for the six siblings too. Each one is driven end
  // to end with a client that answers PASS to everything, which is the cheapest way
  // to prove the pipeline is wired and reaches COMMIT_ALL.
  const passingClient = () =>
    ({
      session: {
        create: async () => ({ id: "ses_test" }),
        get: async () => ({}),
        abort: async () => {},
        prompt: async (params: Record<string, unknown>) => {
          const body = params.body as { parts?: Array<{ text?: string }> } | undefined;
          const text = body?.parts?.[0]?.text ?? "";
          let reply = "REPORT\n\n### Audit status: 🟢 PASS";
          if (isValidateStepPrompt(text)) reply = VALIDATE_STEP_PASS_REPORT;

          return { info: { id: "msg", error: undefined }, parts: [{ type: "text", text: reply }] };
        },
      },
    }) as unknown as OpencodeClient;

  for (const profile of PROFILE_NAMES) {
    it(`completes the ${profile} profile`, async () => {
      const engine = new CycleEngine({
        cfg: makeCfg({ profile, maxRetries: 1 }),
        client: passingClient(),
        plan: makePlan(),
      });
      const outcome = await engine.run();
      expect(outcome.reason, profile).toBe("completed");

      const history = engine.getState().history;
      // The expectation is written HERE, not read from the profile: deriving it
      // from `phasesForProfile` would pass even if a profile silently dropped a
      // phase, because the same bug would feed both sides. A change to a profile
      // now has to be a deliberate change to this table.
      const EXPECTED: Record<ProfileName, PhaseName[]> = {
        huginn: ["SPEC_AUDIT", "EXECUTE", "VERIFY", "VALIDATE_STEP", "TEST_MODULE", "SECURE_CHECK", "REVIEW", "DOC_SYNC", "COMMIT_ALL"],
        sdd: ["SPEC_AUDIT", "EXECUTE", "TEST_MODULE", "VALIDATE_STEP", "REVIEW", "DOC_SYNC", "VERIFY", "COMMIT_ALL"],
        odd: ["EXECUTE", "TEST_MODULE", "VERIFY", "COMMIT_ALL"],
        rdd: ["EXECUTE", "TEST_MODULE", "VALIDATE_STEP", "VERIFY", "COMMIT_ALL"],
        "strict-tdd": ["TEST_MODULE", "EXECUTE", "TEST_MODULE", "VALIDATE_STEP", "VERIFY", "COMMIT_ALL"],
        quality: ["EXECUTE", "VERIFY", "TEST_MODULE", "VALIDATE_STEP", "SECURE_CHECK", "REVIEW", "DOC_SYNC", "COMMIT_ALL"],
        lite: ["EXECUTE", "VERIFY", "COMMIT_ALL"],
      };
      expect([...phasesForProfile(profile)], profile).toEqual(EXPECTED[profile]!);
      for (const phase of new Set(EXPECTED[profile]!)) {
        expect(history.some((h) => h.phase === phase), `${profile}: ${phase}`).toBe(true);
      }
    }, 30_000);
  }
});
