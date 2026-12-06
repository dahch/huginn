import type { ModelRef, Verdict } from "./types";
import type { RuntimeSession } from "./agent/port.js";
import { parseAuditStatus } from "./steps/context";
import { parseCorrectionPlan, type CorrectionPlan } from "./correctionPlan.js";

const MAX_JUDGE_REPORT_LENGTH = 24000;
const MAX_FALLBACK_SUMMARY_LENGTH = 500;

const VERDICT_SEVERITY: Record<Verdict, number> = {
  pass: 1,
  warning: 2,
  blocked: 3,
  skipped: 0,
};

// Negators that can precede a verdict phrase. Checked on the last few words of
// the signal's clause so forms like "no longer", "cannot be", "not yet" are
// caught even when not directly adjacent, while an unrelated "not" in an
// earlier clause ("do not proceed, BLOCKED") does not negate the signal.
const NEGATION = /(?:^|\s)(?:no|not|never|no longer|cannot|can't|isn't|doesn't|won't|wasn't|hasn't|without)(?:\s|$)/i;

/** True when the first occurrence of `pattern` is negated in its own clause. */
function negatedKeyword(text: string, pattern: RegExp): boolean {
  const m = pattern.exec(text);
  if (!m || m.index === undefined) return false;
  const before = text.slice(Math.max(0, m.index - 80), m.index);
  // Walk back to the nearest clause boundary; a comma/paren/dash separates
  // "do not proceed, BLOCKED" from the signal that governs it.
  const clause = before.split(/[,;.()—–]\s*/).pop() ?? "";
  const words = clause.trim().split(/\s+/).slice(-5).join(" ");
  return NEGATION.test(words);
}

/**
 * Returns the verdict carried by the report's markers, or `null` when the
 * report contains no parseable verdict (empty / truncated / hallucinated).
 * Callers must fail closed on `null` (treat as blocked).
 *
 * All signal sources are merged by severity (blocked > warning > pass) rather
 * than short-circuiting, so a contradiction between the `### Overall gate:`
 * line and the trailing handoff marker can never downgrade a report (e.g.
 * "🟢 PASS" + "🛑 BLOCKED" stays blocked).
 */
export function parseValidateStepVerdict(text: string): Verdict | null {
  let best: "pass" | "warning" | "blocked" | null = null;
  const merge = (v: "pass" | "warning" | "blocked") => {
    if (best === null || VERDICT_SEVERITY[v] > VERDICT_SEVERITY[best]) best = v;
  };

  // Consolidated verdict line.
  if (/overall gate:\s*🔴/i.test(text)) merge("blocked");
  else if (/overall gate:\s*🟡/i.test(text)) merge("warning");
  else if (/overall gate:\s*🟢/i.test(text)) merge("pass");

  // Mandated trailing handoff markers.
  if (/🛑\s*BLOCKED|^\s*🛑/m.test(text)) merge("blocked");
  if (/⚠️\s*REVIEW REQUESTED|^\s*⚠️/m.test(text)) merge("warning");
  if (/✅\s*AUTO-APPROVED|^\s*✅/m.test(text)) merge("pass");
  if (/🔴\s*(PASS|WARN)/.test(text)) merge("warning");

  // Near-miss prose the reviewing agent occasionally emits (e.g. "🟡 PASS WITH
  // WARNINGS") instead of the exact mandated marker. Negation-aware so a clean
  // report listing what it does NOT contain ("no 🔴", "not blocked", "not yet
  // auto-approved") is never misread as a verdict. No explicit verdict → null.
  const proseSignals: Array<["pass" | "warning" | "blocked", RegExp]> = [
    ["blocked", /(?<![a-z])BLOCKED/i],
    ["blocked", /🛑/],
    ["blocked", /🔴/],
    ["warning", /PASS WITH WARNINGS/i],
    ["warning", /REVIEW REQUESTED/i],
    ["warning", /🟡/],
    ["pass", /AUTO-APPROVED/i],
    ["pass", /🟢/],
  ];
  for (const [verdict, pattern] of proseSignals) {
    if (pattern.test(text) && !negatedKeyword(text, pattern)) merge(verdict);
  }

  return best;
}

