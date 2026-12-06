#!/usr/bin/env bun
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveRoleAgents } from "./engine/roles";
import chalk from "chalk";
import {
  DEFAULT_EXECUTOR_MODEL,
  DEFAULT_THINKER_MODEL,
  describeModelSources,
  loadConfigLayers,
  resolveModelsFromConfig,
  type PermissionMode,
  type RunConfig,
  type UserConfig,
} from "./config";
import { MAIN_PHASES, type PhaseName } from "./engine/types";
import {
  DEFAULT_PROFILE,
  isProfileName,
  parseProfileAdvice,
  PROFILE_NAMES,
  PROFILE_PHASES,
  profileMismatchNote,
  type ProfileName,
} from "./engine/profiles";
import { loadPlan } from "./plan/parser";
import {
  loadState,
  freshState,
  computePlanHash,
  clearStaleHarness,
} from "./state/store";
import { CycleEngine } from "./engine/cycle";
import { gitRepoState, probeGitRepo } from "./engine/diff";
import { ensureGitRepository } from "./engine/gitRepo";
import { events } from "./engine/engineEvents";
import { printBanner, type BannerInfo } from "./banner";
import { runPlanMode } from "./engine/planMode";
import pkg from "../package.json";
import { LiveEngine } from "./engine/liveMode";
import { maybePrintUpdateReminder } from "./update";
import { resolveAgent, getEnginePort, subprocessPermissionMessage } from "./engine/agent/index.js";
import type { RuntimePort } from "./engine/agent/port.js";
import type { AgentTarget } from "./agents/integrator.js";
import { handleMemoryCommand, handleMcpCommand } from "./commands/memory";
import { handleConfigCommand } from "./commands/config";
import { handleCheckCommand } from "./commands/check";
import { handleRuntimeCommand } from "./commands/runtime";
import { handleReportCommand } from "./commands/report";
import { handleStatsCommand } from "./commands/stats";
import { handleDoctorCommand, handleSetupCommand } from "./commands/setup";
import { handleInitCommand, printInitUsage } from "./commands/init.js";
import { handleInstallCommand } from "./commands/install";
import { latestLiveSession, listLiveSessions, type LiveSession } from "./state/liveSession";
import { sanitizeTerminalText } from "./util/text";
import { checkDocPath } from "./util/docPath";
import {
  describePromotionRetry,
  promotionRepairEligibility,
} from "./engine/promotionRepair";

/**
 * Concise two-tier help (REQ-26 / AC-26.2): the Core commands and the flags a
 * new developer actually needs, with a pointer to {@link usage} for the full
 * reference. `huginn --help` prints this; `huginn --help --all` prints
 * {@link usage}. The Core list is a *subset* of the full reference — the
 * drift-guard test in `test/commands/init.test.ts` asserts every token listed
 * here also exists in {@link usage}.
 */
export function usageCore(): string {
  return `huginn — the raven that thinks, builds, and remembers.
Orchestrator for the opencode spec→commit cycle.

Usage:
  huginn "<idea>"      live-first default: refine the idea, draft the docs, approve, build
  huginn <command>     run an explicit command (see "Core commands")

Core commands:
  live     interactive refinement + autonomous execution in one dashboard
  run      execute the build cycle against plan.md/spec.md/adr.md
  promote  recover a failed sandbox promotion (--retry, or --repair for a conflict)
  init     guided onboarding: agent, models, Muninn MCP and .huginn/config.json
  setup    register the Muninn MCP + rules with Cursor, Claude, OpenCode, Devin, …
  doctor   diagnose the local environment, providers and Muninn database
  stats    summarize the recorded runs, read-only

Examples:
  huginn "add a checkout flow with Stripe"    live-first build from an idea
  huginn init                                 configure this repository
  huginn run --project . --thinker anthropic/claude-opus-4-5
  huginn doctor                               check the local environment

Common flags:
  --project <path>     target repository                          (default: cwd)
  --thinker <model>    model that plans/orchestrates the cycle    (default: ${DEFAULT_THINKER_MODEL})
  --executor <model>   model that implements and applies fixes    (default: ${DEFAULT_EXECUTOR_MODEL})
  --judge <model>      model that reviews and decides corrections (default: the executor)
  --reasoning <r>=<l>  thinking level per role, e.g. judge=high (repeatable; only where
                       the runtime reports it)
  --orchestrate        the thinker decides which read-only stages overlap
  --no-orchestrate     keep the profile's concurrency policy
  --thinker-agent <a>  runtime the thinker runs on (default: the run's own --agent)
  --executor-agent <a> runtime the executor runs on (default: the run's own --agent)
  --judge-agent <a>    runtime the judge runs on (default: the run's own --agent)
  --agent <target>     runtime: native (huginn owns the loop), opencode, claude, codex, …
  --tui | --headless   interactive dashboard vs stdout logs       (default: tui if TTY)
  --continue, -c       resume the latest live session             (live mode)
  --session <id>       resume the live session with this id       (live mode)
  --list-sessions, -sl list the persisted live sessions and exit  (live mode)
                       store + resume rules: huginn --help --all, "Sessions (live)"
  --force              overwrite existing documents/files
  --yes                accept defaults and never prompt (non-interactive / CI)
  --no-git-init        fail instead of initializing a missing git repository

More:
  huginn --help --all  run this for advanced options: every command, flag and default
`;
}

/**
 * Full reference help: every subcommand, flag and default, plus the model
 * resolution order. Kept byte-stable as the documented `--all` output and the
 * long-form reference other tools and tests rely on.
 */
