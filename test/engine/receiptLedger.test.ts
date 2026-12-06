import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  buildIterationReceipt,
  buildReceiptTools,
  writeIterationReceipt,
} from "../../src/engine/receipts";
import { readReceipt, formatReceipt } from "../../src/commands/report";

/**
 * The receipt is the product's contract with its reader ("the gate is huginn's,
 * not the model's — every increment leaves a receipt you can check"). v3 adds the
 * one thing a hosted agent could never give it: what the agent *did*.
 *
 * These cases pin both directions: a guest runtime's receipt must stay exactly as
 * it was (no empty `tools` block pretending to be evidence), and a native one must
 * record the calls, the policy rules and the denials.
 */

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "huginn-receipt-"));
  mkdirSync(join(dir, ".huginn"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t.t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  execFileSync("sh", ["-c", "echo hi > file.txt && git add -A && git commit -qm init"], { cwd: dir });
  return dir;
}

const verdicts = [
  { phase: "SPEC_AUDIT" as const, verdict: "pass" as const },
  { phase: "EXECUTE" as const, verdict: "pass" as const },
  { phase: "VALIDATE_STEP" as const, verdict: "pass" as const },
];

describe("receipt v3: the agent's ledger", () => {
  it("stays v2 when the runtime could not report a ledger", () => {
    const dir = repo();
    const receipt = buildIterationReceipt({
      profile: "huginn",
      iteration: 1,
      title: "one",
      projectPath: dir,
      verdicts,
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
    });
    expect(receipt?.version).toBe(2);
    expect(receipt?.tools).toBeUndefined();
    // Absent is the point: "no ledger" must not look like "no calls".
    expect(Object.keys(receipt ?? {})).not.toContain("tools");
  });

  it("records the calls, the rules and the denials when a runtime reported them", () => {
    const dir = repo();
    const tools = buildReceiptTools(
      [
        {
          call: { name: "read_file", detail: "src/a.ts", outcome: "ok", durationMs: 3 },
          phase: "EXECUTE",
        },
        {
          call: {
            name: "write_file",
            detail: "/tmp/escape.ts",
            outcome: "denied",
            rule: "path-outside-workspace",
            durationMs: 1,
          },
          phase: "EXECUTE",
        },
      ],
      "/tmp/worktree",
      ["workspace-containment", "read-only-phase"],
    );
    const receipt = buildIterationReceipt({
      profile: "huginn",
      iteration: 1,
      title: "one",
      projectPath: dir,
      verdicts,
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
      tools,
    });
    expect(receipt?.version).toBe(3);
    expect(receipt?.tools?.counts).toEqual({ ok: 1, error: 0, denied: 1 });
    expect(receipt?.tools?.rules).toEqual(["workspace-containment", "read-only-phase"]);
    // The denial is evidence: it names the tool and the rule that refused it.
    expect(receipt?.tools?.calls[1]).toMatchObject({
      tool: "write_file",
      outcome: "denied",
      rule: "path-outside-workspace",
      phase: "EXECUTE",
    });
  });

  it("strips the workspace prefix so a receipt does not carry the machine's temp path", () => {
    const tools = buildReceiptTools(
      [{ call: { name: "read_file", detail: "/tmp/worktree/src/a.ts", outcome: "ok" }, phase: "EXECUTE" }],
      "/tmp/worktree",
    );
    expect(tools.calls[0]!.detail).toBe("src/a.ts");
  });

  it("writes a v3 receipt the report command can read back", () => {
    const dir = repo();
    const tools = buildReceiptTools(
      [
        { call: { name: "run_command", detail: "bun test", outcome: "ok", durationMs: 900 }, phase: "TEST_MODULE" },
        {
          call: { name: "run_command", detail: "git push", outcome: "denied", rule: "command-denied" },
          phase: "EXECUTE",
        },
      ],
      dir,
      ["workspace-containment", "command-denylist"],
    );
    const receipt = buildIterationReceipt({
      profile: "huginn",
      iteration: 4,
      title: "four",
      projectPath: dir,
      verdicts,
      // The receipt's own "no measurement" state, which is not the same as zero.
      usage: undefined as never,
      tools,
    })!;
    const path = writeIterationReceipt(dir, receipt)!;
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(3);

    const view = readReceipt(path, 4)!;
    expect(view.tools?.counts.denied).toBe(1);
    expect(view.tools?.calls.map((call) => call.tool)).toEqual(["run_command", "run_command"]);
    const lines = formatReceipt(view).join("\n");
    expect(lines).toContain("hecho");
    expect(lines).toContain("1 denegada");
    // Denials sort first: the call a reader most needs to see.
    expect(lines.indexOf("denied")).toBeLessThan(lines.indexOf("bun test"));
  });

  it("reads no tools block from an older receipt without inventing one", () => {
    const dir = repo();
    const legacy = {
      profile: "huginn",
      evidence: "commit",
      iteration: 1,
      title: "one",
      verdicts,
      usage: "unavailable",
      createdAt: new Date().toISOString(),
    };
    const path = join(dir, ".huginn", "receipts", "iter-1.json");
    mkdirSync(join(dir, ".huginn", "receipts"), { recursive: true });
    require("node:fs").writeFileSync(path, JSON.stringify(legacy));
    const view = readReceipt(path, 1)!;
    expect(view.tools).toBeNull();
  });

  it("survives a hand-edited ledger without throwing in the command that reads it", () => {
    const dir = repo();
    const path = join(dir, ".huginn", "receipts", "iter-2.json");
    mkdirSync(join(dir, ".huginn", "receipts"), { recursive: true });
    require("node:fs").writeFileSync(
      path,
      JSON.stringify({
        version: 3,
        profile: "huginn",
        evidence: "commit",
        iteration: 2,
        title: "two",
        verdicts,
        usage: "unavailable",
        tools: { calls: [null, 42, { tool: "read_file", outcome: "weird" }] },
        createdAt: new Date().toISOString(),
      }),
    );
    const view = readReceipt(path, 2)!;
    expect(view.tools?.calls).toHaveLength(1);
    // An unknown outcome degrades to `ok` rather than crashing the report.
    expect(view.tools?.calls[0]!.outcome).toBe("ok");
  });
});
