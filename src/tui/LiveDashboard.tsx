import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import type { CycleEngine } from "../engine/cycle";
import {
  LiveAbortError,
  type DiagnosticsInfo,
  type LiveEngine,
  type TranscriptTurn,
} from "../engine/liveMode";
import { saveUserConfig, saveGlobalUserConfig, getProjectConfigPath, getUserConfigPath, type RunConfig } from "../config";
import type { RuntimeSelection } from "../agents/integrator";
import { isRuntimeSelection, runtimeLabel, selectableRuntimes } from "../engine/agent/selection";
import { events, type LiveStage } from "../engine/engineEvents";
import { ravenBlink, ravenMood, type RavenMood } from "../brand.js";
import { formatUsage } from "../format";
import type { DecisionChoice, DecisionRequest } from "../engine/types";
import { Dashboard, LogsCard, MAX_STREAM_ROWS, streamLineColor } from "./Dashboard";
import { DECISION_MIN_ROWS, decisionModalHeight } from "./decision.js";
import { DecisionModal } from "./DecisionModal.js";
import {
  isTableHeader,
  markdownBlockRows,
  markdownSegments,
  renderSegments,
  tableBlock,
  tableBlockEnd,
  wrapSegments,
  type MdSegment,
} from "./markdown";
import { Card, cardChrome } from "./Card.js";
import { useTerminalSize } from "./useTerminalSize";
import { THEME, mcpStatusToken, type ThemeToken } from "./theme.js";
import { ModelPickerModal, type ModelPickerResult } from "./ModelPickerModal";
import { McpInspectorModal } from "./McpInspectorModal";
import { HelpModal } from "./HelpModal";
import { SkillsModal } from "./SkillsModal";
import { AgentPickerModal, type AgentScope } from "./AgentPickerModal";
import { ProfilePickerModal, type ProfileScope } from "./ProfilePickerModal";
import { ProviderWizardModal, type ProviderWizardResult } from "./ProviderWizardModal";
import { findCommand, matchCommands, type SlashCommand } from "./commandRegistry.js";
import { profileSpec, type ProfileName } from "../engine/profiles.js";
import {
  describePromotionRetry,
  promotionRecoveryChoices,
} from "../engine/promotionRepair";
import {
  NEXT_STEP,
  busyFeedback,
  causeText,
  configSaveStep,
  failureFeedback,
  failureHeadline,
  okFeedback,
  warnFeedback,
} from "./feedback.js";
import {
  CommandSuggestions,
  MAX_SUGGESTION_ROWS,
  buildSuggestionRows,
  suggestionOverlayHeight,
  type SuggestionRow,
} from "./CommandSuggestions.js";
import {
  caretRowEnd,
  caretRowStart,
  composerRowBudget,
  composerScroll,
  cursorIndexAtRow,
  cursorLineParts,
  deleteAt,
  deleteBefore,
  deleteWordAfter,
  deleteWordBefore,
  insertAt,
  layoutComposer,
  moveCursorLeft,
  moveCursorRight,
  sanitizeComposerInput,
} from "./composer.js";
import { loadSkills, findSkill, type Skill } from "../engine/skills/index.js";
import type { McpStatusReport } from "../engine/agent/types.js";
import {
  fetchMcpStatusWithTimeout,
  formatMcpBadge,
  MCP_STATUS_POLL_TIMEOUT_MS,
} from "../engine/agent/mcpStatus.js";
import { sanitizeTerminalText } from "../util/text.js";
import { copyToTerminal, formatCharCount } from "./clipboard.js";
import { findMatches, matchLabel } from "./search.js";
import {
  RAVEN_ART_ROWS,
  RavenHeader,
  headerValue,
  ravenHeaderPlan,
  useRavenHeaderPlan,
  type RavenHeaderPlan,
} from "./RavenHeader.js";
import { InfoPanel, sidePanelPlan, type PanelData } from "./InfoPanel.js";
import { footerHints } from "./footer.js";
import { LiveHero } from "./LiveHero.js";
import {
  headerRoleCells,
  mcpBadgeText,
  stageTip,
  type ContextStat,
  type GitSummary,
} from "./sessionContext.js";


const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const STATUS_LABEL_WIDTH = 17;
const STATUS_VALUE_WIDTH = 35;
const STATUS_LINE_WIDTH = STATUS_LABEL_WIDTH + STATUS_VALUE_WIDTH + 4;
const STATUS_TITLE = "System Diagnostics";

/**
 * Live context rows rendered by `LiveHeader` (stage badge + models).
 *
 * Exported because it is a layout contract, not an implementation detail: the
 * header's height, and therefore every budget derived from it
 * (`VIEWPORT_RESERVED_ROWS_CLOSED`/`_OPEN`, the card heights and the decision
 * modal's rows), moves with it. `test/tui/liveLayout.test.ts` asserts the value
 * and that the painted header spends exactly that many context rows (ADR-73).
 */
export const LIVE_HEADER_CONTEXT_ROWS = 2;
/**
 * Columns the live view's outer `paddingX={1}` spends: around the header and
 * around the main row (cards + side panel) below it.
 */
const LIVE_VIEW_OUTER_INSET = 2;
/** `minHeight` both scrollable cards keep so their title row is never clipped. */
const CARD_MIN_ROWS = 4;
/** Rows the composer's `marginTop={1}` spends. */
const INPUT_MARGIN_ROWS = 1;
/** Rows the composer's rounded border spends (top + bottom). */
const INPUT_BORDER_ROWS = 2;
/** Everything the composer spends around its content lines. */
const INPUT_CHROME_ROWS = INPUT_MARGIN_ROWS + INPUT_BORDER_ROWS;
/** The composer's footprint with a single content line — its budget floor. */
const INPUT_HEIGHT = INPUT_CHROME_ROWS + 1;
/** The composer's normal prompt glyph (`COMPOSER_PROMPT` starts every draft row). */
const COMPOSER_PROMPT = "❯ ";
/**
 * Columns the composer spends before the draft text itself: this view's own
 * `paddingX={1}` (2), the composer's border (2), `paddingX={1}` (2) and the
 * normal prompt glyph. A row may never widen past these (REV-3201).
 */
const COMPOSER_TEXT_INSET = 6 + COMPOSER_PROMPT.length;
/** The composer's prompt while transcript search is open (`Ctrl+F`). */
const SEARCH_PROMPT = `find ${COMPOSER_PROMPT}`;
/** Extra columns the longer search prompt spends over the normal prompt. */
const SEARCH_PROMPT_EXTRA_COLUMNS = SEARCH_PROMPT.length - COMPOSER_PROMPT.length;
/** Submitted prompts kept for ↑/↓ recall (REQ-34 / AC-34.1). */
const INPUT_HISTORY_LIMIT = 50;
const FOOTER_HEIGHT = 1;
/** The palette's own rounded border (top + bottom). */
const PALETTE_BORDER_ROWS = 2;

/**
 * Rows the header may not spend with the command palette closed: the card
 * floors, the input row and the footer. The palette is *not* reserved here —
 * charging the header for a surface that is not on screen made it give up its
 * art for rows nobody was using (REQ-73).
 *
 * The side panel is deliberately absent from this figure too: it shares the
 * cards' row rather than claiming one of its own, so it can never take a row
 * from the composer, the palette or the footer (REQ-12).
 */
export const VIEWPORT_RESERVED_ROWS_CLOSED =
  CARD_MIN_ROWS * 2 + INPUT_HEIGHT + FOOTER_HEIGHT;
/**
 * Rows the header may not spend while the palette is open: the closed floor plus
 * the tallest palette (6 content rows + its own border). The plan is re-derived
 * when the palette opens, so the header may shrink — and grow back on close.
 */
export const VIEWPORT_RESERVED_ROWS_OPEN =
  VIEWPORT_RESERVED_ROWS_CLOSED + MAX_SUGGESTION_ROWS + PALETTE_BORDER_ROWS;
/**
 * Extra floor a full-screen modal (help, skills, model/MCP/agent/profile
 * pickers) claims. It is enough to price the five-row art out of the header
 * while still leaving the one-row compact brand affordable, so the modal gets
 * the rows the bird was using (REQ-73).
 */
const MODAL_COMPACT_RESERVE_ROWS = RAVEN_ART_ROWS - 1;

/**
 * How long a diagnostics probe stays good (Phase 7B / REQ-12). The side panel and
 * `/status` read the *same* probe through this window, so a wide terminal does not
 * double the git work the command does, and two `/status` presses a second apart
 * do not each spawn `git`. A *failed* probe is never cached, so a retry after a
 * failure always re-probes.
 */
const DIAGNOSTICS_TTL_MS = 3_000;
/**
 * How often the side panel refreshes the git/Muninn lines while it is on screen.
 * Slow on purpose: it is a status panel, not a monitor, and each refresh costs a
 * `git status` on the project.
 */
const DIAGNOSTICS_POLL_MS = 15_000;
/** Share of the cards row the conversation gets before the split is moved. */
export const DEFAULT_SPLIT_RATIO = 0.58;
/** One Ctrl+↑/↓ press moves the split by this much. */
export const SPLIT_RATIO_STEP = 0.08;
/** The narrowest and widest the conversation share may become. */
export const SPLIT_RATIO_MIN = 0.3;
export const SPLIT_RATIO_MAX = 0.8;
/** Idle time after which the log tail collapses itself out of the frame. */
export const LOG_AUTO_COLLAPSE_MS = 60_000;

/** Which card currently owns the whole cards row, if any. */
export type MaximizedCard = "chat" | "stream" | null;

/** Clamp a card split ratio to the range the keyboard shortcuts may reach. */
export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO;
  return Math.min(SPLIT_RATIO_MAX, Math.max(SPLIT_RATIO_MIN, ratio));
}

/**
 * Move the card split by `delta`, keeping it inside its range.
 *
 * The result is rounded to the two decimals the step and its range live in:
 * binary floating point makes `0.58 - 0.08` equal `0.49999999999999994`, which
 * `Math.floor` then turns into one row less than the user asked for, and the
 * ± steps stop being reversible (Ctrl+↑ then Ctrl+↓ would not come back to the
 * same split).
 */
export function adjustSplitRatio(ratio: number, delta: number): number {
  const moved = clampSplitRatio(ratio) + delta;
  return clampSplitRatio(Math.round(moved * 100) / 100);
}

/** The two card heights for one layout request. */
export interface LiveCardHeights {
  chatHeight: number;
  streamHeight: number;
}

/**
 * Split the cards row between the conversation and the stream. Pure, so the
 * three layouts (conversation only, the remembered split, and either card
 * maximized) are testable without rendering a frame.
 *
 * A maximized card owns every row and the other card is not rendered at all;
 * otherwise the conversation keeps `splitRatio` of the row (clamped to the
 * keyboard's range) and the stream takes the remainder. With no stream content
 * the conversation owns the row whatever the remembered ratio or maximized card.
 */
export function liveCardHeights({
  availableHeight,
  splitRatio,
  maximized,
  showStream,
}: {
  availableHeight: number;
  splitRatio: number;
  maximized?: MaximizedCard;
  showStream: boolean;
}): LiveCardHeights {
  const available = Number.isFinite(availableHeight) ? Math.max(0, Math.floor(availableHeight)) : 0;
  if (!showStream || available === 0) return { chatHeight: available, streamHeight: 0 };
  if (maximized === "chat") return { chatHeight: available, streamHeight: 0 };
  if (maximized === "stream") return { chatHeight: 0, streamHeight: available };
  const chatHeight =
    available < 2
      ? available
      : Math.max(1, Math.min(available - 1, Math.floor(available * clampSplitRatio(splitRatio))));
  return { chatHeight, streamHeight: available - chatHeight };
}

function statusRow(label: string, value: string): string {
  return `│ ${label.padEnd(STATUS_LABEL_WIDTH)} ${value.padEnd(STATUS_VALUE_WIDTH)}│`;
}

/**
 * Which surface owns the arrow keys. The composer is the only place you type, so
 * it is a focus target of its own: without it, Tab could only trade the two
 * read-only cards and the history recall had to steal the arrows from the
 * conversation by inspecting the draft instead of the focus.
 */
export type FocusTarget = "composer" | "chat" | "stream";

/**
 * Tab order for the live console: composer → conversation → agent stream →
 * composer (reversed for Shift+Tab). A collapsed stream card is skipped rather
 * than announced, so Tab always lands somewhere the user can see. `hasChat` is
 * optional so a maximized stream card can hand the chat's turn back to the
 * composer instead of focusing a card the layout hid.
 */
export function nextFocus(
  current: FocusTarget,
  hasStream: boolean,
  backwards = false,
  hasChat = true,
): FocusTarget {
  const order: FocusTarget[] = [
    "composer",
    ...(hasChat ? (["chat"] as FocusTarget[]) : []),
    ...(hasStream ? (["stream"] as FocusTarget[]) : []),
  ];
  const index = Math.max(0, order.indexOf(current));
  const step = backwards ? -1 : 1;
  return order[(index + step + order.length) % order.length] ?? "composer";
}

interface ChatMessage {
  role: "user" | "assistant" | "system";
  text: string;
}

/**
 * Phase 4D (REQ-2.3) — the conversation a freshly mounted view starts from.
 *
 * The engine's transcript is the source of truth for what was said, so a view that
 * mounts on a live session already in progress shows the conversation again
 * instead of an empty card. That is what makes the return from a cycle keep the
 * chat: `LiveApp` swaps this view for the cycle `Dashboard` and back, which
 * *unmounts* it, and only the transcript outlives the remount.
 *
 * Every turn is sanitized on the way in, exactly like a live `liveChat` payload:
 * a resumed or hand-made session, or an agent turn, can carry terminal escapes
 * (SEC-001) and this text goes straight to the terminal.
 */
function transcriptToChatMessages(turns: ReadonlyArray<TranscriptTurn>): ChatMessage[] {
  return turns.map((turn) => ({ role: turn.role, text: sanitizeTerminalText(turn.text) }));
}