export function usage(): string {
  return `huginn — the raven that thinks, builds, and remembers.
Orchestrator for the opencode spec→commit cycle.

Usage:
  huginn "<idea>" [flags]     live-first default: refine the idea, draft the docs, approve, build
  huginn run [flags]          explicit build-cycle execution (CI/batch)
  huginn init [--yes] [--skip-setup] [flags]  guided onboarding wizard (agent, models, MCP, config)
  huginn plan --project <repo> --thinker <provider/model> "<idea>" [flags]
  huginn live [flags]         explicit live mode ["<idea>"]
  huginn install              compatibility no-op: agents and step prompts are built in
  huginn memory init [--db <path>] [--project <path>]
  huginn memory search <query> [--category <cat>] [--limit <n>] [--project <path>]
  huginn memory sync [--import] [--file <path>] [--project <path>]
  huginn memory index [files...] [--project <path>] [--db <path>]
  huginn check [files...] [--project <path>]
  huginn setup [--agent <t1,t2|all>] [--installed] [--status] [--dry-run] [--project <path>] [--force]
  huginn doctor [--project <path>] [--home <path>] [--opencode-config-dir <path>]
  huginn stats [--project <path>] [--json]  summarize the recorded runs (read-only)
  huginn report [--project <path>] [--iteration <n>] [--json]  what one receipt proves
  huginn mcp run [--db <path>] [--project <path>]
  huginn config show [--project <path>] [--home <path>]
  huginn config set [--thinker <m>] [--executor <m>] [--global] [--project <path>] [--home <path>]

Default (live-first):
  Running huginn with no known subcommand — including a bare free-text idea such
  as \`huginn "crear módulo de pagos"\` — enters live mode. The project defaults
  to the current working directory and the models are resolved from configuration
  (see "Model resolution" below) instead of requiring flags.

Commands:
  run     execute the build cycle against plan.md/spec.md/adr.md
  promote recover a failed sandbox promotion: --retry re-attempts the integration
          with no model turn, --repair diagnoses and resolves a real conflict in
          the preserved branch, verifies and integrates it
  init    guided onboarding wizard: detects the git repo, package manager and
          agent CLIs, prompts for the default agent and models, registers the
          Muninn MCP with \`setup\` and writes <project>/.huginn/config.json
  plan    use the thinker to draft spec.md, adr.md and plan.md from an idea
  live    interactive refinement + autonomous execution: chat-refine the idea
          (or extend an existing project), draft/update spec.md/adr.md/plan.md,
          approve, then run the build cycles in the same dashboard
  setup   register Muninn MCP + rules with the 13 provisioning targets
  doctor  diagnose the local environment, providers and Muninn database
  stats   summarize what the recorded runs prove: iterations, per-phase verdicts
          and medians, fix rounds, promotion and usage (reads state.json and the
          iteration receipts; writes nothing and never calls a model)
  report  print one iteration's receipt in two lanes -- what the engine ran and
          proved, what a model judged, and which claims it cannot make
  check   verify TypeScript execution contracts and pre-emit diagnostics
  runtime show which runtimes can execute the cycle, and what each one promises
  version print the version and exit (--version, -v)
  install compatibility no-op: the opencode agents and step prompts are built
          into huginn, so there is nothing to install
  memory  query and manage persistent codebase memory (init, search, sync, index)
  mcp     start the Muninn MCP server for agent memory integration (run)
  config  inspect and persist thinker/executor configuration (show, set)

Model resolution (run/live):
  Models are resolved in strict precedence order, first non-empty value wins:
    1. CLI flag          --thinker <m> / --executor <m>
    2. project config    <project>/.huginn/config.json  ({ "thinker", "executor", "agent", "providers" })
    3. user config       ~/.huginn/config.json
    4. environment       HUGINN_THINKER_MODEL / HUGINN_EXECUTOR_MODEL
    5. defaults          thinker: anthropic/claude-opus-4-5
                         executor: opencode/gpt-5.1-codex

Sessions (live):
  A live session is persisted after every turn, so a refinement you stopped can be
  picked up later with its conversation intact. Sessions live in
  <project>/.huginn/live/sessions.json (owner-only, written atomically, and never
  tracked by git).
    huginn live --continue, -c      resume this project's most recently updated session
    huginn live --session <id>      resume one specific session (the strongest request,
                                    it wins over --continue)
    huginn live --list-sessions, -sl  list the persisted sessions and exit 0

  --continue with nothing to continue starts a fresh session and says so; a bare
  --session (no id) fails closed. Sessions are a live-mode surface only: \`run\`
  neither reads nor writes them.

Git repository (run/plan/live):
  The project may be any directory inside a git work tree — a subdirectory and a
  linked worktree both count. A directory outside one is initialized in place
  with a notice: \`git init -b main\`, a default .gitignore when missing, and a
  "chore: initialize repository" bootstrap commit.
  --no-git-init         fail instead of initializing a missing git repository

Required (run):
  --project <path>      git repo being built (must contain plan.md, spec.md, adr.md)  (default: cwd)
  --thinker <m>         orchestrator: diagnoses blockers and plans corrections
  --executor <m>        model that executes and applies fixes (execution, gates, docs, commits)
  --judge <m>           model that reviews and decides what is wrong (REVIEW, SECURE_CHECK);
                        defaults to the executor, which is where those phases ran before

Required (plan):
  --project <path>      git repo where spec.md/adr.md/plan.md will be written
  --thinker <m>         model that drafts the three documents
  <idea>                prompt/idea describing what should be built
  --prompt-file <file>  alternative to <idea> for long prompts (reads the file)

Required (live):
  --project <path>      git repo being built/iterated (docs are drafted if missing)  (default: cwd)
  --thinker <m>         model that refines the idea and drafts the documents
  --executor <m>        model used for the build cycles after approval
  <idea>                optional initial idea; in the TUI you can also type it
                        in the chat and refine it together before /draft
  --prompt-file <file>  alternative to <idea> for long prompts (reads the file)

Optional:
  --plan <file>         default: <project>/plan.md
  --spec <file>         default: <project>/spec.md
  --adr <file>          default: <project>/adr.md
  --force               (plan only) overwrite existing spec.md/adr.md/plan.md
  --profile <id>        Methodology: ${PROFILE_NAMES.join(", ")} (default: huginn)
  --commit <mode>       agent | deterministic (default: deterministic)
  --mode auto|supervised   auto=autonomous with retry budget; supervised=ask at every gate  (default: auto)
  --permissions auto|ask|deny  auto-approve tool permissions  (default: auto)
  --max-retries <n>     fix attempts per blocked gate before escalating  (default: 3)
  --from-iteration <n>  start at iteration n
  --only-phase <name>   run a single phase per iteration (debugging)
  --sandbox             run each iteration in an isolated git worktree sandbox  (default)
  --no-sandbox          run iterations in place (disables worktree sandboxing)
  --no-verify           do not run the plan's Verification: commands before promotion
  --orchestrate         let the thinker decide which read-only stages overlap, even when
                        the profile leaves a single legal choice
  --no-orchestrate      keep the profile's own concurrency policy (no thinker turn)
  --resume              resume from saved state; errors if no saved state exists
                        (an interrupted iteration restarts the step it stopped on,
                         in the sandbox it kept)
  --force-restart       discard saved state and start over
  --ignore-plan-changes resume even if plan.md/spec.md/adr.md changed
  --continue, -c        (live) resume the latest live session of this project
  --session <id>        (live) resume the live session with this id
  --list-sessions, -sl  (live) list the persisted live sessions and exit 0
  --tui | --headless    interactive dashboard vs stdout logs  (default: tui if TTY)
  --port <n>            port for the opencode server  (default: free port)
  --server-timeout <ms> server startup timeout  (default: 60000)
  --phase-timeout <ms>  hard deadline per phase step (0 disables)  (default: 1200000, 20 min)
  --agent <target>      runtime that executes the cycle: native (huginn owns the loop,
                        ADR-77) or a guest agent (opencode, claude, codex, omp, …)
  --choose-model        open the interactive model selector on startup
`;
}

export interface ParsedArgs {
  [key: string]: string | boolean | undefined | string[];
  _command?: string;
  _positional?: string;
  _positionals?: string[];
}

const BOOLEAN_FLAGS = new Set([
  "--yes",
  "--force",
  "--resume",
  // Declared so `huginn --version` never swallows the next argument.
  "--version",
  "-v",
  // Phase 4C: live-session flags. They must be declared here so the parser never
  // treats the next argv entry as their value — `huginn live -c "keep going"`
  // would otherwise swallow the idea into `-c`.
  "--continue",
  "-c",
  "--list-sessions",
  "-sl",
  "--force-restart",
  "--ignore-plan-changes",
  "--tui",
  "--headless",
  "--import",
  "--sandbox",
  "--no-sandbox",
  "--no-verify",
  "--orchestrate",
  "--no-orchestrate",
  "--global",
  "--choose-model",
  "--skip-setup",
  "--no-git-init",
  "--all",
  "--installed",
  "--status",
  "--dry-run",
  "--help",
  "-h",
]);

/**
 * Subcommands that keep explicit routing. Anything else (no command, or a
 * free-text idea positional) is treated as live-first input (REQ-14.4).
 */
const KNOWN_COMMANDS = new Set([
  "run",
  "plan",
  "live",
  "init",
  "install",
  "memory",
  "mcp",
  "check",
  "runtime",
  "setup",
  "doctor",
  "config",
  "promote",
  "stats",
  "report",
]);

export function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = {
    _positionals: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("-") && arg !== "-") {
      const eq = arg.indexOf("=");
      let key = arg;
      let value: string | boolean = true;
      if (eq !== -1) {
        key = arg.slice(0, eq);
        value = arg.slice(eq + 1);
      } else if (!BOOLEAN_FLAGS.has(key)) {
        const next = argv[i + 1];
        if (
          next !== undefined &&
          (!next.startsWith("-") || /^-\d+(\.\d+)?$/.test(next))
        ) {
          value = next;
          i++;
        }
      }
      out[key] = value;
    } else if (out._command === undefined) {
      out._command = arg;
    } else {
      out._positional = arg;
      (out._positionals as string[]).push(arg);
    }
  }
  return out;
}

export function num(v: unknown, fallback: number): number {
  if (typeof v !== "string") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  // clamp so negative values (e.g. --max-retries -1) can never silently skip
  // a phase or invert a loop
  return Math.max(0, n);
}

/**
 * Resolve a path and follow symlinks so that paths huginn embeds in agent
 * prompts match the canonical directory the opencode server resolves. Falls
 * back to `resolve()` when the path does not exist yet (e.g. plan mode before
 * the documents are drafted).
 */
