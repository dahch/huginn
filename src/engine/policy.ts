import { realpathSync } from "node:fs";
import path from "node:path";
import type { PhaseName } from "./types";

/**
 * The policy that governs every tool call an agent makes under huginn.
 *
 * ADR-75 named the gap this closes: with a runtime huginn does not own, "the
 * sandbox" only points the agent at a worktree, and a write outside it is
 * *reported* afterwards, never prevented. A native harness tool call passes
 * through {@link decideToolCall} before it executes, so the same sentence becomes
 * a veto: the file is not written, and the denial is recorded.
 *
 * The module is deliberately pure and SDK-free. The driver adapts a decision to
 * whatever veto channel its agent offers; the decision itself is testable with no
 * model, no network and no filesystem (except the realpath probe a decision on a
 * path needs, which is injectable).
 */

/** Tools whose effect is a write to a path in the workspace. */
export const PATH_WRITE_TOOLS = ["write_file", "edit_file"] as const;

/** The tool that runs shell commands. */
export const SHELL_TOOL = "run_command" as const;

/**
 * The tool that searches the workspace by content.
 *
 * It takes a query, not a path, and it walks the workspace root itself — so the
 * path branch below must not demand a `path` it will never receive. Its
 * containment is structural: the walk starts at the root and skips directory
 * symlinks.
 */
export const SEARCH_TOOL = "search_files" as const;

/** Every tool this policy understands, in the order a prompt should list them. */
export const NATIVE_TOOL_NAMES: readonly string[] = [
  "read_file",
  "list_dir",
  "search_files",
  ...PATH_WRITE_TOOLS,
  SHELL_TOOL,
];

/**
 * Phases that must not change the tree.
 *
 * Kept identical to the engine's `readOnly` flag in `STEP_BY_PHASE`: the guard
 * that hashes the tree before and after (REV-001) stays as the last line, and the
 * policy becomes the first one. A phase listed here cannot write through a tool
 * huginn owns, so the post-hoc violation becomes an impossibility for the native
 * driver rather than a report nobody reads.
 */
export const READ_ONLY_PHASES: readonly PhaseName[] = [
  "SPEC_AUDIT",
  "VALIDATE_STEP",
  "SECURE_CHECK",
  "REVIEW",
];

export type PolicyCode =
  /** The path escapes the workspace (traversal, absolute path, symlink out). */
  | "path-outside-workspace"
  /** The phase is read-only and the tool writes. */
  | "read-only-phase"
  /** The phase edits documents only, and the tool writes somewhere else. */
  | "phase-writes-documents"
  /** The tool is not part of the declared set. */
  | "unknown-tool"
  /** The command matched a denial rule. */
  | "command-denied"
  /** The command would run outside the workspace root. */
  | "command-cwd-outside"
  /** The phase exhausted its tool-call budget. */
  | "budget-exhausted";

/** Why a tool call was refused, in terms a later reader can check. */
export interface PolicyDenial {
  readonly code: PolicyCode;
  readonly tool: string;
  /** What was asked for, bounded and already safe to print. */
  readonly detail: string;
  readonly reason: string;
}

export type PolicyDecision =
  | { readonly type: "allow" }
  | { readonly type: "deny"; readonly denial: PolicyDenial };

/**
 * One rule as the user can declare it in `.huginn/policy.json`.
 *
 * Deliberately a small, closed vocabulary: every field mirrors a check this
 * module implements, so a config cannot claim an enforcement that does not exist.
 */
export interface PolicyConfig {
  /**
   * Extra command patterns refused outright. Matched as a case-insensitive
   * regular expression against the whole command line. The built-in list always
   * applies; a user rule can only add to it.
   */
  readonly denyCommands?: readonly string[];
  /** Refuse any command whose text contains one of these substrings. */
  readonly denySubstrings?: readonly string[];
  /** Maximum tool calls a phase may make. `0` (or omitted) means no cap. */
  readonly maxToolCallsPerPhase?: number;
}

