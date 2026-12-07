import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import type { CycleEngine } from "../engine/cycle";
import type { RunConfig } from "../config";
import { events } from "../engine/engineEvents";
import type { PhaseResult, DecisionRequest, DecisionChoice, Verdict } from "../engine/types";
import { formatDurationSec, formatDurationTerse, formatUsage, verdictIcon, verdictToken } from "../format";
import { MarkdownBlock, markdownBlockRows, renderSegments, type MdSegment } from "./markdown";
import { useTerminalSize } from "./useTerminalSize";
import type { HistoryEntry, PromotionRecord } from "../state/schema";
import { phasesForProfile, type ProfileName } from "../engine/profiles";
import { concurrentStages } from "../engine/phaseGraph";
import type { PhaseName } from "../engine/types";
import { sanitizeTerminalText } from "../util/text";
import { THEME, mcpStatusToken } from "./theme.js";
import { headerRoleCells } from "./sessionContext.js";
import { TWO_RAVENS, ravenBlink, ravenMood, type RavenMood } from "../brand.js";
import { idleAgentPhrase } from "./feedback.js";
import { EVIDENCE_GLYPHS, STATUS_GLYPHS } from "./glyphs.js";
import { loadPlan } from "../plan/parser";
import { evidenceClassForPhase } from "../engine/evidence.js";
import { Card, cardChrome } from "./Card.js";
import { footerHints } from "./footer.js";
import { runProgressPercent } from "./progress.js";
import { DECISION_MIN_ROWS, decisionModalHeight } from "./decision.js";
import { DecisionModal } from "./DecisionModal.js";
import { ITERATION_LIST_CHROME, iterationListWindow } from "./iterationList.js";
import { IterationListModal } from "./IterationListModal.js";
import type { McpStatusReport } from "../engine/agent/types.js";
import {
  MCP_STATUS_POLL_TIMEOUT_MS,
  fetchMcpStatusWithTimeout,
  formatMcpBadge,
} from "../engine/agent/mcpStatus.js";
import {
  RavenHeader,
  headerValue,
  useRavenHeaderPlan,
  type RavenHeaderPlan,
} from "./RavenHeader.js";
import { mcpBadgeText } from "./sessionContext.js";
import { copyToTerminal } from "./clipboard.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Footer row (always reserved). */
const FOOTER_HEIGHT = 1;
/** Columns the dashboard's outer `paddingX={1}` spends around the header. */
const VIEW_OUTER_INSET = 2;
/** The pipeline/stream cards' floor, so their title row is never clipped. */
const MIDDLE_MIN_ROWS = 6;
/** Tallest log tail the dashboard renders, before its tertiary title row. */
const LOGS_MAX_ENTRIES = 5;
/** The log tail's full row cost, imported from the one chrome table. */
const LOGS_MAX_ROWS = LOGS_MAX_ENTRIES + cardChrome("tertiary").rows;
/** The last-report pill. */
const REPORT_HEIGHT = 1;
/** The promotion-failure notice row, shown only when an integration failed. */
const PROMOTION_HEIGHT = 1;
/**
 * The stream buffer's hard row ceiling (ADR-74): wrap first, then keep the last
 * 2 000 terminal rows so a runaway phase cannot grow the frame's work without
 * bound. The scroll window is derived from this same array, so the cap never
 * invents hidden rows past its end.
 */
export const MAX_STREAM_ROWS = 2_000;

/** The stream's per-line colour token, shared by the memoised wrapper. */
export function streamLineColor(line: string): string | undefined {
  const trimmed = line.trim();
  const isTool =
    trimmed.startsWith("⚡") || trimmed.startsWith("✓") || trimmed.startsWith("✗");
  const isCmd = trimmed.startsWith(">") || trimmed.startsWith("$");
  const isThought = trimmed.startsWith("💭") || trimmed.startsWith("Thinking:");
  return isTool
    ? THEME.accentStrong
    : isCmd
      ? THEME.warn
      : isThought
        ? THEME.thinker
        : THEME.text;
}

/** Keep only the newest `MAX_STREAM_ROWS` formatted rows. */
/**
 * Hard cap on the whole-run transcript kept while verbose is on. It is larger
 * than the row cap on purpose: the panel scrolls, so the buffer is what makes
 * "read the whole run" possible, and 400k characters is still bounded memory.
 */
export const MAX_TRACE_CHARS = 400_000;

export function capStreamRows(rows: MdSegment[][]): MdSegment[][] {
  return rows.length > MAX_STREAM_ROWS ? rows.slice(-MAX_STREAM_ROWS) : rows;
}

/** `z` is a toggle: the same key maximizes the output panel and restores the split. */
export function nextStreamMaximized(current: boolean): boolean {
  return !current;
}

/**
 * Rows the header may not spend: the middle cards' floor, the footer, the
 * tallest log tail and the decision/report pills. The header's own row cost is
 * added when the plan is derived (REQ-29 / AC-29.3).
 */
const VIEWPORT_RESERVED_ROWS =
  MIDDLE_MIN_ROWS +
  FOOTER_HEIGHT +
  LOGS_MAX_ROWS +
  decisionModalHeight() +
  REPORT_HEIGHT +
  PROMOTION_HEIGHT;

interface PhaseStatus {
  verdict?: Verdict;
  attempt: number;
  durationMs?: number;
  startedAt?: number;
}

interface UiState {
  currentIteration: number;
  totalIterations: number;
  iterationTitle: string;
  iterationModules: string[];
  currentPhase: string;
  phaseStartedAt: number;
  runStartedAt: number;
  paused: boolean;
  phases: Record<string, PhaseStatus>;
  streamTotalChars: number;
  logs: Array<{ level: "info" | "warn" | "error"; message: string; timestamp: string }>;
  decision?: DecisionRequest;
  lastReport?: PhaseResult;
  /** Outcome of integrating the iteration's sandbox (ADR-48); shown when it failed. */
  promotion?: PromotionRecord;
  verbose: boolean;
  /**
   * Verdicts recorded so far, by phase.
   *
   * A phase's report reaches the panel at `phaseEnd`, which fires before its gate
   * decides, and in a concurrent stage the verdicts of several phases arrive out of
   * order. Keeping them by phase lets the report pill show the right one whichever
   * phase is on screen.
   */
  verdicts: Record<string, Verdict | undefined>;
}

/** One bar from an already computed percent, so the header never divides twice. */
export function renderProgressBar(percent: number, width = 16): string {
  const pct = Math.min(1, Math.max(0, Number.isFinite(percent) ? percent / 100 : 0));
  const filled = Math.round(pct * width);
  const empty = width - filled;
  return `[${"█".repeat(filled)}${"░".repeat(empty)}] ${Math.round(pct * 100)}%`;
}

/**
 * The phase map a resumed run starts with.
 *
 * `history` is what the previous run persisted: one entry per finished phase, with
 * its verdict. The dashboard used to ignore it and open with an empty map, so a
 * run resumed at `REVIEW` painted `EXECUTE`, `VERIFY`, `TEST_MODULE` and the rest
 * as never-run and its progress bar read 0% on an iteration that was mostly done.
 *
 * Only entries of the iteration the run resumes into count: the bar is per
 * iteration (`runProgressFraction`), so phases from earlier ones would claim work
 * this iteration has not done. A later entry wins for the same phase — that is the
 * retry that finally passed.
 */