export function canonicalize(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * `canonicalize` for the tracked documents (`--spec`/`--adr`/`--plan`) — H-1.
 *
 * Same job — the path huginn embeds in a prompt must be the canonical one the
 * opencode server resolves — but the **final component is never followed**: a
 * repository can ship `spec.md -> ~/.aws/credentials`, and both the read (into the
 * architect prompt) and the draft write (clobbering the target) would otherwise
 * use it. A symlink there is a clear, fatal error; a path that resolves outside
 * the project (only possible for a project-relative doc through a symlinked parent
 * directory) is refused too. A doc path named explicitly outside the project keeps
 * working, since only its last component is screened (see `util/docPath`).
 *
 * A document that does not exist yet is fine — plan mode creates it.
 */
export function canonicalizeDocPath(p: string, projectPath?: string): string {
  const check = checkDocPath(p, { projectPath, label: "document", action: "read or write" });
  if (!check.ok) {
    console.error(chalk.red(`[huginn] ${check.reason}`));
    process.exit(1);
  }
  return check.path;
}

/**
 * Resolve a tracked document whose conventional name may be lower- or
 * upper-case. An explicit flag wins verbatim; otherwise the existing file is
 * used (`spec.md` first, then `SPEC.md`), and the lower-case path is the
 * default when neither exists (plan mode then creates it).
 */
function resolveTrackedDoc(
  projectPath: string,
  explicit: unknown,
  lowerName: string,
  upperName: string,
): string {
  if (typeof explicit === "string") {
    return canonicalizeDocPath(resolve(join(projectPath, explicit)), projectPath);
  }
  const lower = resolve(join(projectPath, lowerName));
  const upper = resolve(join(projectPath, upperName));
  const chosen = existsSync(lower) || !existsSync(upper) ? lower : upper;
  return canonicalizeDocPath(chosen, projectPath);
}

/**
 * A boolean flag arrives as `true` when it is written bare, but `--flag=false`
 * (and `=0`) reaches us as the raw string "false". Normalize both so an explicit
 * `--no-git-init=false` never switches on the fail-closed mode.
 */
function flagEnabled(value: ParsedArgs[string]): boolean {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized !== "" && normalized !== "false" && normalized !== "0";
  }
  return value === true;
}

/** The only values `--permissions` accepts (REV-2C-004). */
export const PERMISSION_MODES = ["auto", "ask", "deny"] as const;

/**
 * Parse `--permissions`, failing closed on anything outside the allowlist
 * (REV-2C-004): a typo such as `--permissions denn` (or a bare flag left as
 * `true`) must abort, not silently fall back to `auto` — which would be *less*
 * restrictive than the user asked for. Shared by `run` and `runLive` so the two
 * paths can never diverge.
 */
export function resolvePermissions(flag: ParsedArgs[string]): PermissionMode {
  if (flag === undefined) return "auto";
  const value = String(flag);
  if ((PERMISSION_MODES as readonly string[]).includes(value)) return value as PermissionMode;
  console.error(
    `Invalid --permissions "${value}". Valid: ${PERMISSION_MODES.join(", ")}`,
  );
  process.exit(1);
}

/**
 * Fail closed when a subprocess runtime is asked to honour `ask`/`deny`
 * (REV-2C-001). A subprocess CLI closes stdin after the prompt, so it cannot
 * consult huginn mid-turn: starting it auto-approved would silently run *more*
 * permissively than requested. opencode keeps the native subscriber path.
 */
export function assertPermissionModeSupported(runtimeId: string, permissions: PermissionMode): void {
  if (runtimeId === "opencode" || permissions === "auto") return;
  console.error(subprocessPermissionMessage(runtimeId, permissions));
  process.exit(1);
}

/**
 * The same gate for a `RuntimePort`: the driver itself declares whether it can
 * ask mid-turn, so the check no longer needs to know the runtime's name.
 */
function assertPortPermissionModeSupported(runtime: RuntimePort, permissions: PermissionMode): void {
  // Only a runtime with a real callback can honour `ask`/`deny`; `gate` means the
  // policy is fixed up front, which is not an answer to a question asked later.
  if (runtime.capabilities.permissions === "interactive" || permissions === "auto") return;
  console.error(subprocessPermissionMessage(runtime.target ?? runtime.id, permissions));
  process.exit(1);
}

/**
 * Port-neutral provider warning (AC-27.6): when the catalog is non-empty and a
 * configured model's provider is not in it, say so instead of letting the turn
 * fail later. Best-effort, never blocks.
 */
async function warnUnknownProviders(runtime: RuntimePort, cfg: RunConfig): Promise<void> {
  try {
    const catalog = await runtime.listModels();
    const providers = new Set(catalog.models.map((model) => model.provider));
    if (providers.size === 0) return;
    for (const [role, model] of [["thinker", cfg.thinker], ["executor", cfg.executor]] as const) {
      const provider = model.split("/")[0];
      if (provider && !providers.has(provider)) {
        console.warn(
          `[huginn] ${role} model "${model}" uses provider "${provider}", which ${runtime.name} does not report as connected`,
        );
      }
    }
  } catch {
    // discovery is advisory
  }
}

/**
 * Gate every work command (`run`, `plan`, `live`) on a usable git repository
 * (REQ-5). Membership of a work tree is decided by `git rev-parse
 * --is-inside-work-tree`, so being in a subdirectory, a linked worktree or a
 * symlinked checkout no longer aborts with a false "is not a git repository".
 * A directory outside any work tree is initialized in place (branch `main`,
 * `.gitignore`, bootstrap commit) with a notice, unless `--no-git-init` asks for
 * the fail-closed behavior. When git cannot even answer — dubious ownership,
 * permissions, git missing (REV-001) — the command exits instead of mutating a
 * directory we cannot classify.
 */
export function ensureGitRepositoryOrExit(projectPath: string, args: ParsedArgs): void {
  const { state, detail } = probeGitRepo(projectPath);
  if (state === "work-tree") return;
  if (state === "error") {
    console.error(
      `[huginn] could not determine the git repository state at ${projectPath}: ${detail}`,
    );
    process.exit(1);
  }
  if (flagEnabled(args["--no-git-init"])) {
    console.error(`"${projectPath}" is not a git repository.`);
    process.exit(1);
  }
  try {
    ensureGitRepository(projectPath);
  } catch (err) {
    console.error(
      `[huginn] could not initialize a git repository at ${projectPath}: ${(err as Error).message}`,
    );
    process.exit(1);
  }
  if (gitRepoState(projectPath) !== "work-tree") {
    console.error(`[huginn] could not initialize a git repository at ${projectPath}.`);
    process.exit(1);
  }
  console.log(
    chalk.dim(
      `[huginn] initialized a git repository at ${projectPath} (branch main) + .gitignore + initial commit`,
    ),
  );
}

/**
 * A repository is "greenfield" for huginn when it has never run a huginn
 * command: the `.huginn/` directory is created by every stateful command
 * (`init`, `config set`, `memory`, `live`), so its absence is the signal that
 * the developer has not been onboarded yet (AC-26.1, requirement 3).
 */
export function isGreenfieldLaunch(projectPath: string): boolean {
  return !existsSync(join(projectPath, ".huginn"));
}

/**
 * Flags that request no work and no mode (target paths and the
 * non-interactive switch), so a bare first-run launch may still carry them.
 * Kept in sync with {@link BOOLEAN_FLAGS}: each entry is either a boolean
 * switch declared there or a value-taking path flag.
 *
 * Deliberately *not* listed: the Phase 4C live-session flags
 * (`--continue`/`-c`, `--session`, `--list-sessions`/`-sl`). They ask for live
 * work — or at least for a report about it — so a bare launch carrying one must
 * reach `runLive` instead of being replaced by the onboarding wizard.
 */
const BENIGN_BARE_FLAGS = new Set(["--project", "--home", "--opencode-config-dir", "--yes"]);

/**
 * Decide whether a bare live-first invocation should be replaced by the init
 * wizard: only when there is no subcommand at all, no free-text idea
 * positional, no work/mode flag (AC-26.1 scopes onboarding to a *bare* launch)
 * and the target project has never run huginn. An explicit idea, an explicit
 * flag such as `--headless`/`--resume`, or an already configured project keeps
 * the documented live-first behavior.
 */
export function shouldLaunchInit(args: ParsedArgs, projectPath: string): boolean {
  if (args._command !== undefined || args._positional !== undefined) return false;
  if (args["--help"] || args["-h"]) return false;
  for (const key of Object.keys(args)) {
    if (key.startsWith("-") && !BENIGN_BARE_FLAGS.has(key)) return false;
  }
  return isGreenfieldLaunch(projectPath);
}

/** True only on a real interactive terminal and outside CI. */
function isInteractiveTerminal(): boolean {
  return Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY) && !process.env.CI;
}

/**
 * Greenfield launch ergonomics (iteration 24, bullet 3): instead of failing with
 * "not a git repository", an unconfigured repository gets the onboarding wizard
 * (TTY) or a short pointer to `huginn init` (non-interactive). The pointer
 * itself never exits non-zero — it is guidance; on a TTY the delegated wizard
 * still reports a failed step (e.g. MCP registration) through `process.exitCode`
 * (REV-201).
 */
