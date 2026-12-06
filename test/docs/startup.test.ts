import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * The SDK is loaded on demand, and this is the guard.
 *
 * `src/engine/agent/drivers/native.ts` is imported statically by `registry.ts`, so
 * a static `import ... from "@strands-agents/sdk"` anywhere in that graph makes
 * every `huginn --help` — and every test file that touches the registry — pay for a
 * runtime it is not using. That is not a micro-optimisation: it cost ~110 ms per
 * invocation locally and pushed a 117 ms test past bun's 5 s timeout on a cold CI
 * runner, which is how a green branch went red after merge.
 */

const SRC = resolve(import.meta.dirname, "../../src");
const SDK = "@strands-agents/sdk";

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile() && full.endsWith(".ts") && !full.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

describe("the native runtime is loaded on demand", () => {
  it("has no static import of the agent SDK anywhere in src/", () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const text = readFileSync(file, "utf8");
      for (const line of text.split("\n")) {
        // `import type` is erased at compile time and therefore free.
        if (/^\s*import\s+type\b/.test(line)) continue;
        if (new RegExp(`^\\s*import\\b.*from\\s+["']${SDK}["']`).test(line)) {
          offenders.push(`${file.slice(SRC.length + 1)}: ${line.trim()}`);
        }
      }
    }
    expect(offenders, `a static SDK import re-enters the startup graph:\n${offenders.join("\n")}`).toEqual([]);
  });

  it("only ever reaches it through a dynamic import inside a function", () => {
    // A top-level `await import(...)` would be just as eager as a static import,
    // and an indented one only runs when the code path that needs it is taken:
    // building a Bedrock model, probing availability, or opening a session.
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (new RegExp(`^\\s*import\\(.*${SDK.replace(/[/@.]/g, "\\$&")}`).test(line) && !/^\s+/.test(line)) {
          offenders.push(`${file.slice(SRC.length + 1)}: ${line.trim()}`);
        }
      }
    }
    expect(offenders).toEqual([]);
    // And it is reached at all, so the runtime is not unreachable.
    const driver = readFileSync(join(SRC, "engine", "agent", "drivers", "native.ts"), "utf8");
    expect(driver).toContain('await import("@strands-agents/sdk")');
  });

  it("documents the reason, so the next reader does not reintroduce it", () => {
    const driver = readFileSync(join(SRC, "engine", "agent", "drivers", "native.ts"), "utf8");
    expect(driver).toContain("The ONE place the SDK is loaded");
  });
});
