import { describe, expect, it } from "bun:test";
import { MAX_HELD_CHARS, QuestionBlockRedactor } from "./streamRedact";
import { QUESTION_BLOCK_END, QUESTION_BLOCK_START } from "./questionBlock";

function run(chunks: string[]): string {
  const redactor = new QuestionBlockRedactor();
  let out = "";
  for (const chunk of chunks) out += redactor.push(chunk);
  return out + redactor.flush();
}

const BLOCK = [
  QUESTION_BLOCK_START,
  JSON.stringify([{ question: "Which database?", options: [{ label: "Postgres" }] }]),
  QUESTION_BLOCK_END,
].join("\n");

describe("live stream question redaction", () => {
  it("drops a block delivered in one delta and keeps the prose", () => {
    expect(run(["Antes. ", BLOCK, " Después."])).toBe("Antes.  Después.");
  });
  it("drops a block split at every boundary a stream can split it", () => {
    // The real failure: the marker arrives as several deltas, and a per-delta
    // stripper would have shown each fragment.
    for (const cut of [3, 7, 12, 20, 34, 55, 80]) {
      const text = "Dime: " + BLOCK + " fin";
      const chunks = [text.slice(0, cut), text.slice(cut, cut * 2), text.slice(cut * 2)];
      expect(run(chunks)).toBe("Dime:  fin");
    }
  });
  it("holds back a fragment until the next delta settles it", () => {
    const redactor = new QuestionBlockRedactor();
    // A tail that is still a possible opener must not be shown yet...
    expect(redactor.push("texto <<<HUG")).toBe("texto ");
    // ...and when it turns out not to be one, it is released.
    expect(redactor.push("ZZZ")).toBe("<<<HUGZZZ");
  });
  it("never holds back ordinary prose that merely mentions a bracket", () => {
    expect(run(["a <", " b"])).toBe("a < b");
    expect(run(["x << y"])).toBe("x << y");
  });
  it("releases a held tail when the turn ends", () => {
    const redactor = new QuestionBlockRedactor();
    const first = redactor.push("casi <<<HUGINN");
    expect(first).toBe("casi ");
    expect(redactor.flush()).toBe("<<<HUGINN");
  });
  it("releases an unclosed opener instead of silencing the rest of the turn", () => {
    const noise = "x".repeat(MAX_HELD_CHARS + 10);
    const redactor = new QuestionBlockRedactor();
    redactor.push(QUESTION_BLOCK_START);
    const released = redactor.push(noise);
    // Past the bound the opener is treated as prose, so the turn is not muted.
    expect(released.length).toBeGreaterThan(0);
  });
  it("drops every block when a reply carries two", () => {
    expect(run([BLOCK, " medio ", BLOCK])).toBe(" medio ");
  });
  it("accepts the marker variants a model actually emits", () => {
    const spaced = QUESTION_BLOCK_START + " [] " + "<<<END HUGINN QUESTION>>>";
    expect(run(["a ", spaced, " b"])).toBe("a  b");
  });
});