export async function handleGreenfieldLaunch(
  args: ParsedArgs,
  projectPath: string,
  deps: { interactive?: boolean } = {},
): Promise<void> {
  if (deps.interactive ?? isInteractiveTerminal()) {
    // The wizard and the pointer below must name the same directory: forward the
    // canonical path `main()` already resolved both as the `--project` flag (the
    // wizard's first choice, so a raw/relative flag cannot win) and as the
    // `projectPath` default used by a truly bare launch (REV-210).
    await handleInitCommand(
      { ...(args as Record<string, string | boolean | undefined>), "--project": projectPath },
      { projectPath },
    );
    return;
  }
  console.log(
    `[huginn] ${projectPath} has not been set up for huginn yet.\n` +
      `  Run \`huginn init\` to detect your agent CLIs, choose the agent/models and ` +
      `register the Muninn MCP.\n` +
      `  Or pass an idea directly: huginn "<idea>".\n` +
      `  Run \`huginn --help\` for the command overview.`,
  );
}

async function getFreePort(): Promise<number> {
  const net = await import("node:net");
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 4096;
      srv.close(() => resolvePort(port));
    });
  });
}

export async function main(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  const command = args._command;
  // Asked before anything else, and without the banner: `--version` used to fall
  // through to the live-first default and *start an agent*, which is a surprising
  // way to ask a CLI what version it is.
  if (args["--version"] || args["-v"] || command === "version") {
    console.log(`huginn ${pkg.version}`);
    return;
  }
  // Each subcommand owns its `--help` (the handlers already implement it); the
  // global block only answers a bare `--help`, `huginn help`, `init --help` and
  // an unknown command. Intercepting everything made ten help branches dead.
  if (
    command === "help" ||
    ((args["--help"] || args["-h"]) &&
      (command === undefined || command === "init" || !KNOWN_COMMANDS.has(command)))
  ) {
    printBanner({});
    if (command === "init") {
      printInitUsage();
    } else if (args["--all"]) {
      console.log(usage());
    } else {
      console.log(usageCore());
    }
    return;
  }
  if (command === "plan") {
    await runPlan(args);
    return;
  }
  if (command === "init") {
    await handleInitCommand(args as Record<string, string | boolean | undefined>);
    return;
  }
  if (command === "live") {
    await runLive(args);
    return;
  }
  if (command === "install") {
    if (args["--help"] || args["-h"]) {
      printBanner({});
      console.log(usage());
      return;
    }
    // Compatibility no-op (exit 0): the opencode agents and step prompts are
    // built in now, so there is nothing to copy into ~/.config/opencode. Because
    // `install` is a known command, this branch is what keeps it out of the
    // run/plan/live path — which would exit 1 on the missing plan/spec/adr docs.
    handleInstallCommand();
    return;
  }
  if (command === "memory") {
    const positionals = (args._positionals as string[] | undefined) ?? [];
    const subcommand =
      typeof positionals[0] === "string"
        ? positionals[0]
        : (typeof args._positional === "string" ? args._positional : undefined);
    const restPositionals = positionals.slice(1);
    await handleMemoryCommand(
      subcommand,
      args as Record<string, string | boolean | undefined>,
      restPositionals
    );
    return;
  }
  if (command === "mcp") {
    const positionals = (args._positionals as string[] | undefined) ?? [];
    const subcommand =
      typeof positionals[0] === "string"
        ? positionals[0]
        : (typeof args._positional === "string" ? args._positional : undefined);
    await handleMcpCommand(
      subcommand,
      args as Record<string, string | boolean | undefined>
    );
    return;
  }
  if (command === "config") {
    const positionals = (args._positionals as string[] | undefined) ?? [];
    const subcommand =
      typeof positionals[0] === "string"
        ? positionals[0]
        : (typeof args._positional === "string" ? args._positional : undefined);
    await handleConfigCommand(
      subcommand,
      args as Record<string, string | boolean | undefined>
    );
    return;
  }
  if (command === "runtime") {
    const positionals = (args._positionals as string[] | undefined) ?? [];
    const subcommand =
      typeof positionals[0] === "string"
        ? positionals[0]
        : typeof args._positional === "string"
          ? args._positional
          : undefined;
    await handleRuntimeCommand(
      subcommand,
      args as Record<string, string | boolean | undefined>,
    );
    return;
  }
  if (command === "check") {
    const positionals = (args._positionals as string[] | undefined) ?? [];
    const files =
      positionals.length > 0
        ? positionals
        : typeof args._positional === "string" && args._positional !== "check"
          ? [args._positional]
          : [];
    await handleCheckCommand(
      files,
      args as Record<string, string | boolean | undefined>
    );
    return;
  }
  if (command === "setup") {
    await handleSetupCommand(args as Record<string, string | boolean | undefined>);
    return;
  }
  if (command === "doctor") {
    await handleDoctorCommand(args as Record<string, string | boolean | undefined>);
    return;
  }
  if (command === "promote") {
    process.exitCode = await runPromote(args);
    return;
  }
  if (command === "stats") {
    handleStatsCommand(args as Record<string, string | boolean | undefined>);
    return;
  }
  if (command === "report") {
    handleReportCommand(args as Record<string, string | boolean | undefined>);
    return;
  }
  // Live-first default (REQ-14.4): an unknown/absent subcommand — including a
  // free-text idea such as `huginn "crear módulo"` — enters live mode. A bare
  // invocation inside a repository that never ran huginn is the one exception:
  // it onboards through `huginn init` instead of failing (AC-26.1).
  if (command === undefined || !KNOWN_COMMANDS.has(command)) {
    const projectPath = canonicalize(
      typeof args["--project"] === "string" ? args["--project"] : process.cwd(),
    );
    if (shouldLaunchInit(args, projectPath)) {
      await handleGreenfieldLaunch(args, projectPath);
      return;
    }
    await runLive(args, command);
    return;
  }

  if (args["--help"] || args["-h"]) {
    printBanner({});
    console.log(usage());
    return;
  }

  const projectPath = canonicalize(
    typeof args["--project"] === "string" ? args["--project"] : process.cwd()
  );
  const permissions = resolvePermissions(args["--permissions"]);
  const layers = loadConfigLayers(projectPath);
  const { thinker, executor, judge } = resolveModelsFromConfig({
    flagThinker: typeof args["--thinker"] === "string" ? args["--thinker"] : undefined,
    flagExecutor: typeof args["--executor"] === "string" ? args["--executor"] : undefined,
    flagJudge: typeof args["--judge"] === "string" ? args["--judge"] : undefined,
    projectConfig: layers.project,
    userConfig: layers.user,
  });

  ensureGitRepositoryOrExit(projectPath, args);

  const resolvedAgent = await resolveAgent({
    flagAgent: typeof args["--agent"] === "string" ? args["--agent"] : undefined,
    projectConfig: layers.project,
    userConfig: layers.user,
  });

  const cfg: RunConfig = {
    projectPath,
    planPath: resolveTrackedDoc(projectPath, args["--plan"], "plan.md", "PLAN.md"),
    specPath: resolveTrackedDoc(projectPath, args["--spec"], "spec.md", "SPEC.md"),
    adrPath: resolveTrackedDoc(projectPath, args["--adr"], "adr.md", "ADR.md"),
    thinker,
    executor,
    judge,
    reasoning: resolveReasoning(layers, args),
    agent: resolvedAgent,
    mode: args["--mode"] === "supervised" ? "supervised" : "auto",
    profile: resolveProfile(args["--profile"], layers.project.profile ?? layers.user.profile),
    commit: resolveCommit(args["--commit"], layers.project.commit ?? layers.user.commit),
    permissions,
    maxRetries: num(args["--max-retries"], 3),
    fromIteration: typeof args["--from-iteration"] === "string" ? num(args["--from-iteration"], 1) : undefined,
    onlyPhase: typeof args["--only-phase"] === "string" ? validatePhase(args["--only-phase"]) : undefined,
    tui: args["--headless"] ? false : args["--tui"] ? true : process.stdout.isTTY,
    port: num(args["--port"], 0),
    serverTimeoutMs: num(args["--server-timeout"], 60000),
    phaseTimeoutMs: num(args["--phase-timeout"], 20 * 60 * 1000),
    ignorePlanChanges: Boolean(args["--ignore-plan-changes"]),
    chooseModel: Boolean(args["--choose-model"]),
    sandbox: !args["--no-sandbox"],
    verify: args["--no-verify"] ? false : (layers.project.verify ?? layers.user.verify) !== false,
    roleAgents: resolveRoleAgents({
      ...(typeof args["--thinker-agent"] === "string" ? { flagThinkerAgent: args["--thinker-agent"] } : {}),
      ...(typeof args["--executor-agent"] === "string" ? { flagExecutorAgent: args["--executor-agent"] } : {}),
      ...(typeof args["--judge-agent"] === "string" ? { flagJudgeAgent: args["--judge-agent"] } : {}),
      projectConfig: layers.project,
      userConfig: layers.user,
    }),
    // `--orchestrate` forces the thinker's decision even when the graph leaves a
    // single legal overlap; `--no-orchestrate` keeps the profile's own policy.
    orchestrate: args["--no-orchestrate"]
      ? false
      : args["--orchestrate"]
        ? true
        : undefined,
  };

  for (const [name, path] of [
    ["plan", cfg.planPath],
    ["spec", cfg.specPath],
    ["adr", cfg.adrPath],
  ] as const) {
    if (!existsSync(path)) {
      console.error(`Missing ${name} file: ${path}`);
      process.exit(1);
    }
  }

  const plan = loadPlan(cfg.planPath);
  const planHash = computePlanHash([cfg.planPath, cfg.specPath, cfg.adrPath]);
  const existing = loadState(projectPath);
  if (args["--resume"] && !existing) {
    console.error("No saved harness state to resume. Run without --resume to start fresh.");
    process.exit(1);
  }

  let state;
  if (args["--force-restart"]) {
    clearStaleHarness(projectPath);
    state = undefined;
  } else if (existing) {
    if (existing.planHash !== planHash && !cfg.ignorePlanChanges) {
      console.error(
        `Saved harness state does not match the current plan/spec/adr.\n` +
          `  - Pass --force-restart to discard saved progress.\n` +
          `  - Pass --ignore-plan-changes to resume anyway.`,
      );
      process.exit(1);
    }
    state = {
      ...existing,
      models: { thinker, executor, ...(judge ? { judge } : {}) },
      mode: cfg.mode,
    };
  }

  const bannerInfo: BannerInfo = {
    thinker,
    executor,
    projectPath,
    iteration: state ? state.currentIteration : 1,
    totalIterations: plan.iterations.length,
    phase: state ? state.currentPhase : "START",
  };

  const profileNote = (() => {
    try {
      return profileMismatchNote(
        parseProfileAdvice(readFileSync(cfg.planPath, "utf8")),
        cfg.profile ?? DEFAULT_PROFILE,
      );
    } catch {
      // A plan that cannot be read is `run`'s problem elsewhere; this is a note.
      return null;
    }
  })();

  if (!cfg.tui) {
    printBanner(bannerInfo);
    void maybePrintUpdateReminder();
    console.log(
      `[huginn] project=${projectPath}\n` +
        `[huginn] agent=${cfg.agent} thinker=${thinker} executor=${executor} mode=${cfg.mode} profile=${cfg.profile ?? DEFAULT_PROFILE} max-retries=${cfg.maxRetries}\n` +
        `[huginn] iterations=${plan.iterations.length}` +
        (state ? ` (resuming at iteration ${state.currentIteration}, phase ${state.currentPhase})` : ""),
    );
    if (profileNote) console.log(chalk.dim(`[huginn] note: ${profileNote}`));
  } else {
    events.emit("log", {
      level: "info",
      message:
        `project=${projectPath} agent=${cfg.agent} thinker=${thinker} executor=${executor} mode=${cfg.mode} ` +
        `iterations=${plan.iterations.length}` +
        (state ? ` (resuming at iteration ${state.currentIteration}, phase ${state.currentPhase})` : ""),
    });
    if (profileNote) events.emit("log", { level: "warn", message: profileNote });
  }

  if (cfg.port === 0) cfg.port = await getFreePort();

  const runtime = getEnginePort(resolvedAgent, {
    projectPath,
    port: cfg.port,
    serverTimeoutMs: cfg.serverTimeoutMs,
    permissions: cfg.permissions,
  });
  // REV-2C-001: a runtime that cannot ask mid-turn cannot honour ask/deny —
  // refuse to start instead of silently running more permissively than requested.
  assertPortPermissionModeSupported(runtime, cfg.permissions);

  try {
    await runtime.start?.();
  } catch (err) {
    console.error(chalk.red(`[huginn] failed to start ${runtime.name}: ${(err as Error).message}`));
    process.exit(1);
  }

  const serverUrl = runtime.endpoint?.();
  if (serverUrl) {
    if (!cfg.tui) {
      console.log(`${chalk.green("✓")} ${chalk.dim("opencode server ready at")} ${chalk.cyan(serverUrl)}`);
    } else {
      events.emit("log", {
        level: "info",
        message: `opencode server ready at ${serverUrl}`,
      });
    }
  }

  const engine = new CycleEngine({ cfg, plan, state, runtime });
  await warnUnknownProviders(runtime, cfg);

  const cleanup = async (code: number) => {
    await runtime.dispose?.();
    process.exit(code);
  };
  process.on("SIGINT", async () => {
    engine.requestAbort();
    try {
      // Keep the interrupted iteration's sandbox, committed, so the next run can
      // restart the step it was on instead of redoing the whole iteration.
      engine.parkForResume();
    } catch {
      // best-effort
    }
    setTimeout(() => void cleanup(1), 3000).unref();
  });
  process.on("SIGTERM", async () => {
    engine.requestAbort();
    try {
      engine.parkForResume();
    } catch {
      // best-effort
    }
    setTimeout(() => void cleanup(1), 3000).unref();
  });

  try {
    if (cfg.tui) {
      const { runTui } = await import("./tui/app");
      await runTui(
        engine,
        cfg,
        plan.iterations.map((iteration) => iteration.title),
      );
    } else {
      const { runHeadless } = await import("./headless");
      await runHeadless(engine);
    }
    const outcome = engine.getOutcome();
    console.log(
      outcome.reason === "completed"
        ? chalk.green.bold(`\n✨ [huginn] Plan completed successfully!`)
        : outcome.reason === "aborted"
          ? chalk.yellow.bold(`\n🛑 [huginn] Run aborted. State saved for --resume.`)
          : chalk.red.bold(`\n✗ [huginn] Run failed: ${outcome.error}`),
    );
  } catch (err) {
    console.error(chalk.red(`[huginn] fatal: ${(err as Error).message}`));
  } finally {
    await runtime.dispose?.();
  }
}