export function parseSpecAuditVerdict(text: string): Verdict | null {
  let best: "pass" | "warning" | "blocked" | null = null;
  const merge = (v: "pass" | "warning" | "blocked") => {
    if (best === null || VERDICT_SEVERITY[v] > VERDICT_SEVERITY[best]) best = v;
  };

  // Structured lines
  if (/overall fidelity:\s*🔴/i.test(text)) merge("blocked");
  else if (/overall fidelity:\s*🟡/i.test(text)) merge("warning");
  else if (/overall fidelity:\s*🟢/i.test(text)) merge("pass");

  // Exact emoji markers
  if (/🔴\s*MAJOR DEVIATION/i.test(text) || /🔴/.test(text)) merge("blocked");
  if (/🟡\s*MINOR DRIFT/i.test(text) || /🟡/.test(text)) merge("warning");
  if (/🟢\s*ALIGNED/i.test(text) || /🟢/.test(text)) merge("pass");

  // Prose patterns with negation awareness
  const proseSignals: Array<["pass" | "warning" | "blocked", RegExp]> = [
    ["blocked", /\bMAJOR DEVIATION\b/i],
    ["blocked", /\bMAJOR_DEVIATION\b/i],
    ["blocked", /\bNOT ALIGNED\b/i],
    ["warning", /\bMINOR DRIFT\b/i],
    ["warning", /\bMINOR_DRIFT\b/i],
    ["warning", /\bPARTIALLY ALIGNED\b/i],
    ["pass", /\bSEMANTICALLY ALIGNED\b/i],
    ["pass", /\bFULLY ALIGNED\b/i],
    ["pass", /\bALIGNED\b/i],
  ];

  for (const [verdict, pattern] of proseSignals) {
    if (pattern.test(text) && !negatedKeyword(text, pattern)) merge(verdict);
  }

  return best;
}

/**
 * The gate vocabulary that only huginn's own consolidated prompt emits: a
 * `### Overall gate:` line or one of the three exact handoff phrases.
 *
 * Deliberately narrower than {@link parseValidateStepVerdict}: every role
 * template contains bare ✅ / ⚠️ / 🔴 glyphs (`### Positive Highlights ✅`,
 * `### Critical Findings 🔴`, `> ⚠️ SKIP …`), so a whole-body emoji scan would
 * read a clean report as blocked and re-introduce the REV-102 bug. These exact
 * phrases only exist in the consolidation template, so a role that echoes one
 * is genuinely contradicting its own status line.
 */
export function parseGateVocabularyVerdict(text: string): Verdict | null {
  let best: "pass" | "warning" | "blocked" | null = null;
  const merge = (v: "pass" | "warning" | "blocked") => {
    if (best === null || VERDICT_SEVERITY[v] > VERDICT_SEVERITY[best]) best = v;
  };

  if (/overall gate:\s*🔴/i.test(text)) merge("blocked");
  else if (/overall gate:\s*🟡/i.test(text)) merge("warning");
  else if (/overall gate:\s*🟢/i.test(text)) merge("pass");

  if (/🛑\s*BLOCKED/.test(text)) merge("blocked");
  if (/⚠️\s*REVIEW REQUESTED/.test(text)) merge("warning");
  if (/✅\s*AUTO-APPROVED/.test(text)) merge("pass");

  return best;
}

/**
 * A durable audit's verdict: its own `### Audit status:` line, escalated by any
 * gate-vocabulary contradiction it also contains.
 *
 * `null` means "no readable verdict at all" and the caller must fail closed.
 * When the report carries a marker, the marker is the floor: a report cannot
 * downgrade itself by echoing an AUTO-APPROVED line after a 🔴 status.
 */
export function parseAuditGateVerdict(text: string): Verdict | null {
  const marker = parseAuditStatus(text);
  const vocabulary = parseGateVocabularyVerdict(text);
  if (marker === null) return vocabulary;
  if (vocabulary === null) return marker;
  return VERDICT_SEVERITY[vocabulary] > VERDICT_SEVERITY[marker] ? vocabulary : marker;
}

