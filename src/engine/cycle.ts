import type { OpencodeClient } from "@opencode-ai/sdk";
import { existsSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { RunConfig } from "../config";
import type { Iteration } from "../plan/types";
import { resolveModels, formatModel, type Models, type RoleName } from "./modelRouter";
import {
  specAudit,
  execute,
  validateStep,
  testModule,
  verifyIteration,
  secureCheck,
  review,
  docSync,
  commitAll,
  commitAllDeterministic,
  diagnoseFindings,
  fixFindings,
  repairPromotionFindings,
  indexIterationSourceFiles,
  recordIterationMemory,
  fixSpec,
  fixSecurity,
  type PhaseContext,
  type Remediation,
} from "./phases";
import { extractJson, parseValidateStepVerdict, parseSpecAuditVerdict, parseAuditGateVerdict, judgePhase } from "./gate";
import { normalizeStructuredVerdict } from "./verdict";
import { hasCorrectionPlan, type CorrectionPlan } from "./correctionPlan";
import { collectJudgeEvidence, formatJudgeEvidence } from "./judgeContext";
import { resolveRoleAgents } from "./roles";
import { planStages } from "./phaseGraph";
import {
  applyOrchestration,
  describeOrchestration,
  orchestrationPrompt,
  parseOrchestrationAnswer,
  stagesFor,
  staticPlan,
  type StagePlan,
} from "./orchestrator";
import { profilePreamble, profileSpec, validateProfilePhases, type ProfileName } from "./profiles";
import { buildIterationReceipt, treeHash, writeIterationReceipt } from "./receipts";
import type { Verdict, PhaseName, PhaseResult, DecisionRequest, DecisionChoice } from "./types";
import { events } from "./engineEvents";
import { DecisionBroker } from "./decisionBroker";
import {
  headCommit,
  git,
  inferModules,
  isGitRepo,
  hasImplementationCode,
} from "./diff";
import {
  saveState,
  freshState,
  writeReport,
  renderProgressMarkdown,
  computePlanHash,
  reportsDir,
} from "../state/store";
import type { HarnessState, HistoryEntry, PromotionRecord, ResumeCursor } from "../state/schema";
import { WorktreeManager, sandboxBranch, sandboxPath, integrationBase, type Sandbox, type PromoteResult } from "./worktree";
import {
  promotionRepairEligibility,
  type PromotionRetryResult,
} from "./promotionRepair";
import { resolveDatabasePath } from "@dahch/muninn";
import { buildReceiptTools } from "./receipts";
import type { RuntimePort, RuntimeSession, RuntimeToolCall } from "./agent/port.js";
import { asRuntimePort } from "./agent/legacy-bridge.js";
import { getEnginePort } from "./agent/registry.js";
import {
  diffWorld,
  snapshotWorld,
  watchedPaths,
  type FileStamp,
  type WatchedPath,
} from "./homeGuard.js";
import type { IAgentRuntime } from "./agent/types.js";
import { createOpencodePort } from "./agent/drivers/opencode.js";
import { createRuntimeSink, addUsage, type UsageTotals } from "./runtimeEvents";
import { permissionHandlerFor } from "./permissionPolicy";
import { sanitizeTerminalText } from "../util/text.js";

/**
 * A phase's result as the engine consumes it: its report text plus, for phases
 * whose verdict huginn computes itself, the structured verdict (REV-101) and,
 * for a read-only phase that mutated the tree, huginn's forced BLOCKED.
 */
type PhaseFn = (ctx: PhaseContext) => Promise<{
  text: string;
  messageId: string;
  authoritativeVerdict?: Verdict;
  crash?: { command: string; signal: string };
}>;

/** A phase result plus the verdict fields the engine may have attached to it. */
type GatedPhaseResult = PhaseResult & {
  raw: string;
  forcedVerdict?: Verdict;
  authoritativeVerdict?: Verdict;
  /**
   * REV-001: the phase is read-only and the working tree moved while it ran.
   * Terminal by nature — no fix round can repair a phase that wrote, and asking
   * the executor to "fix" it just replays the same violation until the budget
   * dies (measured on the latent-requirement bench: two REVIEW + two
   * FIX_REVIEW rounds, then a 16-minute abort).
   */
  readOnlyViolation?: boolean;
  /** `VERIFY` only: a command died from a signal (see `PhaseOutput.crash`). */
  crash?: { command: string; signal: string };
  /**
   * The judge's structured action items for a `judge`-gated phase. Kept on the
   * result so the remediation turn (architect and then executor) receives the
   * exact blocking items instead of re-deriving them from prose.
   */
  actionItems?: string[];
  /**
   * The judge's structured correction plan (ADR-80).
   *
   * `actionItems` is the flat view the prompts have always consumed; the plan is
   * the judge *deciding* per item what to change, where and how to prove it, and
   * it is what the executor follows literally. Absent when the judge produced no
   * parseable plan, in which case the prose path is unchanged.
   */
  correctionPlan?: CorrectionPlan;
};

interface PipelineStep {
  phase: PhaseName;
  fn: PhaseFn;
  gate: "spec-audit" | "validate-step" | "judge" | "audit-status" | "none";
  fixPhase: PhaseName | null;
  fixLabel: string;
  blocking: boolean;
  /**
   * Which role runs this step (ADR-80). The step declares it rather than the
   * engine guessing from the phase name, so a profile that adds a phase cannot
   * silently get the wrong model: `REVIEW` and `SECURE_CHECK` are judgments and
   * belong to the judge, everything that writes belongs to the executor, and
   * attribution the engine computes itself has no role at all.
   */
  role?: RoleName | "none";
  /**
   * Auditor phases must not mutate the repository (REV-001). Enforced at
   * runtime by comparing a working-tree hash before and after the step, so the
   * guarantee does not depend on the agent's own permission configuration.
   */
  readOnly?: boolean;
}

/**
 * Whether a read-only phase's tree signature proves it did not write.
 *
 * Fail-closed on purpose (REV-103): a missing signature (`undefined` — git
 * failed, or the path is not a work tree) means "cannot prove nothing changed",
 * which must block, not pass. See {@link treeHash} for what the signature can
 * and cannot see: this guard is best-effort (a write-and-restore, or a write
 * outside the hashed work tree, is invisible to it) and is a backstop for the
 * sandboxed worktree, not a replacement for it.
 */
export function readOnlyTreeViolation(
  before: string | undefined,
  after: string | undefined,
): boolean {
  if (before === undefined || after === undefined) return true;
  return before !== after;
}

/**
 * huginn's own verdict for a phase result, or `undefined` when the engine has
 * no structural answer and must fall back to reading the report's markers
 * (REV-101).
 *
 * A read-only violation (REV-001) outranks the phase's own structured verdict:
 * the phase's report is discarded in that case, so its verdict cannot be
 * trusted either.
 */
export function resolveStructuralVerdict(result: {
  forcedVerdict?: Verdict;
  authoritativeVerdict?: Verdict;
}): Verdict | undefined {
  return result.forcedVerdict ?? result.authoritativeVerdict;
}

const GATE_SEVERITY: Record<Verdict, number> = { pass: 1, warning: 2, blocked: 3, skipped: 0 };

export interface GateInput {
  gate: PipelineStep["gate"];
  /** A blocking gate can escalate; a non-blocking one (`strict-tdd`'s test-first run) cannot. */
  blocking: boolean;
  /** huginn's own verdict (REV-101) — always wins. */
  structural?: Verdict;
  /** `audit-status`: the role's own marker, escalated by gate vocabulary. `null` = unreadable. */
  auditStatus?: Verdict | null;
  /** `spec-audit` / `validate-step` / legacy `judge`: the deterministic parser result. */
  parsed?: Verdict | null;
  /**
   * The model the phase runs on (ADR-80). It decides whether a second call means
   * anything: on a `judge`-owned gate the "second opinion" would be the same model
   * re-reading the report it just wrote, while on an `executor`-owned one it is a
   * different reader of the author's work — a real check.
   */
  role?: RoleName | "none";
}

/**
 * The single source of truth for a step's gate verdict and whether the judge
 * turn is worth paying for.
 *
 * A model-graded prose report is expensive, and an LLM judge re-deriving what
 * the role already stated is pure waste on a green report. Each role therefore
 * ends on its own `### Audit status:` marker; the judge runs only when that
 * marker is non-pass (to extract structured action items) or missing (fail
 * closed). A structural verdict from huginn itself always outranks both.
 */
export function gateDecision(input: GateInput): { verdict: Verdict; judge: boolean } {
  if (input.structural) return { verdict: input.structural, judge: false };
  if (input.gate === "none") return { verdict: "pass", judge: false };
  if (input.gate === "judge") return { verdict: input.parsed ?? "blocked", judge: true };
  if (input.gate === "spec-audit" || input.gate === "validate-step") {
    return { verdict: input.parsed ?? "blocked", judge: false };
  }
  // `audit-status`: the role's own line decides when it is green. A non-blocking
  // test-first run records its marker but never pays for a judge, because its
  // action items are unconsumable (`fixPhase === null`).
  const marker = input.auditStatus ?? null;
  if (!input.blocking) return { verdict: marker ?? "blocked", judge: false };
  // The report's own marker decides, and nothing re-asks the model to confirm it.
  //
  // The second call existed to turn a prose report into structured action items.
  // That trade is wrong now: `REVIEW` and `SECURE_CHECK` already run on the judge
  // model (ADR-80), so re-classifying their own verdict asks the same model to
  // agree with itself — and it can only make things worse, because
  // `mergeAuditVerdict` takes the more severe of the two. Worse still, a `warning`
  // paid a full model turn and a run could hang there with its report already on
  // disk (seen live: six silent minutes on a REVIEW warning).
  //
  // A blocked gate is diagnosed by the THINKER, which proposes the fix and the
  // executor applies it: that is where structured remediation comes from, not from
  // a second opinion on the verdict. Only a MISSING marker still costs a turn,
  // because then the report said nothing at all and failing closed blind would be
  // worse than asking.
  if (marker === null) return { verdict: "blocked", judge: true };
  // A green report is done: nothing to classify, nothing to escalate.
  if (marker === "pass") return { verdict: "pass", judge: false };
  // A non-green marker on a gate the EXECUTOR owns is worth an independent read:
  // the judge is a different model than the one that wrote the report, and
  // `mergeAuditVerdict` lets it escalate (a "warning" it disagrees with becomes
  // "blocked"). On a `judge`-owned gate that value disappears — the call would ask
  // the author to grade itself — so it is skipped.
  if (input.role === "executor") return { verdict: marker, judge: true };
  return { verdict: marker, judge: false };
}

/** The marker is the floor; the judge may only escalate it (mirrors `computeValidateVerdict`). */
export function mergeAuditVerdict(marker: Verdict | null, judged: Verdict): Verdict {
  if (marker === null) return judged;
  return GATE_SEVERITY[judged] >= GATE_SEVERITY[marker] ? judged : marker;
}

export interface SpecAuditDecisionInput {
  /** `--only-phase SPEC_AUDIT` forces a real audit. */
  force: boolean;
  /** `hasImplementationCode(workPath)` — a greenfield repo has nothing to audit. */
  hasImplementationCode: boolean;
  /** `computePlanHash([spec, adr, plan])` at this iteration. */
  docHash: string;
  /** The last memoized audit, if any. */
  last?: { docHash: string };
}

/**
 * Whether the whole-document `SPEC_AUDIT` must run this iteration (REQ-62).
 *
 * Greenfield always wins, even under `--only-phase`: there is nothing to audit
 * and spending a turn would only hallucinate findings. Otherwise the audit runs
 * on the first iteration and whenever the spec/adr/plan content changed; an
 * unchanged contract reuses the previous result.
 */
export function specAuditNeeded(input: SpecAuditDecisionInput): {
  run: boolean;
  reason: "forced" | "greenfield" | "first" | "changed" | "unchanged";
} {
  if (!input.hasImplementationCode) return { run: false, reason: "greenfield" };
  if (input.force) return { run: true, reason: "forced" };
  if (input.last === undefined) return { run: true, reason: "first" };
  if (input.last.docHash !== input.docHash) return { run: true, reason: "changed" };
  return { run: false, reason: "unchanged" };
}

/**
 * The phase implementations, keyed by phase. A methodology profile (REQ-36 /
 * ADR-35) is just an ordered selection of these, so a profile can reorder or
 * subset the pipeline — and `strict-tdd` can run `TEST_MODULE` twice (tests
 * first, then the gate) — without touching the engine.
 */
const STEP_BY_PHASE: Partial<Record<PhaseName, PipelineStep>> = {
  // `SPEC_AUDIT` keeps running on the executor (ADR-80): it reads the documents,
  // not the increment, so it is not the code judgment the judge role exists for.
  SPEC_AUDIT: { phase: "SPEC_AUDIT", fn: specAudit, gate: "spec-audit", fixPhase: "FIX_SPEC", fixLabel: "spec audit", blocking: true, readOnly: true, role: "executor" },
  EXECUTE: { phase: "EXECUTE", fn: execute, gate: "none", fixPhase: null, fixLabel: "", blocking: false, role: "executor" },
  VALIDATE_STEP: { phase: "VALIDATE_STEP", fn: validateStep, gate: "validate-step", fixPhase: "FIX_VALIDATE", fixLabel: "validation gate", blocking: true, readOnly: true, role: "executor" },
  TEST_MODULE: { phase: "TEST_MODULE", fn: testModule, gate: "audit-status", fixPhase: "FIX_TEST", fixLabel: "test failures", blocking: true, role: "executor" },
  // No role: `VERIFY` runs the plan's own commands and never prompts a model.
  VERIFY: { phase: "VERIFY", fn: verifyIteration, gate: "none", fixPhase: "FIX_VERIFY", fixLabel: "verification", blocking: true, role: "none" },
  // The two audits judge the increment; they are what the judge role is for.
  SECURE_CHECK: { phase: "SECURE_CHECK", fn: secureCheck, gate: "audit-status", fixPhase: "FIX_SECURITY", fixLabel: "security audit", blocking: true, readOnly: true, role: "judge" },
  REVIEW: { phase: "REVIEW", fn: review, gate: "audit-status", fixPhase: "FIX_REVIEW", fixLabel: "code review", blocking: true, readOnly: true, role: "judge" },
  DOC_SYNC: { phase: "DOC_SYNC", fn: docSync, gate: "none", fixPhase: null, fixLabel: "", blocking: false, role: "executor" },
  COMMIT_ALL: { phase: "COMMIT_ALL", fn: commitAll, gate: "none", fixPhase: null, fixLabel: "", blocking: false, role: "executor" },
};

/**
 * The two commit implementations (REQ-63). The default is deterministic: no
 * model turn, and `git log` is reproducible from the plan. A profile (or
 * `--commit agent`) can opt back into the agent's semantic grouping.
 */
const COMMIT_STEP: Record<"agent" | "deterministic", PhaseFn> = {
  agent: commitAll,
  deterministic: commitAllDeterministic,
};

/**
 * Resolve a profile into runnable steps, failing closed (AC-36.6) if it names a
 * phase the engine cannot run — a broken profile must never silently degrade to
 * the default.
 */
function pipelineFor(
  profile: ProfileName | undefined,
  commit?: "agent" | "deterministic",
): PipelineStep[] {
  const spec = profileSpec(profile);
  const guard = validateProfilePhases(
    spec.id,
    new Set(Object.keys(STEP_BY_PHASE) as PhaseName[]),
  );
  if (!guard.ok) {
    throw new Error(
      `profile "${spec.id}" needs phase(s) the engine cannot run: ${guard.missing.join(", ")}`,
    );
  }
  const commitMode = commit ?? spec.commit ?? "deterministic";
  const steps = spec.phases.map((phase) => ({
    ...STEP_BY_PHASE[phase]!,
    ...(phase === "COMMIT_ALL" ? { fn: COMMIT_STEP[commitMode] } : {}),
  }));
  if (spec.testFirst) {
    // The pre-EXECUTE test run is expected to fail: judge it (so the failing
    // verdict is recorded as evidence) but never block, and never "fix" — that
    // would implement the code before EXECUTE and invert test-first.
    const index = steps.findIndex((step) => step.phase === "TEST_MODULE");
    if (index >= 0) {
      steps[index] = { ...steps[index]!, blocking: false, fixPhase: null, fixLabel: "" };
    }
  }
  return steps;
}

const PAUSE_POLL_MS = 200;
/**
 * How long to wait before re-running a phase that THREW, multiplied by the attempt
 * number. A transient provider fault deserves a second chance; it does not deserve
 * four attempts in 90 ms, which is what the retry loop used to spend (the failure is
 * deterministic in that case, and the loop now stops early anyway).
 */
const RETRY_BACKOFF_MS = 750;
const SUMMARY_MAX_LENGTH = 300;
const MAX_JUDGE_ACTION_ITEMS = 8;

export interface CycleEngineOptions {
  cfg: RunConfig;
  /**
   * Legacy escape hatch: build the opencode port around this client. Tests and
   * embedders use it; the engine itself only ever sees the port.
   */
  client?: OpencodeClient;
  runtime?: RuntimePort | IAgentRuntime;
  plan: { content: string; iterations: Iteration[] };
  state?: HarnessState;
  /**
   * Injected worktree manager (tests / custom wiring). When omitted and
   * `cfg.sandbox` is enabled one is created lazily against `cfg.projectPath`.
   */
  worktrees?: WorktreeManager;
  /**
   * Builds the port for a role's agent (ADR-80). Defaults to the registry, which
   * dials the real runtime; a test passes a fake so no daemon is needed.
   */
  portFactory?: (agent: string) => RuntimePort | IAgentRuntime;
}

/**
 * The findings a report left behind, whatever shape it used.
 *
 * A native runtime answers in the forced schema (`{"findings": [...]}`); a
 * subprocess runtime writes prose under a `### Findings` heading. Both end up on
 * the record for a `warning`, because a warning lets the run continue and the
 * problems it named would otherwise vanish with the report.
 */
function findingsOf(report: string): string[] {
  const structured = normalizeStructuredVerdict(extractJson(report));
  if (structured && structured.findings.length > 0) return structured.findings;
  const heading = /^#{1,4}\s*(findings|issues|problems)\b.*$/im.exec(report);
  if (!heading) return [];
  const rest = report.slice(heading.index + heading[0].length);
  const next = /^#{1,4}\s/m.exec(rest);
  const section = next ? rest.slice(0, next.index) : rest;
  return section
    .split("\n")
    .map((line) => line.replace(/^\s*[-*+]\s+/, "").trim())
    .filter((line) => line !== "" && !line.startsWith("```"))
    .slice(0, MAX_DEFERRED_FINDINGS);
}

/** How many deferred findings are kept on one history entry. */
const MAX_DEFERRED_FINDINGS = 20;

export class CycleEngine {
  private cfg: RunConfig;
  readonly runtime: RuntimePort;
  /**
   * The session of the phase currently running.
   *
   * A stack rather than a single slot because concurrent read-only phases (ADR-80)
   * overlap: each opens its own session and the judge turn must ask for the one
   * its own phase opened, not whichever phase started last.
   */
  private sessionStack: RuntimeSession[] = [];
  /**
   * Callbacks waiting for the run to be aborted.
   *
   * A concurrent stage waits for several phases at once; without a signal to leave
   * early, an abort had to wait for the slowest member's interrupt to land — and a
   * driver that never answers meant the stage never ended.
   */
  private abortWaiters = new Set<() => void>();
  private get activeSession(): RuntimeSession | undefined {
    return this.sessionStack.at(-1);
  }
  private plan: { content: string; iterations: Iteration[] };
  private state: HarnessState;
  private models: Models;
  private decisions = new DecisionBroker();
  private paused = false;
  /** True while {@link run} is executing (the dashboard gates its idle timers on it). */
  private running = false;
  /** Verdict of the most recently completed phase (for the iteration receipt). */
  private lastVerdict?: Verdict;
  /**
   * Tokens the driver reported during the *current* iteration, reset when it
   * starts. Kept apart from `state.usage` (the run's cumulative total) so the
   * receipt can state what this increment actually cost.
   */
  private iterationUsage?: UsageTotals;
  /**
   * Tool calls the runtime reported for the *current* iteration (ADR-77).
   *
   * Only a runtime that owns its loop can fill this; a guest leaves it empty and
   * the receipt records no ledger at all rather than an empty one.
   */
  private iterationToolCalls?: Array<{ call: RuntimeToolCall; phase: PhaseName }>;
  /** Policy rule names the runtime enforced during the current iteration. */
  private iterationPolicyRules?: string[];
  /**
   * Where the running phase's session is scoped, so the judge reads the same tree
   * the audit did (the sandbox worktree when sandboxed).
   */
  private currentDirectory?: string;
  /**
   * One port per role that runs on an agent of its own (ADR-80).
   *
   * The run's own port stays `this.runtime`; this map only holds the roles whose
   * configured agent differs from it. Ports are created lazily, on the first
   * phase of that role, and disposed with the engine — a run that never uses a
   * role agent never pays for its daemon.
   */
  private rolePorts = new Map<RoleName, RuntimePort>();
  /** Builds a port for a runtime id; overridable so tests need no daemon. */
  private portFactory?: (agent: string) => RuntimePort | IAgentRuntime;
  /** Which runtime each role runs on; a missing entry means the run's own. */
  private roleAgents: Partial<Record<RoleName, string>> = {};
  /** The iteration's diff anchor, so the judge's committed range is the right one. */
  private currentBaseCommit?: string;
  private abortRequested = false;
  private worktrees?: WorktreeManager;
  private sandboxEnabledCache?: boolean;
  /** Files outside the project whose changes are worth naming (see homeGuard). */
  private worldWatch: WatchedPath[] = [];
  /** Their stamps as of the last check, so a phase's writes are attributed to it. */
  private worldBaseline: Map<string, FileStamp> = new Map();
  /**
   * Set when an iteration's sandbox could not be integrated into the primary
   * branch (ADR-48). The run then finishes as a promotion failure — with the
   * preserved branch recorded — instead of being reported as an abort.
   */
  private promotionFailure?: PromotionRecord;
  /** Sandboxes already checkpointed by {@link parkForResume} (idempotent park). */
  private parkedBranches = new Set<string>();
  private outcome: { reason: "completed" | "aborted" | "error"; error?: string } = { reason: "completed" };

  constructor(opts: CycleEngineOptions) {
    this.cfg = opts.cfg;
    // The engine only knows the port. An injected legacy client builds the
    // opencode port around it, which is what the argv-level tests rely on.
    this.runtime = opts.runtime
      ? asRuntimePort(opts.runtime)
      : createOpencodePort({
          client: opts.client,
          port: opts.cfg.port,
          serverTimeoutMs: opts.cfg.serverTimeoutMs,
          projectPath: opts.cfg.projectPath,
        });
    this.plan = opts.plan;
    this.models = resolveModels(opts.cfg.thinker, opts.cfg.executor, opts.cfg.judge);
    this.worktrees = opts.worktrees;
    // The per-role agents (ADR-80): a role that names an agent of its own runs on
    // a port of that agent; every other role keeps the run's port. Injected by a
    // test, or built from the registry on first use.
    this.roleAgents = this.cfg.roleAgents ?? {};
    this.portFactory = opts.portFactory;
    if (opts.state) {
      this.state = opts.state;
    } else {
      this.state = freshState({
        planHash: computePlanHash([opts.cfg.planPath, opts.cfg.specPath, opts.cfg.adrPath]),
        planPath: opts.cfg.planPath,
        specPath: opts.cfg.specPath,
        adrPath: opts.cfg.adrPath,
        thinker: opts.cfg.thinker,
        executor: opts.cfg.executor,
        mode: opts.cfg.mode,
      });
    }
  }

  getState(): HarnessState {
    return this.state;
  }

  /**
   * Re-baseline the saved plan/spec/adr hash after an iteration is promoted.
   *
   * The iteration's own `DOC_SYNC` commits those documents, so the hash
   * `run()` computed when the cycle started no longer matches the tree the
   * *next* iteration will run from. Without this the guard in `huginn run` saw
   * its own writes as a hand edit and refused to continue without
   * `--ignore-plan-changes` after every single promoted increment. An edit made
   * between two runs still mismatches (the baseline moves only on promotion), so
   * the protection that guard exists for is intact.
   */
  private refreshPlanHash(): void {
    this.state.planHash = computePlanHash([
      this.cfg.planPath,
      this.cfg.specPath,
      this.cfg.adrPath,
    ]);
  }

  getOutcome(): { reason: "completed" | "aborted" | "error"; error?: string } {
    return this.outcome;
  }

  /**
   * Keep the in-flight iteration's work instead of deleting it (ADR-56).
   *
   * Registered on SIGINT/SIGTERM and used by the abort path. Everything the
   * interrupted step produced is committed into the sandbox (so it survives even
   * if the worktree has to be recreated later) and the worktree plus its branch
   * stay on disk with the resume cursor naming the step to restart. Idempotent:
   * the signal handler and the engine's own unwinding can both call it.
   */
  parkForResume(): void {
    try {
      for (const sandbox of this.getWorktrees().listSandboxes()) {
        if (this.parkedBranches.has(sandbox.branch)) continue;
        this.parkedBranches.add(sandbox.branch);
        try {
          const checkpoint = this.getWorktrees().commitPendingChanges(
            sandbox,
            `chore(iter-${sandbox.iteration}): interrupted checkpoint`,
          );
          events.emit("log", {
            level: "info",
            message: checkpoint.commit
              ? `[sandbox] iteration ${sandbox.iteration}: parked for resume (checkpoint ${checkpoint.commit.slice(0, 12)})`
              : `[sandbox] iteration ${sandbox.iteration}: parked for resume (nothing to commit)`,
            timestamp: new Date().toISOString(),
          });
        } catch (err) {
          events.emit("log", {
            level: "warn",
            message: `[sandbox] could not checkpoint the interrupted sandbox ${sandbox.branch}: ${
              (err as Error).message
            }`,
            timestamp: new Date().toISOString(),
          });
        }
      }
      this.persist();
    } catch (err) {
      events.emit("log", {
        level: "warn",
        message: `[sandbox] park-for-resume failed: ${(err as Error).message}`,
        timestamp: new Date().toISOString(),
      });
    }
  }

  /** Lazily create the worktree manager (only when sandboxing is in play). */
  private getWorktrees(): WorktreeManager {
    if (!this.worktrees) {
      this.worktrees = new WorktreeManager(this.cfg.projectPath);
    }
    return this.worktrees;
  }

  /**
   * The step an interrupted run must restart (ADR-56).
   *
   * Only the iteration that has not completed can be resumed; a cursor naming any
   * other iteration is stale (the plan changed, or the state was edited by hand)
   * and is dropped here, so it can never point at work that no longer exists.
   */
  private resumeCursor(): ResumeCursor | undefined {
    const cursor = this.state.resume;
    if (!cursor) return undefined;
    if (cursor.iteration !== this.state.currentIteration) {
      this.state.resume = undefined;
      this.persist();
      return undefined;
    }
    return cursor;
  }

  /**
   * Whether this run actually uses worktree sandboxes. Sandboxing requires both
   * the config flag and an existing HEAD commit: a greenfield repo with no HEAD
   * cannot create a worktree, so the run falls back to in-place execution for
   * this run rather than throwing from `createSandbox` (REQ-17).
   */
  private sandboxingEnabled(): boolean {
    if (!this.cfg.sandbox) return false;
    if (this.sandboxEnabledCache === undefined) {
      if (!headCommit(this.cfg.projectPath)) {
        events.emit("log", {
          level: "warn",
          message:
            "[sandbox] disabled for this run: project has no HEAD commit; running in-place",
          timestamp: new Date().toISOString(),
        });
        this.sandboxEnabledCache = false;
      } else {
        this.sandboxEnabledCache = true;
      }
    }
    return this.sandboxEnabledCache;
  }

  /**
   * Map a primary-project doc path into the sandbox so phases read/write the
   * sandbox copy. Returns `docPath` unchanged when there is no sandbox.
   */
  private sandboxDocPath(sandbox: Sandbox | undefined, docPath: string): string {
    if (!sandbox) return docPath;
    return join(sandbox.path, relative(this.cfg.projectPath, docPath));
  }

  async ask(req: DecisionRequest): Promise<DecisionChoice> {
    return this.requestDecision(req);
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  requestAbort(): void {
    this.abortRequested = true;
    this.outcome = { reason: "aborted" };
    this.decisions.resolveAll("abort");
    // Wake anything waiting on the abort, so a stage can stop waiting for phases
    // whose interrupts may take a while to be honoured.
    for (const waiter of [...this.abortWaiters]) waiter();
    // Interrupt the in-flight agent request so the loop can observe the abort
    // immediately instead of waiting out a long phase timeout: aborting the
    // session server-side rejects the pending `session.prompt`/`command`.
    //
    // EVERY open session, not only `activeSession`: a concurrent stage has two or
    // three phases in flight, and interrupting just the top of the stack left its
    // siblings running — Esc looked dead until the slowest audit finished.
    const open = [...this.sessionStack];
    if (open.length > 0) {
      for (const session of open) {
        void session.interrupt("aborted by the engine");
      }
    } else if (this.state.iterationSessionId && this.runtime.abortSession) {
      void this.runtime.abortSession(this.state.iterationSessionId);
    }
  }

  resolveDecision(choice: DecisionChoice): void {
    this.decisions.resolve(choice);
  }

  private async waitIfPaused(): Promise<void> {
    while (this.paused && !this.abortRequested) {
      await new Promise((r) => setTimeout(r, PAUSE_POLL_MS));
    }
  }

  private async requestDecision(req: DecisionRequest): Promise<DecisionChoice> {
    await this.waitIfPaused();
    return this.decisions.request(req);
  }

  get isRunning(): boolean {
    return this.running;
  }

  async run(): Promise<{ reason: "completed" | "aborted" | "error"; error?: string }> {
    if (!isGitRepo(this.cfg.projectPath)) {
      throw new Error(`"${this.cfg.projectPath}" is not a git repository.`);
    }

    if (!this.cfg.sandbox) {
      events.emit("log", {
        level: "warn",
        message:
          "[huginn] in-place execution: stopping mid-iteration can leave a partial working tree; " +
          "use the sandbox (default) for atomic increments",
        timestamp: new Date().toISOString(),
      });
    }

    // Start watching what lives outside the project before any phase runs, so the
    // first snapshot is the pre-run world.
    this.worldWatch = watchedPaths({ projectPath: this.cfg.projectPath });
    this.worldBaseline = snapshotWorld(this.worldWatch);

    // The sandbox isolates *where the work lands*, not what the agent may touch.
    // Say it once, in the surface that already carries run notices, so "sandbox"
    // is never read as a filesystem guarantee it does not make.
    if (this.cfg.sandbox) {
      const isolation = this.runtime.capabilities.filesystemIsolation;
      if (isolation !== "home-read-only") {
        events.emit("log", {
          level: "warn",
          message:
            `[huginn] sandbox: edits land in the iteration worktree, but the agent can still write ` +
            `outside it (${this.runtime.name}: filesystem isolation = ${isolation}). ` +
            `huginn warns when a known agent config changes; it cannot prevent it.`,
          timestamp: new Date().toISOString(),
        });
      }
    }

    // Best-effort: reclaim worktrees (and orphaned branches) left behind by a
    // previous interrupted run before creating this run's sandboxes — except the
    // one this run is about to resume, whose worktree holds the only copy of the
    // interrupted iteration's work (ADR-56).
    const resume = this.resumeCursor();
    if (this.sandboxingEnabled()) {
      try {
        // A branch a failed promotion preserved holds the only copy of that
        // iteration's commits: rename it out of the reclaim namespace before the
        // sweep, so a plain re-run can neither delete it nor be blocked by it
        // (REV-001). A branch the resume cursor owns is not preserved: renaming it
        // would strand the worktree the run is about to reattach.
        const preserved = this.state.promotion;
        if (
          preserved &&
          (preserved.status === "conflict" || preserved.status === "failed") &&
          preserved.branch !== resume?.sandboxBranch
        ) {
          const kept = this.getWorktrees().preserveOrphanBranch(preserved.branch);
          if (kept) {
            // The record must keep naming the branch that actually holds the
            // commits, or `huginn promote` would look for the old name (ADR-62).
            this.state.promotion = { ...preserved, branch: kept };
            this.persist();
            events.emit("log", {
              level: "info",
              message: `[sandbox] preserved branch ${preserved.branch} renamed to ${kept} for manual recovery`,
              timestamp: new Date().toISOString(),
            });
          }
        }
        const reclaimed = this.getWorktrees().cleanupAll(resume?.iteration);
        if (reclaimed > 0) {
          events.emit("log", {
            level: "info",
            message: `[sandbox] reclaimed ${reclaimed} stale sandbox resource(s) before run`,
            timestamp: new Date().toISOString(),
          });
        }
      } catch (err) {
        events.emit("log", {
          level: "warn",
          message: `[sandbox] pre-run cleanup failed (continuing): ${(err as Error).message}`,
          timestamp: new Date().toISOString(),
        });
      }
    }
    if (resume) {
      events.emit("log", {
        level: "info",
        message: `[resume] iteration ${resume.iteration} — restarting ${resume.phase}`,
        timestamp: new Date().toISOString(),
      });
    }

    this.running = true;
    try {
      await this.runLoop();
    } catch (err) {
      // A deliberate abort interrupts the in-flight agent request, which can
      // surface as a transport rejection from judge/fix awaits outside the
      // per-phase try — report it as an abort, not an error. The underlying
      // error is still attached so a genuine failure during shutdown isn't
      // silently swallowed.
      if (this.abortRequested) return this.finishAborted((err as Error).message);
      this.decisions.resolveAll("abort");

      // A promotion failure is not an abort (ADR-48 / AC-49.3): the iteration's
      // commits are preserved on their sandbox branch, so the run finishes as an
      // *error* carrying a structured promotion record — never as `aborted`.
      if (this.promotionFailure) {
        this.state.promotion = this.promotionFailure;
        this.outcome = { reason: "error", error: (err as Error).message };
        this.state.finishedAt = new Date().toISOString();
        this.persist();
        events.emit("done", { reason: "error", error: (err as Error).message });
        return this.outcome;
      }

      this.outcome = { reason: "error", error: (err as Error).message };
      this.state.finishedAt = new Date().toISOString();
      this.state.aborted = true;
      this.persist();
      events.emit("done", { reason: "error", error: (err as Error).message });
      return this.outcome;
    } finally {
      this.running = false;
      // A role port is a whole daemon (or a whole SDK client): release the ones
      // this run opened, so three roles on three runtimes do not leak two of them
      // into the next run (ADR-80).
      await this.disposeRolePorts();
    }

    if (this.abortRequested) return this.finishAborted();

    this.outcome = { reason: "completed" };
    if (!this.cfg.onlyPhase) {
      // debug mode (--only-phase) keeps state resumable
      this.state.finishedAt = new Date().toISOString();
      // A resumed run that now completes is not an aborted run: clear the sticky
      // flag so `PROGRESS.md` cannot report ABORTED beside a successful exit
      // (REV-004, AC-49.3).
      this.state.aborted = false;
    }
    this.persist();
    events.emit("done", { reason: "completed" });
    return this.outcome;
  }

  /**
   * Release the ports built for roles that ran on their own agent.
   *
   * Best-effort and never throwing: a port that cannot close is a leaked daemon,
   * which is worth a warning, not a failed run whose real work already committed.
   */
  private async disposeRolePorts(): Promise<void> {
    const ports = [...this.rolePorts.values()];
    this.rolePorts.clear();
    for (const port of ports) {
      try {
        await port.dispose?.();
      } catch (err) {
        events.emit("log", {
          level: "warn",
          message: `[roles] could not release "${port.name}": ${(err as Error).message}`,
          timestamp: new Date().toISOString(),
        });
      }
    }
  }

  private persist(): void {
    saveState(this.cfg.projectPath, this.state);
    renderProgressMarkdown(this.cfg.projectPath, this.state);
    events.emit("stateUpdated", this.state);
  }

  private finishAborted(error?: string): { reason: "aborted"; error?: string } {
    this.decisions.resolveAll("abort");
    const outcome = error ? { reason: "aborted" as const, error } : { reason: "aborted" as const };
    this.outcome = outcome;
    this.state.finishedAt = new Date().toISOString();
    this.state.aborted = true;
    this.persist();
    events.emit("done", { reason: "aborted", error });
    return outcome;
  }

  private async runLoop(): Promise<void> {
    const iterations = this.plan.iterations;
    for (const iteration of iterations) {
      if (this.cfg.fromIteration && iteration.index < this.cfg.fromIteration) continue;
      if (iteration.index < this.state.currentIteration) continue;
      if (this.abortRequested) return;

      // The title comes from the user's plan file, so it is sanitized before it
      // reaches any UI/log consumer (SEC-004): terminal escapes in it must never
      // reach the terminal.
      const safeTitle = sanitizeTerminalText(iteration.title);
      events.emit("iterationStart", {
        iteration: iteration.index,
        totalIterations: iterations.length,
        title: safeTitle,
        modules: iteration.modules,
      });
      events.emit("log", {
        level: "info",
        message: `▶ Iteration ${iteration.index}/${iterations.length} — ${safeTitle}`,
        timestamp: new Date().toISOString(),
      });
      await this.runIteration(iteration);

      // don't mark an aborted iteration as complete, or a resume would skip
      // it entirely even though its phases never finished
      if (this.abortRequested) return;

      events.emit("iterationEnd", {
        iteration: iteration.index,
        title: safeTitle,
      });

      if (this.cfg.onlyPhase) {
        // debug mode: run the phase on a single iteration, leave state resumable
        return;
      }
      // mark iteration complete
      this.state.currentIteration = iteration.index + 1;
      this.state.currentPhase = "SPEC_AUDIT";
      // The increment is promoted: there is nothing left to resume.
      this.state.resume = undefined;
      this.persist();
    }
  }

  private async runIteration(iteration: Iteration): Promise<void> {
    // A new increment starts a new measurement window; the run's cumulative
    // total in `state.usage` is intentionally not reset here.
    this.iterationUsage = undefined;
    this.iterationToolCalls = undefined;
    this.iterationPolicyRules = undefined;
    // When sandboxing is enabled, isolate the iteration in a git worktree and
    // run every phase against `workPath`; the primary working tree is only
    // touched by `promoteSandbox` on success. The sandbox is created first so
    // its path can scope the agent session. `settled` guarantees the sandbox is
    // cleaned up exactly once (promoted OR discarded), even on abort/throw.
    //
    // An interrupted iteration keeps its sandbox, so the resuming run reattaches
    // it instead of starting from HEAD (ADR-56) — otherwise every phase's work
    // would be gone and the whole iteration would have to re-run.
    const cursor = this.resumeCursor();
    let sandbox: Sandbox | undefined;
    let reattached = false;
    if (this.sandboxingEnabled()) {
      const attached = cursor
        ? this.getWorktrees().attachSandbox(this.cfg.projectPath, iteration.index)
        : null;
      if (attached) {
        sandbox = attached;
        reattached = true;
        events.emit("log", {
          level: "info",
          message: `[resume] iteration ${iteration.index}: reattached the interrupted sandbox`,
          timestamp: new Date().toISOString(),
        });
      } else {
        if (cursor) {
          // The worktree is gone, so the resume point cannot be honoured. The
          // branch may still hold the only copy of that iteration's work, so it
          // is renamed out of the reclaim namespace instead of deleted (the same
          // recovery rule a conflicted promotion uses); then the iteration
          // replays from its first step.
          const kept = this.getWorktrees().preserveOrphanBranch(sandboxBranch(iteration.index));
          if (kept) {
            events.emit("log", {
              level: "warn",
              message: `[resume] iteration ${iteration.index}: the interrupted sandbox is gone; its branch was preserved as ${kept}`,
              timestamp: new Date().toISOString(),
            });
          }
          this.getWorktrees().discardSandbox({
            iteration: iteration.index,
            path: sandboxPath(this.cfg.projectPath, iteration.index),
            branch: sandboxBranch(iteration.index),
            projectRoot: this.cfg.projectPath,
            baseCommit: "",
          });
          this.state.resume = undefined;
          this.persist();
          events.emit("log", {
            level: "warn",
            message: `[resume] iteration ${iteration.index}: restarting the iteration from its first step`,
            timestamp: new Date().toISOString(),
          });
        }
        sandbox = this.getWorktrees().createSandbox(this.cfg.projectPath, iteration.index);
      }
    }
    const workPath = sandbox?.path ?? this.cfg.projectPath;

    // Each iteration starts with a clean promotion record so a previous
    // iteration's outcome can never be read as this one's.
    this.promotionFailure = undefined;
    this.state.promotion = undefined;

    // Muninn memory is durable state that must outlive an ephemeral sandbox:
    // always resolve the database from the PRIMARY project root so the
    // harness-side symbol graph (indexed by `commitAll`) is never written into
    // the worktree and silently lost when the sandbox is promoted/discarded.
    // `projectPath`/`directory` stay on the sandbox so code edits and compiler
    // reads target the isolated worktree.
    const primaryDbPath = resolveDatabasePath(undefined, this.cfg.projectPath);

    // Every phase opens its own clean session scoped to `workPath` (see
    // `runPhase`): a role never inherits another role's accumulated context, and
    // the build agent's tools edit the sandbox rather than the primary tree
    // (REQ-17). The context below intentionally starts session-less; `runPhase`
    // fills it in per step.
    const sessionId = "";

    let settled = false;
    try {
      // A reattached sandbox already contains the interrupted iteration's
      // commits, so its HEAD is not the diff base — the persisted one is.
      const baseCommit = reattached
        ? (this.state.iterationBaseCommit ?? headCommit(workPath) ?? undefined)
        : (headCommit(workPath) ?? undefined);
      this.state.iterationBaseCommit = baseCommit;
      this.persist();

      const explicitModules = iteration.modules ?? [];
      const ctx: PhaseContext = {
        session: undefined,
        sessionId,
        models: this.models,
        projectPath: workPath,
        directory: workPath,
        // Durable Muninn state always targets the primary project, never the
        // ephemeral worktree (Phase 3 memory persistence).
        primaryProjectRoot: this.cfg.projectPath,
        dbPath: primaryDbPath,
        iteration,
        specPath: this.sandboxDocPath(sandbox, this.cfg.specPath),
        adrPath: this.sandboxDocPath(sandbox, this.cfg.adrPath),
        planPath: this.sandboxDocPath(sandbox, this.cfg.planPath),
        modules: explicitModules,
        baseCommit,
        profilePreamble: profilePreamble(this.cfg.profile),
        profile: profileSpec(this.cfg.profile).id,
        totalIterations: this.plan.iterations.length,
        phaseTimeoutMs: this.cfg.phaseTimeoutMs,
        verify: this.cfg.verify !== false,
      };

      // Resume point (ADR-56). The cursor names the step that was in flight when
      // the run ended, and restarting *that* step is the whole point: its work may
      // be half-done, so moving on to the next one would validate a step nobody
      // finished. Under sandboxing the cursor is only usable when its worktree
      // could be reattached; otherwise the earlier phases' changes are gone and
      // the iteration replays from the start. The history scan stays as the
      // fallback for state written before the cursor existed (in-place runs only).
      const steps = pipelineFor(this.cfg.profile, this.cfg.commit);
      let resumeIndex = 0;
      if (!this.cfg.onlyPhase && this.state.currentIteration === iteration.index) {
        if (cursor && (!sandbox || reattached)) {
          const index = steps.findIndex((step) => step.phase === cursor.phase);
          if (index >= 0) resumeIndex = index;
        } else if (!sandbox) {
          // Resume at the first step this iteration has not recorded yet. Keying
          // the cursor off a phase *id* was wrong: `currentPhase` starts at
          // SPEC_AUDIT every iteration, so a profile that does not begin with
          // SPEC_AUDIT (odd/rdd/strict-tdd) matched no step and ran nothing.
          const recorded = this.state.history
            .filter((h) => h.iteration === iteration.index)
            .map((h) => h.phase);
          resumeIndex = steps.length;
          const seen = new Map<PhaseName, number>();
          for (let i = 0; i < steps.length; i += 1) {
            const phase = steps[i]!.phase;
            const occurrence = (seen.get(phase) ?? 0) + 1;
            seen.set(phase, occurrence);
            if (occurrence > recorded.filter((p) => p === phase).length) {
              resumeIndex = i;
              break;
            }
          }
        }
      }
      if (resumeIndex > 0) {
        events.emit("log", {
          level: "info",
          message: `[resume] iteration ${iteration.index} — restarting ${steps[resumeIndex]!.phase} (${resumeIndex} earlier step(s) kept)`,
          timestamp: new Date().toISOString(),
        });
      }
      // Frozen evidence for the profiles that require it (REQ-36 / AC-36.4).
      const verdicts: Array<{ phase: PhaseName; verdict?: Verdict }> = [];
      const preExecuteTree = profileSpec(this.cfg.profile).evidence === "snapshot"
        ? treeHash(workPath)
        : undefined;

      // The pipeline as stages (ADR-80). A stage of one step is the sequential
      // behaviour the engine always had; a stage of several is a run of adjacent
      // read-only audits that may overlap. The order is never changed — only
      // adjacency overlaps — so "parallelize, but never reorder the gates" is a
      // property of `planStages`, not of the engine's good behaviour.
      const staticStages = stagesFor(steps);
      const orchestration = await this.orchestrate(iteration, staticStages);
      let stageCursor = 0;
      const indexedStages = planStages(steps).map((stage, stageIndex) => {
        // A stage the orchestrator did not ask to overlap is *unwrapped* into its
        // own steps: each one becomes a sequential stage, which is exactly the
        // pipeline huginn ran before the role existed. Expanding here (rather
        // than only disabling the flag) is what proves "the orchestrator cannot
        // skip a gate": the gates are the same array, only regrouped.
        const stepsInStage = stage.map((step) => ({ step, index: stageCursor++ }));
        const overlaps = orchestration.parallelStages.includes(stageIndex);
        if (overlaps || stage.length === 1) return [{ entries: stepsInStage, overlap: overlaps }];
        return stepsInStage.map((entry) => ({ entries: [entry], overlap: false }));
      }).flat();

      for (const { entries, overlap } of indexedStages) {
        if (this.abortRequested) return;
        const selected = entries.filter(({ step, index }) => {
          if (this.cfg.onlyPhase) return step.phase === this.cfg.onlyPhase;
          return index >= resumeIndex;
        });
        if (selected.length === 0) continue;

        // A concurrent stage (more than one read-only audit) drains as a whole:
        // every verdict is collected before the next stage starts, so a gate can
        // never be skipped because a sibling finished first. A stage that resume
        // only half-finished is *not* concurrent again — the finished audit is
        // kept and the remaining one runs on its own, which is exactly what the
        // cursor promised.
        if (selected.length > 1 && overlap && !this.cfg.onlyPhase) {
          await this.runConcurrentStage(selected, ctx, sessionId, iteration, verdicts);
          this.persist();
          continue;
        }

        const [{ step }] = selected;

        this.state.currentPhase = step.phase;
        this.lastVerdict = undefined;
        // Record the step *before* it runs (ADR-56): a run killed mid-phase
        // (SIGKILL, OOM, power loss) must still know which step to restart, and
        // `currentPhase` only advances once a phase has finished. A debug run
        // (`--only-phase`) discards its sandbox, so it neither creates nor
        // destroys a resume point.
        if (!this.cfg.onlyPhase) {
          this.state.resume = {
            iteration: iteration.index,
            phase: step.phase,
            at: new Date().toISOString(),
            ...(sandbox ? { sandboxBranch: sandbox.branch, sandboxPath: sandbox.path } : {}),
          };
          this.persist();
        }

        // refresh modules once the iteration has produced changes
        if (step.phase === "VALIDATE_STEP" || step.phase === "TEST_MODULE") {
          if (explicitModules.length === 0) {
            ctx.modules = inferModules(workPath, ctx.baseCommit);
          }
        }

        if (step.phase === "SPEC_AUDIT") {
          const docHash = computePlanHash([ctx.specPath, ctx.adrPath, ctx.planPath]);
          const decision = specAuditNeeded({
            force: this.cfg.onlyPhase === "SPEC_AUDIT",
            hasImplementationCode: hasImplementationCode(workPath),
            docHash,
            last: this.state.specAudit,
          });
          if (decision.run) {
            await this.runPhase(step, ctx, sessionId, iteration);
            // Only a non-blocking audit may be memoized: if the human continued
            // past a BLOCKED one, the documents were never cleared and the next
            // iteration must audit them again.
            if (this.lastVerdict === "pass" || this.lastVerdict === "warning") {
              this.state.specAudit = {
                docHash,
                auditedAt: new Date().toISOString(),
                iteration: iteration.index,
                verdict: this.lastVerdict,
              };
              this.persist();
            }
          } else {
            this.recordSkippedSpecAudit(
              iteration,
              decision.reason === "greenfield" ? "greenfield" : "unchanged",
              docHash,
            );
          }
        } else {
          await this.runPhase(step, ctx, sessionId, iteration);
        }

        // An abort keeps the cursor: it names the step that was interrupted, and
        // that is exactly the step the next run must restart. A step that
        // finished cleanly is not a resume point any more; a blocked one stays,
        // so resuming retries the gate instead of stepping past it.
        if (this.abortRequested) return;
        if (this.lastVerdict !== "blocked" && this.state.resume) {
          this.state.resume = undefined;
          this.persist();
        }

        verdicts.push({ phase: step.phase, verdict: this.lastVerdict ?? "skipped" });
        this.persist();
      }

      // In-place runs have no promotion step, so the iteration's files are
      // already in the primary tree: index them here. Sandboxed runs index after
      // a successful promotion instead (below).
      if (!sandbox && !this.abortRequested) {
        indexIterationSourceFiles({
          projectPath: this.cfg.projectPath,
          baseCommit: ctx.baseCommit,
          primaryProjectRoot: this.cfg.projectPath,
        });
        recordIterationMemory({
          primaryProjectRoot: this.cfg.projectPath,
          dbPath: primaryDbPath,
          iteration,
          baseCommit: ctx.baseCommit,
          verdicts,
          commit: headCommit(this.cfg.projectPath),
        });
      }

      // Atomic increment: promotion integrates *commits*, so a successful
      // iteration must never reach promoteSandbox with uncommitted work. The
      // agent's COMMIT_ALL phase normally leaves a clean tree; this checkpoint is
      // the deterministic backstop when it did not (or the profile has no commit
      // phase). Without it, a dirty sandbox with zero commits was discarded
      // silently.
      if (sandbox && !this.abortRequested && !this.cfg.onlyPhase) {
        try {
          const checkpoint = this.getWorktrees().commitPendingChanges(
            sandbox,
            `chore(iter-${iteration.index}): checkpoint — ${sanitizeTerminalText(iteration.title)}`,
          );
          if (checkpoint.commit) {
            events.emit("log", {
              level: "info",
              message: `[huginn] iteration ${iteration.index}: checkpoint commit ${checkpoint.commit.slice(0, 12)}`,
              timestamp: new Date().toISOString(),
            });
          }
        } catch (err) {
          // Keep the worktree: it holds the only copy of the iteration's work.
          settled = true;
          throw new Error(
            `Could not checkpoint iteration ${iteration.index}: ${(err as Error).message}. ` +
              `The sandbox was preserved at ${sandbox.path}.`,
          );
        }
      }

      // The ledger is collected only when the runtime reported one; a guest
      // runtime leaves it undefined, and the receipt then carries no `tools` block.
      const recordedCalls: Array<{ call: RuntimeToolCall; phase: PhaseName }> = this.iterationToolCalls ?? [];
      const policyRules: string[] = this.iterationPolicyRules ?? [];
      const receiptTools =
        recordedCalls.length > 0 || policyRules.length > 0
          ? buildReceiptTools(recordedCalls, workPath, policyRules)
          : undefined;

      // Write the receipt *before* promotion so it pins the verified tree.
      const receipt = buildIterationReceipt({
        profile: this.cfg.profile,
        iteration: iteration.index,
        title: iteration.title,
        projectPath: workPath,
        // The real pre-iteration HEAD, not another read of the current one.
        baseCommit: ctx.baseCommit,
        verdicts,
        preExecuteTree,
        usage: this.iterationUsage,
        ...(receiptTools ? { tools: receiptTools } : {}),
      });
      if (receipt) {
        // A missing working-tree signature is the condition the read-only guard
        // fails closed on: the receipt is then no evidence at all, so say so
        // instead of writing a receipt that quietly omits `treeHash` (REV-103).
        if (receipt.treeHash === undefined) {
          events.emit("log", {
            level: "warn",
            message: `[huginn] iteration ${iteration.index}: no working-tree signature available — the receipt records no treeHash and cannot evidence the verified tree`,
            timestamp: new Date().toISOString(),
          });
        }
        const path = writeIterationReceipt(this.cfg.projectPath, receipt);
        if (path) {
          events.emit("log", {
            level: "info",
            message: `[huginn] receipt written: ${relative(this.cfg.projectPath, path)}`,
            timestamp: new Date().toISOString(),
          });
        } else {
          // Best effort must not be silent: the iteration has no frozen evidence.
          events.emit("log", {
            level: "warn",
            message: `[huginn] receipt could not be written (iteration ${iteration.index})`,
            timestamp: new Date().toISOString(),
          });
        }
      }

      // Success: integrate the sandbox into the primary branch.
      if (sandbox && !this.abortRequested && !this.cfg.onlyPhase) {
        const result = this.getWorktrees().promoteSandbox(sandbox);
        // `promoteSandbox` always removes the worktree (success, no-op, or
        // conflict), so the sandbox is settled the moment it returns; the
        // finally must not double-clean (which would drop a preserved branch).
        settled = true;
        if (result.scrubbed && result.scrubbed.length > 0) {
          events.emit("log", {
            level: "warn",
            message: `[promote] iteration ${iteration.index}: dropped sandbox artifact(s) ${result.scrubbed.join(", ")} (links huginn injected, never part of the increment)`,
            timestamp: new Date().toISOString(),
          });
        }
        const backupNote =
          result.backups && result.backups.length > 0
            ? ` (local change(s) parked under ${result.backups.join(", ")})`
            : "";
        if (result.promoted) {
          // The symbol graph is durable, so it may only be updated once the
          // iteration's files really reached the primary tree (a failed
          // promotion must not leave the graph describing ghost files).
          indexIterationSourceFiles({
            projectPath: this.cfg.projectPath,
            baseCommit: ctx.baseCommit,
            primaryProjectRoot: this.cfg.projectPath,
          });
          recordIterationMemory({
            primaryProjectRoot: this.cfg.projectPath,
            dbPath: primaryDbPath,
            iteration,
            baseCommit: ctx.baseCommit,
            verdicts,
            commit: headCommit(this.cfg.projectPath),
          });
          this.state.promotion = {
            status: "promoted",
            branch: sandbox.branch,
            backups: result.backups,
          };
          this.refreshPlanHash();
          events.emit("log", {
            level: "info",
            message: `[sandbox] iteration ${iteration.index}: promoted via ${result.method} (${result.commits.length} commit(s))${backupNote}`,
            timestamp: new Date().toISOString(),
          });
        } else if (result.failure ?? result.method !== "none") {
          // `promoteSandbox` distinguishes an integration *conflict* from a
          // *failed* promotion (it could not even attempt the merge). Either way
          // the primary tree is intact and the branch is preserved; fail closed so
          // the run finishes as a *promotion failure* rather than silently
          // reporting success, and record it structurally so `run()` never
          // flattens it into an abort (REQ-17, AC-17.4, AC-49.3).
          // `failure` is authoritative; a non-"none" method that did not promote
          // is the pre-existing "integration conflicted" case.
          const kind = result.failure ?? "conflict";
          const reason = result.detail ? ` Reason: ${result.detail}` : "";
          const failure: PromotionRecord = {
            status: kind,
            branch: sandbox.branch,
            backups: result.backups,
            detail: result.detail,
          };
          this.promotionFailure = failure;
          this.state.promotion = failure;
          events.emit("log", {
            level: "warn",
            message: `[sandbox] iteration ${iteration.index}: promotion ${
              kind === "failed" ? "failed" : "conflicted"
            }; branch ${sandbox.branch} preserved for recovery${backupNote}${reason}`,
            timestamp: new Date().toISOString(),
          });
          throw new Error(
            `Sandbox promotion for iteration ${iteration.index} ${
              kind === "failed" ? "failed" : "conflicted"
            }. The primary tree is intact and branch ${sandbox.branch} holds the iteration's work; ` +
              `recover it with \`git log ${sandbox.branch}\` (a re-run renames it under huginn/preserved/ rather than deleting it). ` +
              `If the reason names a partially staged or staged-new file, commit, unstage or stash it before re-running; tracked local changes are parked automatically, and the iteration's commits stay safe on the branch.${reason}`,
          );
        } else {
          this.state.promotion = { status: "none", branch: sandbox.branch };
          events.emit("log", {
            level: "info",
            message: `[sandbox] iteration ${iteration.index}: no changes to promote`,
            timestamp: new Date().toISOString(),
          });
        }
      }
    } finally {
      // An aborted iteration keeps its sandbox, committed, so the next run can
      // reattach it and restart the step that was in flight (ADR-56) — discarding
      // it would throw away work the user already paid for. Everything else
      // (--only-phase, a promotion failure, a thrown engine error) still discards
      // the sandbox: never touch the primary tree, exactly once.
      const keepForResume = this.abortRequested && !this.cfg.onlyPhase && sandbox !== undefined;
      if (keepForResume) {
        this.parkForResume();
        settled = true;
      }
      if (sandbox && !settled) {
        this.getWorktrees().discardSandbox(sandbox);
      }
    }
  }

  // ── Promotion recovery (ADR-62) ─────────────────────────────────────────

  /**
   * Re-attempt the integration a failed promotion left behind. **No model turn.**
   *
   * A promotion failure keeps the branch and removes the worktree, so recovery
   * means: reopen a worktree on that branch, checkpoint anything dirty, and run
   * the same deterministic `promoteSandbox` the iteration would have run. This is
   * the recovery for the cases only a human can clear (a partially staged file, a
   * staged-new file) once they have cleared them.
   */
  async retryPromotion(): Promise<PromotionRetryResult> {
    const target = this.promotionTarget();
    if (!target.ok) return target.result;

    const worktrees = this.getWorktrees();
    let sandbox: Sandbox | undefined;
    let settled = false;
    try {
      sandbox = worktrees.openSandboxFromBranch(
        this.cfg.projectPath,
        target.branch,
        target.iteration.index,
        target.base,
      );
      const checkpoint = worktrees.commitPendingChanges(
        sandbox,
        `chore(iter-${target.iteration.index}): checkpoint — ${sanitizeTerminalText(target.iteration.title)}`,
      );
      if (checkpoint.commit) {
        events.emit("log", {
          level: "info",
          message: `[promote] iteration ${target.iteration.index}: checkpoint commit ${checkpoint.commit.slice(0, 12)}`,
          timestamp: new Date().toISOString(),
        });
      }
      const result = worktrees.promoteSandbox(sandbox);
      // `promoteSandbox` always removes the worktree; the branch is gone on
      // success and preserved on failure.
      settled = true;
      return this.settlePromotion(target.iteration, target.base, target.branch, result);
    } catch (err) {
      // Leave the cleanup to `finally`: a throw before or during integration can
      // leave the recovery worktree on disk, and it must not block a retry. The
      // previous record is passed so an infrastructure error cannot downgrade a
      // `conflict` (which the assisted repair is eligible for) to `failed`.
      return this.failedPromotion(target, err, this.state.promotion);
    } finally {
      if (sandbox && !settled) worktrees.detachSandbox(sandbox);
    }
  }

  /**
   * Diagnose and repair an integration **conflict** (ADR-62), then promote.
   *
   * One attempt, and huginn owns every git operation: it merges the primary HEAD
   * into the preserved branch *without committing*, asks the thinker (read-only)
   * for a remediation plan, lets the executor resolve the conflicted files, commits
   * the merge itself, proves the merged tree with the iteration's deterministic
   * `Verification:` commands, and only then promotes. Any failure keeps the branch
   * exactly as it was (the merge is aborted or the branch reset) and the primary
   * tree is never touched.
   */
  async repairPromotion(): Promise<PromotionRetryResult> {
    const record = this.state.promotion;
    const eligibility = promotionRepairEligibility(record);
    if (!eligibility.ok) {
      return {
        promoted: false,
        method: "none",
        commits: [],
        record: record ?? { status: "none", branch: "" },
        error: eligibility.reason,
      };
    }

    const target = this.promotionTarget();
    if (!target.ok) return target.result;

    const worktrees = this.getWorktrees();
    let sandbox: Sandbox | undefined;
    let settled = false;
    try {
      sandbox = worktrees.openSandboxFromBranch(
        this.cfg.projectPath,
        target.branch,
        target.iteration.index,
        target.base,
      );
      const preMergeTip = worktrees.sandboxHead(sandbox);
      const ctx = this.promotionContext(sandbox, target.iteration, target.base);
      const step = this.promotionStep();

      // The diagnosis/verification turns can take minutes. Bind every merge to
      // the primary HEAD that will actually be integrated: if a commit lands on
      // the primary while we resolve and verify, restart from the iteration's own
      // tip and re-merge, because the tree we verified is not the tree that would
      // be promoted — and `promoteSandbox` could no longer fast-forward.
      const MAX_MERGE_ATTEMPTS = 3;
      for (let attempt = 1; ; attempt++) {
        const head = headCommit(this.cfg.projectPath);
        if (!head) throw new Error("the primary branch has no HEAD commit to merge");

        const merge = worktrees.mergeRef(sandbox, head);
        if (!merge.clean && merge.conflicts.length === 0) {
          throw new Error(
            `cannot merge ${head.slice(0, 12)} into ${target.branch}: ${
              merge.detail ?? "git merge failed"
            }`,
          );
        }

        if (merge.conflicts.length > 0) {
          const report = this.promotionConflictReport(
            record!,
            merge.conflicts,
            head,
            target.iteration.index,
          );
          const diagnosed = await this.runDiagnosis(
            step,
            ctx,
            target.iteration,
            1,
            report,
            undefined,
          );
          const fixRes = await this.withPhaseSession(
            ctx,
            target.iteration,
            "REPAIR_PROMOTION",
            this.models.executor,
            (scoped) =>
              repairPromotionFindings(scoped, {
                detail: record!.detail ?? "",
                conflicts: merge.conflicts,
                head,
                plan: diagnosed.plan,
              }),
          );
          const key = this.attemptKey(target.iteration.index, "REPAIR_PROMOTION");
          this.state.phaseAttempts[key] = (this.state.phaseAttempts[key] ?? 0) + 1;
          this.recordFix(
            { text: fixRes.text, messageId: fixRes.messageId },
            target.iteration.index,
            step,
            1,
            formatModel(this.models.executor),
          );
          this.persist();
        }

        worktrees.commitMerge(
          sandbox,
          `chore(iter-${target.iteration.index}): merge ${head.slice(0, 12)} into ${target.branch}`,
        );

        const verification = await verifyIteration({ ...ctx, session: undefined, sessionId: "" });
        if (verification.crash) {
          throw new Error(
            `verification crashed (${verification.crash.command} → ${verification.crash.signal}); ` +
              `a crash is an environment failure, not something this repair can fix`,
          );
        }
        if (verification.authoritativeVerdict !== "pass") {
          // The merged tree never reached the primary branch and must not look
          // verified: restore the branch to the tip the iteration produced.
          if (preMergeTip) worktrees.resetTo(sandbox, preMergeTip);
          throw new Error(
            `the merged tree does not verify: ${sanitizeTerminalText(verification.text)
              .split("\n")
              .filter((line) => line.trim().length > 0)
              .slice(-6)
              .join(" · ")}`,
          );
        }

        if (headCommit(this.cfg.projectPath) === head) break;

        if (attempt >= MAX_MERGE_ATTEMPTS) {
          // Give up without leaving an unverified merge commit behind: the branch
          // returns to the iteration's own tip and the primary tree is untouched.
          if (preMergeTip) worktrees.resetTo(sandbox, preMergeTip);
          throw new Error(
            `the primary branch advanced ${attempt} times while the promotion was ` +
              `being repaired; ${target.branch} was restored to its pre-merge tip — ` +
              `re-run \`huginn promote --repair\` once the primary branch settles`,
          );
        }

        // The primary moved during this attempt: loop and merge the new HEAD on
        // top of the merge we just made (no reset), so an existing resolution is
        // kept and only the newly landed commits are integrated, then verify the
        // combined tree again before promoting.
      }

      const result = worktrees.promoteSandbox(sandbox);
      settled = true;
      return this.settlePromotion(target.iteration, target.base, target.branch, result);
    } catch (err) {
      // `finally` aborts the in-flight merge (if any) and removes the worktree;
      // the branch — the only copy of the iteration — is never touched.
      return this.failedPromotion(target, err, record);
    } finally {
      if (sandbox && !settled) {
        if (worktrees.mergeInProgress(sandbox)) worktrees.abortMerge(sandbox);
        worktrees.detachSandbox(sandbox);
      }
    }
  }

  /**
   * The iteration, branch and integration base a failed promotion left behind, or
   * the explanation of why there is nothing to recover.
   */
  private promotionTarget():
    | { ok: true; iteration: Iteration; branch: string; base: string }
    | { ok: false; result: PromotionRetryResult } {
    const record = this.state.promotion;
    const fail = (error: string): { ok: false; result: PromotionRetryResult } => ({
      ok: false,
      result: {
        promoted: false,
        method: "none",
        commits: [],
        record: record ?? { status: "none", branch: "" },
        error,
      },
    });

    if (!record || (record.status !== "conflict" && record.status !== "failed")) {
      return fail("there is no failed promotion recorded; nothing to recover");
    }

    // The failed iteration never advanced `currentIteration`; fall back to the
    // number in the branch name so a preserved branch still resolves.
    const fromBranch = /^huginn\/(?:preserved\/)?task-iter-(\d+)/.exec(record.branch)?.[1];
    const iteration =
      this.plan.iterations.find((i) => i.index === this.state.currentIteration) ??
      (fromBranch ? this.plan.iterations.find((i) => i.index === Number(fromBranch)) : undefined);
    if (!iteration) {
      return fail(
        `the plan has no iteration ${this.state.currentIteration}; cannot rebuild the recovery context`,
      );
    }

    const base = this.promotionBase(record.branch);
    if (!base) {
      return fail(
        `could not determine the integration base of ${record.branch}; ` +
          `set it by hand (git merge-base HEAD ${record.branch}) and re-run`,
      );
    }

    return { ok: true, iteration, branch: record.branch, base };
  }

  /**
   * The commit the preserved branch is integrated from: the base the iteration was
   * created at when it still exists, otherwise the merge base with the primary
   * branch. Never the branch tip — that makes the range empty (see
   * `integrationBase`).
   */
  private promotionBase(branch: string): string | undefined {
    const persisted = this.state.iterationBaseCommit;
    if (
      persisted &&
      git(this.cfg.projectPath, ["merge-base", "--is-ancestor", persisted, branch]).code === 0
    ) {
      return persisted;
    }
    return integrationBase(this.cfg.projectPath, branch);
  }

  /** The recovery attempt's phase context: every prompt and command runs in the recovery worktree. */
  private promotionContext(sandbox: Sandbox, iteration: Iteration, base: string): PhaseContext {
    return {
      session: undefined,
      sessionId: "",
      models: this.models,
      projectPath: sandbox.path,
      directory: sandbox.path,
      primaryProjectRoot: this.cfg.projectPath,
      dbPath: resolveDatabasePath(undefined, this.cfg.projectPath),
      iteration,
      specPath: this.sandboxDocPath(sandbox, this.cfg.specPath),
      adrPath: this.sandboxDocPath(sandbox, this.cfg.adrPath),
      planPath: this.sandboxDocPath(sandbox, this.cfg.planPath),
      modules: iteration.modules ?? [],
      baseCommit: base,
      profilePreamble: profilePreamble(this.cfg.profile),
      profile: profileSpec(this.cfg.profile).id,
      totalIterations: this.plan.iterations.length,
      phaseTimeoutMs: this.cfg.phaseTimeoutMs,
      verify: this.cfg.verify !== false,
    };
  }

  /** The synthetic step the diagnosis/application turns are recorded under. */
  private promotionStep(): PipelineStep {
    return {
      phase: "REPAIR_PROMOTION",
      fn: async () => ({ text: "", messageId: "" }),
      gate: "none",
      fixPhase: "REPAIR_PROMOTION",
      fixLabel: "promotion integration",
      blocking: true,
    };
  }

  private promotionConflictReport(
    record: PromotionRecord,
    conflicts: string[],
    head: string,
    iteration: number,
  ): string {
    return [
      `Integration of iteration ${iteration} conflicted while promoting into the primary branch.`,
      `Promotion status: ${record.status}`,
      record.detail ? `Detail: ${record.detail}` : "",
      `A merge of the primary HEAD (${head}) into ${record.branch} is in progress in this worktree.`,
      "Conflicted paths:",
      ...conflicts.map((path) => `- ${path}`),
    ]
      .filter((line) => line.length > 0)
      .join("\n");
  }

  /**
   * The shared success/failure bookkeeping of a recovery attempt: a promoted
   * iteration updates the symbol graph and Muninn, advances the run (so the next
   * `run` continues after it) and clears the resume cursor; a failed one records
   * the reason and leaves the branch intact.
   */
  private settlePromotion(
    iteration: Iteration,
    base: string,
    branch: string,
    result: PromoteResult,
  ): PromotionRetryResult {
    // Recovery can drop a link an older huginn committed on the branch. Say so:
    // it is a change to the branch history, not a silent cleanup.
    if (result.scrubbed && result.scrubbed.length > 0) {
      events.emit("log", {
        level: "warn",
        message:
          `[promote] iteration ${iteration.index}: dropped sandbox artifact(s) ` +
          `${result.scrubbed.join(", ")} from ${branch} before integrating (archived under .huginn/promotion-backup/)`,
        timestamp: new Date().toISOString(),
      });
    }
    if (result.promoted) {
      indexIterationSourceFiles({
        projectPath: this.cfg.projectPath,
        baseCommit: base,
        primaryProjectRoot: this.cfg.projectPath,
      });
      recordIterationMemory({
        primaryProjectRoot: this.cfg.projectPath,
        dbPath: resolveDatabasePath(undefined, this.cfg.projectPath),
        iteration,
        baseCommit: base,
        verdicts: this.state.history
          .filter((entry) => entry.iteration === iteration.index)
          .map((entry) => ({ phase: entry.phase, verdict: entry.verdict })),
        commit: headCommit(this.cfg.projectPath),
      });
      this.state.promotion = { status: "promoted", branch };
      this.refreshPlanHash();
      // The increment is now in the primary tree, so the next run must continue
      // *after* it (exactly what `runLoop` does for a promoted iteration).
      this.state.currentIteration = iteration.index + 1;
      this.state.currentPhase = "SPEC_AUDIT";
      this.state.resume = undefined;
      this.persist();
      events.emit("log", {
        level: "info",
        message: `[promote] iteration ${iteration.index}: recovered via ${result.method} (${result.commits.length} commit(s))`,
        timestamp: new Date().toISOString(),
      });
      events.emit("iterationEnd", {
        iteration: iteration.index,
        title: sanitizeTerminalText(iteration.title),
      });
      return { promoted: true, method: result.method, commits: result.commits, record: this.state.promotion };
    }

    const kind = result.failure ?? "conflict";
    const record: PromotionRecord = {
      status: kind,
      branch,
      ...(result.backups ? { backups: result.backups } : {}),
      ...(result.detail ? { detail: result.detail } : {}),
    };
    this.state.promotion = record;
    this.persist();
    return {
      promoted: false,
      method: result.method,
      commits: result.commits,
      record,
      error: result.detail ?? `promotion ${kind}`,
    };
  }

  /** Record a recovery attempt that threw, keeping the preserved branch. */
  private failedPromotion(
    target: { iteration: Iteration; branch: string; base: string },
    err: unknown,
    previous?: PromotionRecord,
  ): PromotionRetryResult {
    const reason = sanitizeTerminalText(err instanceof Error ? err.message : String(err));
    const status = previous?.status === "conflict" ? "conflict" : "failed";
    const record: PromotionRecord = {
      status,
      branch: target.branch,
      ...(previous?.backups ? { backups: previous.backups } : {}),
      detail: reason,
    };
    this.state.promotion = record;
    this.persist();
    events.emit("log", {
      level: "warn",
      message: `[promote] recovery of iteration ${target.iteration.index} failed; branch ${target.branch} preserved: ${reason}`,
      timestamp: new Date().toISOString(),
    });
    return { promoted: false, method: "none", commits: [], record, error: reason };
  }

  /**
   * Open one clean, directory-scoped session for a single phase/role and close
   * it when the phase ends (ADR: clean sessions per phase).
   *
   * Reusing one iteration-wide session made every role share 150k–300k tokens of
   * someone else's tool loop: the prompt cache was invalidated on each
   * `executor`↔`thinker` switch and a builder effectively graded its own work.
   * The one call site that must keep the old behaviour is a test that injects a
   * fake runtime; `close` is optional on {@link IAgentSession}, so such a fake
   * is simply not closed.
   */
  private async withPhaseSession<T>(
    ctx: PhaseContext,
    iteration: Iteration,
    label: string,
    model: Models[keyof Models],
    fn: (scopedCtx: PhaseContext, sessionId: string) => Promise<T>,
    /**
     * Which role's model this is, so the role's thinking effort is the one that
     * travels with it (ADR-80). Derived from the reference when omitted, which
     * keeps every existing call site honest without repeating itself.
     */
    role: RoleName | "none" = this.roleOfModel(model),
  ): Promise<T> {
    // The role's own runtime, when it has one (ADR-80). Everything below is
    // per-port: the sink's streaming flag, the session and the ledger all belong
    // to the runtime that actually ran the phase.
    const runtime = this.portForRole(role);
    const sink = createRuntimeSink({
      streaming: runtime.capabilities.streaming,
      iteration: iteration.index,
      phase: label,
      onUsage: (event) => {
        const current = this.state.usage ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 };
        this.state.usage = addUsage(current, event);
        this.iterationUsage = addUsage(
          this.iterationUsage ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 },
          event,
        );
        this.persist();
      },
    });
    const sessionDirectory = ctx.directory ?? ctx.projectPath;
    // The judge turn reads the increment from the same tree this phase writes to,
    // so a review of a sandbox sees the sandbox (ADR-80). These two cursors stay
    // engine-wide on purpose: they are only read by the *sequential* judge path,
    // and a concurrent stage passes its own directory/base commit explicitly
    // through the phase context instead of racing on them.
    this.currentDirectory = sessionDirectory;
    if (ctx.baseCommit) this.currentBaseCommit = ctx.baseCommit;
    const session = await runtime.createSession({
      title: `iter ${iteration.index}: ${sanitizeTerminalText(label)}`,
      directory: sessionDirectory,
      model: formatModel(model),
      // The role's thinking effort travels with its model (ADR-80). A runtime
      // that cannot honour the field ignores it; a role without one sends
      // nothing and the model keeps its own default.
      ...this.effortOption(role),
      permissions: this.cfg.permissions,
      sink,
      onPermission: permissionHandlerFor(this.cfg.permissions, (request) =>
        this.requestDecision(request),
      ),
    });
    this.sessionStack.push(session);
    const scopedCtx: PhaseContext = { ...ctx, session, sessionId: session.id };
    try {
      return await fn(scopedCtx, session.id);
    } finally {
      // Collect the ledger before closing: a runtime that owns its loop reports
      // every call, and the receipt attributes them to the phase that made them.
      // A session that cannot enumerate its calls contributes nothing (ADR-77).
      try {
        const rules = session.toolPolicy?.() ?? [];
        if (rules.length > 0) {
          const known = new Set(this.iterationPolicyRules ?? []);
          for (const rule of rules) known.add(rule);
          this.iterationPolicyRules = [...known];
        }
        const ledger = session.toolLedger?.() ?? [];
        if (ledger.length > 0) {
          const entries = this.iterationToolCalls ?? [];
          for (const call of ledger) {
            entries.push({ call, phase: label as PhaseName });
          }
          this.iterationToolCalls = entries;
        }
      } catch {
        // A ledger that cannot be read is a missing block in the receipt, never a
        // failed phase.
      }
      // Pop only when this session is still the innermost one: a nested
      // session (a judge turn opening its own) already unwound.
      if (this.sessionStack.at(-1) === session) this.sessionStack.pop();
      else this.sessionStack = this.sessionStack.filter((open) => open !== session);
      await session.close();
    }
  }

  private attemptKey(iteration: number, phase: PhaseName): string {
    return `${iteration}:${phase}`;
  }

  /**
   * The runtime a role runs on (ADR-80).
   *
   * The run's own port unless the role names an agent of its own, in which case a
   * port for that agent is built once and kept: three roles on three runtimes is
   * the point, and a per-phase construction would dial a daemon on every step.
   */
  private portForRole(role: RoleName | "none"): RuntimePort {
    if (role === "none") return this.runtime;
    const agent = this.roleAgents[role];
    if (!agent || agent === (this.runtime.target ?? this.runtime.id)) return this.runtime;
    const existing = this.rolePorts.get(role);
    if (existing) return existing;
    const port = this.portFactory
      ? // A factory may hand back either era of runtime; the bridge makes both a
        // port, exactly as the constructor's own `runtime` option does.
        asRuntimePort(this.portFactory(agent))
      : getEnginePort(agent as never, {
          port: this.cfg.port,
          projectPath: this.cfg.projectPath,
          permissions: this.cfg.permissions,
        });
    this.rolePorts.set(role, port);
    events.emit("log", {
      level: "info",
      message:
        `[roles] ${role} runs on "${agent}" (${port.name}), ` +
        `the run's own runtime is "${this.runtime.target ?? this.runtime.id}"`,
      timestamp: new Date().toISOString(),
    });
    return port;
  }

  /**
   * The model a step runs on, resolved from the role the step declares.
   *
   * One accessor so the engine never has to remember which phases belong to the
   * judge: `REVIEW`/`SECURE_CHECK` declare `role: "judge"` and get that model,
   * everything that writes gets the executor, and a role-less step (the
   * deterministic `VERIFY`) never reaches here because it opens no session.
   */
  private modelFor(step: PipelineStep): Models[keyof Models] {
    if (step.role === "thinker") return this.models.thinker;
    if (step.role === "judge") return this.models.judge;
    return this.models.executor;
  }

  /**
   * Which role a resolved model reference belongs to.
   *
   * A reference is all `withPhaseSession` receives, so this is how a session gets
   * the right thinking effort without every call site having to repeat it. Two
   * roles may share a model (the judge defaults to the executor); in that case the
   * first role in declaration order wins, which is harmless because the effort is
   * read from the role the caller passes explicitly wherever it matters.
   */
  private roleOfModel(model: Models[keyof Models]): RoleName {
    const reference = formatModel(model);
    if (reference === formatModel(this.models.thinker)) return "thinker";
    if (reference === formatModel(this.models.judge)) return "judge";
    return "executor";
  }

  /**
   * The `reasoning` session option for a role, when one was configured.
   *
   * Returns an empty object rather than `{ reasoning: undefined }` so a runtime
   * that enumerates its options never sees an explicit `undefined`.
   */
  private effortOption(role: RoleName | "none"): { reasoning?: string } {
    if (role === "none") return {};
    const effort = this.cfg.reasoning?.[role];
    return effort ? { reasoning: effort } : {};
  }

  private async runPhase(
    step: PipelineStep,
    ctx: PhaseContext,
    _sessionId: string,
    iteration: Iteration,
    /**
     * Run without touching the engine's own cursors (ADR-80). A step inside a
     * concurrent stage must not claim `currentPhase`/`lastVerdict` — the stage
     * owns the ordering and collects the verdicts itself.
     */
    isolated = false,
    role: RoleName | "none" = step.role ?? "executor",
  ): Promise<void> {
    // `VERIFY` runs deterministic commands and never prompts an agent, so it
    // gets no session: opening one would be waste (and one more failure point).
    if (step.phase === "VERIFY") {
      try {
        await this.runPhaseBody(step, ctx, ctx.sessionId, iteration, isolated);
      } finally {
        this.noteWorldChanges(iteration.index, step.phase);
      }
      return;
    }
    try {
      await this.withPhaseSession(
        ctx,
        iteration,
        step.phase,
        this.modelFor(step),
        (scopedCtx, scopedId) => this.runPhaseBody(step, scopedCtx, scopedId, iteration, isolated),
        role,
      );
    } finally {
      // In a `finally`, so an aborted or thrown phase — the ones most likely to
      // have left a mess somewhere — still get checked.
      this.noteWorldChanges(iteration.index, step.phase);
    }
  }

  /**
   * Compare the watched world against the last snapshot and report what moved.
   *
   * Advisory by construction: huginn cannot stop an agent from writing under
   * `$HOME` (no driver claims `home-read-only`), so the only honest thing it can
   * do is name the file and the phase. Never throws: a stat failure must not turn
   * a finished phase into a failed one.
   */
  private noteWorldChanges(iteration: number, phase: string): void {
    try {
      const now = snapshotWorld(this.worldWatch);
      const changes = diffWorld(this.worldBaseline, now, this.worldWatch);
      this.worldBaseline = now;
      if (changes.length === 0) return;

      const entries = changes.map((change) => ({
        iteration,
        phase,
        path: change.path,
        detail: change.detail,
      }));
      this.state.worldChanges = [...(this.state.worldChanges ?? []), ...entries].slice(-100);

      for (const change of changes) {
        events.emit("log", {
          level: "warn",
          message:
            `[huginn] ${change.label} changed outside the project during ${phase}: ` +
            `${change.path} (${change.detail})`,
          timestamp: new Date().toISOString(),
        });
      }
    } catch (err) {
      events.emit("log", {
        level: "warn",
        message: `[huginn] could not check for writes outside the project: ${(err as Error).message}`,
        timestamp: new Date().toISOString(),
      });
    }
  }

  private async runPhaseBody(
    step: PipelineStep,
    ctx: PhaseContext,
    sessionId: string,
    iteration: Iteration,
    isolated = false,
  ): Promise<Verdict> {
    // A step inside a concurrent stage runs isolated: in-place runs may report
    // their verdict back instead of only mutating the engine's own cursor, and
    // `this.state.currentPhase`/`lastVerdict` stay owned by the sequential path.
    if (!isolated) this.state.currentPhase = step.phase;
    const resetLastVerdict = !isolated;
    // The verdict this step reached, tracked locally so an isolated run does not
    // have to read (or write) the engine's shared cursor.
    let lastGateVerdict: Verdict | undefined;
    const key = this.attemptKey(iteration.index, step.phase);
    const attempts = this.state.phaseAttempts[key] ?? 0;
    const attempt = attempts + 1;

    events.emit("phaseStart", {
      iteration: iteration.index,
      totalIterations: this.plan.iterations.length,
      iterationTitle: sanitizeTerminalText(iteration.title),
      phase: step.phase,
      attempt,
      model: formatModel(this.modelFor(step)),
      startedAt: new Date().toISOString(),
    });

    for (let attemptRun = 0; attemptRun < this.cfg.maxRetries + 1; attemptRun++) {
      await this.waitIfPaused();
      if (this.abortRequested) return "skipped";

      const curAttempt = attempts + 1 + attemptRun;
      const model = this.modelFor(step);

      let result: GatedPhaseResult;
      let firstFailure: string | undefined;
      try {
        result = await this.runOnce(step, ctx, sessionId, iteration, curAttempt, model);
      } catch (err) {
        if (this.abortRequested) return "skipped"; // deliberate abort, not a phase failure
        // Phase-level failure (provider stall / timeout / API error): retry the
        // phase, then escalate instead of letting one stall kill the whole run.
        const msg = err instanceof Error ? err.message : String(err);
        events.emit("log", {
          level: "warn",
          message: `[${step.phase}] attempt ${curAttempt} failed: ${msg}`,
          timestamp: new Date().toISOString(),
        });
        this.recordError(iteration.index, step, curAttempt, sessionId, formatModel(model), msg);
        if (firstFailure === undefined) firstFailure = msg;
        this.persist();
        // A deterministic failure is not a transient one.
        //
        // Found live: four REVIEW attempts 30 ms apart, each failing with the same
        // "Tool result … has empty content". The retry budget exists for a provider
        // stall, a timeout or a 5xx — something a second attempt could survive — and
        // spending it on an error that reproduces in milliseconds only multiplies the
        // failure entries and the billed calls. The backoff starts here and doubles,
        // so a transient fault still gets its retries while a repeatable one surfaces
        // to the human after the first repeat instead of after the fourth.
        if (attemptRun >= 1 && msg === firstFailure) {
          events.emit("log", {
            level: "warn",
            message:
              `[${step.phase}] the same failure repeated on attempt ${curAttempt}; stopping the retries — this is deterministic, not transient`,
            timestamp: new Date().toISOString(),
          });
          attemptRun = this.cfg.maxRetries;
        }
        if (attemptRun < this.cfg.maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_BACKOFF_MS * (attemptRun + 1)));
          continue;
        }
        const decision = await this.requestDecision({
          id: crypto.randomUUID(),
          kind: "gate-blocked",
          iteration: iteration.index,
          phase: step.phase,
          attempt: curAttempt,
          message: `Phase ${step.phase} failed (timeout/error): ${msg}. Retry, force-continue, or abort?`,
        });
        if (decision === "abort") {
          this.abortRequested = true;
          return "skipped";
        }
        if (decision === "continue") {
          return "skipped";
        }
        attemptRun = -1; // retry, reset loop
        continue;
      }

      // huginn's own verdicts decide the gate: a read-only violation (REV-001)
      // or a verdict the phase computed structurally (REV-101). Only a phase
      // without one falls back to reading its own status marker, and the judge
      // turn is paid for only when that marker is non-pass or unreadable.
      const structural = resolveStructuralVerdict(result);
      const marker = step.gate === "audit-status" ? parseAuditGateVerdict(result.raw) : undefined;
      let parsed: Verdict | undefined;
      if (!structural) {
        if (step.gate === "spec-audit") {
          parsed = this.gatedVerdict(step.phase, result, parseSpecAuditVerdict(result.raw));
        } else if (step.gate === "validate-step") {
          parsed = this.gatedVerdict(step.phase, result, parseValidateStepVerdict(result.raw));
        }
      }
      const gate = gateDecision({
        gate: step.gate,
        blocking: step.blocking,
        structural,
        auditStatus: marker,
        parsed,
        role: step.role,
      });
      let verdict = gate.verdict;
      if (gate.judge) {
        // The judge turn runs on THIS phase's session, not on whatever is on top
        // of `sessionStack`: inside a concurrent stage two phases are open at
        // once, and `activeSession` is whichever started last — so the judge used
        // to be sent down a session that was still busy with its own audit, and
        // the SDK refused it with "Agent is already processing an invocation".
        const judge = await this.runJudge(step, result, ctx.session, sessionId);
        verdict = mergeAuditVerdict(marker ?? null, judge.status);
      }
      result.verdict = verdict;
      lastGateVerdict = verdict;
      if (resetLastVerdict) this.lastVerdict = verdict;
      const durationMs = new Date(result.finishedAt).getTime() - new Date(result.startedAt).getTime();
      this.record(result, iteration.index, step, curAttempt, durationMs);
      this.persist();

      if (verdict !== "blocked" || !step.blocking) {
        return verdict;
      }

      events.emit("log", {
        level: "warn",
        message: `[${step.phase}] blocked (attempt ${curAttempt})`,
        timestamp: new Date().toISOString(),
      });

      // A signal death is an environment failure, not a failing expectation. The
      // fix rounds exist to change the source, and no source edit can stop a
      // driver crash — so escalate now with an explicit message instead of
      // spending the retry budget on a blind "fix" (see `PhaseOutput.crash`).
      if (result.crash) {
        const crash = result.crash;
        events.emit("log", {
          level: "warn",
          message:
            `[${step.phase}] crashed (${crash.signal}) in \`${crash.command}\` — ` +
            "environment failure, not a source defect; skipping the fix rounds",
          timestamp: new Date().toISOString(),
        });
        const decision = await this.requestDecision({
          id: crypto.randomUUID(),
          kind: "gate-blocked",
          iteration: iteration.index,
          phase: step.phase,
          attempt: curAttempt,
          message:
            `Verification crashed (${crash.signal}): \`${crash.command}\` died from a signal, ` +
            "so no fix round was attempted — this is the environment, not the source. " +
            "Fix the environment (isolate/serialize the test, pin the driver, or drop the " +
            "command from `Verification:`) and retry, force-continue, or abort?",
        });
        if (decision === "abort") {
          this.abortRequested = true;
          return "skipped";
        }
        if (decision === "continue") {
          return "skipped";
        }
        attemptRun = -1; // retry, reset loop
        continue;
      }

      // Blocking → escalate. A first failure of a purely mechanical gate
      // (VERIFY / TEST) is fixed directly by the executor from the console
      // output and the judge's action items (zero thinker tokens). Anything
      // architectural — or any repeat failure — is diagnosed read-only by the
      // thinker first, and the executor then applies that plan.
      if (result.readOnlyViolation) {
        // Retrying (or diagnosing) a read-only violation spends the whole retry
        // budget on a phase that cannot be repaired: the writer is the auditor
        // itself. Fail the iteration once, with the reason, and let the caller
        // decide.
        events.emit("log", {
          level: "warn",
          message:
            `[${step.phase}] read-only violation: a fix round cannot repair a phase that mutated the tree; escalating without retry`,
          timestamp: new Date().toISOString(),
        });
      } else if (attemptRun < this.cfg.maxRetries && step.fixPhase) {
        await this.waitIfPaused();
        if (this.abortRequested) return "skipped";

        const tactical = step.fixPhase === "FIX_VERIFY" || step.fixPhase === "FIX_TEST";
        const direct = tactical && curAttempt === 1;
        // A blocked gate is diagnosed by the THINKER, always.
        //
        // ADR-80 used to skip that for a judge-owned gate that carried a
        // `correctionPlan`, on the theory that re-diagnosing a decision the judge
        // had just made turned a fix into a rewrite. In practice the plan came from
        // a second model call that could also disagree with the verdict itself, and
        // the review's own findings are evidence, not a plan: they say what is
        // wrong, never what to change and how to prove it. The thinker reads the
        // reason, proposes the fix, and the executor applies it.
        const judged = false;
        // The evidence of the previous fix attempt travels with a re-run: a second
        // judge round must see what the executor actually did, not the same
        // report twice (ADR-80). Read from the report the fix turn persisted, so
        // the evidence is the artifact on disk, not a re-rendered summary.
        const attemptEvidence = this.previousAttemptEvidence(iteration.index, step, curAttempt);
        let remediation: Remediation = {
          actionItems: result.actionItems,
          ...(result.correctionPlan ? { correctionPlan: result.correctionPlan } : {}),
        };
        if (!direct && !judged) {
          const diagnosed = await this.runDiagnosis(
            step,
            ctx,
            iteration,
            curAttempt,
            `${result.raw}${attemptEvidence}`,
            result.actionItems,
          );
          remediation = {
            plan: diagnosed.plan,
            actionItems: result.actionItems,
            ...(result.correctionPlan ? { correctionPlan: result.correctionPlan } : {}),
          };
        }

        events.emit("phaseStart", {
          iteration: iteration.index,
          totalIterations: this.plan.iterations.length,
          iterationTitle: sanitizeTerminalText(iteration.title),
          phase: step.fixPhase,
          attempt: curAttempt,
          model: formatModel(this.models.executor),
          startedAt: new Date().toISOString(),
        });
        const fixPhase = step.fixPhase;
        const fixRes = await this.withPhaseSession(
          ctx,
          iteration,
          fixPhase,
          this.models.executor,
          async (fixCtx) => {
            if (fixPhase === "FIX_SPEC") return fixSpec(fixCtx, result.raw, remediation);
            if (fixPhase === "FIX_SECURITY") return fixSecurity(fixCtx, result.raw, remediation);
            return fixFindings(fixCtx, step.fixLabel, result.raw, undefined, remediation);
          },
        );
        const fixKey = this.attemptKey(iteration.index, fixPhase);
        this.state.phaseAttempts[fixKey] = (this.state.phaseAttempts[fixKey] ?? 0) + 1;
        this.recordFix(fixRes, iteration.index, step, curAttempt, formatModel(this.models.executor));
        this.persist();
        continue;
      }

      // supervised mode: pause at every non-pass gate for a human decision
      if (this.cfg.mode === "supervised" && verdict === "blocked") {
        const decision = await this.requestDecision({
          id: crypto.randomUUID(),
          kind: "gate-blocked",
          iteration: iteration.index,
          phase: step.phase,
          attempt: curAttempt,
          message: `Gate ${step.phase} is blocked. Retry (thinker diagnosis → executor), force-continue, or abort?`,
        });
        if (decision === "abort") {
          this.abortRequested = true;
          return "skipped";
        }
        if (decision === "continue") {
          return "skipped";
        }
        // retry: reset retry budget and loop again
        // (allows the human to keep fixing manually then re-running)
        attemptRun = -1;
        continue;
      }

      // out of retries in auto mode → escalate
      const decision = await this.requestDecision({
        id: crypto.randomUUID(),
        kind: "gate-blocked",
        iteration: iteration.index,
        phase: step.phase,
        attempt: curAttempt,
        message: `Gate ${step.phase} still blocked after ${this.cfg.maxRetries} fix attempts (${this.cfg.mode} mode). Retry, force-continue, or abort?`,
      });
      if (decision === "abort") {
        this.abortRequested = true;
        return "skipped";
      }
      if (decision === "continue") {
        return "skipped";
      }
      attemptRun = -1; // retry, reset loop
    }
    // The retry budget is exhausted and the loop fell through: report the last
    // verdict the gate produced instead of leaving the caller with nothing.
    return lastGateVerdict ?? this.lastVerdict ?? "blocked";
  }

  /**
   * The judge turn: a structured read of a non-pass report. The role already
   * stated its verdict, so the only new information is the action items the
   * remediation turn consumes.
   */
  private async runJudge(
    step: PipelineStep,
    result: GatedPhaseResult,
    /**
     * The session the phase itself ran on. Passed in rather than read from the
     * stack because a concurrent stage has several sessions open: the judge must
     * speak through its own phase's session, which is idle by the time the gate
     * is decided, or a second invocation races the audit still in flight.
     */
    phaseSession: RuntimeSession | undefined,
    sessionId: string,
  ): Promise<Awaited<ReturnType<typeof judgePhase>>> {
    const session = phaseSession ?? this.activeSession;
    if (!session) {
      throw new Error("No agent session available for judge phase");
    }
    const judgeModel = formatModel(this.models.judge);
    // Read the increment from the repository before judging it (ADR-80): a judge
    // that only sees the author's report is reviewing a review. The evidence is
    // collected here, from the same worktree the phase ran in, and bounded.
    const evidence = formatJudgeEvidence(
      collectJudgeEvidence({
        // The judge reads the tree the audit ran against: the sandbox worktree
        // when the iteration is sandboxed, the project otherwise.
        projectPath: this.currentDirectory ?? this.cfg.projectPath,
        ...(this.currentBaseCommit ? { baseCommit: this.currentBaseCommit } : {}),
      }),
    );
    const judge = await judgePhase(
      session,
      // The judge turn is the judge's own role; it used to run on the executor
      // because there was no other model to run it on (ADR-80).
      this.models.judge,
      step.phase,
      result.raw,
      MAX_JUDGE_ACTION_ITEMS,
      this.cfg.phaseTimeoutMs,
      evidence,
    );
    // Keep the structured items for the remediation turn instead of discarding
    // them and forcing the fixer to re-read the prose. The plan travels with
    // them: it is what the executor applies item by item (ADR-80).
    if (judge.actionItems.length > 0) result.actionItems = judge.actionItems;
    if (judge.correctionPlan) result.correctionPlan = judge.correctionPlan;
    if (!judge.parsed) {
      events.emit("log", {
        level: "warn",
        message: `[judge ${step.phase}] judge output was unparseable; fail-closed verdict: ${judge.status}`,
        timestamp: new Date().toISOString(),
      });
    }
    events.emit("log", {
      level: "info",
      message: `[judge ${step.phase}] (${judgeModel}) ${judge.summary}`,
      timestamp: new Date().toISOString(),
    });
    return judge;
  }

  /**
   * Gates fail closed: a report with no parseable verdict marker (empty,
   * truncated, or hallucinated output) is treated as BLOCKED rather than
   * silently passed, and the decision is surfaced in the log stream.
   */
  private gatedVerdict(phase: PhaseName, result: PhaseResult, parsed: Verdict | null): Verdict {
    if (parsed !== null) return parsed;
    events.emit("log", {
      level: "warn",
      message:
        `[${phase}] report had no parseable verdict marker; fail-closed → BLOCKED. ` +
        `Inspect ${result.reportPath ?? "the raw report"}.`,
      timestamp: new Date().toISOString(),
    });
    return "blocked";
  }

  private async runOnce(
    step: PipelineStep,
    ctx: PhaseContext,
    sessionId: string,
    iteration: Iteration,
    attempt: number,
    model: Models[keyof Models],
  ): Promise<GatedPhaseResult> {
    const startedAt = new Date().toISOString();
    // REV-001: a read-only phase must not touch the repository. Snapshot a hash
    // of the working tree around the step and fail closed if it moved — the
    // guarantee is enforced here, not by the agent's own permission
    // configuration. Best-effort by construction: see `treeHash` for what the
    // signature cannot see (write-and-restore, writes outside the hashed work
    // tree, ignored paths) and {@link readOnlyTreeViolation} for why a missing
    // signature blocks instead of passing.
    const before = step.readOnly ? treeHash(ctx.projectPath) : undefined;
    const res = await step.fn(ctx);
    const readOnlyViolation =
      step.readOnly === true &&
      readOnlyTreeViolation(before, treeHash(ctx.projectPath));
    // Fail closed on an empty EXECUTE result: `session.prompt` can resolve on
    // a step boundary (e.g. a reasoning-only turn) while the build agent is
    // still working, yielding a report with no output. That must never count
    // as a pass — throw before any (empty) report artifact is persisted.
    if (step.phase === "EXECUTE" && res.text.trim() === "") {
      throw new Error("EXECUTE produced an empty report (the build agent returned no output)");
    }
    const finishedAt = new Date().toISOString();
    const durationMs = new Date(finishedAt).getTime() - new Date(startedAt).getTime();

    const reportText = readOnlyViolation
      ? this.readOnlyViolationReport(step.phase, res.text)
      : res.text;
    // Phase output is model output that echoes repository content: strip terminal
    // escapes at the boundary where it is persisted in `.harness` (and rendered
    // from there into PROGRESS.md) so nothing reachable from here can control a
    // terminal (SEC-004).
    const persistedText = sanitizeTerminalText(reportText);
    const reportPath = writeReport(this.cfg.projectPath, iteration.index, step.phase, attempt, persistedText);
    const result: GatedPhaseResult = {
      iteration: iteration.index,
      phase: step.phase,
      attempt,
      model: formatModel(model),
      sessionId,
      messageId: res.messageId,
      summary: persistedText.slice(0, SUMMARY_MAX_LENGTH),
      raw: reportText,
      reportPath,
      startedAt,
      finishedAt,
      // A read-only violation wins over the phase's own structured verdict.
      ...(readOnlyViolation
        ? { forcedVerdict: "blocked" as Verdict, readOnlyViolation: true }
        : res.authoritativeVerdict
          ? { authoritativeVerdict: res.authoritativeVerdict }
          : {}),
      ...(res.crash && !readOnlyViolation ? { crash: res.crash } : {}),
    };
    events.emit("phaseEnd", { result, durationMs });
    return result;
  }

  /**
   * A read-only phase mutated the working tree (REV-001). Log the violation and
   * build the fail-closed report huginn records instead of the phase's output.
   * Nothing is reverted — blocking is the whole response, so the caller's own
   * edits are never destroyed.
   */
  private readOnlyViolationReport(phase: PhaseName, output: string): string {
    const message = `[${phase}] read-only phase modified the working tree; fail-closed → BLOCKED`;
    events.emit("log", {
      level: "warn",
      message,
      timestamp: new Date().toISOString(),
    });
    return [
      `# ${phase} — read-only violation`,
      "",
      message,
      "",
      "This phase is read-only (REV-001): it must not create, modify or delete",
      "repository files. The working tree changed while it ran, so its output is",
      "discarded and the phase is treated as BLOCKED. No changes were reverted.",
      "",
      "## Phase output (untrusted, discarded)",
      output,
    ].join("\n");
  }

  private record(
    result: PhaseResult & { raw: string },
    iteration: number,
    step: PipelineStep,
    attempt: number,
    durationMs?: number,
  ): void {
    const entry: HistoryEntry = {
      iteration,
      phase: step.phase,
      attempt,
      verdict: result.verdict,
      // A warning continues, so nothing would ever look at what it complained
      // about: the findings travelled in the report prose and died there. Keep
      // them on the record, so a later phase or session can act on them.
      ...(result.verdict === "warning" ? { findings: findingsOf(result.raw) } : {}),
      model: result.model,
      sessionId: result.sessionId,
      messageId: result.messageId,
      // The summary is persisted in `.harness/state.json` and rendered into
      // PROGRESS.md, so model-derived text is sanitized here too (SEC-004).
      summary: sanitizeTerminalText(result.summary),
      reportPath: result.reportPath,
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
    };
    this.state.history.push(entry);
    this.state.phaseAttempts[this.attemptKey(iteration, step.phase)] = attempt;
    this.emitVerdict(iteration, step.phase, result.verdict ?? "warning", attempt, durationMs);
  }

  private emitVerdict(iteration: number, phase: PhaseName, verdict: Verdict, attempt: number, durationMs?: number): void {
    events.emit("verdict", { iteration, phase, verdict, attempt, durationMs });
  }

  private recordSkippedSpecAudit(
    iteration: Iteration,
    reason: "greenfield" | "unchanged",
    docHash: string,
  ): void {
    const now = new Date().toISOString();
    const model = formatModel(this.models.executor);
    const lastIteration = this.state.specAudit?.iteration;
    const shortHash = docHash.slice(0, 8);
    const message =
      reason === "greenfield"
        ? "[SPEC_AUDIT] skipped — no implementation code to audit (greenfield)"
        : `[SPEC_AUDIT] skipped — spec/adr/plan unchanged since the audit in iteration ${lastIteration ?? "?"} (doc ${shortHash})`;
    const summary =
      reason === "greenfield"
        ? "Skipped — no implementation code to audit (greenfield)."
        : `Skipped — spec/adr/plan unchanged since the audit in iteration ${lastIteration ?? "?"} (doc ${shortHash}).`;
    events.emit("phaseStart", {
      iteration: iteration.index,
      phase: "SPEC_AUDIT",
      attempt: 1,
      model,
    });
    events.emit("log", { level: "info", message });
    const entry: HistoryEntry = {
      iteration: iteration.index,
      phase: "SPEC_AUDIT",
      attempt: 1,
      verdict: "skipped",
      model,
      sessionId: "",
      messageId: "",
      summary,
      startedAt: now,
      finishedAt: now,
    };
    this.state.history.push(entry);
    // a skip is not an attempt: leave phaseAttempts untouched so a later real
    // audit on resume still starts at attempt 1.
    this.emitVerdict(iteration.index, "SPEC_AUDIT", "skipped", 1);
    events.emit("phaseEnd", {
      result: {
        iteration: iteration.index,
        phase: "SPEC_AUDIT",
        attempt: 1,
        verdict: "skipped",
        model,
        sessionId: "",
        messageId: "",
        summary: entry.summary,
        raw: "",
        startedAt: now,
        finishedAt: now,
      },
    });
  }

  /**
   * Ask the thinker which declared-concurrent stages to overlap (ADR-80).
   *
   * The call is optional by design: `--no-orchestrate`, a profile with nothing
   * concurrent, an `--only-phase` debug run, or a thinker that fails or answers
   * something unusable all fall back to the static policy, which is exactly what
   * huginn did before the role existed. The orchestrator can therefore only ever
   * *narrow* what the graph allows, never widen it.
   */
  private async orchestrate(
    iteration: Iteration,
    stages: StagePlan[],
  ): Promise<ReturnType<typeof staticPlan>> {
    const fallback = staticPlan(stages);
    if (this.cfg.orchestrate === false) {
      events.emit("log", {
        level: "info",
        message: `${describeOrchestration(fallback, this.cfg.profile)} — disabled for this run`,
        timestamp: new Date().toISOString(),
      });
      return fallback;
    }
    // Nothing to decide: with no declared-concurrent stage, or exactly one, the
    // answer is already fixed by the graph — the only thing the orchestrator
    // could do is switch concurrency *off*, which is a decision the user makes
    // with `--no-orchestrate`, not one worth a model turn on every iteration.
    // Paying the thinker to confirm a single legal option is waste, and a turn
    // per iteration before SPEC_AUDIT is a cost every run would carry.
    const choices = stages.filter((stage) => stage.concurrent).length;
    // `--orchestrate` (explicit `true`) asks anyway: a user who turned the role on
    // for a profile with a single legal overlap wants the thinker's reasoning in
    // the log and the receipt, and is paying for it knowingly.
    const forceAsk = this.cfg.orchestrate === true;
    if ((choices < 2 && !forceAsk) || this.cfg.onlyPhase) return fallback;

    const prompt = orchestrationPrompt(stages, {
      iteration: iteration.index,
      title: iteration.title,
      ...(iteration.goal ? { goal: iteration.goal } : {}),
      ...(this.cfg.profile ? { profile: this.cfg.profile } : {}),
    });

    let answer: ReturnType<typeof parseOrchestrationAnswer> = {};
    try {
      const res = await this.withPhaseSession(
        { ...this.phaseContextForPrompt() },
        iteration,
        "ORCHESTRATE",
        this.models.thinker,
        (scopedCtx) => scopedCtx.session!.prompt({ text: prompt, model: formatModel(this.models.thinker) }),
        "thinker",
      );
      answer = parseOrchestrationAnswer(extractJson(res.text));
    } catch (err) {
      events.emit("log", {
        level: "warn",
        message: `[orchestrator] the thinker could not answer (${
          err instanceof Error ? err.message : String(err)
        }); using the profile's own policy`,
        timestamp: new Date().toISOString(),
      });
      return fallback;
    }

    const plan = applyOrchestration(stages, answer, "thinker");
    events.emit("log", {
      level: "info",
      message: describeOrchestration(plan, this.cfg.profile) +
        (plan.rationale ? ` — ${plan.rationale}` : ""),
      timestamp: new Date().toISOString(),
    });
    return plan;
  }

  /**
   * The minimal context an ORCHESTRATE turn needs.
   *
   * The session is opened per prompt and closed again, so the context only has to
   * name the directory and the project: nothing in the prompt reads the issue's
   * spec or diff.
   */
  private phaseContextForPrompt(): PhaseContext {
    return {
      session: undefined,
      sessionId: "",
      models: this.models,
      projectPath: this.cfg.projectPath,
      directory: this.cfg.projectPath,
      iteration: { index: 0, title: "", prompt: "", startLine: 0 },
      specPath: this.cfg.specPath,
      adrPath: this.cfg.adrPath,
      planPath: this.cfg.planPath,
      modules: [],
      phaseTimeoutMs: this.cfg.phaseTimeoutMs,
    };
  }

  /**
   * Run a stage of adjacent read-only audits concurrently (ADR-80).
   *
   * The contract is narrow on purpose:
   *
   * - Only steps the graph marked concurrent reach here, and those are exactly
   *   the ones whose `readOnly` guard is enforced at runtime. A step that writes
   *   is a stage of its own and never overlaps.
   * - Every step still opens its own session and gets its own role model.
   * - The stage *drains*: all verdicts are collected, then a blocked verdict
   *   blocks the iteration exactly as a sequential step would. Ordering between
   *   the steps is irrelevant because none of them can write.
   * - The resume cursor names every phase in flight, so a run killed mid-stage
   *   restarts the whole stage instead of half of it.
   */
  private async runConcurrentStage(
    entries: Array<{ step: PipelineStep; index: number }>,
    ctx: PhaseContext,
    sessionId: string,
    iteration: Iteration,
    verdicts: Array<{ phase: PhaseName; verdict?: Verdict }>,
  ): Promise<void> {
    const phases = entries.map(({ step }) => step.phase);
    events.emit("log", {
      level: "info",
      message: `[concurrency] running ${phases.join(" + ")} concurrently (read-only, no gate reordered)`,
      timestamp: new Date().toISOString(),
    });

    // The cursor names the whole stage: a kill mid-way must restart all of it,
    // because "SECURE_CHECK finished, REVIEW did not" is not a state the next
    // run can trust when both audits read the same tree.
    if (!this.cfg.onlyPhase) {
      this.state.resume = {
        iteration: iteration.index,
        phase: phases[0]!,
        phases,
        at: new Date().toISOString(),
      };
      this.persist();
    }

    const members = Promise.allSettled(
      entries.map(async ({ step }) => {
        const verdict = await this.runPhaseIsolated(step, ctx, iteration);
        return { phase: step.phase, verdict };
      }),
    );

    // An abort must not wait for the stage to drain. A driver that cannot be
    // interrupted promptly (a guest CLI that never returns, a provider that stops
    // answering) would otherwise hold the whole run hostage: Esc set
    // `abortRequested`, but `Promise.allSettled` below still awaited every member,
    // which is exactly "I pressed Esc and nothing happened". The members keep
    // running in the background until their own interrupt lands; the run moves on.
    const abortedEarly = await new Promise<true | null>((resolve) => {
      if (this.abortRequested) return resolve(true);
      this.abortWaiters.add(() => resolve(true));
      void members.then(() => resolve(null));
    });
    this.abortWaiters.clear();
    if (abortedEarly || this.abortRequested) {
      // Do not leave the stage's promise unhandled: its members still reject when
      // their interrupts land.
      void members.catch(() => undefined);
      // A deliberate abort is not a failed audit. The interrupt rejects each
      // member's `prompt`, so without this an Esc during a concurrent stage was
      // reported as "[concurrency] a concurrent audit failed: the turn was
      // interrupted", and the stage recorded a BLOCKED verdict for a gate nobody
      // judged.
      this.persist();
      return;
    }
    const settled = await members;

    let blocked = false;
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        // A rejected member is a phase error, not a verdict: it must not be
        // silently dropped, or a crashed audit would look like a passing one.
        const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        events.emit("log", {
          level: "warn",
          message: `[concurrency] a concurrent audit failed: ${reason}`,
          timestamp: new Date().toISOString(),
        });
        blocked = true;
        continue;
      }
      const { phase, verdict } = outcome.value;
      verdicts.push({ phase, verdict });
      if (verdict === "blocked") blocked = true;
    }

    // The stage's combined verdict is the most blocking one it produced: a
    // concurrent pair cannot pass the iteration if either audit blocked.
    this.lastVerdict = blocked ? "blocked" : "pass";
    this.state.currentPhase = phases[phases.length - 1]!;

    if (!this.abortRequested && !blocked && this.state.resume) {
      this.state.resume = undefined;
      this.persist();
    }
  }

  /**
   * One step of a concurrent stage: its body, its session and its world-change
   * note, without touching the engine's own cursors.
   */
  private async runPhaseIsolated(
    step: PipelineStep,
    ctx: PhaseContext,
    iteration: Iteration,
  ): Promise<Verdict> {
    try {
      return await this.withPhaseSession(
        ctx,
        iteration,
        step.phase,
        this.modelFor(step),
        (scopedCtx, scopedId) => this.runPhaseBody(step, scopedCtx, scopedId, iteration, true),
        step.role ?? "executor",
      );
    } finally {
      this.noteWorldChanges(iteration.index, step.phase);
    }
  }

  /**
   * What the previous fix attempt reported, as a bounded prompt paragraph.
   *
   * A retry that re-sends the same findings makes the second round a repeat of
   * the first: the executor is asked to fix work it may already have changed, and
   * the judge sees no evidence of the attempt. This reads the fix turn's own
   * persisted report (the artifact, not a re-rendered summary) and bounds it, so
   * the retry prompt names what was done. Absent on a first attempt, and absent
   * when the report cannot be read — never a failed phase.
   */
  private previousAttemptEvidence(
    iterationIndex: number,
    step: PipelineStep,
    curAttempt: number,
  ): string {
    if (curAttempt <= 1 || !step.fixPhase) return "";
    try {
      const fixAttempt = Math.max(1, curAttempt - 1);
      const candidates = [
        join(reportsDir(this.cfg.projectPath), `${String(iterationIndex).padStart(2, "0")}-${step.fixPhase}-${fixAttempt}.md`),
        join(reportsDir(this.cfg.projectPath), `${String(iterationIndex).padStart(2, "0")}-${step.phase}-${fixAttempt}.md`),
      ];
      const found = candidates.find((candidate) => existsSync(candidate));
      if (!found) return "";
      const body = readFileSync(found, "utf8").trim();
      if (body === "") return "";
      const bounded = body.length > 4_000 ? `${body.slice(0, 4_000)}\n...[truncated]` : body;
      return `\n\n## Previous attempt (from ${basename(found)})\n${bounded}`;
    } catch {
      return "";
    }
  }

  /**
   * Ask the architect (`thinker`) to root-cause a blocked gate in READ-ONLY
   * mode, under the same worker-tree guard the auditors use.
   *
   * The diagnosis is persisted to `.harness/reports/II-FIX_*-N-diagnosis.md` and
   * recorded as its own history entry naming the real thinker model, so the model
   * that reasoned and the executor that edits are both auditable. A tree
   * mutation discards the plan (the architect cannot be trusted after writing)
   * and the executor falls back to the raw report + action items.
   */
  private async runDiagnosis(
    step: PipelineStep,
    ctx: PhaseContext,
    iteration: Iteration,
    attempt: number,
    report: string,
    actionItems: string[] | undefined,
  ): Promise<{ plan?: string; reportPath?: string }> {
    const fixPhase = step.fixPhase;
    if (!fixPhase) return {};

    const before = treeHash(ctx.projectPath);
    let res: { text: string; messageId: string };
    try {
      res = await this.withPhaseSession(ctx, iteration, `${fixPhase} diagnosis`, this.models.thinker, (diagnosisCtx) =>
        diagnoseFindings(diagnosisCtx, step.fixLabel, report, undefined, actionItems),
      );
    } catch (err) {
      events.emit("log", {
        level: "warn",
        message: `[${fixPhase}] diagnosis failed (${
          err instanceof Error ? err.message : String(err)
        }); the executor will fix from the report`,
        timestamp: new Date().toISOString(),
      });
      return {};
    }

    const violation = readOnlyTreeViolation(before, treeHash(ctx.projectPath));
    const text = violation ? this.readOnlyViolationReport(fixPhase, res.text) : res.text;
    const reportPath = writeReport(
      this.cfg.projectPath,
      iteration.index,
      fixPhase,
      attempt,
      sanitizeTerminalText(text),
      "-diagnosis",
    );
    this.recordFix(
      { text, messageId: res.messageId },
      iteration.index,
      step,
      attempt,
      formatModel(this.models.thinker),
      { reportPath, label: "Diagnosis", emitLifecycle: false },
    );
    if (violation) {
      events.emit("log", {
        level: "warn",
        message: `[${fixPhase}] read-only violation during diagnosis; its remediation plan was discarded`,
        timestamp: new Date().toISOString(),
      });
      return { reportPath };
    }
    return { plan: res.text, reportPath };
  }

  private recordFix(
    res: { text: string; messageId: string },
    iteration: number,
    step: PipelineStep,
    attempt: number,
    model: string,
    opts: { reportPath?: string; label?: string; emitLifecycle?: boolean } = {},
  ): void {
    if (!step.fixPhase) return;
    const now = new Date().toISOString();
    const prefix = opts.label ? `${opts.label}: ` : "";
    const entry: HistoryEntry = {
      iteration,
      phase: step.fixPhase,
      attempt,
      model,
      sessionId: "",
      messageId: res.messageId,
      summary: sanitizeTerminalText(`${prefix}${res.text}`).slice(0, SUMMARY_MAX_LENGTH),
      // A fix or diagnosis turn *ran*, and the history is what the console reads to
      // label the last result. Leaving this undefined made a diagnosis the most
      // recent entry with no verdict at all, so the panel said `verdict: n/a` — the
      // one thing a reader takes as "the run does not know what happened". A turn
      // that is bookkeeping over a gate the gate already judged is a `pass`: it
      // completed, and it never overrides the gate's own verdict.
      verdict: "pass",
      ...(opts.reportPath ? { reportPath: opts.reportPath } : {}),
      startedAt: now,
      finishedAt: now,
    };
    this.state.history.push(entry);
    // A diagnosis is recorded for traceability only; the application turn owns
    // the UI row and its verdict.
    if (opts.emitLifecycle === false) return;
    // A finished fix phase must terminate its UI row: runPhase already emitted
    // `phaseStart` for the FIX phase, so close the loop with a pass verdict.
    this.emitVerdict(iteration, step.fixPhase, "pass", attempt);
    events.emit("phaseEnd", {
      result: {
        iteration,
        phase: step.fixPhase,
        attempt,
        verdict: "pass",
        model: entry.model,
        sessionId: "",
        messageId: res.messageId,
        summary: entry.summary,
        raw: res.text,
        startedAt: now,
        finishedAt: now,
      },
    });
  }

  private recordError(
    iteration: number,
    step: PipelineStep,
    attempt: number,
    sessionId: string,
    model: string,
    message: string,
  ): void {
    const now = new Date().toISOString();
    const reason = sanitizeTerminalText(message);
    const reportPath = writeReport(
      this.cfg.projectPath,
      iteration,
      step.phase,
      attempt,
      `# ${step.phase} — attempt ${attempt} (error)\n\n${reason}\n`,
    );
    const entry: HistoryEntry = {
      iteration,
      phase: step.phase,
      attempt,
      // A phase that THREW produced no verdict: no gate ran, nobody judged the
      // increment. Recording `blocked` invented four identical judgments out of one
      // failing call (found live: four REVIEW "blocked" attempts 30 ms apart, when
      // the phase was failing before it ever reached the model). The history now
      // says what happened — an error — and the verdict stays absent.
      model,
      sessionId,
      messageId: "",
      summary: sanitizeTerminalText(`Phase ${step.phase} errored: ${message}`).slice(
        0,
        SUMMARY_MAX_LENGTH,
      ),
      reportPath,
      startedAt: now,
      finishedAt: now,
    };
    this.state.history.push(entry);
    this.state.phaseAttempts[this.attemptKey(iteration, step.phase)] = attempt;
    events.emit("verdict", {
      iteration,
      phase: step.phase,
      verdict: "blocked",
      attempt,
    });
  }
}