/**
 * `huginn promote [--retry | --repair]` — recover a failed sandbox promotion
 * (ADR-62).
 *
 * The iteration's commits are on a preserved branch and the primary tree is
 * intact; `--retry` re-attempts the integration deterministically (no model turn)
 * and `--repair` additionally diagnoses and resolves a real integration conflict
 * with the thinker and the executor, re-running the iteration's `Verification:`
 * before promoting. Both refuse when there is no `conflict`/`failed` record, and
 * every failure keeps the branch and exits non-zero.
 */
export async function runPromote(args: ParsedArgs): Promise<number> {
  if (args["--help"] || args["-h"]) {
    printBanner({});
    console.log(
      [
        "Usage: huginn promote [--retry | --repair] [--project <path>]",
        "",
        "  --retry    Re-attempt the integration of the preserved branch (no model turn).",
        "  --repair   Diagnose and repair a real integration conflict (thinker + executor, one attempt).",
        "",
        "Reads .harness/state.json; a promotion record with status conflict|failed is required.",
        "The iteration's commits stay on the preserved branch until the integration succeeds.",
      ].join("\n"),
    );
    return 0;
  }

  const projectPath = canonicalize(
    typeof args["--project"] === "string" ? args["--project"] : process.cwd(),
  );
  const existing = loadState(projectPath);
  const record = existing?.promotion;
  if (!existing || !record || (record.status !== "conflict" && record.status !== "failed")) {
    console.error(
      `[huginn] no failed promotion to recover in ${projectPath}` +
        (record ? ` (last promotion: ${record.status})` : " (no saved harness state)"),
    );
    return 1;
  }

  const planPath = resolveTrackedDoc(projectPath, args["--plan"], "plan.md", "PLAN.md");
  if (!existsSync(planPath)) {
    console.error(`Missing plan file: ${planPath}`);
    return 1;
  }
  const plan = loadPlan(planPath);

  const repair = Boolean(args["--repair"]);
  if (repair) {
    const eligibility = promotionRepairEligibility(record);
    if (!eligibility.ok) {
      console.error(`[huginn] ${eligibility.reason}`);
      return 1;
    }
  }

  const permissions = resolvePermissions(args["--permissions"]);
  const layers = loadConfigLayers(projectPath);
  const { thinker, executor, judge } = resolveModelsFromConfig({
    flagThinker: typeof args["--thinker"] === "string" ? args["--thinker"] : undefined,
    flagExecutor: typeof args["--executor"] === "string" ? args["--executor"] : undefined,
    flagJudge: typeof args["--judge"] === "string" ? args["--judge"] : undefined,
    projectConfig: layers.project,
    userConfig: layers.user,
  });
  const resolvedAgent = await resolveAgent({
    flagAgent: typeof args["--agent"] === "string" ? args["--agent"] : undefined,
    projectConfig: layers.project,
    userConfig: layers.user,
  });

  const cfg: RunConfig = {
    projectPath,
    planPath,
    specPath: resolveTrackedDoc(projectPath, args["--spec"], "spec.md", "SPEC.md"),
    adrPath: resolveTrackedDoc(projectPath, args["--adr"], "adr.md", "ADR.md"),
    thinker,
    executor,
    judge,
    reasoning: resolveReasoning(layers, args),
    agent: resolvedAgent,
    mode: "auto",
    profile: resolveProfile(args["--profile"], layers.project.profile ?? layers.user.profile),
    commit: resolveCommit(args["--commit"], layers.project.commit ?? layers.user.commit),
    permissions,
    maxRetries: 0,
    ignorePlanChanges: true,
    tui: false,
    port: num(args["--port"], 0),
    serverTimeoutMs: num(args["--server-timeout"], 60000),
    phaseTimeoutMs: num(args["--phase-timeout"], 20 * 60 * 1000),
    sandbox: true,
    verify: args["--no-verify"] ? false : (layers.project.verify ?? layers.user.verify) !== false,
    roleAgents: resolveRoleAgents({
      ...(typeof args["--thinker-agent"] === "string" ? { flagThinkerAgent: args["--thinker-agent"] } : {}),
      ...(typeof args["--executor-agent"] === "string" ? { flagExecutorAgent: args["--executor-agent"] } : {}),
      ...(typeof args["--judge-agent"] === "string" ? { flagJudgeAgent: args["--judge-agent"] } : {}),
      projectConfig: layers.project,
      userConfig: layers.user,
    }),
    // `--orchestrate` forces the thinker's decision even when the graph leaves a
    // single legal overlap; `--no-orchestrate` keeps the profile's own policy.
    orchestrate: args["--no-orchestrate"]
      ? false
      : args["--orchestrate"]
        ? true
        : undefined,
  };

  let runtime: RuntimePort | undefined;
  if (repair) {
    // Only the assisted repair prompts an agent; the deterministic retry opens no
    // session and therefore starts no runtime.
    if (cfg.port === 0) cfg.port = await getFreePort();
    runtime = getEnginePort(resolvedAgent, {
      projectPath,
      port: cfg.port,
      serverTimeoutMs: cfg.serverTimeoutMs,
      permissions: cfg.permissions,
    });
    assertPortPermissionModeSupported(runtime, cfg.permissions);
    try {
      await runtime.start?.();
    } catch (err) {
      console.error(
        chalk.red(`[huginn] failed to start ${runtime.name}: ${(err as Error).message}`),
      );
      return 1;
    }
  }

  try {
    const engine = new CycleEngine({ cfg, plan, state: existing, runtime });
    const result = repair ? await engine.repairPromotion() : await engine.retryPromotion();
    const text = describePromotionRetry(result);
    console.log(
      result.promoted
        ? chalk.green(`✓ [huginn] ${text}`)
        : chalk.red(`✗ [huginn] ${text}`),
    );
    return result.promoted ? 0 : 1;
  } finally {
    await runtime?.dispose?.();
  }
}

