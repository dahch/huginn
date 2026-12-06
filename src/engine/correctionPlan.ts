/**
 * The judge's structured correction plan (ADR-80).
 *
 * Before this module the only thing a blocked gate handed the executor was prose
 * (the report) and, at best, a flat list of action items. That made the fix turn
 * an interpretation: the executor re-read a review it had not written and decided
 * what "should be fixed" meant, which is how a fix round drifts into a refactor
 * nobody asked for.
 *
 * A `CorrectionPlan` is the judge *deciding*, per item, what changes, where and
 * how it will be proven — and the executor only applying it. The shape is
 * deliberately small and structural (no free-form markdown), so an item can be
 * counted, quoted in the prompt, and re-sent to the judge with the evidence of
 * the attempt when it fails.
 */

/** One item of a correction plan: what to change, where, and how to prove it. */
export interface CorrectionStep {
  /** The concrete change, in the imperative ("make X return an empty list"). */
  action: string;
  /** Files the change is expected to touch, when the judge can name them. */
  files?: string[];
  /** The command or observable that proves the item is done, when one exists. */
  verification?: string;
}

export interface CorrectionPlan {
  steps: CorrectionStep[];
  /** One sentence the judge wants carried into the fix prompt, when it has one. */
  summary?: string;
}

/** Bounds on an untrusted plan, so a hostile or confused model cannot flood a prompt. */
const MAX_STEPS = 12;
const MAX_FILES = 8;
const MAX_TEXT = 600;

function clean(value: unknown, max = MAX_TEXT): string | undefined {
  if (typeof value !== "string") return undefined;
  // Newlines collapse: an item is one instruction, not a pasted diff.
  const text = value.replace(/\s+/g, " ").trim();
  return text.length === 0 ? undefined : text.slice(0, max);
}

function cleanFiles(value: unknown): string[] | undefined {
  // A single path string is as common as an array in what models emit, and
  // dropping it would lose the "where" the plan exists to pin down.
  const raw = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const files = raw
    .map((entry) => clean(entry, 200))
    .filter((entry): entry is string => entry !== undefined)
    .slice(0, MAX_FILES);
  return files.length > 0 ? files : undefined;
}

/**
 * Read a plan out of whatever the judge actually returned.
 *
 * Tolerant by design: a judge that answers with `plan`, `correctionPlan` or a
 * bare array of strings still yields a usable plan, because the alternative is
 * discarding the only structured decision it made. Anything it cannot read is
 * `null`, and the caller keeps the prose path it had before.
 */
export function parseCorrectionPlan(raw: unknown): CorrectionPlan | null {
  if (raw === null || raw === undefined) return null;

  // A bare array, or the container the judge put it in.
  let container: unknown = raw;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    container =
      record.correctionPlan ?? record.correction_plan ?? record.plan ?? record.steps ?? undefined;
  }
  const items = Array.isArray(container)
    ? container
    : typeof container === "string"
      ? [container]
      : [];
  if (items.length === 0) return null;

  const steps: CorrectionStep[] = [];
  for (const item of items.slice(0, MAX_STEPS)) {
    if (typeof item === "string") {
      const action = clean(item);
      if (action) steps.push({ action });
      continue;
    }
    if (typeof item !== "object" || item === null) continue;
    const entry = item as Record<string, unknown>;
    const action = clean(
      entry.action ?? entry.change ?? entry.fix ?? entry.description ?? entry.item,
    );
    if (!action) continue;
    const files = cleanFiles(entry.files ?? entry.file ?? entry.paths ?? entry.path);
    const verification = clean(entry.verification ?? entry.verify ?? entry.proof, 300);
    steps.push({
      action,
      ...(files ? { files } : {}),
      ...(verification ? { verification } : {}),
    });
  }
  if (steps.length === 0) return null;

  const summary =
    typeof raw === "object" && !Array.isArray(raw)
      ? clean((raw as Record<string, unknown>).summary, 400)
      : undefined;
  return { steps, ...(summary ? { summary } : {}) };
}

/**
 * The plan as a prompt block for the executor.
 *
 * Numbered and labelled so a report can cite "item 3" back to the judge, and
 * bounded so the block never dominates the findings it is about.
 */
export function formatCorrectionPlan(plan: CorrectionPlan | undefined): string {
  if (!plan || plan.steps.length === 0) return "";
  const lines = plan.steps.map((step, index) => {
    const files = step.files ? ` [files: ${step.files.join(", ")}]` : "";
    const verification = step.verification ? ` [verify: ${step.verification}]` : "";
    return `${index + 1}. ${step.action}${files}${verification}`;
  });
  return [
    "## Correction Plan (decided by the Judge)",
    "Apply these items. Do not add work outside them; if an item is wrong, correct it minimally and say why.",
    ...(plan.summary ? [`Judge's summary: ${plan.summary}`] : []),
    ...lines,
  ].join("\n");
}

/** True when the plan carries at least one item — the only thing that makes it useful. */
export function hasCorrectionPlan(plan: CorrectionPlan | null | undefined): plan is CorrectionPlan {
  return plan !== null && plan !== undefined && plan.steps.length > 0;
}