/** A phase's execution context, as the policy sees it. */
export interface PolicyContext {
  /** Absolute path of the workspace the agent may write to (the worktree). */
  readonly workspaceRoot: string;
  /** The phase this turn belongs to, when known. */
  readonly phase?: PhaseName;
  /** Tool calls already made in this phase, for the budget rule. */
  readonly toolCallsSoFar?: number;
  /** Overrides the read-only determination (tests, or a caller that knows better). */
  readonly readOnly?: boolean;
  /** Extra configuration, merged over the built-in defaults. */
  readonly config?: PolicyConfig;
  /**
   * Resolves a path's real location. Injectable so a test can model a symlink
   * without creating one; defaults to the real `realpathSync` with an ENOENT
   * fallback to the lexical path.
   */
  readonly realpath?: (p: string) => string;
}

/**
 * Commands that are refused regardless of user configuration.
 *
 * This is a *denial* list, not an allow list: huginn cannot enumerate every safe
 * command, and a runner that pretends to is worse than one that names the few
 * things it will never do. Each entry is the class of command that destroys work
 * outside the workspace, escalates privilege, or reaches the network to fetch
 * code that will then run.
 */
const BUILTIN_DENY_PATTERNS: ReadonlyArray<{ re: RegExp; why: string }> = [
  {
    re: /\bsudo\b|\bdoas\b|\bsu\s+-/i,
    why: "privilege escalation is outside what a build phase may do",
  },
  {
    re: /\brm\s+(-[a-z]*[rf][a-z]*\s+)+(\/|~|\$HOME|\.\.\/\.\.)/i,
    why: "a recursive delete of a path outside the workspace is not a build step",
  },
  {
    re: /\bmkfs(\.|\s)|:\(\)\s*\{\s*:\|:&\s*\};:/,
    why: "filesystem-destroying command",
  },
  {
    re: /\b(curl|wget)\b[^|;]*\|\s*(ba|z|da)?sh\b/i,
    why: "piping a downloaded script into a shell runs code nobody reviewed",
  },
  {
    re: /\bgit\s+push\b/i,
    why: "pushing is huginn's promotion step, not the agent's (ADR-62 keeps the branch)",
  },
  {
    re: /\bgit\s+(reset\s+--hard|checkout\s+--\s+\.|clean\s+-[a-z]*f)/i,
    why: "the agent may not discard the iteration's own work",
  },
  {
    re: /\bchmod\s+(-R\s+)?777\b/i,
    why: "world-writable permissions are a security finding, not a fix",
  },
];