async function runPlan(args: ParsedArgs): Promise<void> {
  if (args["--help"] || args["-h"]) {
    printBanner({});
    console.log(usage());
    return;
  }
  const projectPath = canonicalize(
    typeof args["--project"] === "string" ? args["--project"] : ""
  );
  if (!projectPath) {
    console.error("Missing required --project.\n\n" + usage());
    process.exit(1);
  }
  const thinker = typeof args["--thinker"] === "string" ? args["--thinker"] : "";
  if (!thinker) {
    console.error("Missing required --thinker.\n\n" + usage());
    process.exit(1);
  }
  ensureGitRepositoryOrExit(projectPath, args);

  const promptFile =
    typeof args["--prompt-file"] === "string" ? args["--prompt-file"] : "";
  let idea: string;
  if (promptFile) {
    const p = resolve(promptFile);
    if (!existsSync(p)) {
      console.error(`Prompt file not found: ${p}`);
      process.exit(1);
    }
    idea = await Bun.file(p).text();
  } else {
    idea = String(args._positional ?? "").trim();
  }
  if (!idea) {
    console.error("Missing idea. Pass a prompt as the last argument or use --prompt-file.\n\n" + usage());
    process.exit(1);
  }

  const specPath = resolveTrackedDoc(projectPath, args["--spec"], "spec.md", "SPEC.md");
  const adrPath = resolveTrackedDoc(projectPath, args["--adr"], "adr.md", "ADR.md");
  const planPath = canonicalizeDocPath(resolve(join(projectPath, String(args["--plan"] ?? "plan.md"))), projectPath);

  const force = Boolean(args["--force"]);
  const existing = [
    ["spec", specPath],
    ["adr", adrPath],
    ["plan", planPath],
  ].filter(([, p]) => existsSync(p));
  if (!force && existing.length > 0) {
    console.error(
      `Refusing to overwrite existing document(s): ${existing.map(([n, p]) => `${n} (${p})`).join(", ")}.\n` +
        `  - Pass --force to overwrite them.`,
    );
    process.exit(1);
  }

  printBanner({ thinker, projectPath, phase: "PLAN" });

  void maybePrintUpdateReminder();

  let port = num(args["--port"], 0);
  if (port === 0) port = await getFreePort();
  const serverTimeoutMs = num(args["--server-timeout"], 60000);
  await runPlanMode({
    projectPath,
    idea,
    thinker,
    specPath,
    adrPath,
    planPath,
    port,
    serverTimeoutMs,
    assumeYes: Boolean(args["--yes"]),
  });
}

/**
 * Phase 4C — `--list-sessions` / `-sl`: prints the persisted live sessions of a
 * project (id, `updatedAt`, `runtimeId`, message count, title), newest first.
 *
 * Read-only on purpose: the caller returns right after this, before permissions,
 * git, the runtime or the TUI are touched, so listing can never initialize a
 * repository, spawn an agent or start a cycle. Every field comes from the store,
 * which sanitizes its own contents on read; the id and runtime name are
 * sanitized again here because this output *is* a terminal sink (SEC-4B-003b),
 * and so is the project path this report names (SEC-4C-002) — it arrives from
 * `--project` and may carry escapes.
 *
 * The store fails open (a corrupt file reads as *no* sessions), so its warnings
 * are drained from the engine log channel and printed to stderr: a damaged
 * `sessions.json` must not be indistinguishable from "this project never ran
 * live". Warnings never change the exit code — the listing is informational.
 */
export function printLiveSessions(projectPath: string): void {
  const warnings: string[] = [];
  const off = events.on("log", (entry) => {
    if (entry.level !== "info") warnings.push(entry.message);
  });
  let sessions: LiveSession[];
  try {
    sessions = listLiveSessions(projectPath);
  } finally {
    off();
  }
  // No subscriber is attached at this point in a CLI run (the TUI/headless log
  // listeners only exist once the engine is running), so the only lines here are
  // the store's own, already-sanitized complaints.
  for (const warning of warnings) console.error(chalk.dim(`[huginn] ${warning}`));

  // SEC-4C-002: the path is echoed twice below, so it is sanitized once here.
  const shown = sanitizeTerminalText(projectPath);

  if (sessions.length === 0) {
    console.log(chalk.dim(`[huginn] no live sessions for ${shown}`));
    return;
  }

  const rows = sessions.map((session) => ({
    id: sanitizeTerminalText(session.id),
    updatedAt: sanitizeTerminalText(session.updatedAt),
    runtimeId: sanitizeTerminalText(session.runtimeId),
    messages: session.messages.length,
    title: session.title?.trim() ? sanitizeTerminalText(session.title) : undefined,
  }));
  const idWidth = Math.max(...rows.map((row) => row.id.length));
  const runtimeWidth = Math.max(...rows.map((row) => row.runtimeId.length));

  console.log(
    chalk.bold(`[huginn] live sessions for ${shown}`) + chalk.dim(` — ${rows.length}`),
  );
  for (const row of rows) {
    console.log(
      `  ${chalk.cyan(row.id.padEnd(idWidth))}  ${chalk.dim(row.updatedAt)}  ` +
        `${chalk.dim(row.runtimeId.padEnd(runtimeWidth))}  ` +
        `${chalk.dim(`${String(row.messages).padStart(3)} msg`)}  ` +
        `${row.title ?? chalk.dim("(untitled)")}`,
    );
  }
}