/**
 * The composer history a view starts with: what the session already asked.
 *
 * `submit()` is the only other writer, so a prompt the user never typed into the
 * composer was invisible to ↑: an idea handed to `huginn live --prompt-file …`
 * (or a positional one) goes straight to `live.chat()`, and the turns of a
 * resumed `--continue` session arrive as a transcript. Both are prompts the user
 * really sent, so both belong in the recall list; recall otherwise only works for
 * retyped prompts. Slash commands are excluded, exactly like `submit()` does.
 */
export function seedInputHistory(
  transcript: ReadonlyArray<TranscriptTurn>,
  ideaText?: string,
  limit = INPUT_HISTORY_LIMIT,
): string[] {
  const entries = transcript
    .filter((turn) => turn.role === "user")
    .map((turn) => sanitizeTerminalText(turn.text).trim())
    .filter((text) => text.length > 0 && !text.startsWith("/"));

  // The seeded idea is the newest submission. It is skipped when the transcript
  // already carries it (a resumed session), so ↑ cannot show the same prompt
  // twice in a row.
  const idea = (ideaText ?? "").trim();
  if (idea.length > 0 && !entries.includes(idea)) entries.push(idea);

  const deduped: string[] = [];
  for (const entry of entries) {
    if (deduped[deduped.length - 1] !== entry) deduped.push(entry);
  }
  return deduped.slice(-Math.max(1, limit));
}

/**
 * Phase 4D (REQ-2.3) — true when `event` only re-announces the newest turn the
 * engine had already recorded when this view hydrated, so appending it would show
 * that turn twice.
 *
 * The engine records a turn *before* it emits the event that announces it, and a
 * remount (returning from a cycle) can land between the two: the turn is then
 * hydrated from the transcript *and* announced by an event this instance is
 * already listening for. They are the same turn only while the transcript is still
 * — turn for turn — the one that was hydrated, which is why the whole snapshot is
 * compared rather than a count: an appended, dropped (the transcript is capped at
 * 100 turns) or cleared turn always invalidates it, so a genuine later message is
 * never swallowed, even one that repeats the same text (a repeat is a later
 * position). Pure — exported for the hydration tests.
 */
export function isHydratedReplay(
  transcript: ReadonlyArray<TranscriptTurn>,
  hydrated: ReadonlyArray<TranscriptTurn>,
  event: { role: ChatMessage["role"]; text: string },
): boolean {
  // Nothing was hydrated: every event is news (a `/clear`ed view included).
  if (hydrated.length === 0) return false;
  if (transcript.length !== hydrated.length) return false;
  for (let i = 0; i < transcript.length; i++) {
    const turn = transcript[i]!;
    const seen = hydrated[i]!;
    if (turn.role !== seen.role || turn.text !== seen.text) return false;
  }
  const newest = transcript[transcript.length - 1]!;
  return newest.role === event.role && sanitizeTerminalText(newest.text) === sanitizeTerminalText(event.text);
}

interface FormattedLine {
  id: string;
  type: "system" | "user_header" | "user_body" | "assistant_header" | "assistant_body" | "blank";
  text: string;
  /** Index into the conversation's `messages` — what transcript search returns. */
  messageIndex: number;
}

/**
 * One *terminal* row of the conversation. A message line is wrapped by
 * {@link wrapSegments} before it reaches the card, so `rows.length` is exactly
 * the number of rows Ink will draw: Ink's own wrapping would make a text node
 * claim one row while painting several, over the siblings below it.
 */
interface ChatRow {
  id: string;
  segments: MdSegment[];
  /** Columns the body indent spends, already subtracted from the wrap width. */
  paddingLeft: number;
  /** The message this row belongs to, so a search hit can scroll to it. */
  messageIndex: number;
}

/**
 * The console's feedback channel: every acknowledgement (busy line, result,
 * failure) is a system message in the conversation, so nothing the user types
 * can end in a silent no-op (AC-31.1). The wording itself comes from
 * `feedback.ts`, which keeps the format consistent.
 */
function emitSystem(text: string): void {
  events.emit("liveChat", { role: "system", text });
}

/**
 * Stage badge colour per stage, as a theme token rather than a literal chalk
 * name, so the accent moves with the palette (Phase 7A / REQ-12). The token is
 * resolved through `THEME` at render time.
 */
const STAGE_LABEL: Record<LiveStage, { label: string; token: ThemeToken }> = {
  refine: { label: "REFINE", token: "accent" },
  draft: { label: "DRAFT", token: "warn" },
  approve: { label: "APPROVE", token: "thinker" },
  execute: { label: "EXECUTE", token: "executor" },
};

export function LiveApp({
  live,
  cfg,
  initialShowModelPicker,
}: {
  live: LiveEngine;
  cfg: RunConfig;
  initialShowModelPicker?: boolean;
}) {
  const { exit } = useApp();
  const [cycle, setCycle] = useState<CycleEngine | null>(null);
  const seededIdea = useRef(false);

  useEffect(() => {
    void (async () => {
      try {
        await live.start();
      } catch (err) {
        events.emit("done", { reason: "error", error: (err as Error).message });
        exit();
      }
    })();
  }, [live, exit]);

  const onApprove = async (): Promise<void> => {
    try {
      const ce = await live.execute();
      setCycle(ce);
    } catch (err) {
      if (err instanceof LiveAbortError) {
        // requestAbort() already emitted "done"; avoid a duplicate emission.
        exit();
      } else {
        events.emit("done", { reason: "error", error: (err as Error).message });
        exit();
      }
    }
  };

  useEffect(() => {
    if (!cycle) return;
    void (async () => {
      try {
        const outcome = await cycle.run();
        // A failed promotion is not a completed cycle (ADR-48 / AC-49.3): say
        // what actually happened, keep the last promoted increment, and never
        // report success for a run that stopped on an error.
        const completed = outcome.reason === "completed";
        const headline = completed
          ? "Cycle completed! All iterations finished successfully."
          : outcome.reason === "aborted"
            ? "Cycle aborted."
            : `Cycle failed: ${outcome.error ?? "unknown error"}`;
        const promotion = cycle.getState().promotion;
        const preservedBranch =
          promotion?.status === "conflict" || promotion?.status === "failed";
        const preserved = completed
          ? ""
          : preservedBranch
            ? "\n\nThe last successfully promoted increment is intact; the iteration's work is on its preserved sandbox branch (see the promotion notice above)."
            : outcome.reason === "aborted"
              ? "\n\nThe last successfully promoted increment is intact; the interrupted iteration's sandbox is kept so `/resume` can continue the step that was in flight."
              : "\n\nThe last successfully promoted increment is intact; the failed iteration's sandbox was discarded.";
        const parked =
          promotion?.backups && promotion.backups.length > 0
            ? `\n\nYour local changes were parked under ${promotion.backups.join(", ")} (see manifest.json).`
            : "";
        let message = `${headline}${preserved}${parked}\n\nWould you like to return to Live mode or exit?`;
        let repaired = false;

        // A promotion failure is recoverable without leaving the console
        // (ADR-62): the same post-cycle prompt comes back after an attempt, and
        // it only advertises what still applies to the record on disk.
        for (;;) {
          const choice = await live.ask({
            id: crypto.randomUUID(),
            kind: "post-cycle-live",
            iteration: 0,
            phase: "LIVE",
            attempt: 1,
            message,
            choices: promotionRecoveryChoices(cycle.getState().promotion),
          });

          if (choice === "retry-promotion" || choice === "repair") {
            events.emit("liveChat", {
              role: "system",
              text:
                choice === "repair"
                  ? "Diagnosing the promotion conflict (thinker, read-only), then resolving it (executor)…"
                  : "Re-attempting the promotion deterministically (no model turn)…",
            });
            const result =
              choice === "repair"
                ? await cycle.repairPromotion()
                : await cycle.retryPromotion();
            repaired = repaired || result.promoted;
            const detail = describePromotionRetry(result);
            events.emit("liveChat", { role: "system", text: detail });
            message =
              `${detail}\n\n` +
              (result.promoted
                ? "The increment is on the primary branch and the next run continues after it. Return to Live mode or exit?"
                : "Return to Live mode or exit?");
            continue;
          }

          if (choice === "retry") {
            setCycle(null);
            events.emit("liveChat", {
              role: "system",
              text: repaired
                ? "Promotion recovered. Live mode reactivated. Describe what you want to build or change next."
                : completed
                  ? "Cycle complete. Live mode reactivated. Describe what you want to build or change next."
                  : "Back in Live mode. The failed cycle's state is preserved; describe the fix or the next change.",
            });
          } else {
            events.emit("done", {
              reason: repaired ? "completed" : outcome.reason,
              ...(repaired ? {} : { error: outcome.error }),
            });
            exit();
          }
          return;
        }
      } catch (err) {
        events.emit("done", { reason: "error", error: (err as Error).message });
        exit();
      }
    })();
  }, [cycle, exit, live]);

  // The handoff does not carry the plan's titles: the dashboard reads them from
  // `cfg.planPath` when the prop is absent (the same fallback protects any other
  // caller that only has a run config).
  if (cycle) return <Dashboard engine={cycle} cfg={cfg} autoExit={false} />;
  return (
    <RefineView
      live={live}
      cfg={cfg}
      onApprove={onApprove}
      seededIdeaRef={seededIdea}
      initialShowModelPicker={initialShowModelPicker ?? Boolean(cfg.chooseModel)}
    />
  );
}

