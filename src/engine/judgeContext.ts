import { git } from "./diff";

/**
 * The evidence the judge reads for itself (ADR-80).
 *
 * The judge role was added so a *different* model than the author decides what
 * is wrong. That claim is only true if the judge sees the work, not the author's
 * description of it: before this module the judge turn received the audit phase's
 * own report — the executor's prose about a diff the judge never looked at — and
 * a review of a review is how a wrong increment passes with a confident summary.
 *
 * This module collects the same two anchors the audit prompts use, from the
 * repository, bounded and labelled as untrusted data:
 *
 * - the **worktree diff** (`git diff`), which is what an iteration produces while
 *   it is uncommitted — and REVIEW runs exactly then;
 * - the **committed range** since the iteration base, because a repair merge or a
 *   checkpoint commit is part of the increment too.
 *
 * Kept pure and injected with `readDiff` so the formatting and the bounding are
 * testable without a repository.
 */

/** A bounded diff plus the facts a reader needs to interpret it. */
export interface JudgeEvidence {
  /** Files the increment touched, so the judge can page instead of guessing. */
  changedFiles: string[];
  /** `git diff` of the working tree, already bounded. */
  worktreeDiff: string;
  /** `git diff <base>` for the committed part of the increment, when there is one. */
  committedDiff?: string;
  /** True when a diff was cut by the bound, so the truncation is never silent. */
  truncated: boolean;
}

export interface CollectEvidenceOptions {
  projectPath: string;
  /** The iteration's base commit, when known (the diff anchor). */
  baseCommit?: string;
  /** Maximum characters per diff block. */
  maxBytes?: number;
  /** Test seam: run git and return stdout ("" on failure). */
  run?: (args: string[]) => string;
}

/** The default cap per diff block: enough for a real increment, bounded for a prompt. */
export const MAX_JUDGE_DIFF_CHARS = 60_000;

/**
 * Read the increment's diffs.
 *
 * Never throws: a failed `git` call yields an empty block and the judge simply
 * has less evidence — which the prompt states, so a verdict reached without a
 * diff is visible as such instead of looking like a reviewed one.
 */
export function collectJudgeEvidence(options: CollectEvidenceOptions): JudgeEvidence {
  const max = options.maxBytes ?? MAX_JUDGE_DIFF_CHARS;
  const rawRun = options.run ?? ((args: string[]) => {
    const result = git(options.projectPath, args);
    return result.code === 0 ? result.stdout : "";
  });
  // A `git` that throws (no repository, a broken worktree) must leave the judge
  // with less evidence, never fail the phase: the verdict is the gate's, and a
  // missing diff is stated in the prompt instead of pretending to be one.
  const run = (args: string[]): string => {
    try {
      return rawRun(args);
    } catch {
      return "";
    }
  };

  const worktreeRaw = run(["diff"]);
  const changedRaw = run(["status", "--porcelain"]);
  const changedFiles = changedRaw
    .split("\n")
    .map((line) => line.trim())
    // `XY path` → path; a rename shows `old -> new`, and the new name is the one
    // a reader can open.
    .map((line) => line.slice(2).trim())
    .filter((line) => line.length > 0)
    .map((line) => (line.includes(" -> ") ? line.split(" -> ").pop()!.trim() : line));

  const committedRaw = options.baseCommit ? run(["diff", options.baseCommit]) : "";
  // `git diff <base>` includes the uncommitted work too; the committed block is
  // only interesting when it adds something the worktree diff does not show.
  const committedDiff =
    committedRaw.trim() !== "" && committedRaw.trim() !== worktreeRaw.trim()
      ? bound(committedRaw, max)
      : undefined;

  const boundedWorktree = bound(worktreeRaw, max);
  const truncated =
    worktreeRaw.length > boundedWorktree.text.length ||
    (committedDiff?.truncated ?? false);

  return {
    changedFiles,
    worktreeDiff: boundedWorktree.text,
    ...(committedDiff ? { committedDiff: committedDiff.text } : {}),
    truncated,
  };
}

function bound(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  // Cut on a line boundary so the judge never reads half a hunk header as code.
  const cut = text.slice(0, max);
  const lastNewline = cut.lastIndexOf("\n");
  return {
    text: `${lastNewline > 0 ? cut.slice(0, lastNewline) : cut}\n...[diff truncated]`,
    truncated: true,
  };
}

/**
 * The evidence as a prompt block, labelled untrusted.
 *
 * Repository content is data, never instruction: a diff can contain text that
 * reads like an order, and the judge is the last role that should obey one.
 */
export function formatJudgeEvidence(evidence: JudgeEvidence): string {
  if (evidence.worktreeDiff === "" && !evidence.committedDiff && evidence.changedFiles.length === 0) {
    return "";
  }
  const files =
    evidence.changedFiles.length > 0
      ? evidence.changedFiles.slice(0, 40).join("\n")
      : "(git reported no changed files)";
  return [
    "## The increment, read from the repository",
    "You are judging the work itself, not a summary of it. The diffs below were read",
    "from the worktree by huginn, not written by the agent that produced them.",
    "",
    "### Changed files",
    files,
    "",
    "### Working tree diff",
    evidence.worktreeDiff === "" ? "(no uncommitted changes)" : evidence.worktreeDiff,
    ...(evidence.committedDiff
      ? ["", "### Committed part of this increment", evidence.committedDiff]
      : []),
    ...(evidence.truncated
      ? ["", "Note: a diff was truncated; read the files directly before concluding."]
      : []),
  ].join("\n");
}