/**
 * Phase 4C — resolves the live session a `live` run resumes, from the flags
 * alone. `undefined` means "start a new session", which stays the **default**: a
 * plain `huginn live` must never silently adopt an old conversation (4B).
 *
 * `--session <id>` is the strongest request and wins over `--continue`/`-c`,
 * which picks the project's most recently updated session; `--continue` with
 * nothing to continue says so and starts a fresh session instead of failing.
 *
 * Returns the id **sanitized** (SEC-4B-003b): it is the value handed to the
 * engine, whose stored ids and log line are sanitized too, so a hand-typed escape
 * sequence can be neither echoed raw nor carried into the resume path. The
 * project path is sanitized before it is named here (SEC-4C-002) for the same
 * reason.
 */
export function resolveResume(args: ParsedArgs, projectPath: string): { id: string } | undefined {
  const explicit = resolveSessionFlag(args["--session"]);
  if (explicit) return { id: sanitizeTerminalText(explicit) };
  if (!flagEnabled(args["--continue"]) && !flagEnabled(args["-c"])) return undefined;

  const latest = latestLiveSession(projectPath);
  if (!latest) {
    console.log(
      chalk.dim(
        `[huginn] no live session to continue in ${sanitizeTerminalText(projectPath)}; starting a new one`,
      ),
    );
    return undefined;
  }
  return { id: sanitizeTerminalText(latest.id) };
}

/**
 * Reads the id of `--session <id>`, failing closed on a handle-less flag
 * (REV-2C-004 style): a bare `--session` — which the parser would otherwise hand
 * over as `true` — is a typo, and silently resuming *nothing* would look like
 * the flag had been honoured.
 */
function resolveSessionFlag(flag: ParsedArgs[string]): string | undefined {
  if (flag === undefined) return undefined;
  const id = typeof flag === "string" ? flag.trim() : "";
  if (!id) {
    console.error(
      "[huginn] --session requires a session id (see `huginn live --list-sessions`).",
    );
    process.exit(1);
  }
  return id;
}

async function runLive(args: ParsedArgs, ideaOverride?: string): Promise<void> {
  if (args["--help"] || args["-h"]) {
    printBanner({});
    console.log(usage());
    return;
  }
  const projectPath = canonicalize(
    typeof args["--project"] === "string" ? args["--project"] : process.cwd()
  );

  // Phase 4C: `--list-sessions` is a report, not a run — it reads the store and
  // returns before permissions, git, the agent runtime or the TUI are touched, so
  // it always exits 0 and never starts the dashboard or the cycle.
  if (flagEnabled(args["--list-sessions"]) || flagEnabled(args["-sl"])) {
    printLiveSessions(projectPath);
    return;
  }

  // Phase 4C: which persisted live session this run adopts, if any. Resolved
  // here — before the banner, the repository check and the runtime — so the
  // *malformed* handle (`--session` with no id) fails before anything is started,
  // and a `--continue` with nothing to continue says so first. An id that is
  // merely *unknown* cannot fail here: it is only discovered later, inside
  // `LiveEngine.resumeSession` (from `start()`/`draft()`), which warns and opens a
  // new session. No flag means a new session (4B default).
  const resume = resolveResume(args, projectPath);

  const permissions = resolvePermissions(args["--permissions"]);
  const layers = loadConfigLayers(projectPath);
  const modelSources = describeModelSources({
    flagThinker: typeof args["--thinker"] === "string" ? args["--thinker"] : undefined,
    flagExecutor: typeof args["--executor"] === "string" ? args["--executor"] : undefined,
    flagJudge: typeof args["--judge"] === "string" ? args["--judge"] : undefined,
    projectConfig: layers.project,
    userConfig: layers.user,
  });
  const thinker = modelSources.thinker.value;
  const executor = modelSources.executor.value;
  const judge = modelSources.judge.value;
  ensureGitRepositoryOrExit(projectPath, args);

  const promptFile =
    typeof args["--prompt-file"] === "string" ? args["--prompt-file"] : "";
  let idea: string;
  if (promptFile) {
    const p = resolve(promptFile);
    if (!existsSync(p)) {
      console.error(`Prompt file not found: ${p}`);
      process.exit(1);
    }
    idea = await Bun.file(p).text();
  } else if (ideaOverride !== undefined) {
    idea = ideaOverride.trim();
  } else {
    idea = String(args._positional ?? "").trim();
  }

  const resolvedAgent = await resolveAgent({
    flagAgent: typeof args["--agent"] === "string" ? args["--agent"] : undefined,
    projectConfig: layers.project,
    userConfig: layers.user,
  });

  const cfg: RunConfig = {
    projectPath,
    planPath: resolveTrackedDoc(projectPath, args["--plan"], "plan.md", "PLAN.md"),
    specPath: resolveTrackedDoc(projectPath, args["--spec"], "spec.md", "SPEC.md"),
    adrPath: resolveTrackedDoc(projectPath, args["--adr"], "adr.md", "ADR.md"),
    thinker,
    executor,
    judge,
    reasoning: resolveReasoning(layers, args),
    agent: resolvedAgent,
    mode: args["--mode"] === "supervised" ? "supervised" : "auto",
    profile: resolveProfile(args["--profile"], layers.project.profile ?? layers.user.profile),
    commit: resolveCommit(args["--commit"], layers.project.commit ?? layers.user.commit),
    permissions,
    maxRetries: num(args["--max-retries"], 3),
    fromIteration: typeof args["--from-iteration"] === "string" ? num(args["--from-iteration"], 1) : undefined,
    onlyPhase: typeof args["--only-phase"] === "string" ? validatePhase(args["--only-phase"]) : undefined,
    tui: args["--headless"] ? false : args["--tui"] ? true : process.stdout.isTTY,
    port: num(args["--port"], 0),
    serverTimeoutMs: num(args["--server-timeout"], 60000),
    phaseTimeoutMs: num(args["--phase-timeout"], 20 * 60 * 1000),
    ignorePlanChanges: Boolean(args["--ignore-plan-changes"]),
    chooseModel: Boolean(args["--choose-model"]),
    sandbox: !args["--no-sandbox"],
    verify: args["--no-verify"] ? false : (layers.project.verify ?? layers.user.verify) !== false,
    roleAgents: resolveRoleAgents({
      ...(typeof args["--thinker-agent"] === "string" ? { flagThinkerAgent: args["--thinker-agent"] } : {}),
      ...(typeof args["--executor-agent"] === "string" ? { flagExecutorAgent: args["--executor-agent"] } : {}),
      ...(typeof args["--judge-agent"] === "string" ? { flagJudgeAgent: args["--judge-agent"] } : {}),
      projectConfig: layers.project,
      userConfig: layers.user,
    }),
    // `--orchestrate` forces the thinker's decision even when the graph leaves a
    // single legal overlap; `--no-orchestrate` keeps the profile's own policy.
    orchestrate: args["--no-orchestrate"]
      ? false
      : args["--orchestrate"]
        ? true
        : undefined,
  };

  if (!cfg.tui) {
    printBanner({ thinker, executor, projectPath, iteration: 1, phase: "LIVE" });
    void maybePrintUpdateReminder();
    console.log(
      `[huginn] live mode · project=${projectPath}\n` +
        `[huginn] agent=${cfg.agent} thinker=${thinker} executor=${executor} mode=${cfg.mode} profile=${cfg.profile ?? DEFAULT_PROFILE} max-retries=${cfg.maxRetries}` +
        (idea ? `\n[huginn] initial idea: ${idea.slice(0, 80)}${idea.length > 80 ? "…" : ""}` : ""),
    );
  } else {
    events.emit("log", {
      level: "info",
      message:
        `live mode · project=${projectPath} agent=${cfg.agent} thinker=${thinker} executor=${executor} mode=${cfg.mode} profile=${cfg.profile ?? DEFAULT_PROFILE}` +
        (idea ? ` initial idea: ${idea.slice(0, 80)}${idea.length > 80 ? "…" : ""}` : ""),
    });
  }

  if (cfg.port === 0) cfg.port = await getFreePort();

  const runtime = getEnginePort(resolvedAgent, {
    projectPath,
    port: cfg.port,
    serverTimeoutMs: cfg.serverTimeoutMs,
    permissions: cfg.permissions,
  });
  // REV-2C-001: a runtime that cannot ask mid-turn cannot honour ask/deny.
  assertPortPermissionModeSupported(runtime, cfg.permissions);

  try {
    await runtime.start?.();
  } catch (err) {
    console.error(chalk.red(`[huginn] failed to start ${runtime.name}: ${(err as Error).message}`));
    process.exit(1);
  }

  // Pre-flight model check: if thinker or executor came from default source, check if runtime.getAvailableModels()
  // returns models and whether defaults are present. If models are returned and neither default is present,
  // set cfg.chooseModel = true for auto-onboarding! (REV-003)
  if (modelSources.thinker.source === "default" || modelSources.executor.source === "default") {
    try {
      const models = (await runtime.listModels()).models;
      if (models && models.length > 0) {
        const hasDefaultThinker = models.some((m) => m.id === DEFAULT_THINKER_MODEL);
        const hasDefaultExecutor = models.some((m) => m.id === DEFAULT_EXECUTOR_MODEL);
        if (!hasDefaultThinker && !hasDefaultExecutor) {
          cfg.chooseModel = true;
        }
      }
    } catch {
      // Best-effort pre-flight check; proceed if discovery fails
    }
  }

  const serverUrl = runtime.endpoint?.();
  if (serverUrl) {
    if (!cfg.tui) {
      console.log(`${chalk.green("✓")} ${chalk.dim("opencode server ready at")} ${chalk.cyan(serverUrl)}`);
    } else {
      events.emit("log", {
        level: "info",
        message: `opencode server ready at ${serverUrl}`,
      });
    }
  }

  const live = new LiveEngine({
    cfg,
    idea: idea || undefined,
    runtime,
    // Phase 4C: resume is explicit — `--session <id>` / `--continue` adopt a
    // stored session; without either flag a brand-new session starts (4B).
    ...(resume ? { resume } : {}),
  });
  await warnUnknownProviders(runtime, cfg);

  const cleanup = async (code: number) => {
    await runtime.dispose?.();
    process.exit(code);
  };
  process.on("SIGINT", async () => {
    live.requestAbort();
    try {
      live.cycleEngine?.parkForResume();
    } catch {
      // best-effort
    }
    setTimeout(() => void cleanup(1), 3000).unref();
  });
  process.on("SIGTERM", async () => {
    live.requestAbort();
    try {
      live.cycleEngine?.parkForResume();
    } catch {
      // best-effort
    }
    setTimeout(() => void cleanup(1), 3000).unref();
  });

  try {
    if (cfg.tui) {
      const { runLiveTui } = await import("./tui/app");
      await runLiveTui(live, cfg);
    } else {
      const { runLiveHeadless } = await import("./headless");
      await runLiveHeadless(live);
    }
    console.log(
      live.hasAborted
        ? chalk.yellow.bold(`\n🛑 [huginn] Live session aborted.`)
        : chalk.green.bold(`\n✨ [huginn] Live session completed.`),
    );
  } catch (err) {
    console.error(chalk.red(`[huginn] fatal: ${(err as Error).message}`));
  } finally {
    await runtime.dispose?.();
  }
}