function RefineView({
  live,
  cfg,
  onApprove,
  seededIdeaRef,
  initialShowModelPicker = false,
}: {
  live: LiveEngine;
  cfg: RunConfig;
  onApprove: () => Promise<void>;
  seededIdeaRef: React.MutableRefObject<boolean>;
  initialShowModelPicker?: boolean;
}) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const terminalSize = useTerminalSize();
  /**
   * The composer's draft and the caret into it (Phase 6 / REQ-6). They live in
   * one state object so every edit moves both together — and so the fast path
   * (a paste, a held key) can use a functional update that never reads a stale
   * draft. The caret is a code-unit index over the text, and every edit goes
   * through the pure helpers in `composer.ts`, so the model and what is rendered
   * can never drift apart.
   */
  const [draft, setDraft] = useState<{ text: string; cursor: number }>({
    text: "",
    cursor: 0,
  });
  const draftInput = draft.text;
  const cursor = draft.cursor;
  /**
   * Transcript search mode (Ctrl+F). `query` is what the composer shows instead of
   * the draft while searching; `index` is the position in the derived match list.
   * The draft itself is never edited, and `draftBeforeSearch` is what Esc puts
   * back (the same object, in case a future edit path does touch it).
   */
  const [search, setSearch] = useState<{ query: string; index: number } | null>(null);
  const draftBeforeSearch = useRef<{ text: string; cursor: number }>({ text: "", cursor: 0 });
  /**
   * Submitted prompts of this session, oldest first (REQ-34 / AC-34.1).
   *
   * Seeded with what the session already asked (a resumed transcript and the CLI
   * idea) because `submit()` is the only other writer. Without the seed, ↑ could
   * not recall a `--prompt-file` idea at all, which made "switch the runtime, then
   * relaunch the same prompt" a copy-paste job.
   */
  const [inputHistory, setInputHistory] = useState<string[]>(() =>
    seedInputHistory(live.getTranscript(), live.ideaText),
  );
  /** Position while recalling: `null` means "not recalling". */
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);

  /** The recall hint the composer shows to the right of its first row, if any. */
  const historyHint =
    inputHistory.length > 0
      ? historyIndex !== null
        ? `history ${inputHistory.length}`
        : "↑ history"
      : "";
  const historyHintWidth = historyHint.length > 0 ? historyHint.length + 1 : 0;
  /** Columns left for the draft once the chrome and the recall hint are paid for. */
  const composerTextWidth = Math.max(
    1,
    terminalSize.columns - COMPOSER_TEXT_INSET - historyHintWidth,
  );
  /** The wrapped draft (its rows and the caret's place in them). */
  const composerLayout = useMemo(
    () => layoutComposer(draftInput, cursor, composerTextWidth),
    [draftInput, cursor, composerTextWidth],
  );
  // The composer's row budget itself is derived below, next to the rest of the
  // frame budget: it is the *last* claim on the terminal's rows, so it needs the
  // header, the log tail, a pending decision and the palette to be known first
  // (REV-6001).
  const [stage, setStage] = useState<LiveStage>("refine");
  /**
   * The transcript this view hydrated from (Phase 4D). It is what tells a
   * *replayed* `liveChat` event — the turn was recorded before the remount that
   * put this instance back on screen — from a genuinely new turn: see
   * {@link isHydratedReplay}. Read once, with the state below, at mount.
   */
  const hydratedTranscript = useRef<ReadonlyArray<TranscriptTurn>>([]);
  /**
   * The conversation as rendered. It starts from the engine's transcript rather
   * than from `[]`, so returning from a cycle (which remounts this view) shows the
   * conversation again instead of an empty card (REQ-2.3); from then on it grows
   * from the `liveChat` events, exactly as before.
   */
  const [messages, setMessages] = useState<ChatMessage[]>(() => {
    const transcript = live.getTranscript();
    hydratedTranscript.current = transcript;
    return transcriptToChatMessages(transcript);
  });
  const [decision, setDecision] = useState<DecisionRequest | undefined>();
  const [busy, setBusy] = useState(false);
  const [showModelPicker, setShowModelPicker] = useState<boolean>(initialShowModelPicker);
  const [showMcpInspector, setShowMcpInspector] = useState<boolean>(false);
  const [mcpInspectorServerId, setMcpInspectorServerId] = useState<string | undefined>(undefined);
  const [showHelp, setShowHelp] = useState<boolean>(false);
  const [showSkills, setShowSkills] = useState<boolean>(false);
  const [showAgentPicker, setShowAgentPicker] = useState<boolean>(false);
  const [showProfilePicker, setShowProfilePicker] = useState<boolean>(false);
  const [showProviderWizard, setShowProviderWizard] = useState<boolean>(false);
  const [currentRuntimeName, setCurrentRuntimeName] = useState<string>(live.runtime.name);
  const [availableSkills, setAvailableSkills] = useState<Skill[]>(() => loadSkills(cfg.projectPath));
  const [confirmQuit, setConfirmQuit] = useState(false);
  const [mcpStatus, setMcpStatus] = useState<McpStatusReport | null>(null);
  /**
   * The last diagnostics probe (Phase 7B / REQ-12): what feeds the side panel's
   * git/Muninn lines and the header's git summary. `null` means "not known yet" —
   * the panel then omits those rows rather than inventing them (NFR-10).
   */
  const [diagnostics, setDiagnostics] = useState<DiagnosticsInfo | null>(null);
  const [currentThinker, setCurrentThinker] = useState(cfg.thinker);
  const [currentExecutor, setCurrentExecutor] = useState(cfg.executor);
  // The judge follows the executor until the user picks one of its own (ADR-80).
  const [currentJudge, setCurrentJudge] = useState(cfg.judge ?? cfg.executor);
  /**
   * The thinking effort each role runs on (ADR-80). Seeded from the run's own
   * config and replaced by the picker's answer, so the header states what the
   * next cycle will actually send instead of only what was in the file at
   * start-up. A role absent here sends no effort — the model's own default.
   */
  const [currentEffort, setCurrentEffort] = useState<
    Partial<Record<"thinker" | "executor" | "judge", string>>
  >(() => ({ ...(cfg.reasoning ?? {}) }));
  const [focus, setFocus] = useState<FocusTarget>("composer");
  /** Remembered conversation/stream share (Ctrl+↑/↓); `0.58` is the old fixed split. */
  const [splitRatio, setSplitRatio] = useState(DEFAULT_SPLIT_RATIO);
  /** A card the user maximized with `z`, or `null` for the split layout. */
  const [maximized, setMaximized] = useState<MaximizedCard>(null);
  /** `L` pins the log tail open and disables the idle auto-collapse. */
  const [logsPinned, setLogsPinned] = useState(false);
  /** True once the idle timer hid the log tail; a new log (or `L`) opens it again. */
  const [logsCollapsed, setLogsCollapsed] = useState(false);
  /** When the newest log entry arrived — the auto-collapse timer's anchor. */
  const [lastLogAt, setLastLogAt] = useState(() => Date.now());
  const [chatScroll, setChatScroll] = useState(0);
  const [streamScroll, setStreamScroll] = useState(0);
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [suggestionsDismissed, setSuggestionsDismissed] = useState(false);
  const [usage, setUsage] = useState<string | undefined>(undefined);
  const [confirmEsc, setConfirmEsc] = useState(false);
  const [logs, setLogs] = useState<Array<{ level: "info" | "warn" | "error"; message: string; timestamp: string }>>(() => {
    return events.getRecentLogs().map((e) => ({
      level: e.level,
      message: e.message,
      timestamp: e.timestamp
        ? new Date(e.timestamp).toTimeString().split(" ")[0] ?? ""
        : new Date().toTimeString().split(" ")[0] ?? "",
    }));
  });
  const [streamLines, setStreamLines] = useState<string[]>([]);
  const [streamChars, setStreamChars] = useState(0);
  const [spinnerIndex, setSpinnerIndex] = useState(0);
  const streamBuf = useRef("");
  const pendingChars = useRef(0);
  const streamTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFlushTime = useRef(0);
  const exitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const logBuf = useRef<typeof logs>(logs);
  /**
   * The in-flight/last diagnostics probe, with the time it was taken (Phase 7B /
   * REQ-12). Sharing it keeps the panel and `/status` on one `git` call per
   * {@link DIAGNOSTICS_TTL_MS}; the entry is dropped on failure so the next
   * `/status` really does retry (AC-31.2).
   */
  const diagnosticsProbe = useRef<{ at: number; probe: Promise<DiagnosticsInfo> } | null>(null);
  const loadDiagnostics = useCallback((): Promise<DiagnosticsInfo> => {
    const cached = diagnosticsProbe.current;
    if (cached && Date.now() - cached.at < DIAGNOSTICS_TTL_MS) return cached.probe;
    const probe = live.getDiagnostics();
    diagnosticsProbe.current = { at: Date.now(), probe };
    // A failed probe is not an answer: never let the cache answer the retry with
    // the same failure. (The handler also keeps the rejection from going
    // unhandled while the panel is the only reader.)
    probe.catch(() => {
      if (diagnosticsProbe.current?.probe === probe) diagnosticsProbe.current = null;
    });
    return probe;
  }, [live]);

  const clearStream = () => {
    if (streamTimer.current) {
      clearTimeout(streamTimer.current);
      streamTimer.current = null;
    }
    streamBuf.current = "";
    pendingChars.current = 0;
    setStreamLines([]);
    setStreamChars(0);
    setStreamScroll(0);
  };

  const flushStream = () => {
    if (streamTimer.current) {
      clearTimeout(streamTimer.current);
      streamTimer.current = null;
    }
    lastFlushTime.current = Date.now();
    const allLines = streamBuf.current.split("\n");
    const lines =
      allLines.length > MAX_STREAM_ROWS
        ? allLines.slice(-MAX_STREAM_ROWS)
        : allLines;
    if (allLines.length > MAX_STREAM_ROWS) {
      streamBuf.current = lines.join("\n");
    }
    setStreamLines(lines);
    if (pendingChars.current > 0) {
      const added = pendingChars.current;
      pendingChars.current = 0;
      setStreamChars((c) => c + added);
    }
  };

  useEffect(() => {
    // Idle cost: the animation only advances while a turn is in flight.
    if (!busy) return;
    const timer = setInterval(() => {
      setSpinnerIndex((i) => (i + 1) % SPINNER_FRAMES.length);
    }, 80);
    return () => clearInterval(timer);
  }, [busy]);

  // Poll MCP status periodically (on mount, and every 15s) strictly bounded by timeout
  useEffect(() => {
    let active = true;
    const pollMcp = async () => {
      try {
        const report = await fetchMcpStatusWithTimeout(live.runtime, MCP_STATUS_POLL_TIMEOUT_MS);
        if (active) {
          setMcpStatus(report);
        }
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

    void pollMcp();
    const interval = setInterval(pollMcp, 15000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [live.runtime]);

  // Format messages into distinct lines for scrolling
  const formattedChatLines = useMemo<FormattedLine[]>(() => {
    const lines: FormattedLine[] = [];
    messages.forEach((m, mIdx) => {
      if (m.role === "system") {
        lines.push({ id: `sys-${mIdx}`, type: "system", text: `─ ${m.text}`, messageIndex: mIdx });
        return;
      }
      if (m.role === "user") {
        lines.push({ id: `u-h-${mIdx}`, type: "user_header", text: "you »", messageIndex: mIdx });
        m.text.split("\n").forEach((l, lIdx) => {
          lines.push({ id: `u-b-${mIdx}-${lIdx}`, type: "user_body", text: l, messageIndex: mIdx });
        });
        lines.push({ id: `u-sp-${mIdx}`, type: "blank", text: "", messageIndex: mIdx });
        return;
      }
      lines.push({ id: `a-h-${mIdx}`, type: "assistant_header", text: "thinker »", messageIndex: mIdx });
      m.text.split("\n").forEach((l, lIdx) => {
        lines.push({ id: `a-b-${mIdx}-${lIdx}`, type: "assistant_body", text: l, messageIndex: mIdx });
      });
      lines.push({ id: `a-sp-${mIdx}`, type: "blank", text: "", messageIndex: mIdx });
    });
    return lines;
  }, [messages]);

  useEffect(() => {
    const offs: Array<() => void> = [
      events.on("liveStage", (e) => setStage(e.stage)),
      events.on("liveChat", (e) => {
        // Phase 4D (REQ-2.3): a turn that was hydrated from the transcript at mount
        // is not rendered a second time when its own event reaches this instance.
        if (isHydratedReplay(live.getTranscript(), hydratedTranscript.current, e)) return;
        setMessages((m) => [...m, { role: e.role, text: sanitizeTerminalText(e.text) }]);
        setChatScroll(0); // auto-scroll to bottom on new message
      }),
      events.on("phaseStart", () => {
        clearStream();
      }),
      events.on("phaseStream", (e) => {
        streamBuf.current += e.text;
        pendingChars.current += e.text.length;
        const now = Date.now();
        if (now - lastFlushTime.current >= 60) {
          flushStream();
        } else if (!streamTimer.current) {
          streamTimer.current = setTimeout(flushStream, 60);
        }
      }),
      events.on("phaseEnd", () => {
        flushStream();
      }),
      events.on("log", (e) => {
        const time = e.timestamp
          ? new Date(e.timestamp).toTimeString().split(" ")[0] ?? ""
          : new Date().toTimeString().split(" ")[0] ?? "";
        logBuf.current = [
          ...logBuf.current.slice(-19),
          { level: e.level, message: e.message, timestamp: time },
        ];
        setLogs(logBuf.current);
        // A new event is news: show the tail again and restart the idle clock.
        setLogsCollapsed(false);
        setLastLogAt(Date.now());
      }),
      events.on("usage", (e) => setUsage(formatUsage(e.total))),
      events.on("decision", (req) => setDecision(req)),
      events.on("decisionResolved", () => setDecision(undefined)),
      events.on("done", () => {
        flushStream();
        if (exitTimer.current) clearTimeout(exitTimer.current);
        exitTimer.current = setTimeout(() => exit(), 500);
      }),
    ];
    return () => {
      offs.forEach((off) => off());
      if (streamTimer.current) {
        clearTimeout(streamTimer.current);
        streamTimer.current = null;
      }
      if (exitTimer.current) {
        clearTimeout(exitTimer.current);
        exitTimer.current = null;
      }
    };
  }, [exit, live]);

  const inputEnabled = !busy && stage !== "draft" && !decision;

  // ── Inline slash-command palette (REQ-28) ────────────────────────────────
  // The overlay is live only for a bare `/…` token: the first space means the
  // user is typing arguments, so the input reverts to plain text handling.
  const suggestionQuery = draftInput.startsWith("/") && !/\s/.test(draftInput) ? draftInput : null;
  const suggestionMatches = useMemo(
    () => (suggestionQuery === null ? [] : matchCommands(suggestionQuery)),
    [suggestionQuery],
  );
  // The overlay is "open" only while there is something to show, so an unmatched
  // draft (e.g. `/nope`) does not silently swallow Tab/Esc (REQ-28/AC-28.3).
  const suggestionsOpen =
    suggestionQuery !== null &&
    !suggestionsDismissed &&
    inputEnabled &&
    search === null &&
    suggestionMatches.length > 0;

  // ── Frame budget (REQ-6 / REV-6001) ──────────────────────────────────────
  // Every row of the frame is claimed here, in the order it must be paid for:
  // the header, the log tail, a pending decision, the palette — and only then
  // the composer, which is the part that has to give. That is what keeps the
  // input row and the footer on screen at any terminal size, with no line ever
  // spilling over it.
  let maxLogsAllowed = 0;
  if (terminalSize.rows >= 36) maxLogsAllowed = 4;
  else if (terminalSize.rows >= 30) maxLogsAllowed = 3;
  else if (terminalSize.rows >= 25) maxLogsAllowed = 2;
  else if (terminalSize.rows >= 20) maxLogsAllowed = 1;
  // While the palette, the agent picker or a decision is open it owns the row
  // budget: the log tail steps aside so none of them can push the input row or
  // the frame off-screen (AC-28.4 / REV-303). A decision especially needs the
  // rows: its frame is reserved in full before the composer (REQ-69).
  if (decision || suggestionsOpen || showAgentPicker || showProfilePicker || showProviderWizard) maxLogsAllowed = 0;

  const visibleLogs = logs.slice(-maxLogsAllowed);
  /** The visible/recent tail holds an error: it must stay visible instead of collapsing. */
  const logsHaveError = visibleLogs.some((entry) => entry.level === "error");
  /** Entries the footer advertises so `[L]` can bring them back. */
  const hiddenLogs = logsCollapsed ? logs.length : 0;
  const logsHeight =
    !logsCollapsed && visibleLogs.length > 0
      ? visibleLogs.length + cardChrome("tertiary").rows
      : 0;

  // Idle logs are ephemeral: after a minute without a new event the tail gives
  // its rows back to the conversation. `L` pins it open (and disables this
  // timer); an error in the visible/recent tail is not something the user can
  // miss, so it keeps the tail open too. A stale error that has scrolled out of
  // the tail does not disable auto-collapse for the rest of the session. A new
  // log restarts both the clock and the visible tail through the event handler
  // above.
  useEffect(() => {
    if (logsPinned || logsCollapsed || logs.length === 0 || logsHaveError) return;
    const idleFor = Date.now() - lastLogAt;
    const timer = setTimeout(
      () => setLogsCollapsed(true),
      Math.max(0, LOG_AUTO_COLLAPSE_MS - idleFor),
    );
    return () => clearTimeout(timer);
  }, [logsPinned, logsCollapsed, logs, logsHaveError, lastLogAt]);

  /** `L`: pin the tail open, or release it back to the idle timer. */
  const toggleLogs = (): void => {
    if (logsPinned) {
      setLogsPinned(false);
      // Releasing the pin starts a fresh minute instead of hiding the tail the
      // same instant because the last event is already older than the timeout.
      setLastLogAt(Date.now());
      return;
    }
    setLogsPinned(true);
    setLogsCollapsed(false);
  };

  // The palette is only reserved while it is actually open: opening it is what
  // makes the header re-derive its plan (and possibly shrink), and closing it
  // gives the art back (REQ-73).
  const fullScreenModalOpen =
    showModelPicker ||
    showMcpInspector ||
    showHelp ||
    showSkills ||
    showAgentPicker ||
    showProfilePicker ||
    showProviderWizard;
  const viewportReservedRows =
    (suggestionsOpen ? VIEWPORT_RESERVED_ROWS_OPEN : VIEWPORT_RESERVED_ROWS_CLOSED) +
    (fullScreenModalOpen ? MODAL_COMPACT_RESERVE_ROWS : 0);
  // The header's own cost with the composer at its floor. Growing the composer
  // only ever *raises* the reserved-rows figure the art has to fit under, so the
  // header can only get shorter — this is the worst case the composer pays for.
  const headerFloorHeight = useMemo(
    () =>
      ravenHeaderPlan({
        columns: terminalSize.columns,
        rows: terminalSize.rows,
        contextRows: LIVE_HEADER_CONTEXT_ROWS,
        reservedRows: viewportReservedRows,
        outerInset: LIVE_VIEW_OUTER_INSET,
      }).height,
    [terminalSize.columns, terminalSize.rows, viewportReservedRows],
  );
  // The palette's tallest possible cost while it is open. It is reserved in full
  // so the composer can never claim rows the palette needs: the palette's own
  // height is derived from the *real* input height below, so it absorbs whatever
  // the composer grows by and the reservation is only ever an upper bound.
  const paletteReservedWhileOpen = suggestionsOpen
    ? MAX_SUGGESTION_ROWS + PALETTE_BORDER_ROWS
    : 0;
  /**
   * Rows the decision modal may claim: everything the frame has left once the
   * header floor, the composer's floor, the footer, the log tail, the open
   * palette and the conversation's own `CARD_MIN_ROWS` floor are paid for.
   *
   * The modal charges before the composer, but it can never charge more than
   * what exists — `decisionModalHeight` turns this budget into the exact rows it
   * will draw, windowing the body if it does not fit (REQ-69).
   */
  const decisionMaxRows = Math.max(
    DECISION_MIN_ROWS,
    terminalSize.rows -
      headerFloorHeight -
      INPUT_HEIGHT -
      FOOTER_HEIGHT -
      logsHeight -
      paletteReservedWhileOpen -
      CARD_MIN_ROWS,
  );
  const decisionHeight = decision ? decisionModalHeight(decision, decisionMaxRows) : 0;
  /**
   * Rows the frame needs however tall the composer gets: the header, the
   * composer's chrome (margin + border), the footer, the visible log tail, a
   * pending decision, the open palette, and one {@link CARD_MIN_ROWS} floor for
   * the conversation — a card is never shorter than its floor, because Yoga
   * applies `minHeight` over `height` (REV-6001).
   */
  const composerShellRows =
    headerFloorHeight +
    INPUT_CHROME_ROWS +
    FOOTER_HEIGHT +
    logsHeight +
    decisionHeight +
    paletteReservedWhileOpen +
    CARD_MIN_ROWS;
  /**
   * Content rows the composer claims: the wrapped draft, floored at 1, capped at
   * its scrolling limit and by the rows the shell above actually leaves — so a
   * short terminal keeps the composer at its floor instead of pushing the frame
   * off-screen (REQ-6 / REV-6001).
   */
  const composerRows = composerRowBudget(
    terminalSize.rows,
    composerShellRows,
    composerLayout.rows.length,
  );
  /** The composer's real row cost, which the layout budget below pays for. */
  const inputHeight = INPUT_CHROME_ROWS + composerRows;

  // The raven header's real row cost (raven mark + live context, or the
  // plain-text fallback) comes from the same plan the component renders, so the
  // layout budget can never disagree with the header (REQ-29 / AC-29.3).
  // `outerInset: 2` is this view's own `paddingX={1}` around the header.
  // The composer's growth is added to the viewport floor so the header keeps
  // degrading instead of squeezing the conversation (AC-29.3).
  const headerPlan = useRavenHeaderPlan(
    LIVE_HEADER_CONTEXT_ROWS,
    viewportReservedRows + (composerRows - 1),
    terminalSize,
    LIVE_VIEW_OUTER_INSET,
  );
  const headerHeight = headerPlan.height;
  /** Rows the palette must leave for the header, cards, input and footer. */
  const paletteReservedRows =
    headerHeight + inputHeight + FOOTER_HEIGHT + CARD_MIN_ROWS * 2 + PALETTE_BORDER_ROWS;

  const suggestionRowCap = Math.max(
    1,
    Math.min(MAX_SUGGESTION_ROWS, terminalSize.rows - paletteReservedRows),
  );
  const suggestionRows = useMemo<SuggestionRow[]>(
    () => (suggestionsOpen ? buildSuggestionRows(suggestionMatches, suggestionIndex, suggestionRowCap) : []),
    [suggestionsOpen, suggestionMatches, suggestionIndex, suggestionRowCap],
  );

  // Every edit re-ranks the list, so re-open the palette and go back to the best match.
  useEffect(() => {
    setSuggestionIndex(0);
    setSuggestionsDismissed(false);
  }, [draftInput]);

  const moveSuggestion = (delta: number): void => {
    setSuggestionIndex((i) =>
      Math.min(Math.max(i + delta, 0), Math.max(suggestionMatches.length - 1, 0)),
    );
  };

  /** Insert the accepted command, leaving a trailing space when it takes arguments. */
  const acceptSuggestion = (command: SlashCommand): void => {
    const next = command.takesArgs ? `${command.id} ` : command.id;
    setDraft({ text: next, cursor: next.length });
    setSuggestionIndex(0);
    setHistoryIndex(null);
  };

  // Seed the CLI-provided initial idea into the conversation (matches headless).
  useEffect(() => {
    const idea = (live.ideaText ?? "").trim();
    if (!idea || seededIdeaRef.current || showModelPicker) return;
    seededIdeaRef.current = true;
    clearStream();
    void (async () => {
      setBusy(true);
      try {
        await live.chat(idea);
      } catch {
        // aborted/errored chat is surfaced by the done/exit path
      } finally {
        setBusy(false);
      }
    })();
  }, [live, seededIdeaRef, showModelPicker]);

  /**
   * Map a keypress to a decision (REQ-37 / AC-37.3). For a clarifying question the
   * *answer* is the chosen option's label — a digit picks that option directly, and
   * `c`/Enter accepts the recommended one — rather than only "accept or reject".
   */
  const resolveDecisionKey = (
    input: string,
    key?: { escape?: boolean; return?: boolean; tab?: boolean },
  ): { choice: DecisionChoice; answers?: string[] } | undefined => {
    const c = input.toLowerCase();
    // Never match on `input === ""`: Ink sends it for *every* non-alphanumeric key
    // — including Escape — so that silently answered with the first option
    // (REV-002). Decision keys are matched explicitly instead.
    if (decision?.kind === "permission") {
      if (c === "a") return { choice: "continue" };
      if (c === "o") return { choice: "retry" };
      if (c === "d") return { choice: "deny" };
      return undefined;
    }
    if (decision?.kind === "question") {
      if (key?.escape) return { choice: "abort" };
      if (c === "d" || c === "n") return { choice: "deny" };
      const options = decision.questionItems?.[0]?.options ?? [];
      // A digit selects that option verbatim; Enter accepts the recommended one.
      const picked = /^[1-9]$/.test(c) ? options[Number(c) - 1] : undefined;
      if (picked) return { choice: "continue", answers: [picked.label] };
      if (c === "c" || c === "a" || c === "y" || key?.return) {
        return { choice: "continue", answers: options[0] ? [options[0].label] : [] };
      }
      return undefined;
    }
    if (key?.escape) return { choice: "abort" };
    if (c === "t" && (!decision?.choices || decision.choices.includes("retry-promotion"))) {
      return { choice: "retry-promotion" };
    }
    if (c === "p" && (!decision?.choices || decision.choices.includes("repair"))) {
      return { choice: "repair" };
    }
    if (key?.return || c === "c") return { choice: "continue" };
    if (c === "r") return { choice: "retry" };
    if (c === "a") return { choice: "abort" };
    return undefined;
  };

  const failSession = (err: unknown): void => {
    if (err instanceof LiveAbortError) {
      // requestAbort() already emitted "done"; avoid a duplicate emission.
      exit();
      return;
    }
    // AC-31.1/AC-31.2: the failure gets one actionable line before the session
    // tears down, naming the component and the next step, with the raw cause
    // (sanitized) kept as supporting detail.
    emitSystem(failureFeedback("Live session failed", NEXT_STEP.session, err));
    events.emit("log", { level: "error", message: causeText(err) });
    events.emit("done", { reason: "error", error: causeText(err) });
    exit();
  };

  const executeSkill = useCallback(
    async (skill: Skill): Promise<void> => {
      setShowSkills(false);
      emitSystem(
        busyFeedback(
          `Executing skill: ${sanitizeTerminalText(skill.name)} (${sanitizeTerminalText(skill.id)})`,
        ),
      );
      clearStream();
      setBusy(true);
      try {
        await live.chat(skill.body);
      } catch (err) {
        failSession(err);
      } finally {
        setBusy(false);
      }
    },
    [live],
  );

  /** Reload the project skills and open the browser; returns what it loaded. */
  const openSkills = (): Skill[] => {
    const loaded = loadSkills(cfg.projectPath);
    setAvailableSkills(loaded);
    setShowSkills(true);
    return loaded;
  };

  const applyModels = (parts: string[]): void => {
    const newThinker = parts[0]!;
    const newExecutor = parts[1] || currentExecutor;
    const isValidModel = (s: string): boolean => {
      const idx = s.indexOf("/");
      return idx > 0 && idx < s.length - 1;
    };
    if (!isValidModel(newThinker)) {
      emitSystem(
        warnFeedback(
          `Invalid model format "${sanitizeTerminalText(newThinker)}" — expected "provider/model" ` +
            `(e.g. anthropic/claude-3-7-sonnet). Type /model to pick one from the list.`,
        ),
      );
      return;
    }
    if (!isValidModel(newExecutor)) {
      emitSystem(
        warnFeedback(
          `Invalid model format "${sanitizeTerminalText(newExecutor)}" — expected "provider/model" ` +
            `(e.g. anthropic/claude-3-7-sonnet). Type /model to pick one from the list.`,
        ),
      );
      return;
    }
    try {
      live.updateModels({ thinker: newThinker, executor: newExecutor });
      setCurrentThinker(newThinker);
      setCurrentExecutor(newExecutor);
      emitSystem(
        okFeedback(
          `Active models updated: thinker = ${newThinker}, executor = ${newExecutor} (session only)`,
        ),
      );
    } catch (err) {
      emitSystem(failureFeedback("Failed to update models", NEXT_STEP.modelSelection, err));
    }
  };

  /**
   * Switch the active runtime (REQ-33). Shared by `/agent <id>` and the picker so
   * both report the same busy/✓/! feedback and never crash the view on failure.
   * `scope` decides whether the choice survives the session: the picker's
   * `p`/`g` persist it to the project or user config, which is what makes the
   * next `huginn live --prompt-file …` start on the runtime you chose instead of
   * whichever binary PATH detection happens to rank first.
   */
  const switchAgent = async (
    id: RuntimeSelection,
    scope: AgentScope = "session",
  ): Promise<boolean> => {
    if (id === live.runtime.id) {
      emitSystem(okFeedback(`Already using ${sanitizeTerminalText(live.runtime.name)}.`));
      return true;
    }
    setBusy(true);
    emitSystem(busyFeedback(`Switching runtime to "${sanitizeTerminalText(id)}"…`));
    try {
      const newRuntime = await live.switchRuntime(id, scope);
      setCurrentRuntimeName(newRuntime.name);
      emitSystem(
        okFeedback(
          `Runtime switched to ${sanitizeTerminalText(newRuntime.name)}${
            scope === "session" ? "." : ` — saved for the ${scope}.`
          }`,
        ),
      );
      return true;
    } catch (err) {
      emitSystem(failureFeedback("Runtime switch failed", NEXT_STEP.runtimeSwitch, err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  /**
   * Dispatch the draft input. `override` lets the palette submit a command the
   * user accepted without retyping it; argument parsing stays per-command below.
   */
  const submit = async (override?: string): Promise<void> => {
    const text = (override ?? draftInput).trim();
    setDraft({ text: "", cursor: 0 });
    setHistoryIndex(null);
    if (!text) return;
    // Remember what the user actually asked for. Slash commands are not prompts,
    // and an immediately-repeated prompt is not stored twice (de-duplication is
    // consecutive only: A, B, A keeps both A entries).
    if (!text.startsWith("/")) {
      setInputHistory((h) =>
        h[h.length - 1] === text ? h : [...h, text].slice(-INPUT_HISTORY_LIMIT),
      );
    }
    if (text !== "/quit" && text !== "/abort" && confirmQuit) {
      setConfirmQuit(false);
    }

    // Command *identity* (id + aliases) is resolved through the registry (ADR-28).
    const command = findCommand(text);
    if (!command) {
      if (text.startsWith("/")) {
        emitSystem(
          warnFeedback(
            `Unknown command "${sanitizeTerminalText(text)}" — type /help for the command reference.`,
          ),
        );
        return;
      }
      clearStream();
      setBusy(true);
      try {
        await live.chat(text);
      } catch (err) {
        failSession(err);
      } finally {
        setBusy(false);
      }
      return;
    }

    const token = text.split(/\s+/)[0] ?? "";
    const args = text.slice(token.length).trim();

    switch (command.id) {
      case "/help": {
        // The modal covers the chat card, so the acknowledgement also lands in
        // the conversation for when it closes.
        emitSystem(okFeedback("Cheat sheet open — Esc, q or Enter closes it."));
        setShowHelp(true);
        return;
      }
      case "/skills": {
        if (!args) {
          const loaded = openSkills();
          emitSystem(
            okFeedback(
              `Skill browser open — ${loaded.length} skill(s) available; Enter runs the highlighted one.`,
            ),
          );
          return;
        }
        const matched = findSkill(availableSkills, args);
        if (matched) {
          await executeSkill(matched);
        } else {
          emitSystem(
            warnFeedback(
              `Skill "${sanitizeTerminalText(args)}" not found — type /skills to browse the available skills.`,
            ),
          );
        }
        return;
      }
      case "/status": {
        try {
          // Same probe the side panel reads (Phase 7B / REQ-12): one `git` call
          // serves both, and what `/status` prints can never contradict the panel.
          const diag = await loadDiagnostics();
          setDiagnostics(diag);
          const safeBranch = sanitizeTerminalText(diag.gitBranch).slice(0, STATUS_VALUE_WIDTH);
          const sandboxStr = diag.worktreeSandbox ? "Yes (isolated worktree)" : "No (primary tree)";
          const cleanStr = diag.gitClean ? "Clean" : "Modified / dirty";
          const memStats = diag.memoryStats;
          // AC-30.5: an unavailable DB is not an empty one — say so (sanitized,
          // and clamped to the row's value column) instead of "0 entities".
          const memStr = memStats.error
            ? `unavailable — ${sanitizeTerminalText(memStats.error)}`.slice(0, STATUS_VALUE_WIDTH)
            : `${memStats.entitiesCount} entities, ${memStats.observationsCount} observations`;
          const safeRuntime = sanitizeTerminalText(diag.runtimeName).slice(0, STATUS_VALUE_WIDTH);
          const safeThinker = sanitizeTerminalText(diag.thinkerModel).slice(0, STATUS_VALUE_WIDTH);
          const safeExecutor = sanitizeTerminalText(diag.executorModel).slice(0, STATUS_VALUE_WIDTH);
          // ADR-56: an interrupted run leaves a resume point behind; naming it
          // here is the fastest way to know *where* `/resume` would continue.
          const point = live.getResumePoint();
          const resumeStr = point ? `iteration ${point.iteration} · ${point.phase}` : "none";
          const statusText = [
            `╭─ ${STATUS_TITLE} ${"─".repeat(STATUS_LINE_WIDTH - STATUS_TITLE.length - 5)}╮`,
            statusRow("Git Branch:", safeBranch),
            statusRow("Working Tree:", cleanStr),
            statusRow("Worktree Sandbox:", sandboxStr),
            statusRow("Active Runtime:", safeRuntime),
          statusRow("Methodology:", sanitizeTerminalText(profileSpec(cfg.profile).name).slice(0, STATUS_VALUE_WIDTH)),
            statusRow("Thinker Model:", safeThinker),
            statusRow("Executor Model:", safeExecutor),
            statusRow("Muninn Memory:", memStr),
            statusRow("Resume Point:", sanitizeTerminalText(resumeStr).slice(0, STATUS_VALUE_WIDTH)),
            `╰${"─".repeat(STATUS_LINE_WIDTH - 2)}╯`,
          ].join("\n");
          emitSystem(statusText);
        } catch (err) {
          emitSystem(failureFeedback("Diagnostics failed", NEXT_STEP.diagnostics, err));
        }
        return;
      }
      case "/clear": {
        // Phase 4D (REQ-2.3): the view rehydrates from the engine transcript
        // whenever it mounts (returning from a cycle remounts it), so clearing only
        // the render state would hand the user back the turns they just cleared. The
        // engine's copy goes with it — and the hydrated snapshot with it, so the next
        // turns are never taken for a replay of what was cleared.
        live.clearTranscript();
        hydratedTranscript.current = [];
        setMessages([]);
        clearStream();
        setChatScroll(0);
        setStreamScroll(0);
        emitSystem(okFeedback("Conversation and stream viewport cleared."));
        return;
      }
      case "/resume": {
        // ADR-56: continue the saved run from the step it was interrupted on.
        // Unlike /draft this never re-plans: the documents are already on disk,
        // and `execute()` only keeps the harness state when their hash matches.
        const point = live.getResumePoint();
        if (!point) {
          emitSystem(
            warnFeedback(
              "No saved run to continue — start one with /draft, or check /status.",
            ),
          );
          return;
        }
        clearStream();
        setBusy(true);
        emitSystem(
          busyFeedback(
            `Continuing iteration ${point.iteration} at ${sanitizeTerminalText(point.phase)}…`,
          ),
        );
        try {
          await onApprove();
        } catch (err) {
          failSession(err);
        } finally {
          setBusy(false);
        }
        return;
      }
      case "/draft": {
        clearStream();
        setBusy(true);
        emitSystem(
          busyFeedback("Drafting spec.md, adr.md and plan.md from the refined scope…"),
        );
        try {
          const outcome = await live.draft();
          if (outcome === "approved") await onApprove();
          else
            emitSystem(
              warnFeedback("Draft aborted — the documents were left unstaged; /draft retries."),
            );
        } catch (err) {
          failSession(err);
        } finally {
          setBusy(false);
        }
        return;
      }
      case "/quit": {
        if (!confirmQuit) {
          setConfirmQuit(true);
          emitSystem(
            warnFeedback("Type /quit or /abort again to confirm exit — anything else cancels."),
          );
          return;
        }
        setConfirmQuit(false);
        emitSystem(okFeedback("Exiting the live session."));
        live.requestAbort();
        failSession(new LiveAbortError());
        return;
      }
      case "/model": {
        const parts = args.split(/\s+/).filter(Boolean);
        if (parts.length === 0) {
          emitSystem(
            okFeedback(
              `Model picker open — discovering models from ${sanitizeTerminalText(currentRuntimeName)} (Esc cancels).`,
            ),
          );
          setShowModelPicker(true);
          return;
        }
        if (parts.length > 2) {
          emitSystem(
            warnFeedback("Usage: /model <thinker> [executor] — too many arguments."),
          );
          return;
        }
        applyModels(parts);
        return;
      }
      case "/mcp": {
        emitSystem(
          okFeedback(
            `MCP inspector open — probing ${sanitizeTerminalText(currentRuntimeName)} ` +
              `(Esc closes it; run /mcp again to re-inspect).`,
          ),
        );
        setMcpInspectorServerId(args || undefined);
        setShowMcpInspector(true);
        return;
      }
      case "/profile": {
        if (!args) {
          // AC-54.1: selectable, not memorised.
          setShowProfilePicker(true);
          return;
        }
        try {
          const result = live.updateProfile(args, "session");
          emitSystem(
            okFeedback(
              `Profile set to ${result.name} (${result.id}) for this session — it applies to the next cycle.`,
            ),
          );
        } catch (err) {
          emitSystem(warnFeedback((err as Error).message));
        }
        return;
      }
      case "/provider": {
        // The interactive alternative to hand-editing the `providers` block
        // (ADR-80): the wizard validates with the loader's own rules. The
        // acknowledgement lands in the conversation too, because the modal covers
        // the chat card while it is open.
        emitSystem(okFeedback("Provider wizard open — Esc cancels, Enter advances."));
        setShowProviderWizard(true);
        return;
      }
      case "/agent": {
        if (!args) {
          // AC-33.1: selectable, not memorised — the picker replaces the old list.
          setShowAgentPicker(true);
          return;
        }
        // `native` is a runtime without a provisioning row (ADR-77): validating
        // against the provisioning targets is exactly what made `/agent native`
        // answer "unknown agent target".
        if (isRuntimeSelection(args)) {
          await switchAgent(args);
        } else {
          emitSystem(
            warnFeedback(
              `Unknown runtime "${sanitizeTerminalText(args)}" — available: ${selectableRuntimes().join(", ")}`,
            ),
          );
        }
        return;
      }
      default: {
        // A registry entry without a handler is a programming error, not a silent no-op.
        emitSystem(
          warnFeedback(
            `Command "${command.id}" is registered but has no handler — run /help for the commands that work.`,
          ),
        );
        return;
      }
    }
  };

  /**
   * Persist a provider the wizard validated (ADR-80).
   *
   * The write comes first, like every other settings modal: a failed save must
   * leave the console disagreeing with nothing, and the message names the file.
   */
  const handleProviderSaved = useCallback(
    (result: ProviderWizardResult) => {
      const targetPath = getProjectConfigPath(cfg.projectPath);
      try {
        saveUserConfig(cfg.projectPath, result.patch);
      } catch (err) {
        emitSystem(failureFeedback("The provider was not saved", configSaveStep(targetPath), err));
        return;
      }
      setShowProviderWizard(false);
      emitSystem(
        okFeedback(
          `Provider "${result.id}" added to .huginn/config.json — use it as ${result.id}/<model>; /doctor re-checks it.`,
        ),
      );
    },
    [cfg.projectPath],
  );

  /**
   * Apply a profile chosen in the picker (REQ-54). The scope says whether it is
   * kept for the session, the project or globally; either way the console states
   * that the pipeline is chosen when a cycle starts.
   */
  const handleProfileSelect = useCallback(
    (id: ProfileName, scope: ProfileScope) => {
      try {
        const result = live.updateProfile(id, scope);
        setShowProfilePicker(false);
        emitSystem(
          okFeedback(
            `Profile set to ${result.name} (${result.id})${
              result.persisted ? ` — saved for the ${scope}` : " for this session"
            } — it applies to the next cycle.`,
          ),
        );
      } catch (err) {
        emitSystem(warnFeedback((err as Error).message));
      }
    },
    [live, emitSystem],
  );

  const handleModelSelect = useCallback(
    (result: ModelPickerResult) => {
      // Persistence comes first so a failed write can never leave the session
      // disagreeing with the config on disk (REV-002) — and, when it fails, the
      // user is told exactly which file could not be written and how to retry
      // (AC-31.2).
      const targetPath =
        result.saveScope === "project"
          ? getProjectConfigPath(cfg.projectPath)
          : result.saveScope === "global"
            ? getUserConfigPath()
            : "";
      try {
        const persisted = {
          thinker: result.thinker,
          executor: result.executor,
          ...(result.judge ? { judge: result.judge } : {}),
          ...(result.reasoning ? { reasoning: result.reasoning } : {}),
        };
        if (result.saveScope === "project") {
          saveUserConfig(cfg.projectPath, persisted);
        } else if (result.saveScope === "global") {
          saveGlobalUserConfig(persisted);
        }
      } catch (err) {
        const hint = configSaveStep(targetPath);
        emitSystem(failureFeedback("Model settings were not saved", hint, err));
        // The modal stays open and shows its own ! row with the same copy.
        throw new Error(failureHeadline("Model settings were not saved", hint));
      }

      try {
        live.updateModels(
          {
            thinker: result.thinker,
            executor: result.executor,
            ...(result.judge ? { judge: result.judge } : {}),
          },
          // The effort the picker collected travels with the models: without it
          // the header would advertise a level the next cycle never sends.
          result.reasoning,
        );
      } catch (err) {
        emitSystem(failureFeedback("Failed to update models", NEXT_STEP.modelSelection, err));
        throw new Error(failureHeadline("Failed to update models", NEXT_STEP.modelSelection));
      }

      setCurrentThinker(result.thinker);
      setCurrentExecutor(result.executor);
      setCurrentJudge(result.judge || result.executor);
      // An effort the picker did not name keeps whatever the run already had:
      // "not chosen" means the model's own default, never "forget the level".
      setCurrentEffort((prev) => ({ ...prev, ...(result.reasoning ?? {}) }));
      const scopeMsg =
        result.saveScope === "project"
          ? "saved to project config (.huginn/config.json)"
          : result.saveScope === "global"
            ? "saved to global config (~/.huginn/config.json)"
            : "session only";
      emitSystem(
        okFeedback(
          `Active models updated: thinker = ${result.thinker}, executor = ${result.executor}` +
            `, judge = ${result.judge || result.executor}` +
            (result.reasoning
              ? ` · thinking: ${Object.entries(result.reasoning).map(([role, level]) => `${role}=${level}`).join(", ")}`
              : "") +
            ` (${scopeMsg})`,
        ),
      );
      setShowModelPicker(false);
    },
    [live, cfg.projectPath],
  );

  // Dynamic layout calculations based on terminal size.
  // `headerPlan`/`paletteReservedRows`, the composer's row budget and the log
  // tail are all derived in the frame-budget block at the top of the component.
  // The palette is height-bounded (≤6 content rows + border) and part of the budget.
  const suggestionHeight = suggestionOverlayHeight(suggestionRows);

  // Floor at 1 (not 8) so the frame still fits on very short terminals now that
  // the palette also draws rows; the cards shrink with it (AC-28.4). Everything
  // subtracted here is already paid for by `composerRows`, so the cards keep at
  // least their `CARD_MIN_ROWS` floor and the input row and the footer always
  // land inside the terminal (REV-6001).
  const availableHeight = Math.max(
    1,
    terminalSize.rows -
      headerHeight -
      inputHeight -
      FOOTER_HEIGHT -
      logsHeight -
      decisionHeight -
      suggestionHeight,
  );

  // The agent-output panel is adaptive (REQ-35 / AC-35.2): most frontier models
  // no longer expose reasoning, so an empty bordered box would just steal rows
  // from the conversation. Only *real* content shows it — a blank line (which the
  // stream buffer yields for any phase that emitted nothing) does not count, and
  // nor does "work in flight", so the panel is never an empty box.
  const hasStreamContent = streamLines.some((line) => line.trim().length > 0);
  const showStreamPanel = hasStreamContent;
  const { chatHeight, streamHeight } = liveCardHeights({
    availableHeight,
    splitRatio,
    maximized,
    showStream: showStreamPanel,
  });

  // ── Side panel (REQ-12) ──────────────────────────────────────────────────
  // The panel shares the row the cards live in, so it changes no frame budget: the
  // conversation keeps `cardsWidth` columns and the panel takes the rest, and on
  // anything narrow (or short, or with the palette open) `sidePanelPlan` says "no
  // panel" and the row is exactly what it was before.
  const panelPlan = useMemo(
    () =>
      sidePanelPlan({
        columns: terminalSize.columns,
        availableHeight,
        inset: LIVE_VIEW_OUTER_INSET,
      }),
    [terminalSize.columns, availableHeight],
  );

  // The panel's git/Muninn lines refresh on a slow timer while it is on screen —
  // and only then: a narrow terminal pays for no probe at all (REQ-12).
  useEffect(() => {
    if (!panelPlan.visible) return;
    let active = true;
    const refresh = async (): Promise<void> => {
      try {
        const info = await loadDiagnostics();
        if (active) setDiagnostics(info);
      } catch {
        // A failed probe is reported by `/status`; the panel just drops the rows
        // it cannot fill instead of showing stale or invented values (NFR-10).
        if (active) setDiagnostics(null);
      }
    };
    void refresh();
    const interval = setInterval(() => void refresh(), DIAGNOSTICS_POLL_MS);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [panelPlan.visible, loadDiagnostics]);

  // ── Live status summaries (REQ-12) ───────────────────────────────────────
  const spinner = SPINNER_FRAMES[spinnerIndex] ?? "⠋";
  /**
   * The conversation the live prompt carries, counted from the turns on screen.
   * System notices are the console's own feedback, not conversation, so they are
   * not counted — and an empty conversation reports nothing at all, rather than a
   * fabricated zero (NFR-10).
   */
  const sessionContext = useMemo<ContextStat>(() => {
    let turns = 0;
    let chars = 0;
    for (const message of messages) {
      if (message.role === "system") continue;
      turns += 1;
      chars += message.text.length;
    }
    return { turns, chars };
  }, [messages]);
  /** The working tree as last probed, or `null` while nothing is known yet. */
  const gitSummary: GitSummary | null = diagnostics
    ? {
        branch: diagnostics.gitBranch,
        clean: diagnostics.gitClean,
        sandbox: diagnostics.worktreeSandbox,
      }
    : null;
  /** The attributed MCP badge, shared by the header and the panel (AC-32.4). */
  const mcpBadge = useMemo(
    () => formatMcpBadge(mcpStatus, live.runtime.id),
    [mcpStatus, live.runtime],
  );
  /** The raven's mood and blink phase, shared by the header and the hero. */
  const mood = ravenMood({ busy, degraded: mcpBadge.status === "degraded" });
  const blink = ravenBlink(spinnerIndex);
  /** The one reminder the panel and the hero's tip box show for this stage. */
  const tip = stageTip(stage);
  const panelData: PanelData = {
    agentName: currentRuntimeName,
    mcpText: mcpBadgeText(mcpBadge),
    mcpToken: mcpStatusToken(mcpBadge.status),
    git: gitSummary,
    memory: diagnostics?.memoryStats ?? null,
    context: sessionContext,
    tip,
  };
  /** Columns the cards column keeps beside the panel (all of them without one). */
  const cardsWidth = panelPlan.cardsWidth;

  // The conversation's real width budget. Every message line is wrapped to it
  // here, once, so one `ChatRow` is exactly one terminal row and the scroll
  // offset counts the rows the user actually sees.
  const chatBodyColumns = Math.max(1, cardsWidth - cardChrome("primary").columns);
  // The stream gets the same treatment: wrap once per text/width change and let
  // every scroll count terminal rows, exactly like the conversation (ADR-74).
  const streamBodyColumns = Math.max(1, cardsWidth - cardChrome("secondary").columns);
  const streamRows = useMemo(() => {
    const formatted = markdownBlockRows(streamLines, streamBodyColumns, streamLineColor);
    return formatted.length > MAX_STREAM_ROWS ? formatted.slice(-MAX_STREAM_ROWS) : formatted;
  }, [streamLines, streamBodyColumns]);
  const chatRows = useMemo<ChatRow[]>(() => {
    const rows: ChatRow[] = [];
    const texts = formattedChatLines.map((line) => line.text);
    for (let lineIndex = 0; lineIndex < formattedChatLines.length; lineIndex++) {
      const line = formattedChatLines[lineIndex]!;
      if (line.type === "blank") {
        rows.push({ id: line.id, segments: [], paddingLeft: 0, messageIndex: line.messageIndex });
        continue;
      }
      if (line.type === "user_header") {
        rows.push({
          id: line.id,
          segments: [{ text: "you »", color: THEME.ok, bold: true }],
          paddingLeft: 0,
          messageIndex: line.messageIndex,
        });
        continue;
      }
      if (line.type === "assistant_header") {
        rows.push({
          id: line.id,
          segments: [{ text: "thinker »", color: THEME.accentStrong, bold: true }],
          paddingLeft: 0,
          messageIndex: line.messageIndex,
        });
        continue;
      }
      const paddingLeft = line.type === "system" ? 0 : 2;
      const color = line.type === "system" ? THEME.system : THEME.text;
      const width = Math.max(1, chatBodyColumns - paddingLeft);
      // A table needs its whole block to know its column widths: format it
      // here, where the contiguous rows are still in hand, and emit one
      // pre-wrapped row per source row.
      if (isTableHeader(texts, lineIndex)) {
        const end = tableBlockEnd(texts, lineIndex);
        tableBlock(texts.slice(lineIndex, end), width).forEach((segments, index) => {
          rows.push({
            id: `${line.id}-t${index}`,
            segments,
            paddingLeft,
            messageIndex: line.messageIndex,
          });
        });
        lineIndex = end - 1;
        continue;
      }
      wrapSegments(markdownSegments(line.text, color, width), width).forEach((segments, index) => {
        rows.push({ id: `${line.id}-w${index}`, segments, paddingLeft, messageIndex: line.messageIndex });
      });
    }
    return rows;
  }, [formattedChatLines, chatBodyColumns]);

  /**
   * First terminal row of every message (REQ-72 / AC-72.3). Search jumps by
   * message, never by wrapped row: a message is the unit the user typed or read,
   * and its first row is the only stable anchor across card resizes.
   */
  const messageStartRow = useMemo<number[]>(() => {
    const starts: number[] = [];
    chatRows.forEach((row, index) => {
      if (row.messageIndex < 0 || starts[row.messageIndex] !== undefined) return;
      starts[row.messageIndex] = index;
    });
    return starts;
  }, [chatRows]);

  // Never leave focus on a card the layout hid: a maximized card owns the row,
  // and a stream that disappeared entirely hands focus back to the conversation.
  // A remembered maximized card is released when its stream content is gone, so
  // it cannot reappear maximized after the next turn starts.
  useEffect(() => {
    if (!showStreamPanel && maximized !== null) setMaximized(null);
  }, [showStreamPanel, maximized]);
  useEffect(() => {
    if (streamHeight <= 0 && focus === "stream") {
      setFocus(chatHeight > 0 ? "chat" : "composer");
    } else if (chatHeight <= 0 && focus === "chat") {
      setFocus(streamHeight > 0 ? "stream" : "composer");
    }
  }, [streamHeight, chatHeight, focus]);

  const visibleChatLinesCount = Math.max(1, chatHeight - cardChrome("primary").rows);
  const visibleStreamLinesCount = Math.max(1, streamHeight - cardChrome("secondary").rows);

  const maxChatScroll = Math.max(0, chatRows.length - visibleChatLinesCount);
  const maxStreamScroll = Math.max(0, streamRows.length - visibleStreamLinesCount);

  // ── Transcript search (Ctrl+F) and clipboard (y) ─────────────────────────
  // The query is matched against the messages, and the card title numbers the
  // hits; Enter maps the selected message back to its first painted row.
  const searchMatches = useMemo(
    () => findMatches(messages, search?.query ?? ""),
    [messages, search?.query],
  );
  const searchIndex =
    searchMatches.length === 0 ? 0 : Math.min(search?.index ?? 0, searchMatches.length - 1);
  const searchMatchText = search === null ? "" : matchLabel(searchIndex, searchMatches.length);
  const searchTextWidth = Math.max(
    1,
    terminalSize.columns - COMPOSER_TEXT_INSET - SEARCH_PROMPT_EXTRA_COLUMNS,
  );
  const searchLayout = useMemo(
    () => layoutComposer(search?.query ?? "", (search?.query ?? "").length, searchTextWidth),
    [search?.query, searchTextWidth],
  );

  /** Scroll the conversation so `messageIndex`'s first row is at the top. */
  const jumpToMessage = (messageIndex: number): void => {
    if (messageIndex < 0) return;
    const row = messageStartRow[messageIndex];
    if (row === undefined) return;
    setChatScroll(Math.min(maxChatScroll, Math.max(0, maxChatScroll - row)));
  };

  /**
   * `y` on the conversation: copy the newest assistant message through OSC 52.
   * One system message reports the channel and its limits — never a claim that
   * the clipboard changed, because a terminal is free to ignore the sequence.
   */
  const copyLastAssistant = (): void => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!;
      if (message.role !== "assistant") continue;
      if (copyToTerminal(message.text, stdout)) {
        emitSystem(
          okFeedback(
            `Copied ${formatCharCount(message.text.length)} chars (OSC 52 — some terminals ignore it)`,
          ),
        );
      } else {
        emitSystem(warnFeedback("Clipboard payload too large — 100 KB max"));
      }
      return;
    }
    emitSystem(warnFeedback("Nothing to copy yet — no assistant message in the conversation."));
  };

  useInput((input, key) => {
    if (
      showModelPicker ||
      showMcpInspector ||
      showHelp ||
      showSkills ||
      showAgentPicker ||
      showProfilePicker ||
      showProviderWizard
    ) {
      return;
    }
    if (decision) {
      // The modal owns ↑/↓ while its body is windowed: a scroll key must reach it
      // instead of being echoed back as "press a number" (REQ-69).
      if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) return;
      const resolved = resolveDecisionKey(input, key);
      if (resolved) {
        live.resolveDecision(resolved.choice, resolved.answers);
      } else if (decision.questionItems?.length) {
        // Never swallow a keypress silently on a question (AC-37.3).
        const count = decision.questionItems[0]?.options?.length ?? 0;
        events.emit("liveChat", {
          role: "system",
          text:
            count > 0
              ? `Press 1-${count} to pick an option, Enter for the recommended one, or d to skip.`
              : "Press Enter to accept, or d to skip this question.",
        });
      }
      return;
    }

    // Transcript search owns the keyboard while it is open (Ctrl+F). Esc puts
    // the draft back, Enter jumps to the selected message and closes; ↑/↓ walk
    // the hit list. It is handled before the palette and before any focus or
    // editing branch, so a search query can never be typed into the draft.
    if (search !== null) {
      // Every key the search branch consumes is "another key" for the two-step
      // abort: an arming from before search must not survive it.
      if (confirmEsc) setConfirmEsc(false);
      if (key.ctrl && input.toLowerCase() === "f") {
        setDraft(draftBeforeSearch.current);
        setSearch(null);
        return;
      }
      if (key.escape) {
        setDraft(draftBeforeSearch.current);
        setSearch(null);
        return;
      }
      if (key.return) {
        const match = searchMatches[searchIndex];
        if (match !== undefined) jumpToMessage(match);
        setSearch(null);
        return;
      }
      if (key.upArrow || key.downArrow) {
        const delta = key.upArrow ? -1 : 1;
        setSearch((current) => {
          if (current === null) return current;
          const size = searchMatches.length;
          if (size === 0) return current;
          const at = Math.min(current.index, size - 1);
          return { ...current, index: (at + delta + size) % size };
        });
        return;
      }
      if (key.backspace || key.delete) {
        setSearch((current) =>
          current === null ? current : { query: current.query.slice(0, -1), index: 0 },
        );
        return;
      }
      if (key.ctrl || key.meta) return;
      const typed = sanitizeComposerInput(input);
      if (typed.length > 0) {
        setSearch((current) =>
          current === null ? current : { query: current.query + typed, index: 0 },
        );
      }
      return;
    }

    // Ctrl+F opens transcript search from any focus — and while a turn is busy —
    // so it deliberately sits before the Ctrl/Meta guard further below.
    if (key.ctrl && input.toLowerCase() === "f") {
      if (confirmEsc) setConfirmEsc(false);
      draftBeforeSearch.current = draft;
      setSearch({ query: "", index: 0 });
      return;
    }

    // Command palette takes precedence over focus/scroll bindings — but only while open.
    if (suggestionsOpen) {
      const selected = suggestionMatches[Math.min(suggestionIndex, suggestionMatches.length - 1)];
      // `j`/`k` navigate only on a bare slash: otherwise they are real filter input.
      const bareSlash = draftInput === "/";
      if (key.escape) {
        setSuggestionsDismissed(true);
        return;
      }
      if (key.upArrow || (bareSlash && input === "k")) {
        moveSuggestion(-1);
        return;
      }
      if (key.downArrow || (bareSlash && input === "j")) {
        moveSuggestion(1);
        return;
      }
      if (key.tab) {
        // While the palette is open it owns Tab: accept the highlight, never
        // fall through to the focus toggle (REQ-28/AC-28.3).
        if (selected) acceptSuggestion(selected);
        return;
      }
      if (key.return) {
        // A bare `/` is not a command — say so instead of guessing a match or
        // silently swallowing the key (AC-31.1).
        if (draftInput === "/") {
          emitSystem(
            warnFeedback(
              '"/" is not a command yet — keep typing, or press Tab to accept the highlighted one.',
            ),
          );
          return;
        }
        if (findCommand(draftInput)) {
          // A complete command token: run it exactly as typed.
          void submit();
        } else if (selected && !selected.takesArgs) {
          // Accept a partial no-arg command and submit it.
          void submit(selected.id);
        } else if (selected) {
          // Argument-taking command: accept it and leave room for the arguments.
          acceptSuggestion(selected);
        } else {
          // Nothing matched (e.g. `/nope`): submit so the unknown-command reply shows.
          void submit();
        }
        return;
      }
    }

    if (key.escape) {
      // Two-step like /quit: a stray Esc must not end a paid-for session.
      if (!confirmEsc) {
        setConfirmEsc(true);
        emitSystem(warnFeedback("Press Esc again to abort — any other key cancels."));
        return;
      }
      setConfirmEsc(false);
      live.requestAbort();
      failSession(new LiveAbortError());
      return;
    }
    if (confirmEsc) setConfirmEsc(false);
    // `L` pins/releases the log tail, but only from a focused card: in the
    // composer it is ordinary text (uppercase on purpose, because `[L]` is the
    // hint the footer advertises). Tab first, then `L`.
    if (input === "L" && focus !== "composer") {
      toggleLogs();
      return;
    }
    // `g`/`G` jump to the start/end of the focused transcript. From a card only:
    // in the composer they are ordinary letters and must be typed as such.
    if ((input === "g" || input === "G") && focus !== "composer" && !key.ctrl && !key.meta) {
      if (focus === "stream") setStreamScroll(input === "g" ? maxStreamScroll : 0);
      else setChatScroll(input === "g" ? maxChatScroll : 0);
      return;
    }
    // `y` copies the newest assistant message with OSC 52. It is a card key too:
    // in the composer it stays draft text, and the agent stream has nothing to
    // copy, so it is swallowed rather than echoing a stray letter into the draft.
    if (input === "y" && focus !== "composer" && !key.ctrl && !key.meta) {
      if (focus === "chat") copyLastAssistant();
      return;
    }
    if (key.tab) {
      // Tab moves focus and nothing else: composer → conversation → stream →
      // composer (Shift+Tab reverses). A collapsed (or maximized-away) card is
      // skipped, so the key always lands somewhere visible. It must never append
      // a notice to the chat: one press, one line is how a "helpful" hint becomes
      // a wall of text.
      setFocus((current) => nextFocus(current, streamHeight > 0, key.shift, chatHeight > 0));
      return;
    }

    // PageUp/PageDown scroll the focused surface; the composer counts as the
    // conversation, since it has nothing of its own to page.
    if (key.pageUp) {
      if (focus === "stream") setStreamScroll((s) => Math.min(s + 4, maxStreamScroll));
      else setChatScroll((s) => Math.min(s + 4, maxChatScroll));
      return;
    }
    if (key.pageDown) {
      if (focus === "stream") setStreamScroll((s) => Math.max(s - 4, 0));
      else setChatScroll((s) => Math.max(s - 4, 0));
      return;
    }

    // Ctrl+↑/↓ move the card split, but only from a focused card: in the
    // composer those chords must stay out of the draft (and the terminal).
    if (key.ctrl && (key.upArrow || key.downArrow) && focus !== "composer") {
      const delta = key.upArrow ? SPLIT_RATIO_STEP : -SPLIT_RATIO_STEP;
      setSplitRatio((current) => adjustSplitRatio(current, delta));
      return;
    }

    // Arrow keys belong to the focused surface, not to the draft's emptiness
    // (AC-34.3): a focused card always scrolls, so a non-empty history can no
    // longer steal the scroll keys; the composer keeps the history recall
    // (REQ-34) and the multi-line caret (REQ-6).
    if (key.upArrow || key.downArrow) {
      if (focus === "stream") {
        if (key.upArrow) setStreamScroll((s) => Math.min(s + 2, maxStreamScroll));
        else setStreamScroll((s) => Math.max(s - 2, 0));
        return;
      }
      if (focus === "chat") {
        if (key.upArrow) setChatScroll((s) => Math.min(s + 2, maxChatScroll));
        else setChatScroll((s) => Math.max(s - 2, 0));
        return;
      }
      if (!inputEnabled) return;

      const recalling = historyIndex !== null;
      if (key.upArrow && (draftInput === "" || recalling) && inputHistory.length > 0) {
        const next = recalling ? Math.max(0, (historyIndex ?? 0) - 1) : inputHistory.length - 1;
        const recalled = inputHistory[next] ?? "";
        setHistoryIndex(next);
        setDraft({ text: recalled, cursor: recalled.length });
        return;
      }
      if (key.downArrow && recalling) {
        const next = (historyIndex ?? 0) + 1;
        const recalled = next >= inputHistory.length ? "" : inputHistory[next] ?? "";
        setHistoryIndex(next >= inputHistory.length ? null : next);
        setDraft({ text: recalled, cursor: recalled.length });
        return;
      }
      if (draftInput !== "") {
        setDraft((current) => {
          const layout = layoutComposer(current.text, current.cursor, composerTextWidth);
          if (layout.rows.length <= 1) return current;
          const target = key.upArrow
            ? Math.max(0, layout.cursorRow - 1)
            : Math.min(layout.rows.length - 1, layout.cursorRow + 1);
          if (target === layout.cursorRow) return current;
          return { text: current.text, cursor: cursorIndexAtRow(layout, target, layout.cursorCol) };
        });
      }
      // Swallowed either way: the terminal must never scroll (AC-21.4).
      return;
    }

    // With the composer disabled (busy / decision) nothing edits the draft; `q` on
    // an empty draft is the one remaining shortcut, exactly as before.
    if (!inputEnabled) {
      if (input === "q" && draftInput === "") {
        live.requestAbort();
        failSession(new LiveAbortError());
      }
      return;
    }

    // `z` maximizes the focused card and `z` again restores the split. It only
    // fires from a card: in the composer it is ordinary text (and must be
    // inserted as such), which is why it sits after the input guard above.
    if (focus !== "composer" && input === "z" && !key.ctrl && !key.meta) {
      setMaximized((current) => (current === focus ? null : focus));
      return;
    }

    // Caret movement and in-place editing (REQ-6): ←/→ move by character, with
    // Ctrl/⌥ for whole words; Home/End jump to the ends; Backspace and Delete act
    // on the caret; printable text is inserted where the caret is. Every update is
    // functional, so a held key or a pasted block can never read a stale draft.
    //
    // Everything below edits the draft, and the composer is the only surface that
    // can consume text — so the first editing key takes the focus back. Typing can
    // never be a dead keypress just because a read-only card owned the arrows.
    if (focus !== "composer") setFocus("composer");
    if (key.leftArrow) {
      setHistoryIndex(null);
      setDraft((current) => ({
        text: current.text,
        cursor: moveCursorLeft(current.text, current.cursor, key.ctrl || key.meta),
      }));
      return;
    }
    if (key.rightArrow) {
      setHistoryIndex(null);
      setDraft((current) => ({
        text: current.text,
        cursor: moveCursorRight(current.text, current.cursor, key.ctrl || key.meta),
      }));
      return;
    }
    // Ctrl/⌥+Backspace and Ctrl/⌥+Delete delete a whole word (REV-6006). They are
    // matched *before* the Ctrl guard below, which used to swallow the key; plain
    // Backspace/Delete arrive without the flag, so nothing else changes. A
    // terminal that sends Ctrl+Backspace as ^H (0x08) is reported by Ink as a
    // plain Backspace and keeps deleting one character.
    if ((key.ctrl || key.meta) && (key.backspace || key.delete)) {
      setHistoryIndex(null);
      setDraft((current) =>
        key.backspace
          ? deleteWordBefore(current.text, current.cursor)
          : deleteWordAfter(current.text, current.cursor),
      );
      return;
    }
    // Any other Ctrl/Meta chord is a shortcut, never draft text.
    if (key.ctrl || key.meta) {
      return;
    }
    // Home/End act on the caret's own *visual* row, so a wrapped draft can be
    // edited row by row (REV-6004); a one-row draft behaves exactly as before.
    if (key.home) {
      setHistoryIndex(null);
      setDraft((current) => {
        const layout = layoutComposer(current.text, current.cursor, composerTextWidth);
        return { text: current.text, cursor: caretRowStart(layout) };
      });
      return;
    }
    if (key.end) {
      setHistoryIndex(null);
      setDraft((current) => {
        const layout = layoutComposer(current.text, current.cursor, composerTextWidth);
        return { text: current.text, cursor: caretRowEnd(layout) };
      });
      return;
    }
    if (key.return) {
      void submit();
      return;
    }
    if (key.delete) {
      setHistoryIndex(null);
      setDraft((current) => deleteAt(current.text, current.cursor));
      return;
    }
    if (key.backspace) {
      setHistoryIndex(null);
      setDraft((current) => deleteBefore(current.text, current.cursor));
      return;
    }
    const sanitized = sanitizeComposerInput(input);
    if (sanitized) {
      setHistoryIndex(null);
      setDraft((current) => insertAt(current.text, current.cursor, sanitized));
    }
  });

  // Slice visible lines for Chat
  const chatStart = Math.max(0, chatRows.length - visibleChatLinesCount - chatScroll);
  const visibleChatLines = chatRows.slice(chatStart, chatStart + visibleChatLinesCount);

  // Slice visible rows for Stream
  const streamStart = Math.max(0, streamRows.length - visibleStreamLinesCount - streamScroll);
  const visibleStreamRows = streamRows.slice(streamStart, streamStart + visibleStreamLinesCount);

  // One footer policy for both dashboards (H-13): the left cell belongs to the
  // focused surface, the right cell keeps the usage figure. The stage lives in
  // the header badge, so the footer does not repeat it.
  const footer = footerHints({
    focus,
    paletteOpen: suggestionsOpen,
    busy,
    maximized,
    usage,
    hiddenLogs,
    search: search !== null,
    searchMatches: searchMatches.length,
    searchMatchText,
    columns: terminalSize.columns - LIVE_VIEW_OUTER_INSET,
  });

  return (
    <Box
      flexDirection="column"
      width={terminalSize.columns}
      height={terminalSize.rows}
      paddingX={1}
      paddingY={0}
    >
      <LiveHeader
        plan={headerPlan}
        stage={stage}
        cfg={cfg}
        spinner={spinner}
        mood={mood}
        blink={blink}
        thinker={currentThinker}
        executor={currentExecutor}
        judge={currentJudge}
        effort={currentEffort}
      />

      {showModelPicker ? (
        <ModelPickerModal
          runtime={live.runtime}
          initialThinker={currentThinker}
          initialExecutor={currentExecutor}
          initialJudge={currentJudge}
          onSelect={handleModelSelect}
          onCancel={() => setShowModelPicker(false)}
        />
      ) : showMcpInspector ? (
        <McpInspectorModal
          runtime={live.runtime}
          initialReport={mcpStatus ?? undefined}
          initialServerId={mcpInspectorServerId}
          onClose={() => setShowMcpInspector(false)}
        />
      ) : showSkills ? (
        <SkillsModal
          skills={availableSkills}
          onSelect={executeSkill}
          onClose={() => setShowSkills(false)}
        />
      ) : showHelp ? (
        <HelpModal
          runtimeName={currentRuntimeName}
          thinker={currentThinker}
          executor={currentExecutor}
          projectPath={cfg.projectPath}
          onClose={() => setShowHelp(false)}
        />
      ) : showAgentPicker ? (
        <AgentPickerModal
          currentAgentId={live.runtime.id}
          onSelect={(id, scope) => {
            void (async () => {
              // Keep the picker open when the switch fails, so the user can pick a
              // different runtime without re-typing /agent (plan Iteration 31).
              if (await switchAgent(id, scope)) setShowAgentPicker(false);
            })();
          }}
          onCancel={() => setShowAgentPicker(false)}
        />
      ) : showProviderWizard ? (
        <ProviderWizardModal
          onSave={(result) => handleProviderSaved(result)}
          onCancel={() => setShowProviderWizard(false)}
        />
      ) : showProfilePicker ? (
        <ProfilePickerModal
          currentProfileId={live.getProfile().id}
          onSelect={(id, scope) => handleProfileSelect(id, scope)}
          onCancel={() => setShowProfilePicker(false)}
        />
      ) : (
        // The main row (REQ-12): the cards keep `cardsWidth` columns and the side
        // panel takes the rest. Without a panel `cardsWidth` is the whole content
        // width, so this row is pixel-for-pixel what the column used to be.
        <Box flexDirection="row" width={terminalSize.columns - LIVE_VIEW_OUTER_INSET}>
          <Box flexDirection="column" width={cardsWidth}>
            {chatHeight > 0 && (
              <ScrollableChatCard
                rows={visibleChatLines}
                totalRows={chatRows.length}
                scrollOffset={chatScroll}
                maxScroll={maxChatScroll}
                isFocused={focus === "chat"}
                busy={busy}
                spinner={spinner}
                accentToken={busy ? STAGE_LABEL[stage].token : "accent"}
                mood={mood}
                blink={blink}
                height={chatHeight}
                width={cardsWidth}
                matchText={searchMatchText}
                // One home per tip: the panel already carries it on a wide
                // terminal, so the hero's tip box only fills that role when there
                // is no panel beside the conversation.
                tip={panelPlan.visible ? "" : tip}
              />
            )}

            {showStreamPanel && streamHeight > 0 && (
              <ScrollableStreamCard
                rows={visibleStreamRows}
                totalRows={streamRows.length}
                scrollOffset={streamScroll}
                maxScroll={maxStreamScroll}
                chars={streamChars}
                isFocused={focus === "stream"}
                spinner={spinner}
                busy={busy}
                height={streamHeight}
                width={cardsWidth}
              />
            )}
          </Box>

          <InfoPanel plan={panelPlan} data={panelData} />
        </Box>
      )}

      {!logsCollapsed && visibleLogs.length > 0 && <LogsCard logs={visibleLogs} />}

      {decision ? <DecisionModal req={decision} maxRows={decisionMaxRows} /> : null}

      {!showModelPicker &&
        !showMcpInspector &&
        !showHelp &&
        !showSkills &&
        !showAgentPicker &&
        !showProfilePicker &&
        !showProviderWizard && (
        <>
          <ChatInputRow
            value={search ? search.query : draftInput}
            enabled={search ? true : inputEnabled}
            isFocused={search ? true : focus === "composer"}
            placeholder={
              search
                ? "search the conversation…"
                : "Message...  type / for commands · /draft when ready · /mcp to inspect"
            }
            historyHint={search ? "" : historyHint}
            prompt={search ? SEARCH_PROMPT : COMPOSER_PROMPT}
            borderColor={search ? THEME.warn : undefined}
            width={search ? searchTextWidth : composerTextWidth}
            rows={search ? searchLayout.rows : composerLayout.rows}
            cursorRow={search ? searchLayout.cursorRow : composerLayout.cursorRow}
            cursorCol={search ? searchLayout.cursorCol : composerLayout.cursorCol}
            visibleRows={composerRows}
          />
          {suggestionsOpen && (
            <CommandSuggestions
              matches={suggestionMatches}
              selectedIndex={suggestionIndex}
              maxRows={suggestionRowCap}
            />
          )}
          {/* Single-line footer (AC-28.4 / H-13): `footerHints` already clamped
              both cells to the frame width through `headerValue`, so the hint
              never wraps into a row the layout budget did not reserve. */}
          <Box justifyContent="space-between" height={FOOTER_HEIGHT} overflow="hidden" flexDirection="row">
            <Text color={search ? THEME.warn : THEME.muted} wrap="truncate">
              {footer.left}
            </Text>
            {footer.right ? (
              <Text color={THEME.muted} wrap="truncate">
                {footer.right}
              </Text>
            ) : null}
          </Box>
        </>
      )}
    </Box>
  );
}

function LiveHeader({
  plan,
  stage,
  cfg,
  spinner,
  mood,
  blink,
  thinker,
  executor,
  judge,
  effort,
}: {
  plan: RavenHeaderPlan;
  stage: LiveStage;
  cfg: RunConfig;
  spinner: string;
  /** The raven's resolved mood (busy > degraded > idle). */
  mood: RavenMood;
  /** The thinking animation's closed-eye frame. */
  blink: boolean;
  thinker: string;
  executor: string;
  /** The judge role (ADR-80); equal to the executor while it follows it. */
  judge: string;
  /** The chosen thinking effort per role, when the user picked one. */
  effort: Partial<Record<"thinker" | "executor" | "judge", string>>;
}) {
  const s = STAGE_LABEL[stage];
  // Identity and ephemeral state only (ADR-73): row 1 is the live stage badge
  // and the project the session runs on; row 2 is the roles the cycle runs on.
  // The environment (agent, MCP, git, sandbox, Muninn, context size) has one home
  // in the side panel, so the header stops repeating it. Every dynamic value is
  // sanitized and clamped to the columns actually left over, and detail that no
  // longer fits is dropped rather than wrapped, so each row costs exactly the
  // one line the budget reserved (AC-29.3).
  const rowWidth = plan.contentWidth;
  const gap = 2;
  const sep = " · ";
  const stageBadge = `[${spinner} ${s.label}]`;

  // Row 1: the stage badge on the left, the project path on the right. With the
  // MCP badge and the runtime name gone from this row, the path gets every
  // column the badge does not need; `gap` keeps the two cells from touching and
  // `sep` is the ` · ` prefix the project cell draws.
  const projectBudget = Math.max(0, rowWidth - stageBadge.length - gap - sep.length);
  const projectValue = headerValue(cfg.projectPath, projectBudget);

  // Row 2 (REQ-12 / ADR-80): the three roles and the effort they were given, in
  // one fixed-column budget. `headerRoleCells` owns the arithmetic (and the
  // "the judge follows the executor" collapse); this component only paints it.
  const roleCells = headerRoleCells(
    [
      { role: "thinker", model: thinker, ...(effort.thinker ? { effort: effort.thinker } : {}) },
      { role: "executor", model: executor, ...(effort.executor ? { effort: effort.executor } : {}) },
      {
        role: "judge",
        model: judge,
        ...(effort.judge ? { effort: effort.judge } : {}),
        // ADR-80: the judge *is* the executor unless the user picked another
        // model. Painting that shared id twice would claim the opposite.
        ...(judge !== "" && judge === executor ? { inherits: true } : {}),
      },
    ],
    rowWidth,
    gap,
  );

  return (
    <RavenHeader
      plan={plan}
      mood={mood}
      blink={blink}
      suffix="LIVE"
      rows={[
        [
          <Text key="stage" bold color={THEME[s.token]} wrap="truncate">
            {stageBadge}
          </Text>,
          <>
            {projectValue ? (
              <Text key="project" color={THEME.muted} wrap="truncate">
                {`${sep}${projectValue}`}
              </Text>
            ) : null}
          </>,
        ],
        roleCells.map((cell) => (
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
      ]}
    />
  );
}

function ScrollableChatCard({
  rows,
  totalRows,
  scrollOffset,
  maxScroll,
  isFocused,
  busy,
  spinner,
  accentToken,
  mood,
  blink,
  height,
  width,
  matchText,
  tip,
}: {
  rows: ChatRow[];
  totalRows: number;
  scrollOffset: number;
  maxScroll: number;
  isFocused: boolean;
  busy: boolean;
  spinner: string;
  /** The active stage's token while a turn is in flight; `accent` when idle. */
  accentToken: ThemeToken;
  /** The raven mood the empty-state hero draws. */
  mood: RavenMood;
  /** The thinking animation's closed-eye frame, shared with the header. */
  blink: boolean;
  height: number;
  /** Columns the card occupies (the panel takes the rest of the row). */
  width: number;
  /** `n/m` while transcript search is open and has hits (`""` otherwise). */
  matchText?: string;
  /** The stage's reminder, shown in the hero's tip box while the card is empty. */
  tip: string;
}) {
  // Body rows actually available inside the fixed-height card: the effective
  // height (Yoga applies `minHeight` over `height`) minus the border and the
  // title row. The hero is sliced to it, so it can never push the frame past the
  // terminal height on a short terminal (AC-31.3).
  const bodyRows = Math.max(
    0,
    Math.max(height, CARD_MIN_ROWS) - cardChrome("primary").rows,
  );
  /** Columns the body really has — the hero's own width budget (REQ-12). */
  const bodyColumns = Math.max(0, width - cardChrome("primary").columns);
  return (
    <Card
      tone="primary"
      title={`Conversation ${isFocused ? "● [Focused]" : "○ [Tab to focus]"}`}
      titleRight={
        <>
          {matchText && (
            <Text color={THEME.warn} wrap="truncate">
              {`match ${matchText} `}
            </Text>
          )}
          {maxScroll > 0 && (
            <Text color={THEME.muted} wrap="truncate">
              {scrollOffset > 0 ? `▲ +${scrollOffset} up ` : "▼ bottom "}
              ({totalRows} lines){" "}
            </Text>
          )}
          {busy && <Text color={THEME.warn} wrap="truncate">{spinner} thinking...</Text>}
        </>
      }
      focused={isFocused}
      accentToken={accentToken}
      height={height}
      width={width}
      minHeight={CARD_MIN_ROWS}
    >
      {rows.length === 0 ? (
        <LiveHero rows={bodyRows} columns={bodyColumns} tip={tip} mood={mood} blink={blink} />
      ) : (
        rows.map((row) => {
          if (row.segments.length === 0) {
            return <Text key={row.id}> </Text>;
          }
          return (
            <Box key={row.id} paddingLeft={row.paddingLeft} flexShrink={0}>
              {/* `truncate`, never `wrap`: each row already fits, and a wrap here
                  is the bug this model exists to prevent (REV-6201). */}
              <Text wrap="truncate">{renderSegments(row.segments, row.id)}</Text>
            </Box>
          );
        })
      )}
    </Card>
  );
}

function ScrollableStreamCard({
  rows,
  totalRows,
  scrollOffset,
  maxScroll,
  chars,
  isFocused,
  spinner,
  busy,
  height,
  width,
}: {
  /** Pre-wrapped terminal rows (`markdownBlockRows`), one per painted row. */
  rows: MdSegment[][];
  totalRows: number;
  scrollOffset: number;
  maxScroll: number;
  chars: number;
  isFocused: boolean;
  spinner: string;
  busy: boolean;
  height: number;
  /** Columns the card occupies (the panel takes the rest of the row). */
  width: number;
}) {
  return (
    <Card
      tone="secondary"
      title={`THINKING & LIVE AGENT STREAM ${isFocused ? "● [Focused]" : "○ [Tab to focus]"}`}
      titleRight={
        <>
          {maxScroll > 0 && (
            <Text color={THEME.muted} wrap="truncate">
              {scrollOffset > 0 ? `▲ +${scrollOffset} up ` : "▼ bottom "}
              ({totalRows} lines){" "}
            </Text>
          )}
          {chars > 0 && (
            <Text color={THEME.muted} wrap="truncate">
              {(chars / 1024).toFixed(1)} KB{" "}
            </Text>
          )}
          {busy && <Text color={THEME.warn} wrap="truncate">{spinner} streaming </Text>}
        </>
      }
      focused={isFocused}
      height={height}
      width={width}
      minHeight={CARD_MIN_ROWS}
    >
      {rows.length === 0 ? (
        <Box justifyContent="center" marginY={0}>
          <Text color={THEME.muted}>Real-time thinking and agent output will stream here while the model runs.</Text>
        </Box>
      ) : (
        <Box flexDirection="column" overflow="hidden">
          {rows.map((segments, index) => (
            <Text key={`s-${index}`} wrap="truncate">
              {segments.length === 0 ? " " : renderSegments(segments, `s-${index}`)}
            </Text>
          ))}
        </Box>
      )}
    </Card>
  );
}

/**
 * The composer (REQ-34 / AC-34.2, REQ-6): deliberately the most prominent row in
 * the view — its own accent border, a clear prompt glyph, a visible caret and,
 * while it is empty, a hint that the previous inputs can be recalled.
 *
 * Phase 6 turns it into a real editor: the draft soft-wraps onto as many content
 * rows as the frame can afford it (`height` grows with them, pushing the rest of
 * the frame up), the caret block is painted on its own row, and past the cap the
 * box scrolls so the caret's row is always the one on screen.
 */
function ChatInputRow({
  value,
  enabled,
  isFocused,
  placeholder,
  historyHint = "",
  prompt = COMPOSER_PROMPT,
  borderColor,
  width,
  rows,
  cursorRow,
  cursorCol,
  visibleRows,
}: {
  value: string;
  enabled: boolean;
  /** The composer owns the keyboard: focus is shown by the border and the caret. */
  isFocused: boolean;
  placeholder: string;
  /** Recall hint shown beside the first row (`""` hides it). */
  historyHint?: string;
  /** Prompt glyph before the first row; search swaps `❯ ` for `find ❯ `. */
  prompt?: string;
  /** Forces the border colour (the search mode paints `THEME.warn`). */
  borderColor?: string;
  /** Columns one draft row may occupy, caret included. */
  width: number;
  /** Every wrapped row of the draft. */
  rows: string[];
  /** Absolute row the caret sits on. */
  cursorRow: number;
  /** Column the caret sits at within its row. */
  cursorCol: number;
  /** Content rows the box shows (the composer's budget); the rest scroll. */
  visibleRows: number;
}) {
  const accent: string | undefined =
    borderColor ??
    (!enabled ? THEME.border : isFocused ? THEME.borderFocus : THEME.executor);
  const continuation = " ".repeat(prompt.length);
  const contentRows = Math.max(1, visibleRows);
  const scroll = composerScroll(cursorRow, rows.length, contentRows);
  const window = rows.slice(scroll, scroll + contentRows);
  return (
    // height/overflow/border keep the promise `inputHeight` makes: the box is
    // `visibleRows` content rows plus its two border rows, whatever the text or
    // the recall hint length — nothing here may widen or lengthen past that.
    <Box
      marginTop={INPUT_MARGIN_ROWS}
      borderStyle="round"
      borderColor={accent}
      paddingX={1}
      flexDirection="row"
      justifyContent="space-between"
      height={contentRows + INPUT_BORDER_ROWS}
      overflow="hidden"
    >
      <Box flexDirection="column" flexShrink={1} flexGrow={1} overflow="hidden">
        {value.length > 0 ? (
          window.map((line, index) => {
            const row = scroll + index;
            return (
              <Box key={row} flexDirection="row" height={1}>
                <Text bold color={accent}>{index === 0 ? prompt : continuation}</Text>
                <CursorLine
                  line={line}
                  width={width}
                  cursor={isFocused && row === cursorRow ? cursorCol : null}
                  color={accent}
                />
              </Box>
            );
          })
        ) : (
          <Box flexDirection="row" height={1}>
            {/* The prompt is trimmed before the separator is added: when the
                recall hint squeezes the row, Ink truncates the placeholder and
                the trailing space of the prompt Text disappears, painting
                `❯Message...`. One explicit space in the truncated node keeps
                the separator whatever the available width. */}
            <Box flexShrink={0}>
              <Text bold color={accent}>{enabled ? prompt.trimEnd() : "·"}</Text>
            </Box>
            <Box flexShrink={1} overflow="hidden">
              <Text color={THEME.muted} wrap="truncate">
                {" "}{placeholder}
              </Text>
            </Box>
          </Box>
        )}
      </Box>
      {historyHint.length > 0 && (
        <Box flexShrink={0}>
          <Text color={THEME.muted}>{" "}{historyHint}</Text>
        </Box>
      )}
    </Box>
  );
}

/**
 * One composer row with the caret painted in it (REQ-6). The caret is a reverse
 * block that costs exactly one column, so a row can never render wider than
 * `width` and the frame stays inside the terminal. When the row has no free
 * column left the block is painted *over* the character it sits on — the
 * character stays readable and is never dropped to make room for a glyph
 * (REV-6002).
 */
function CursorLine({
  line,
  width,
  cursor,
  color,
}: {
  line: string;
  width: number;
  /** Caret column on this row, or `null` when the caret is elsewhere. */
  cursor: number | null;
  color: string | undefined;
}) {
  if (cursor === null || width <= 0) {
    return (
      <Text color={THEME.text} wrap="truncate">
        {line.slice(0, Math.max(0, width))}
      </Text>
    );
  }
  // `before` + caret cell + `tail` is at most `width` wide and spells the whole
  // row out, so the caret can neither widen the row past the composer's column
  // budget nor hide what it sits next to (see `cursorLineParts`).
  const { before, caret, tail } = cursorLineParts(line, cursor, width);
  return (
    <Text color={THEME.text} wrap="truncate">
      {before}
      <Text inverse color={color}>{caret}</Text>
      {tail}
    </Text>
  );
}
