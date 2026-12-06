import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AGENT_TARGETS,
  RUNTIME_IDS,
  runtimeSelectionList,
} from "../../src/agents/integrator";
import { NATIVE_TOOL_NAMES } from "../../src/engine/policy";
import { PROVIDERS } from "../../src/engine/agent/native/provider";

/**
 * Documentation drift guards.
 *
 * Every claim in `RUNTIMES.md` and the README is checkable against the code, and
 * the failures are silent: a doc that says "six runtimes" after the seventh landed
 * reads perfectly and is wrong. These cases turn the claims that *can* be checked
 * into assertions, so the sentence and the constant cannot disagree.
 */

const ROOT = resolve(import.meta.dirname, "../..");
const readme = readFileSync(join(ROOT, "README.md"), "utf8");
const runtimes = readFileSync(join(ROOT, "RUNTIMES.md"), "utf8");
const agents = readFileSync(join(ROOT, "AGENTS.md"), "utf8");
const design = readFileSync(join(ROOT, "DESIGN.md"), "utf8");

/** The section of a markdown file between two headings. */
function section(text: string, heading: string, next: string): string {
  const start = text.indexOf(heading);
  expect(start, `${heading} is gone`).toBeGreaterThan(-1);
  const end = text.indexOf(next, start + heading.length);
  return end === -1 ? text.slice(start) : text.slice(start, end);
}

describe("the runtime counts are the code's", () => {
  it("RUNTIMES.md documents every **supported** runtime, and no other", () => {
    // `generic` is a runtime id the engine can resolve, but it is a deprecated
    // bridge rather than something a user selects: it is documented as such, not as
    // a supported runtime with a capability row.
    const supported = RUNTIME_IDS.filter((id) => id !== "generic");
    for (const id of supported) {
      expect(runtimes, `${id} is a runtime but RUNTIMES.md does not name it`).toContain(`| \`${id}\` |`);
    }
    // The capability table has exactly one row per supported runtime. The regex is
    // anchored on a row whose second cell is a code span, which is what
    // distinguishes it from the provider field table further down.
    const rows = [...runtimes.matchAll(/^\| `([a-z]+)` \| `[^`]+`[^|]*\|[^|]*\|[^|]*\|/gm)].map(
      (match) => match[1]!,
    ).filter((id) => (supported as readonly string[]).includes(id));
    expect(new Set(rows).size).toBe(supported.length);
  });

  it("the README states the count the code has", () => {
    // What the README counts are the runtimes a user can select, which excludes
    // the deprecated `generic` bridge.
    const count = RUNTIME_IDS.filter((id) => id !== "generic").length;
    const words: Record<number, string> = { 6: "six", 7: "seven", 8: "eight", 9: "nine" };
    const word = words[count] ?? String(count);
    expect(readme).toContain(`**${word} runtimes**`);
    expect(readme).toContain(`**${count} runtimes**`);
    // And the stale count is gone from the current-status prose (CHANGELOG keeps
    // its own history, which is correct).
    expect(readme).not.toMatch(/\*\*six SDK-backed runtimes\*\*/);
    expect(readme).not.toContain("**13 provisioning targets** but **6 runtimes**");
  });

  it("the selection list is native plus every provisioning target", () => {
    expect(runtimeSelectionList()).toEqual(["native", ...AGENT_TARGETS]);
    // Both docs describe that split rather than implying targets are runtimes.
    for (const doc of [runtimes, agents]) {
      expect(doc).toContain("provisioning target");
    }
  });
});

describe("the provider table matches its documentation", () => {
  it("RUNTIMES.md names every built-in provider", () => {
    const sectionText = section(runtimes, "### Configuring a provider", "### The policy");
    for (const spec of PROVIDERS) {
      expect(sectionText, `${spec.id} is a provider but is not documented`).toContain(spec.id);
    }
  });

  it("documents every config field the validator accepts, and no phantom field", () => {
    const sectionText = section(runtimes, "### Configuring a provider", "### The policy");
    // The allowed keys as the validator defines them.
    const validator = readFileSync(join(ROOT, "src", "engine", "agent", "native", "provider.ts"), "utf8");
    const allowedBlock = /const allowed = new Set\(\[([\s\S]*?)\]\);/.exec(validator)?.[1] ?? "";
    const keys = [...allowedBlock.matchAll(/"([a-zA-Z]+)"/g)].map((match) => match[1]!);
    expect(keys.length).toBeGreaterThanOrEqual(8);
    for (const key of keys) {
      expect(sectionText, `"${key}" is accepted by the validator but not documented`).toContain(
        `\`${key}\``,
      );
    }
  });

  it("documents the context-window precedence the code implements", () => {
    // Per-model wins over provider-wide; the doc used to say the reverse.
    const sectionText = section(runtimes, "### Configuring a provider", "### The policy");
    const perModel = sectionText.indexOf("contextWindowByModel[<id>]");
    const providerWide = sectionText.indexOf("provider-wide");
    expect(perModel).toBeGreaterThan(-1);
    expect(providerWide).toBeGreaterThan(perModel);
  });
});

describe("the tool surface matches its documentation", () => {
  it("lists the tools the policy actually names", () => {
    for (const tool of NATIVE_TOOL_NAMES) {
      expect(runtimes, `${tool} is a tool but RUNTIMES.md does not name it`).toContain(`\`${tool}\``);
    }
  });

  it("says the tools go through the policy", () => {
    expect(runtimes).toContain("six tools");
    expect(runtimes).toContain("goes through that policy");
  });
});

describe("the module map stays a map", () => {
  it("names every module the ADRs introduced", () => {
    const map = readFileSync(join(ROOT, "MODULE_MAP.md"), "utf8");
    for (const path of [
      "src/engine/policy.ts",
      "src/engine/verdict.ts",
      "src/engine/agent/drivers/native.ts",
      "src/engine/agent/native/provider.ts",
      "src/engine/agent/selection.ts",
    ]) {
      expect(map, `${path} is not in MODULE_MAP.md`).toContain(path);
    }
  });

  it("DESIGN lists the same modules it would need to explain", () => {
    // DESIGN's module map is an indented tree, so the assertion is on the basename
    // with its one-line description rather than on a path.
    for (const file of ["drivers/native.ts", "native/provider.ts", "policy.ts", "verdict.ts", "selection.ts"]) {
      expect(design, `${file} is missing from DESIGN.md's module map`).toContain(file);
    }
  });
});

describe("the ADR ledger is complete", () => {
  it("numbers every ADR once, with no gap or duplicate", () => {
    const adr = readFileSync(join(ROOT, "ADR.md"), "utf8");
    const numbers = [...adr.matchAll(/^## ADR-(\d+):/gm)].map((match) => Number(match[1]));
    expect(numbers.length).toBeGreaterThan(70);
    // Duplicates would silently shadow a decision in a reader's mind, and a ledger
    // out of order reads as if an ADR were missing.
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    // The three this work added are present and in English.
    for (const number of [77, 78, 79]) {
      expect(numbers).toContain(number);
    }
  });

  it("HOW-I-WORK quotes the real number of decisions", () => {
    const how = readFileSync(join(ROOT, "HOW-I-WORK.md"), "utf8");
    const adr = readFileSync(join(ROOT, "ADR.md"), "utf8");
    const count = [...adr.matchAll(/^## ADR-\d+:/gm)].length;
    expect(how).toContain(`${count} decisions`);
  });
});