function validatePhase(name: string): PhaseName {
  // Any profile's phases are accepted: the active one decides what actually runs
  // (REQ-36), and `--only-phase` is a debugging aid across methodologies.
  if ((PROFILE_PHASES as string[]).includes(name)) {
    return name as PhaseName;
  }
  console.error(`Invalid --only-phase "${name}". Valid: ${PROFILE_PHASES.join(", ")}`);
  process.exit(1);
}

/** Resolve `--commit`, failing closed on an unknown mode (REQ-63). */
function resolveCommit(
  flag: unknown,
  fallback?: string,
): "agent" | "deterministic" | undefined {
  const raw = typeof flag === "string" ? flag.trim().toLowerCase() : fallback;
  if (raw === undefined || raw === "") return undefined;
  if (raw === "agent" || raw === "deterministic") return raw;
  console.error(`Invalid --commit "${String(flag)}". Valid: agent, deterministic`);
  process.exit(1);
}

/**
 * The per-role thinking effort, as `--reasoning <role>=<level>` or the config
 * layer.
 *
 * The flag is a repeatable `role=level` pair rather than three flags, because the
 * roles share one vocabulary and a typo in `--reasoning judge=hihg` should name the
 * role it belongs to. A bad pair fails closed: silently dropping it would run a
 * model at a level the user did not choose.
 */
function resolveReasoning(
  layers: { project: UserConfig; user: UserConfig },
  args: Record<string, unknown>,
): Partial<Record<"thinker" | "executor" | "judge", string>> {
  const fromConfig: Partial<Record<"thinker" | "executor" | "judge", string>> = {
    ...(layers.user.reasoning ?? {}),
    ...(layers.project.reasoning ?? {}),
  };
  const raw = args["--reasoning"];
  if (raw === undefined) return fromConfig;
  const pairs = Array.isArray(raw) ? raw : [raw];
  const out = { ...fromConfig };
  for (const pair of pairs) {
    const text = typeof pair === "string" ? pair.trim() : "";
    const at = text.indexOf("=");
    const role = at > 0 ? text.slice(0, at).trim().toLowerCase() : "";
    const level = at > 0 ? text.slice(at + 1).trim() : "";
    if (role !== "thinker" && role !== "executor" && role !== "judge") {
      console.error(
        `Invalid --reasoning "${text}". Expected <role>=<level> with role in [thinker, executor, judge]`,
      );
      process.exit(1);
    }
    if (level === "") {
      console.error(`Invalid --reasoning "${text}". The level must not be empty.`);
      process.exit(1);
    }
    out[role] = level;
  }
  return out;
}

/** Resolve `--profile`, failing closed on an unknown id (AC-36.2/AC-36.6). */
function resolveProfile(flag: unknown, fallback?: string): ProfileName {
  const raw = typeof flag === "string" ? flag.trim().toLowerCase() : (fallback ?? DEFAULT_PROFILE);
  if (!isProfileName(raw)) {
    console.error(
      `Invalid --profile "${String(flag)}". Valid: ${PROFILE_NAMES.join(", ")}`,
    );
    process.exit(1);
  }
  return raw;
}

/**
 * Validates the configured thinker/executor provider ids against the
 * server's configured provider list (AC-27.6).
 *
 * `config.providers()` returns `{ providers, default }` — NOT `{ all }` — so
 * reading the wrong field left `known` empty and warned on every run. Exported
 * for the provider-validation test.
 */
export async function validateModels(
  client: import("@opencode-ai/sdk").OpencodeClient,
  cfg: RunConfig,
): Promise<void> {
  try {
    const res = await client.config.providers();
    const providers = (res as { providers?: Array<{ id: string }> }).providers ?? [];
    const known = new Set(providers.map((p) => p.id));
    for (const [role, model] of [
      ["thinker", cfg.thinker],
      ["executor", cfg.executor],
    ] as const) {
      const pid = model.split("/")[0];
      if (!known.has(pid)) {
        const warnMsg =
          `[huginn] ⚠ provider "${pid}" (${role}) is not in the configured provider list. ` +
          `If it is an env-only provider, this is fine — otherwise check the model string.`;
        if (cfg.tui) {
          events.emit("log", { level: "warn", message: warnMsg });
        } else {
          console.warn(warnMsg);
        }
      }
    }
  } catch {
    const warnMsg = `[huginn] ⚠ could not validate models against providers (continuing anyway).`;
    if (cfg.tui) {
      events.emit("log", { level: "warn", message: warnMsg });
    } else {
      console.warn(warnMsg);
    }
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then(() => {
      process.exit(process.exitCode ?? 0);
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[huginn] fatal: ${msg}`);
      if (process.env.HUGINN_DEBUG) {
        console.error(err);
      }
      process.exit(1);
    });
}