/** Bound a detail string so a denial never carries a whole prompt or diff. */
function bounded(value: string, max = 240): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** True when `child` is `root` or lives underneath it. Both must be absolute. */
function isInside(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function defaultRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Resolve a tool-supplied path against the workspace and refuse it when it
 * escapes.
 *
 * Both the lexical path and the real path are checked: the lexical check catches
 * `../../etc/passwd` before the file exists, and the realpath check catches a
 * symlink already planted in the workspace that points outside it. A path that
 * does not exist yet resolves to its lexical form, which is what a write needs.
 */
export function resolveInsideWorkspace(
  requested: string,
  context: PolicyContext,
): { ok: true; absolute: string } | { ok: false; reason: string } {
  const raw = String(requested ?? "").trim();
  if (raw === "") return { ok: false, reason: "the path is empty" };
  if (raw.includes("\0")) return { ok: false, reason: "the path contains a NUL byte" };

  const root = path.resolve(context.workspaceRoot);
  // A model routinely names a file by the absolute path it just read, which is
  // inside the workspace and must be accepted: refusing it by shape teaches the
  // model to retry the same call forever and buries the denials that matter. The
  // realpath probe below is what actually decides containment, so an absolute
  // path outside the root is still refused.
  const absolute = path.resolve(root, raw);
  if (!isInside(root, absolute)) {
    return { ok: false, reason: `"${bounded(raw)}" resolves outside the workspace` };
  }

  const real = (context.realpath ?? defaultRealpath)(absolute);
  const realRoot = (context.realpath ?? defaultRealpath)(root);
  if (!isInside(realRoot, real)) {
    return { ok: false, reason: `"${bounded(raw)}" is a link that leaves the workspace` };
  }
  return { ok: true, absolute };
}

/**
 * The paths a tool may not touch even inside the workspace.
 *
 * A `.git/hooks/*` script is executable content the next `git` command runs, and
 * huginn's own state files are what the engine reads back to decide whether an
 * iteration is resumable. An agent that rewrites either is not doing the phase's
 * work, whatever the prompt said (ADR-41).
 */
function isProtectedPath(absolute: string, workspaceRoot: string): boolean {
  // Relative to the workspace, so a workspace that itself lives under a
  // `.harness/` directory (huginn's own scratch trees) does not protect everything
  // inside it. The check is about what the phase may rewrite, not about where the
  // project happens to sit on disk.
  const relative = path.relative(path.resolve(workspaceRoot), absolute).split(path.sep).join("/");
  if (relative === "" || relative.startsWith("..")) return false;
  if (relative === ".huginn/state.json") return true;
  if (relative.startsWith(".harness/")) return true;
  return /^\.git\/(?:hooks|config|config\.worktree)(?:\/|$)/.test(relative);
}

/** True when the phase may not modify the tree. */
export function isReadOnlyPhase(context: PolicyContext): boolean {
  if (typeof context.readOnly === "boolean") return context.readOnly;
  return context.phase !== undefined && READ_ONLY_PHASES.includes(context.phase);
}

/** The command a tool call wants to run, from its (unvalidated) input. */
function commandOf(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const command = (input as Record<string, unknown>).command;
  return typeof command === "string" ? command : "";
}

/** The path a tool call touches, from its (unvalidated) input. */
function pathOf(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  for (const key of ["path", "file_path", "target"]) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return "";
}

function deny(code: PolicyCode, tool: string, detail: string, reason: string): PolicyDecision {
  return { type: "deny", denial: { code, tool, detail: bounded(detail), reason } };
}

/**
 * The single decision point for a tool call.
 *
 * Order matters and is part of the contract: an unknown tool is refused before
 * its arguments are read; the budget is checked before the work is done; a
 * read-only phase refuses writes before any path is resolved, so the denial names
 * the phase rather than a misleading path. Every refusal explains itself in words
 * the model receives *and* the receipt records.
 */
/**
 * Whether a path is a document a doc-sync turn may write.
 *
 * Markdown only: the phase's contract is "synchronise the docs", and every artifact
 * it legitimately produces — README, SPEC, DESIGN, ADR, AGENTS, release notes — is
 * a `.md` file. Treating "not source" as allowed would leave the question open;
 * naming the one extension closes it.
 */
export function isDocumentPath(target: string): boolean {
  const cleaned = target.trim().toLowerCase().split(/[?#]/, 1)[0] ?? "";
  return cleaned.endsWith(".md") || cleaned.endsWith(".mdx");
}

export function decideToolCall(tool: string, input: unknown, context: PolicyContext): PolicyDecision {
  if (!NATIVE_TOOL_NAMES.includes(tool)) {
    return deny("unknown-tool", tool, tool, "the tool is not part of the declared tool set");
  }

  const cap = context.config?.maxToolCallsPerPhase ?? 0;
  if (cap > 0 && (context.toolCallsSoFar ?? 0) >= cap) {
    return deny(
      "budget-exhausted",
      tool,
      `${context.toolCallsSoFar ?? 0} calls`,
      `this phase reached its budget of ${cap} tool calls`,
    );
  }

  const writes = (PATH_WRITE_TOOLS as readonly string[]).includes(tool);
  if (writes && isReadOnlyPhase(context)) {
    return deny(
      "read-only-phase",
      tool,
      String(pathOf(input)),
      `${context.phase ?? "this phase"} is read-only and may not modify the tree (ADR-40)`,
    );
  }

  // DOC_SYNC writes DOCUMENTS, and nothing else.
  //
  // It cannot be a read-only phase — its whole job is editing files — but that left
  // it free to touch source. Seen live: it spent four minutes running cmake and
  // ctest instead of syncing documentation. The build is now forbidden in its
  // prompt; this is the half a prompt cannot enforce, so a doc-sync turn that
  // decides to "fix" a source file is refused here, with the reason.
  if (writes && context.phase === "DOC_SYNC") {
    const target = pathOf(input);
    if (!isDocumentPath(target)) {
      return deny(
        "phase-writes-documents",
        tool,
        String(target),
        "DOC_SYNC only edits documentation (*.md); the code is not this phase's to change",
      );
    }
  }

  if (tool === SHELL_TOOL) {
    const command = commandOf(input);
    if (command.trim() === "") {
      return deny("command-denied", tool, "", "the command is empty");
    }
    for (const rule of BUILTIN_DENY_PATTERNS) {
      if (rule.re.test(command)) {
        return deny("command-denied", tool, command, rule.why);
      }
    }
    for (const pattern of context.config?.denyCommands ?? []) {
      let re: RegExp;
      try {
        re = new RegExp(pattern, "i");
      } catch {
        // A malformed user pattern must not silently allow the command it was
        // meant to block: refuse the call and name the bad rule.
        return deny("command-denied", tool, command, `the denyCommands pattern is invalid: ${bounded(pattern, 80)}`);
      }
      if (re.test(command)) {
        return deny("command-denied", tool, command, `the command matched the deny rule /${pattern}/`);
      }
    }
    for (const substring of context.config?.denySubstrings ?? []) {
      if (substring !== "" && command.includes(substring)) {
        return deny("command-denied", tool, command, `the command contains the denied text "${bounded(substring, 80)}"`);
      }
    }
    return { type: "allow" };
  }

  if (tool === SEARCH_TOOL) {
    const query = (input as { query?: unknown } | null)?.query;
    if (typeof query !== "string" || query.trim() === "") {
      return deny("path-outside-workspace", tool, "", "the search needs a non-empty query");
    }
    return { type: "allow" };
  }

  const requested = pathOf(input);
  if (requested === "") {
    return deny(
      "path-outside-workspace",
      tool,
      "",
      "the tool needs a path and none was given",
    );
  }
  const resolved = resolveInsideWorkspace(requested, context);
  if (!resolved.ok) {
    return deny("path-outside-workspace", tool, requested, resolved.reason);
  }
  if (writes && isProtectedPath(resolved.absolute, context.workspaceRoot)) {
    return deny(
      "path-outside-workspace",
      tool,
      requested,
      "git hooks, the engine's state and the harness directory are huginn's, not the phase's",
    );
  }
  return { type: "allow" };
}

/**
 * The policy as a compact statement the system prompt can carry.
 *
 * A model told what it cannot do wastes fewer turns discovering it by denial, and
 * the text is generated from the same constants the checks use, so the promise and
 * the enforcement cannot drift.
 */
export function policyPromptBlock(context: PolicyContext): string {
  const root = path.resolve(context.workspaceRoot);
  const lines = [
    "## Tool policy (enforced, not advisory)",
    "",
    `- Every path you read or write must resolve inside \`${root}\`. A path that escapes it \`..\` or through a link is refused before it is opened.`,
    `- \`${SHELL_TOOL}\` runs with that directory as its working directory. The following are refused outright: privilege escalation, recursive deletes of paths outside the workspace, piping a download into a shell, \`git push\`, \`git reset --hard\`/\`git clean -f\`/\`git checkout -- .\`, and \`chmod 777\`.`,
  ];
  lines.push(
    "- \`.git/hooks\`, \`.git/config\`, \`.harness/\` and \`.huginn/state.json\` are huginn's; writes there are refused.",
  );
  if (isReadOnlyPhase(context)) {
    lines.push(
      `- This phase (${context.phase ?? "read-only"}) is **read-only**: the write tools are refused. Report what should change; do not change it.`,
    );
  } else {
    lines.push("- This phase may write, inside the workspace only.");
  }
  const cap = context.config?.maxToolCallsPerPhase ?? 0;
  if (cap > 0) {
    lines.push(`- You have at most ${cap} tool calls in this phase.`);
  }
  lines.push("- A refused call is not an error to retry: change the approach, or report why it was needed.");
  return lines.join("\n");
}

/**
 * What the receipt records about policy for one iteration.
 *
 * `denials` is the evidence behind "the agent could not do that": an empty list
 * says no call was refused, and the list itself names the tool and the rule, so a
 * reader does not have to trust a count.
 */
export interface PolicyRecord {
  readonly workspaceRoot: string;
  readonly rulesApplied: readonly string[];
  readonly denials: readonly (PolicyDenial & { phase?: PhaseName; at: string })[];
}

/** The rule names a {@link PolicyRecord} lists, derived from the live checks. */
export function policyRuleNames(context: PolicyContext): string[] {
  const names = ["workspace-containment", "unknown-tool", "command-denylist"];
  if (isReadOnlyPhase(context)) names.push("read-only-phase");
  if ((context.config?.maxToolCallsPerPhase ?? 0) > 0) names.push("tool-budget");
  if ((context.config?.denyCommands ?? []).length > 0) names.push("user-command-rules");
  return names;
}