export function seedPhases(
  history: readonly HistoryEntry[] | undefined,
  iteration: number,
): UiState["phases"] {
  const phases: UiState["phases"] = {};
  // A state file written before `history` existed, or a test double that omits it,
  // is "nothing recorded yet" — never a crash on the first frame.
  if (!Array.isArray(history)) return phases;
  for (const entry of history) {
    if (entry.iteration !== iteration) continue;
    if (entry.verdict === undefined) continue;
    phases[entry.phase] = {
      verdict: entry.verdict,
      attempt: entry.attempt,
      // The recorded duration, when both stamps are usable: a resumed run cannot
      // re-derive it, and showing the phase as instantly fast would be a lie.
      ...(durationOf(entry) !== undefined ? { durationMs: durationOf(entry) } : {}),
    };
  }
  return phases;
}

/** How long a recorded phase took, when both timestamps parse. */
function durationOf(entry: HistoryEntry): number | undefined {
  const start = Date.parse(entry.startedAt);
  const end = Date.parse(entry.finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return end - start;
}


/**
 * The groups of phases a profile runs as one concurrent stage, in rail order.
 *
 * Derived from the SAME policy the engine uses (`concurrentStages` over the
 * profile's read-only steps), never from a list written here: if a profile changes,
 * the rail changes with it. A group of one is omitted — there is nothing to mark.
 */
/**
 * The suffix a rail row carries when its phase belongs to a concurrent stage.
 *
 * The first member says "together" and the rest only carry the mark, so the group
 * reads as one block: `VALIDATE_STEP ⫴ together` / `SECURE_CHECK ⫴` / `REVIEW ⫴`.
 * A phase in no group gets nothing, and a group of one never happens (the engine
 * only groups two or more).
 */
/**
 * What the header calls "active": every phase currently in flight, in rail order.
 *
 * A concurrent stage runs several at once, so naming one of them is a half-truth —
 * and naming the LAST one to announce itself, as the header did, is worse: it reads
 * as "this is the only thing running" even when three are. Ordered by the profile's
 * own sequence so the list does not jump around between renders.
 *
 * A phase counts as running when it announced itself and has not been given a
 * verdict yet. A finished phase is excluded, which is what keeps the header and the
 * rail telling the same story.
 */
export function runningPhases(
  phases: Record<string, PhaseStatus>,
  order: readonly string[],
  currentPhase: string,
): string[] {
  const running = order.filter((phase) => {
    const state = phases[phase];
    return state !== undefined && state.startedAt !== undefined && state.verdict === undefined;
  });
  // A phase the profile no longer lists (a FIX turn, or a name from an older state
  // file) still earns a mention rather than vanishing from the header.
  if (currentPhase !== "" && !order.includes(currentPhase)) {
    const state = phases[currentPhase];
    if (state?.startedAt !== undefined && state.verdict === undefined) running.push(currentPhase);
  }
  return running;
}


export function concurrentMarker(groups: readonly string[][], phase: string): string | undefined {
  const group = groups.find((candidate) => candidate.includes(phase));
  if (group === undefined || group.length < 2) return undefined;
  return group[0] === phase ? " ⫴ together" : " ⫴";
}


export function concurrentGroups(profile?: ProfileName): string[][] {
  const steps = [...new Set<string>(phasesForProfile(profile))].map((phase) => ({
    phase: phase as PhaseName,
    readOnly: READ_ONLY_PHASES.has(phase),
  }));
  return concurrentStages(steps).map((stage) => stage.map((step) => step.phase));
}

/** Phases that may run together: the same four the engine guards as read-only. */
const READ_ONLY_PHASES: ReadonlySet<string> = new Set([
  "SPEC_AUDIT",
  "VALIDATE_STEP",
  "SECURE_CHECK",
  "REVIEW",
]);


export function Dashboard({
  engine,
  cfg,
  autoExit = true,
  iterations = [],
}: {
  engine: CycleEngine;
  cfg: RunConfig;
  autoExit?: boolean;
  /** The plan's iteration titles, shown by the `i` list. Informative only. */
  iterations?: readonly string[];
}) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const terminalSize = useTerminalSize();
  const [spinnerIndex, setSpinnerIndex] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [streamScroll, setStreamScroll] = useState(0);
  const [streamLines, setStreamLines] = useState<string[]>([]);
  /** `z`: the output panel hides the pipeline and owns the full content width. */
  const [streamMaximized, setStreamMaximized] = useState(false);
  /**
   * `i`: the plan's iteration titles. `null` means the list is closed; a number
   * is the 0-based iteration the window is centred on. It is a view state, so it
   * never touches the run.
   */
  const [iterationFocus, setIterationFocus] = useState<number | null>(null);
  /**
   * The titles the list shows. A caller may hand them over (the CLI does), but
   * the live console swaps this dashboard in on handoff without them — and the
   * plan is already on disk, so the panel reads it instead of quietly having
   * nothing to show. A missing or unparseable plan is the only empty case, and
   * `i` reports that in the log rather than doing nothing.
   */
  const planInfo = useMemo<{ titles: readonly string[]; goals: readonly string[] }>(() => {
    try {
      const plan = loadPlan(cfg.planPath);
      return {
        titles: plan.iterations.map((iteration) => iteration.title),
        // The goal is what the browser can actually show when you move the
        // cursor; a plan without goals yields empty strings, and the modal then
        // names the title instead of inventing a line.
        goals: plan.iterations.map((iteration) => iteration.goal ?? ""),
      };
    } catch {
      return { titles: [], goals: [] };
    }
  }, [cfg.planPath]);
  const planTitles = iterations.length > 0 ? iterations : planInfo.titles;

  const [ui, setUi] = useState<UiState>(() => {
    const st = engine.getState();
    const initialLogs = events.getRecentLogs().map((e) => ({
      level: e.level,
      message: e.message,
      timestamp: e.timestamp
        ? new Date(e.timestamp).toTimeString().split(" ")[0] ?? ""
        : new Date().toTimeString().split(" ")[0] ?? "",
    }));
    return {
      currentIteration: st.currentIteration,
      totalIterations: 1,
      iterationTitle: "",
      iterationModules: [],
      currentPhase: st.currentPhase,
      phaseStartedAt: Date.now(),
      runStartedAt: Date.now(),
      paused: false,
      // A resumed run already has a history, and the dashboard used to start from
      // an empty phase map: the steps that finished *before* the resume stayed
      // unmarked and the header's bar showed 0% on a half-done iteration. Seed
      // from what the state already recorded so the screen tells the truth from
      // the first frame.
      phases: seedPhases(st.history, st.currentIteration),
      streamTotalChars: 0,
      logs: initialLogs,
      verbose: false,
      // The persisted history is the only record of verdicts from a previous run;
      // the pill needs them as soon as the dashboard mounts.
      verdicts: Object.fromEntries(
        (Array.isArray(st.history) ? st.history : [])
          .filter((entry) => entry.verdict !== undefined)
          .map((entry) => [entry.phase, entry.verdict]),
      ),
    };
  });

  const streamBuf = useRef<string>("");
  /**
   * `v` changes what the panel *is*, not how wide it is: off, it shows the phase
   * that is running; on, it keeps the whole run's output — every phase's stream,
   * a separator per phase, and the report of any phase that streamed nothing —
   * so the panel becomes a transcript you can scroll back through.
   */
  const verboseRef = useRef(false);
  const traceBuf = useRef<string>("");
  const flushRef = useRef<() => void>(() => {});
  const logBuf = useRef<Array<{ level: "info" | "warn" | "error"; message: string; timestamp: string }>>(
    ui.logs,
  );

  useEffect(() => {
    verboseRef.current = ui.verbose;
  }, [ui.verbose]);

  // A decision owns the keyboard: an informative overlay must get out of its way
  // instead of swallowing the keys the decision advertises.
  useEffect(() => {
    if (ui.decision) setIterationFocus(null);
  }, [ui.decision]);

  /** Append to the whole-run transcript, trimming the oldest lines past the cap. */
  const traceAppend = (text: string) => {
    traceBuf.current += text;
    if (traceBuf.current.length > MAX_TRACE_CHARS) {
      const keepFrom = traceBuf.current.length - Math.floor(MAX_TRACE_CHARS * 0.75);
      const cut = traceBuf.current.indexOf("\n", keepFrom);
      traceBuf.current = cut >= 0 ? traceBuf.current.slice(cut + 1) : traceBuf.current.slice(keepFrom);
    }
  };

  const [mcpStatus, setMcpStatus] = useState<McpStatusReport | null>(null);

  // Idle cost: both timers run only while a cycle is executing. The spinner needs
  // ~12 fps, the elapsed clock only needs whole seconds.
  const running = engine?.isRunning === true;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      setSpinnerIndex((i) => (i + 1) % SPINNER_FRAMES.length);
    }, 80);
    return () => clearInterval(timer);
  }, [running]);
  useEffect(() => {
    if (!running) return;
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(clock);
  }, [running]);

  // Poll MCP status periodically (on mount, and every 15s) strictly bounded by timeout
  useEffect(() => {
    if (!engine?.runtime) return;
    let active = true;
    const poll = async () => {
      try {
        const report = await fetchMcpStatusWithTimeout(engine.runtime, MCP_STATUS_POLL_TIMEOUT_MS);
        if (active) setMcpStatus(report);
      } catch {
        if (active) {
          setMcpStatus({
            servers: [],
            totalTools: 0,
            healthy: false,
            degraded: true,
            error: "Failed to poll MCP status",
          });
        }
      }
    };
    void poll();
    const timer = setInterval(poll, 15000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [engine?.runtime]);

  useEffect(() => {
    let streamTimer: ReturnType<typeof setTimeout> | null = null;
    let exitTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingStreamChars = 0;
    let lastFlushTime = 0;

    const flushStream = () => {
      if (streamTimer) {
        clearTimeout(streamTimer);
        streamTimer = null;
      }
      lastFlushTime = Date.now();
      // Verbose renders the run rather than the phase: one buffer, one cap, and
      // the phase separators are just lines in it.
      const allLines = (verboseRef.current ? traceBuf.current : streamBuf.current).split("\n");
      const lines =
        allLines.length > MAX_STREAM_ROWS
          ? allLines.slice(-MAX_STREAM_ROWS)
          : allLines;
      if (allLines.length > MAX_STREAM_ROWS) {
        streamBuf.current = lines.join("\n");
      }
      setStreamLines(lines);
      if (pendingStreamChars > 0) {
        const added = pendingStreamChars;
        pendingStreamChars = 0;
        setUi((s) => ({
          ...s,
          streamTotalChars: s.streamTotalChars + added,
        }));
      }
    };
    // The key handler lives in another closure: it needs the same flush so
    // toggling `v` repaints from the new source immediately.
    flushRef.current = flushStream;

    const offs: Array<() => void> = [
      events.on("iterationStart", (e) => {
        setUi((s) => ({
          ...s,
          currentIteration: e.iteration,
          totalIterations: e.totalIterations,
          iterationTitle: e.title,
          iterationModules: e.modules ?? [],
          // Re-seed instead of clearing. `iterationStart` fires on the resumed
          // iteration too, so an unconditional `phases: {}` used to erase exactly
          // what the initial state had just seeded — the steps that finished before
          // the resume went unmarked again and the bar fell back to 0%. A *new*
          // iteration clears, because none of its phases have run yet.
          phases: seedPhases(engine.getState().history, e.iteration),
        }));
      }),
      events.on("phaseStart", (e) => {
        if (streamTimer) {
          clearTimeout(streamTimer);
          streamTimer = null;
        }
        pendingStreamChars = 0;
        streamBuf.current = "";
        {
          // The trace is a run log, not a verbose-only buffer: recording it
          // always is what lets `v` show the phases that already finished
          // instead of an empty panel until the next phase emits something.
          const where = e.totalIterations
            ? `iter ${e.iteration}/${e.totalIterations}`
            : `iter ${e.iteration}`;
          traceAppend(`\n──── ${e.phase} · ${where} · attempt ${e.attempt} ────\n`);
        }
        if (verboseRef.current) flushStream();
        else setStreamLines([]);
        setStreamScroll(0);
        setUi((s) => ({
          ...s,
          currentIteration: e.iteration,
          totalIterations: e.totalIterations ?? s.totalIterations,
          iterationTitle: e.iterationTitle ?? s.iterationTitle,
          currentPhase: e.phase,
          phaseStartedAt: Date.now(),
          phases: {
            ...s.phases,
            [e.phase]: {
              attempt: e.attempt,
              startedAt: Date.now(),
            },
          },
        }));
      }),
      events.on("phaseStream", (e) => {
        streamBuf.current += e.text;
        traceAppend(e.text);
        pendingStreamChars += e.text.length;
        const now = Date.now();
        if (now - lastFlushTime >= 60) {
          flushStream();
        } else if (!streamTimer) {
          streamTimer = setTimeout(flushStream, 60);
        }
      }),
      events.on("phaseEnd", (r) => {
        // A subprocess runtime buffers its output: the phase's report is what the
        // panel would show, so a transcript that dropped it would be a transcript
        // with holes.
        // A subprocess runtime streams nothing: its report is the only thing the
        // phase produced, so a transcript without it would have holes.
        if (streamBuf.current.trim().length === 0 && r.result.raw) {
          traceAppend(`\n${r.result.raw.trimEnd()}\n`);
        }
        flushStream();
        setUi((s) => ({
          ...s,
          lastReport: r.result,
        }));
      }),
      events.on("verdict", (e) => {
        setUi((s) => ({
          ...s,
          phases: {
            ...s.phases,
            [e.phase]: {
              verdict: e.verdict,
              attempt: e.attempt,
              durationMs: e.durationMs,
            },
          },
          // `phaseEnd` fires inside `runOnce`, before the gate has decided, so the
          // report it carried had no verdict yet — the panel said `verdict: n/a`
          // while the phase list beside it showed the real one. The verdict arrives
          // here, one event later; stamp it onto the report already on screen.
          //
          // In a concurrent stage the two streams INTERLEAVE: several phases reach
          // `phaseEnd` before any verdict arrives, so the report on screen is often a
          // different phase's. Stamping only when the phase matches left the visible
          // report permanently `unrecorded`; the verdict is kept per phase instead,
          // and the pill resolves whichever report it is showing against that map.
          verdicts: { ...s.verdicts, [e.phase]: e.verdict },
        }));
      }),
      events.on("decision", (req) => setUi((s) => ({ ...s, decision: req }))),
      events.on("decisionResolved", () => setUi((s) => ({ ...s, decision: undefined }))),
      events.on("log", (e) => {
        const time = e.timestamp
          ? new Date(e.timestamp).toTimeString().split(" ")[0] ?? ""
          : new Date().toTimeString().split(" ")[0] ?? "";
        logBuf.current = [
          ...logBuf.current.slice(-19),
          { level: e.level, message: e.message, timestamp: time },
        ];
        setUi((s) => ({ ...s, logs: logBuf.current }));
      }),
      events.on("done", () => {
        flushStream();
        // A failed promotion strands the iteration on its sandbox branch; name it
        // instead of leaving only a generic end state (AC-49.3).
        const promotion = engine.getState().promotion;
        if (promotion) setUi((s) => ({ ...s, promotion }));
        if (autoExit) {
          if (exitTimer) clearTimeout(exitTimer);
          exitTimer = setTimeout(() => exit(), 500);
        }
      }),
    ];
    return () => {
      offs.forEach((off) => off());
      if (streamTimer) {
        clearTimeout(streamTimer);
        streamTimer = null;
      }
      if (exitTimer) {
        clearTimeout(exitTimer);
        exitTimer = null;
      }
    };
  }, [exit, autoExit]);

  // Calculate dynamic heights. The raven header's row cost is derived from the
  // same plan the header renders, so art never eats into the cards (AC-29.3).
  const headerContextRows = ui.iterationModules.length > 0 ? 4 : 3;
  const headerPlan = useRavenHeaderPlan(
    headerContextRows,
    VIEWPORT_RESERVED_ROWS,
    terminalSize,
    VIEW_OUTER_INSET,
  );
  const headerHeight = headerPlan.height;
  const footerHeight = FOOTER_HEIGHT;
  const reportHeight = ui.lastReport && !ui.decision ? REPORT_HEIGHT : 0;
  const promotionFailed =
    ui.promotion?.status === "conflict" || ui.promotion?.status === "failed";
  const promotionHeight = promotionFailed && !ui.decision ? PROMOTION_HEIGHT : 0;

  // Dynamically allocate log count to ensure middle cards remain comfortably visible
  let maxLogsAllowed = 0;
  if (terminalSize.rows >= 36) maxLogsAllowed = 5;
  else if (terminalSize.rows >= 30) maxLogsAllowed = 3;
  else if (terminalSize.rows >= 24) maxLogsAllowed = 2;
  else if (terminalSize.rows >= 20) maxLogsAllowed = 1;

  const visibleLogs = ui.logs.slice(-maxLogsAllowed);
  const logsHeight =
    visibleLogs.length > 0 ? visibleLogs.length + cardChrome("tertiary").rows : 0;

  // The decision modal charges before the middle cards, but it can never charge
  // more than the frame has: this is everything left once the header, the middle
  // floor, the log tail, the report pill, the notice and the footer are paid for
  // (REQ-69). `decisionModalHeight` turns that budget into the exact row cost.
  const decisionMaxRows = Math.max(
    DECISION_MIN_ROWS,
    terminalSize.rows -
      headerHeight -
      footerHeight -
      MIDDLE_MIN_ROWS -
      logsHeight -
      reportHeight -
      promotionHeight -
      1,
  );
  const decisionHeight = ui.decision
    ? decisionModalHeight(ui.decision, decisionMaxRows)
    : 0;

  // The iteration list pays from the same budget as the decision modal: the rows
  // the frame has left after its fixed chrome. It is closed by default, so it
  // costs nothing until the reader asks for it.
  const iterationMaxRows = Math.max(
    ITERATION_LIST_CHROME + 1,
    terminalSize.rows -
      headerHeight -
      footerHeight -
      MIDDLE_MIN_ROWS -
      logsHeight -
      reportHeight -
      promotionHeight -
      1,
  );
  const iterating = iterationFocus !== null && !ui.decision && planTitles.length > 0;
  const iterationHeight = iterating
    ? Math.min(
        iterationMaxRows,
        ITERATION_LIST_CHROME +
          Math.max(1, iterationListWindow(planTitles.length, iterationFocus, iterationMaxRows).length),
      )
    : 0;

  const middleHeight = Math.max(
    MIDDLE_MIN_ROWS,
    terminalSize.rows -
      headerHeight -
      footerHeight -
      logsHeight -
      decisionHeight -
      iterationHeight -
      reportHeight -
      promotionHeight -
      1,
  );
  const streamLinesCount = Math.max(1, middleHeight - cardChrome("secondary").rows);

  // The stream column's real width: the outer `paddingX={1}` inset plus the
  // same percentage share the layout below gives its Box. Markdown rules use
  // this, so a `---` is one row at any terminal width.
  const contentColumns = Math.max(1, terminalSize.columns - VIEW_OUTER_INSET);
  const streamWidth = streamMaximized
    ? contentColumns
    : Math.max(1, Math.floor(contentColumns * 0.58));
  const streamBodyWidth = Math.max(1, streamWidth - cardChrome("secondary").columns);

  // Wrapping is the expensive part, so it happens exactly when the text or the
  // width changes — never once per spinner frame (ADR-74).
  const streamRows = useMemo(
    () => capStreamRows(markdownBlockRows(streamLines, streamBodyWidth, streamLineColor)),
    [streamLines, streamBodyWidth],
  );
  const reportText = ui.lastReport?.raw?.trimEnd() ?? "";
  const reportRows = useMemo(
    () => (reportText ? capStreamRows(markdownBlockRows(reportText.split("\n"), streamBodyWidth)) : []),
    [reportText, streamBodyWidth],
  );
  const hasStream = streamLines.some((line) => line.trim().length > 0);
  const outputRows = hasStream ? streamRows : reportRows;
  const maxStreamScroll = Math.max(0, outputRows.length - streamLinesCount);

  useInput((input, key) => {
    if (ui.decision) {
      const c = input.toLowerCase();
      if (ui.decision.kind === "permission") {
        if (c === "a") engine.resolveDecision("continue");
        else if (c === "o") engine.resolveDecision("retry");
        else if (c === "d") engine.resolveDecision("deny");
      } else if (ui.decision.kind === "question") {
        if (c === "c" || c === "a" || c === "1" || c === "y") engine.resolveDecision("continue");
        else if (c === "d" || c === "n") engine.resolveDecision("deny");
      } else {
        // `post-cycle-live` is the only kind that can offer the promotion
        // recovery, and it says so through `choices` (ADR-62): a key the prompt
        // did not advertise must stay a no-op.
        const offers = (choice: DecisionChoice): boolean =>
          !ui.decision?.choices || ui.decision.choices.includes(choice);
        if (c === "t" && offers("retry-promotion")) engine.resolveDecision("retry-promotion");
        else if (c === "p" && offers("repair")) engine.resolveDecision("repair");
        else if (c === "r") engine.resolveDecision("retry");
        else if (c === "c") engine.resolveDecision("continue");
        else if (c === "a") engine.resolveDecision("abort");
      }
      return;
    }

    // The iteration list is read-only and owns the keyboard while it is open:
    // Esc closes it (it must not abort the run), `i` toggles it, and the arrows
    // walk the titles. Any other key is consumed so nothing leaks to the cycle.
    if (iterationFocus !== null) {
      if (input === "i" || key.escape) {
        setIterationFocus(null);
        return;
      }
      if (key.upArrow) {
        setIterationFocus((f) => Math.max(0, (f ?? 0) - 1));
        return;
      }
      if (key.downArrow) {
        setIterationFocus((f) => Math.min(planTitles.length - 1, (f ?? 0) + 1));
        return;
      }
      return;
    }

    // `z` gives the output panel the whole content row (and hides the pipeline)
    // while a second press restores the split. It is a view key, so it never
    // disturbs the run itself.
    if (input === "z" && !key.ctrl && !key.meta) {
      setStreamMaximized(nextStreamMaximized);
      return;
    }
    // `y` copies the output — the original markdown, never the wrapped rows —
    // through OSC 52. Exactly one sequence per press, and nothing when there is
    // no report or stream to copy.
    if (input === "y" && !key.ctrl && !key.meta) {
      const text = hasStream ? streamLines.join("\n") : reportText;
      if (text.trim().length > 0) copyToTerminal(text, stdout);
      return;
    }

    // Scroll controls — trapped in card to prevent terminal window scroll leakage
    if (key.pageUp) {
      setStreamScroll((s) => Math.min(s + 4, maxStreamScroll));
      return;
    }
    if (key.pageDown) {
      setStreamScroll((s) => Math.max(s - 4, 0));
      return;
    }
    if (key.upArrow) {
      setStreamScroll((s) => Math.min(s + 2, maxStreamScroll));
      return;
    }
    if (key.downArrow) {
      setStreamScroll((s) => Math.max(s - 2, 0));
      return;
    }

    if (input === "p" || input === " ") {
      if (ui.paused) engine.resume();
      else engine.pause();
      setUi((s) => ({ ...s, paused: !s.paused }));
    } else if (input === "i") {
      if (planTitles.length === 0) {
        // A key that does nothing is indistinguishable from a broken app: say why.
        events.emit("log", {
          level: "warn",
          message: "[i] no iteration titles: plan.md is missing or has no iterations",
          timestamp: new Date().toISOString(),
        });
        return;
      }
      // Open on the running iteration, where the reader's attention already is.
      setIterationFocus(Math.min(Math.max(0, ui.currentIteration - 1), planTitles.length - 1));
    } else if (input === "v") {
      const next = !ui.verbose;
      verboseRef.current = next;
      // Both directions repaint now: turning it off must bring back the current
      // phase (or its report) instead of leaving the transcript on screen until
      // the next event happens to flush.
      flushRef.current();
      setUi((s) => ({ ...s, verbose: next }));
      setStreamScroll(0);
    } else if (key.escape || input === "q") {
      engine.requestAbort();
    }
  });

  const totalElapsed = now - ui.runStartedAt;
  const phaseElapsed = now - ui.phaseStartedAt;
  const spinner = SPINNER_FRAMES[spinnerIndex] ?? "⠋";

  // The bar is phase-weighted: a 1-iteration plan is not 100% before the first
  // phase runs, and each verdict moves it by 1/(iterations × phases) of the run.
  const donePhases = useMemo(
    () =>
      new Set(
        Object.entries(ui.phases)
          .filter(([, phase]) => phase.verdict !== undefined)
          .map(([name]) => name),
      ),
    [ui.phases],
  );
  const progressPercent = useMemo(
    () =>
      runProgressPercent({
        currentIteration: ui.currentIteration,
        totalIterations: ui.totalIterations,
        profile: cfg.profile,
        donePhases,
      }),
    [ui.currentIteration, ui.totalIterations, cfg.profile, donePhases],
  );

  const streamStart = Math.max(0, outputRows.length - streamLinesCount - streamScroll);
  const visibleStreamRows = outputRows.slice(streamStart, streamStart + streamLinesCount);

  return (
    <Box
      flexDirection="column"
      width={terminalSize.columns}
      height={terminalSize.rows}
      paddingX={1}
      paddingY={0}
    >
      <HeaderCard
        plan={headerPlan}
        iteration={ui.currentIteration}
        totalIterations={ui.totalIterations}
        progress={progressPercent}
        iterationTitle={ui.iterationTitle}
        modules={ui.iterationModules}
        currentPhase={ui.currentPhase}
        phases={ui.phases}
        profile={cfg.profile}
        paused={ui.paused}
        totalElapsed={totalElapsed}
        phaseElapsed={phaseElapsed}
        spinner={spinner}
        busy={running}
        spinnerIndex={spinnerIndex}
        cfg={cfg}
        mcpStatus={mcpStatus}
        agentId={engine.runtime.id}
      />

      <Box flexDirection="row" height={middleHeight} marginTop={0}>
        {!streamMaximized && (
          <Box width="42%" flexDirection="column" marginRight={1}>
            <PipelineCard
              phases={ui.phases}
              currentPhase={ui.currentPhase}
              phaseElapsed={phaseElapsed}
              now={now}
              spinner={spinner}
              height={middleHeight}
              profile={cfg.profile}
              iteration={ui.currentIteration}
              totalIterations={ui.totalIterations}
            />
          </Box>
        )}
        <Box width={streamMaximized ? "100%" : "58%"} flexDirection="column">
          <StreamCard
            rows={visibleStreamRows}
            totalLines={outputRows.length}
            scrollOffset={streamScroll}
            maxScroll={maxStreamScroll}
            chars={ui.streamTotalChars}
            spinner={spinner}
            verbose={ui.verbose}
            height={middleHeight}
            report={ui.lastReport?.raw ?? ""}
            runtimeId={engine.runtime.id}
            streamsOutput={engine.runtime.capabilities?.streaming === true}
            width={streamWidth}
          />
        </Box>
      </Box>

      {visibleLogs.length > 0 && <LogsCard logs={visibleLogs} />}

      {promotionHeight > 0 && ui.promotion ? (
        <Box paddingX={1}>
          <Text color={THEME.danger} wrap="truncate">
            {STATUS_GLYPHS.blocked} PROMOTION FAILED — branch{" "}
            <Text bold>{sanitizeTerminalText(ui.promotion.branch)}</Text> preserved
            {ui.promotion.backups && ui.promotion.backups.length > 0
              ? ` · backups: ${ui.promotion.backups.map(sanitizeTerminalText).join(", ")}`
              : ""}
          </Text>
        </Box>
      ) : null}

      {ui.decision ? <DecisionModal req={ui.decision} maxRows={decisionMaxRows} /> : null}

      {iterating ? (
        <IterationListModal
          titles={planTitles}
          goals={planInfo.goals}
          current={ui.currentIteration}
          focus={iterationFocus ?? 0}
          maxRows={iterationMaxRows}
          height={iterationHeight}
        />
      ) : null}

      {ui.lastReport && !ui.decision && (
        <ReportPill report={ui.lastReport} verdicts={ui.verdicts} />
      )}

      <FooterBar
        paused={ui.paused}
        verbose={ui.verbose}
        hasDecision={Boolean(ui.decision)}
        usage={formatUsage(engine?.getState().usage)}
        columns={contentColumns}
      />
    </Box>
  );
}

function HeaderCard({
  plan,
  iteration,
  totalIterations,
  progress,
  iterationTitle,
  modules,
  currentPhase,
  phases,
  profile,
  paused,
  totalElapsed,
  phaseElapsed,
  spinner,
  busy,
  spinnerIndex,
  cfg,
  mcpStatus,
  agentId,
}: {
  plan: RavenHeaderPlan;
  iteration: number;
  totalIterations: number;
  /** Phase-weighted percent of the whole run (see src/tui/progress.ts). */
  progress: number;
  iterationTitle: string;
  modules: string[];
  currentPhase: string;
  /** Per-phase state, so the header can name every phase currently in flight. */
  phases: Record<string, PhaseStatus>;
  /** The active profile: it owns the rail order the header reuses. */
  profile?: ProfileName;
  paused: boolean;
  totalElapsed: number;
  phaseElapsed: number;
  spinner: string;
  /** A cycle is running: the raven opens its beak while thinking. */
  busy: boolean;
  /** The shared 80 ms tick the blink phase is derived from. */
  spinnerIndex: number;
  cfg: RunConfig;
  mcpStatus?: McpStatusReport | null;
  /** Active agent target, so the MCP badge attributes its numbers (AC-32.4). */
  agentId?: string;
}) {
  const isFix = currentPhase.startsWith("FIX");
  const progressStr = renderProgressBar(progress);
  const mcpBadge = formatMcpBadge(mcpStatus, agentId);
  /** Same precedence as the live header: busy > degraded > idle. */
  const mood: RavenMood = ravenMood({ busy, degraded: mcpBadge.status === "degraded" });
  const blink = ravenBlink(spinnerIndex);
  // The engine's badge speaks pictographs; the console paints the measured
  // alphabet instead (REQ-76), so every surface uses the mapped text.
  const mcpLabel = mcpBadgeText(mcpBadge);
  // The raven brand is followed by meaningful run context (AC-29.4). Every
  // dynamic value is sanitized and clamped to the columns actually left over,
  // and detail that no longer fits is dropped instead of wrapped, so each row
  // costs exactly the one line the layout budgeted for it (AC-29.3).
  const rowWidth = plan.contentWidth;
  const gap = 2;
  const statusLabel = paused ? "[PAUSED]" : `[${spinner} RUNNING]`;
  const modeLabel = "mode: ";
  const modeBudget = Math.max(4, Math.min(14, rowWidth - statusLabel.length - modeLabel.length - 20));
  const safeMode = headerValue(cfg.mode, modeBudget);
  const elapsedLabel = `Elapsed: ${formatDurationSec(totalElapsed)}`;
  const usedStatus = statusLabel.length + 1 + modeLabel.length + safeMode.length + 3;
  const mcpRoom = rowWidth - usedStatus - elapsedLabel.length - gap - 2;
  // The badge now carries its source agent (`· opencode`), so it gets a wider
  // budget — still clamped to the room actually left on the row (AC-29.3).
  const mcpText = mcpRoom >= 10 ? headerValue(mcpLabel, Math.min(40, mcpRoom)) : "";

  const iterLabel = `Iter ${iteration}/${totalIterations}: `;
  const titleRoom = rowWidth - iterLabel.length - progressStr.length - gap - 2;
  const titleValue = titleRoom >= 8 ? headerValue(iterationTitle, titleRoom) : "";
  const progressValue = titleRoom >= 8 ? progressStr : "";

  const modulesLine = headerValue(modules.join(", "), Math.max(8, rowWidth - "modules: ".length - 2));

  // Several phases can be in flight at once (a concurrent stage), so the header
  // names them all instead of whichever announced itself last.
  const active = runningPhases(phases, [...new Set<string>(phasesForProfile(profile))], currentPhase);
  const activeLabel = active.length > 1 ? "Active Phases: " : "Active Phase: ";
  const durationLabel = ` (${formatDurationSec(phaseElapsed)})`;
  const phaseBudget = Math.max(6, Math.min(52, Math.floor(rowWidth * 0.42)));
  const safePhase = headerValue(active.length > 0 ? active.join(", ") : currentPhase, phaseBudget);
  const usedLeft = activeLabel.length + safePhase.length + durationLabel.length;
  // Models live in the right cell of the phase row. The three ROLES are what the
  // cycle actually runs (ADR-80) — the judge is not decoration, it is the model
  // that reviews the increment — so the run header paints the same cells the live
  // console does, through the same pure layout function. Only the *short* id is
  // shown (the provider prefix is the same for every role), which is what this
  // row always did; `headerRoleCells` owns the budget and the "judge follows the
  // executor" collapse.
  const roleRoom = Math.max(0, rowWidth - usedLeft - gap);
  const shortId = (reference: string | undefined): string =>
    (reference ?? "").split("/").pop() ?? "";
  const roleCells = headerRoleCells(
    [
      { role: "thinker", model: shortId(cfg.thinker), ...(cfg.reasoning?.thinker ? { effort: cfg.reasoning.thinker } : {}) },
      { role: "executor", model: shortId(cfg.executor), ...(cfg.reasoning?.executor ? { effort: cfg.reasoning.executor } : {}) },
      {
        role: "judge",
        model: shortId(cfg.judge ?? cfg.executor),
        ...(cfg.reasoning?.judge ? { effort: cfg.reasoning.judge } : {}),
        ...(shortId(cfg.judge ?? cfg.executor) === shortId(cfg.executor) ? { inherits: true } : {}),
      },
    ],
    roleRoom,
    gap,
  );

  const rows: React.ReactNode[][] = [
    [
      <>
        <Text bold color={paused ? THEME.warn : THEME.ok} wrap="truncate">
          {`${statusLabel} `}
        </Text>
        <Text color={THEME.muted}>mode: </Text>
        <Text bold color={THEME.text} wrap="truncate">
          {safeMode}
        </Text>
        {mcpText ? (
          <Text key="mcp" color={mcpStatusToken(mcpBadge.status)} wrap="truncate">
            {` · ${mcpText}`}
          </Text>
        ) : null}
      </>,
      <Text key="elapsed" bold color={THEME.text} wrap="truncate">
        {elapsedLabel}
      </Text>,
    ],
    [
      <>
        <Text bold color={THEME.text}>{iterLabel}</Text>
        <Text color={THEME.accentStrong} wrap="truncate">
          {titleValue || "(initializing...)"}
        </Text>
      </>,
      ...(progressValue
        ? [
            <Text key="progress" color={THEME.accent} wrap="truncate">
              {progressValue}
            </Text>,
          ]
        : []),
    ],
  ];

  if (modules.length > 0) {
    rows.push([
      <Text key="modules" color={THEME.muted} wrap="truncate">
        modules: <Text color={THEME.warn}>{modulesLine}</Text>
      </Text>,
    ]);
  }

  rows.push([
    <>
      <Text color={THEME.muted}>{activeLabel}</Text>
      <Text bold color={isFix ? THEME.thinker : THEME.info} wrap="truncate">
        {safePhase}
      </Text>
      <Text color={THEME.muted}>{durationLabel}</Text>
    </>,
    ...roleCells.map((cell) => (
      <React.Fragment key={cell.role}>
        <Text color={THEME.muted}>{cell.label}</Text>
        <Text color={THEME[cell.role]} wrap="truncate">
          {cell.model}
          {cell.effort ? ` · ${cell.effort}` : null}
          {cell.sharedWith ? ` · ${cell.sharedWith}` : null}
          {cell.sharedEffort ? ` · ${cell.sharedEffort}` : null}
        </Text>
      </React.Fragment>
    )),
  ]);

  return <RavenHeader plan={plan} rows={rows} mood={mood} blink={blink} />;
}

function PipelineCard({
  phases,
  currentPhase,
  phaseElapsed,
  now,
  spinner,
  height,
  profile,
  iteration,
  totalIterations,
}: {
  phases: Record<string, PhaseStatus>;
  currentPhase: string;
  phaseElapsed: number;
  /** Wall clock for this frame, so each running phase shows its OWN elapsed time. */
  now: number;
  spinner: string;
  height?: number;
  /** The active methodology profile — it owns the order, not this panel. */
  profile?: ProfileName;
  /** The increment being run, printed in the title as `iter n/m`. */
  iteration: number;
  totalIterations: number;
}) {
  // The panel lists the phases the *active profile* runs, in the order it runs
  // them. The registry order would show `VERIFY` last while the Huginn Cycle
  // runs it right after `EXECUTE`, so an honest run read as an out-of-order one.
  const displayPhases: string[] = [];
  for (const base of [...new Set<string>(phasesForProfile(profile))]) {
    displayPhases.push(base);
    for (const key of Object.keys(phases)) {
      if (key.startsWith("FIX") && !displayPhases.includes(key)) {
        if (
          (base === "SPEC_AUDIT" && key === "FIX_SPEC") ||
          (base === "VALIDATE_STEP" && key === "FIX_VALIDATE") ||
          (base === "TEST_MODULE" && key === "FIX_TEST") ||
          (base === "VERIFY" && key === "FIX_VERIFY") ||
          (base === "SECURE_CHECK" && key === "FIX_SECURITY") ||
          (base === "REVIEW" && key === "FIX_REVIEW")
        ) {
          displayPhases.push(key);
        }
      }
    }
  }
  if (!displayPhases.includes(currentPhase)) {
    displayPhases.push(currentPhase);
  }

  // The concurrent stage each phase belongs to, if any.
  const groups = concurrentGroups(profile).filter((group) => group.length > 1);
  const groupOf = (phase: string): string[] | undefined =>
    groups.find((group) => group.includes(phase));

  // Constrain visible phase items to available card height
  const maxItems = height ? Math.max(2, height - cardChrome("secondary").rows) : displayPhases.length;
  let itemsToRender = displayPhases;
  if (displayPhases.length > maxItems) {
    const curIdx = displayPhases.indexOf(currentPhase);
    const start = Math.max(0, Math.min(curIdx - Math.floor(maxItems / 2), displayPhases.length - maxItems));
    itemsToRender = displayPhases.slice(start, start + maxItems);
  }

  return (
    <Card
      tone="secondary"
      title="PIPELINE PHASES"
      titleRight={
        <Text color={THEME.muted} wrap="truncate">
          {`iter ${iteration}/${Math.max(1, totalIterations)}`}
        </Text>
      }
      height={height}
      minHeight={6}
    >
      {itemsToRender.map((name, index) => {
        const st = phases[name];
        const isCurrent = name === currentPhase;
        const isFix = name.startsWith("FIX");
        // Same definition the header uses: announced and not yet judged. `undefined`
        // means it has not started, so it stays a pending dot.
        const running =
          st !== undefined && st.startedAt !== undefined && st.verdict === undefined
            ? st.startedAt
            : undefined;

        let icon: string = STATUS_GLYPHS.pending;
        let color: string | undefined = THEME.muted;
        let badge = "";

        // A phase that already has a verdict is DONE, even if it is still the last
        // one to have announced itself. Found live: SECURE_CHECK passed and the rail
        // kept painting the spinner and a running clock over it, because `isCurrent`
        // was tested first — and in a concurrent stage `currentPhase` stays on the
        // last phase to start until another one does. The verdict now wins.
        //
        // A retry is safe from this: `phaseStart` REPLACES the entry with
        // `{ attempt, startedAt }`, so a re-run has no verdict until it earns one.
        if (st?.verdict) {
          icon = verdictIcon(st.verdict);
          color = THEME[verdictToken(st.verdict)];
          badge =
            st.verdict === "pass"
              ? st.durationMs
                ? formatDurationTerse(st.durationMs)
                : "pass"
              : st.verdict === "warning"
                ? "warn"
                : st.verdict === "blocked"
                  ? "blocked"
                  : "skip";
        } else if (running !== undefined) {
          // EVERY phase in flight gets the spinner, not only the last one to
          // announce itself: a concurrent stage runs several, and showing one
          // spinner beside two "pending" dots said the wrong thing about work that
          // was already happening. Each carries its OWN elapsed time.
          icon = spinner;
          color = isFix ? THEME.thinker : THEME.accentStrong;
          badge = `(${formatDurationSec(Math.max(0, now - running))})`;
        }

        // The pipeline reads as a journey, not a list: every phase hangs off the
        // same rail, the last one closes it with `└─`, and the current node keeps
        // the status glyph (the spinner) that says where the run actually is.
        const isLast = index === itemsToRender.length - 1;
        const rail = isFix ? "   └─ " : ` ${isLast ? "└─" : "├─"} `;
        // Phases the profile runs as ONE concurrent stage share a bracket, so the
        // rail says out loud what the engine already does. Without it a reader had
        // no way to tell two phases running together from two running in a row, and
        // the only evidence was a log line that scrolls away.
        const marker = concurrentMarker(groups, name);
        return (
          <Box key={name} justifyContent="space-between">
            <Text color={color} wrap="truncate">
              {icon}
              {rail}
              <Text bold={isCurrent}>
                {`${name.padEnd(13)}${EVIDENCE_GLYPHS[evidenceClassForPhase(name)]}`}
              </Text>
              {marker ? <Text color={THEME.muted}>{marker}</Text> : null}
            </Text>
            <Text dimColor={THEME.colorEnabled && !isCurrent} color={color}>
              {st?.attempt && st.attempt > 1 ? `[att ${st.attempt}] ` : ""}
              {badge}
            </Text>
          </Box>
        );
      })}
    </Card>
  );
}

/**
 * The run dashboard's output panel (ADR-50 / REQ-51).
 *
 * Three honest body modes, in order of what the engine actually has:
 *   1. **stream** — incremental text, when the runtime has an event channel;
 *   2. **report** — the tail of the last finished phase's real report, which is
 *      all a subprocess runtime ever produces (AC-51.1);
 *   3. **idle** — two ravens and a rotating phrase, with one line naming the
 *      runtime and why there is nothing live to show (AC-51.2, AC-51.3).
 *
 * The waiting placeholder is kept only for a runtime that really can stream, so
 * the panel never claims to await output that will not arrive.
 */
export function StreamCard({
  rows,
  lines = [],
  totalLines,
  scrollOffset = 0,
  maxScroll = 0,
  chars,
  spinner,
  verbose,
  height,
  report = "",
  runtimeId,
  streamsOutput = true,
  width,
}: {
  /** Pre-wrapped terminal rows from `markdownBlockRows` (one per painted row). */
  rows?: MdSegment[][];
  lines?: string[];
  totalLines?: number;
  scrollOffset?: number;
  maxScroll?: number;
  chars: number;
  spinner: string;
  verbose: boolean;
  height?: number;
  /** The last finished phase's raw report, shown when nothing streams (AC-51.1). */
  report?: string;
  /** Active runtime id, named by the honesty note (AC-51.3). */
  runtimeId?: string;
  /** Whether the runtime can push incremental output (AC-51.3). */
  streamsOutput?: boolean;
  /** Columns the card occupies; markdown rules and tables use its body width. */
  width?: number;
}) {
  const displayLines = lines;
  const bodyBudget = Math.max(1, (height ?? 10) - cardChrome("secondary").rows);
  const bodyColumns = Math.max(1, (width ?? 84) - cardChrome("secondary").columns);
  // The Dashboard hands over already-wrapped rows; direct callers still get the
  // same formatting through `MarkdownBlock` below, so no surface has a second
  // wrapping implementation.
  const rowsProvided = rows !== undefined;
  // A buffer that only holds the empty string (a phase that emitted nothing) is
  // not a stream: treating it as one hid the last phase's report behind a blank
  // row (REQ-51 / AC-51.1). This matches the live view's `hasStreamContent`.
  const hasStream = rowsProvided ? rows.length > 0 : displayLines.some((line) => line.trim().length > 0);
  const reportLines =
    !rowsProvided && !hasStream && report.trim().length > 0
      ? report.trimEnd().split("\n")
      : [];
  const hasReport = reportLines.length > 0;

  const idleRows: Array<{ text: string; art: boolean }> = !hasStream && !hasReport
    ? ([
        ...TWO_RAVENS.map((text) => ({ text, art: true })),
        { text: idleAgentPhrase(Math.floor(Date.now() / 4000)), art: false },
        streamsOutput
          ? { text: "(waiting for agent stream / tool executions...)", art: false }
          : {
              text: `${sanitizeTerminalText(runtimeId ?? "this runtime")} cannot stream live output — each phase's report appears here when it ends.`,
              art: false,
            },
      ] as Array<{ text: string; art: boolean }>).slice(0, bodyBudget)
    : [];

  return (
    <Card
      tone="secondary"
      title={
        <>
          {spinner} {streamsOutput ? "LIVE AGENT OUTPUT" : "AGENT OUTPUT"}{" "}
          {verbose ? <Text color={THEME.ok}>[VERBOSE]</Text> : null}
        </>
      }
      titleRight={
        <Box>
          {maxScroll > 0 && (
            <Text color={THEME.muted}>
              {scrollOffset > 0 ? `▲ +${scrollOffset} ` : "▼ bottom "}
              {totalLines ? `(${totalLines} lines) ` : ""}
            </Text>
          )}
          <Text color={THEME.muted}>{chars > 0 ? `${(chars / 1024).toFixed(1)} KB` : ""}</Text>
        </Box>
      }
      height={height}
      minHeight={6}
    >
      {hasStream ? (
        rowsProvided ? (
          <Box flexDirection="column" overflow="hidden">
            {rows.map((segments, index) => (
              <Text key={`r-${index}`} wrap="truncate">
                {segments.length === 0 ? " " : renderSegments(segments, `r-${index}`)}
              </Text>
            ))}
          </Box>
        ) : (
          <MarkdownBlock
            lines={displayLines}
            width={bodyColumns}
            colorFor={streamLineColor}
            wrap="truncate"
          />
        )
      ) : hasReport ? (
        // The runtime cannot stream: show the phase's real report rather than an
        // empty panel that looks broken (AC-51.1). It scrolls with the same
        // bottom-anchored offset as a live stream — a long report that could not
        // be scrolled was the bug the console called out.
        <MarkdownBlock
          lines={reportLines.slice(
            Math.max(0, reportLines.length - bodyBudget - Math.max(0, scrollOffset)),
            Math.max(0, reportLines.length - Math.max(0, scrollOffset)),
          )}
          width={bodyColumns}
          maxRows={bodyBudget}
          wrap="truncate"
        />
      ) : (
        <Box flexDirection="column" overflow="hidden">
          {idleRows.map((row, i) => (
            <Text key={i} color={row.art ? THEME.accentStrong : THEME.muted} wrap="truncate">
              {row.art ? row.text : `  ${row.text}`}
            </Text>
          ))}
        </Box>
      )}
    </Card>
  );
}

export function LogsCard({
  logs,
}: {
  logs: Array<{ level: "info" | "warn" | "error"; message: string; timestamp: string }>;
}) {
  if (logs.length === 0) return null;
  return (
    <Card tone="tertiary" title="SYSTEM LOGS">
      {logs.map((l, i) => {
        const levelColor = l.level === "error" ? THEME.danger : l.level === "warn" ? THEME.warn : THEME.accent;
        return (
          <Box key={i}>
            <Text color={THEME.border}>│ </Text>
            <Text color={THEME.muted}>[{l.timestamp}] </Text>
            <Text bold color={levelColor}>
              {l.level.toUpperCase().padEnd(5)}{" "}
            </Text>
            <Text wrap="truncate" color={THEME.text}>
              {l.message}
            </Text>
          </Box>
        );
      })}
    </Card>
  );
}

function ReportPill({
  report,
  verdicts,
}: {
  report: PhaseResult;
  /** Verdicts recorded so far, by phase — the report's own may not have arrived yet. */
  verdicts: Record<string, Verdict | undefined>;
}) {
  const v = report.verdict ?? verdicts[report.phase];
  // A turn with no verdict is not a failure and must not be painted as one: it is
  // a turn that recorded nothing (an old state file, or a bookkeeping entry written
  // before the engine always named one). Say "unrecorded" instead of the `n/a` that
  // reads as a broken run.
  const color = v ? THEME[verdictToken(v)] : THEME.muted;
  const mark = v ? verdictIcon(v) : STATUS_GLYPHS.pending;
  return (
    <Box marginTop={0} paddingX={1}>
      <Text color={THEME.muted}>Last result: </Text>
      <Text color={color}>
        {mark} <Text bold>{report.phase}</Text> · verdict: <Text bold>{v ?? "unrecorded"}</Text> · model: {report.model}
      </Text>
    </Box>
  );
}

function FooterBar({
  paused,
  verbose,
  hasDecision,
  usage,
  columns,
}: {
  paused: boolean;
  verbose: boolean;
  hasDecision: boolean;
  usage?: string;
  columns: number;
}) {
  // The run dashboard has no focusable cards: its "surface" is the run itself,
  // so it asks the same pure policy for the run keys. The right cell keeps the
  // usage figure and says when a decision owns the keyboard (H-13).
  const hints = footerHints({
    focus: "run",
    paused,
    verbose,
    hasDecision,
    usage,
    columns,
  });
  return (
    <Box marginTop={0} justifyContent="space-between" height={FOOTER_HEIGHT} overflow="hidden">
      <Text color={THEME.muted} wrap="truncate">
        {hints.left}
      </Text>
      {hints.right ? (
        <Text bold={hasDecision} color={hasDecision ? THEME.warn : THEME.muted} wrap="truncate">
          {hints.right}
        </Text>
      ) : null}
    </Box>
  );
}