export interface JudgeOutput {
  status: Verdict;
  summary: string;
  actionItems: string[];
  /**
   * The structured corrections the judge decided on (ADR-80).
   *
   * `actionItems` stays: it is the older, flatter contract the fix prompts have
   * always consumed, and a judge that only produced those must keep working. The
   * plan is the richer form — the executor follows it item by item instead of
   * re-interpreting the review.
   */
  correctionPlan?: CorrectionPlan;
  /** true when `status` came from structured output; false = heuristic fallback */
  parsed: boolean;
}

export function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        const candidate = text.slice(start, i + 1);
        try {
          return JSON.parse(candidate);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function normalizeJudgeOutput(v: unknown): JudgeOutput | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const status = String(o.status ?? "").toLowerCase();
  const verdict: Verdict | undefined = status === "pass" || status === "warning" || status === "blocked" ? status : undefined;
  if (!verdict) return null;
  const actionItems = Array.isArray(o.actionItems) ? o.actionItems.map((a) => String(a)) : [];
  const plan = parseCorrectionPlan(v);
  // A judge that emitted only a plan still handed the fixer its decisions: the
  // flat list is derived from the plan rather than left empty (ADR-80).
  const items =
    actionItems.length > 0 ? actionItems : plan ? plan.steps.map((step) => step.action) : [];
  return {
    status: verdict,
    summary: String(o.summary ?? ""),
    actionItems: items,
    ...(plan ? { correctionPlan: plan } : {}),
    parsed: true,
  };
}

export async function judgePhase(
  session: RuntimeSession,
  model: ModelRef,
  phaseLabel: string,
  report: string,
  maxActionItems = 8,
  timeoutMs?: number,
  /**
   * The increment as the repository reports it (ADR-80).
   *
   * The judge role exists so a model *other than the author* decides what is
   * wrong; that is only true if it reads the work itself. Passed in rather than
   * collected here so this function stays a pure prompt builder with one
   * transport call, and so the caller owns the bounding.
   */
  evidence?: string,
): Promise<JudgeOutput> {
  const truncated =
    report.length > MAX_JUDGE_REPORT_LENGTH
      ? report.slice(0, MAX_JUDGE_REPORT_LENGTH) + "\n...[truncated]"
      : report;
  const text = `You are a strict validation judge for a development pipeline.

You are also its JUDGE role: you decide what is wrong and how it must be corrected, and you never implement the correction yourself.
${evidence && evidence.trim() !== "" ? `\n${evidence}\n\nThe report below is the author's account. Where it disagrees with the diff, the diff is the evidence: judge what the increment does, not what it says it does.` : ""}

Classify the following "${phaseLabel}" execution report.

Return ONLY a JSON object with EXACTLY this shape (no markdown fences, no extra text):
{"status": "pass" | "warning" | "blocked", "summary": "<one or two sentences>", "actionItems": ["<specific actionable fix, if any>"], "correctionPlan": [{"action": "<the concrete change>", "files": ["<path>"], "verification": "<command or observable that proves it>"}]}

Semantics:
- "pass": no action required, safe to proceed.
- "warning": non-blocking issues; may proceed but note them.
- "blocked": blocking issues that MUST be fixed before proceeding. List up to ${maxActionItems} concrete actions, and put them in "correctionPlan" as separate items the executor can carry out one by one.
- "correctionPlan" is the operative part: one entry per correction, each naming the change and (when you can) the files and the proof. The executor follows it literally; it never re-interprets the prose above.

Report:
---
${truncated}
---`;

  const res = await session.prompt({
    text,
    model: `${model.providerID}/${model.modelID}`,
    timeoutMs,
  });
  const parsed = normalizeJudgeOutput(extractJson(res.text));
  if (parsed) return parsed;
  // fallback heuristics on the judge's own text
  if (/🛑|blocked/i.test(res.text) && !/not blocked/i.test(res.text)) {
    return { status: "blocked", summary: res.text.slice(0, MAX_FALLBACK_SUMMARY_LENGTH), actionItems: [], parsed: false };
  }
  if (/warning|⚠️/i.test(res.text)) {
    return { status: "warning", summary: res.text.slice(0, MAX_FALLBACK_SUMMARY_LENGTH), actionItems: [], parsed: false };
  }
  // fail closed: an unreadable judge report must never pass a blocking gate
  return { status: "blocked", summary: res.text.slice(0, MAX_FALLBACK_SUMMARY_LENGTH), actionItems: [], parsed: false };
}
