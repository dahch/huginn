import { QUESTION_BLOCK_END, QUESTION_BLOCK_START } from "./questionBlock.js";

/**
 * Keeps the question protocol out of the live stream (ADR-80).
 *
 * `parseQuestionBlock` strips a marked block from the *final* reply, which is why
 * the modal works on a runtime whose answer arrives in one piece. A streaming
 * runtime also forwards every delta as it is produced, and that path had no
 * notion of the protocol at all: the raw `<<<HUGINN_QUESTION>>>` and its JSON
 * scrolled through the "live agent stream" panel while the modal opened below
 * it. The parser was never wrong — it was simply never consulted for the text
 * the user watches.
 *
 * This is the missing half, as a small state machine over deltas:
 *
 * - text is forwarded as soon as it is known not to be part of a marker;
 * - a tail that could still become a marker is *held back* until the next delta
 *   settles it (so a marker split across two deltas is still caught);
 * - a complete block is dropped, not shown;
 * - an opener that never closes releases its hold after a bound, because a stray
 *   token must not silence the rest of a turn.
 *
 * Pure and bounded on purpose: it is called once per delta, on the hot path, and
 * every rule above is testable without a runtime.
 */

/** How much text a possible, unclosed marker may hold back before it is released. */
export const MAX_HELD_CHARS = 4096;

/** The markers, lower-cased and compacted, for the hold-back test. */
const START = QUESTION_BLOCK_START.toLowerCase();
const END = QUESTION_BLOCK_END.toLowerCase();
const COMPACT = (text: string): string => text.replace(/[\s_-]/g, "");
const START_COMPACT = COMPACT(START);
const END_COMPACT = COMPACT(END);

/**
 * The same tolerance the final-reply parser applies, so a stream and the reply it
 * precedes agree on what a marker is: a model that renders the separator as a
 * space must not be redacted from one path and globbed on from the other.
 */
const START_RE = /<<<\s*HUGINN[\s_-]*QUESTION\s*>>>/i;
const END_RE = /<<<\s*END[\s_-]*HUGINN[\s_-]*QUESTION\s*>>>/i;

/**
 * True when `tail` could still grow into one of the markers.
 *
 * The test is on the *whole* tail, compared with the markers after collapsing
 * the whitespace and underscores a model is allowed to vary. Comparing only the
 * last angle run was the bug that let `<<<HUG` through: the tail's own first
 * three characters are the marker's, and slicing from the last `<` threw two of
 * them away.
 */
function couldStartMarker(tail: string): boolean {
  const compact = COMPACT(tail.toLowerCase());
  if (compact === "") return false;
  return START_COMPACT.startsWith(compact) || END_COMPACT.startsWith(compact);
}

export class QuestionBlockRedactor {
  /** Text held back because it may be the beginning of a marker. */
  private held = "";
  /** True once an opener has been seen and its block is not closed yet. */
  private inBlock = false;

  /** Feed one delta; returns the text that may be shown now. */
  push(chunk: string): string {
    if (chunk === "") return "";
    let buffer = this.held + chunk;
    this.held = "";
    let out = "";

    while (buffer !== "") {
      if (this.inBlock) {
        const closeMatch = END_RE.exec(buffer);
        const close = closeMatch?.index ?? -1;
        if (close === -1) {
          if (buffer.length > MAX_HELD_CHARS) {
            // The opener was prose, not a block: release the hold so the turn is
            // not silenced by a token the model merely mentioned.
            this.inBlock = false;
            out += buffer;
            buffer = "";
          } else {
            this.held = buffer;
            buffer = "";
          }
          break;
        }
        // Drop the whole block, markers included, and resume after it.
        buffer = buffer.slice(close + (closeMatch?.[0].length ?? END.length));
        this.inBlock = false;
        continue;
      }

      const openMatch = START_RE.exec(buffer);
      const open = openMatch?.index ?? -1;
      if (open === -1) {
        const safe = this.safeCut(buffer);
        out += buffer.slice(0, safe);
        this.held = buffer.slice(safe);
        buffer = "";
        break;
      }
      out += buffer.slice(0, open);
      buffer = buffer.slice(open + (openMatch?.[0].length ?? START.length));
      this.inBlock = true;
    }

    return out;
  }

  /** Release whatever is still held (end of turn). */
  flush(): string {
    const rest = this.held;
    this.held = "";
    this.inBlock = false;
    return rest;
  }

  /**
   * How much of `buffer` is safe to show: everything up to the last point where a
   * marker could still begin.
   */
  private safeCut(buffer: string): number {
    let cut = buffer.length;
    const limit = Math.max(START.length, END.length) + 4;
    for (let take = 1; take <= Math.min(buffer.length, limit); take += 1) {
      if (couldStartMarker(buffer.slice(buffer.length - take))) {
        cut = buffer.length - take;
        break;
      }
    }
    return cut;
  }
}
