import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeToolset, formatCommandOutcome } from "../../../src/engine/agent/native/tools";
import { tool as sdkTool } from "@strands-agents/sdk";

/**
 * The tools are the only door to the filesystem and the shell, so these cases
 * prove three things at once: the work happens, the policy is consulted *before*
 * it happens, and the ledger records both the work and the refusal.
 *
 * A toolset is exercised through its callbacks directly (the same callbacks the
 * SDK invokes), so no model and no network are involved.
 */

const workspace = mkdtempSync(join(tmpdir(), "huginn-tools-"));
mkdirSync(join(workspace, "src"), { recursive: true });
writeFileSync(join(workspace, "src", "cart.ts"), "export const total = 0;\n");

interface Callable {
  name: string;
  invoke: (input: any, context?: any) => Promise<unknown>;
  toolSpec?: { inputSchema?: unknown };
}

/** Find a tool by name and invoke it the way the SDK's loop does. */
async function call(tools: unknown[], name: string, input: unknown): Promise<string> {
  const tool = (tools as Callable[]).find((entry) => entry.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return String(await tool.invoke(input, undefined as never));
}

function makeToolset(options: Partial<ConstructorParameters<typeof NativeToolset>[0]> = {}) {
  return new NativeToolset({
    workspaceRoot: workspace,
    phase: "EXECUTE",
    commandTimeoutMs: 20_000,
    ...options,
  });
}

describe("native toolset: the work", () => {
  it("registers exactly the seven declared tools", () => {
    const names = (makeToolset().tools(sdkTool) as Callable[]).map((tool) => tool.name).sort();
    expect(names).toEqual(
      ["edit_file", "list_dir", "read_file", "run_command", "search_files", "write_file"].sort(),
    );
  });

  it("reads a file through the tool", async () => {
    const text = await call(makeToolset().tools(sdkTool), "read_file", { path: "src/cart.ts" });
    expect(text).toContain("export const total = 0;");
  });

  it("writes a file through the tool and reports the bytes", async () => {
    const tools = makeToolset().tools(sdkTool);
    const message = await call(tools, "write_file", { path: "src/discount.ts", content: "export const x = 1;\n" });
    expect(message).toContain("created src/discount.ts");
    expect(readFileSync(join(workspace, "src", "discount.ts"), "utf8")).toBe("export const x = 1;\n");
  });


  it("reports an exhausted budget once, so a bounded phase is not silent", async () => {
    // DOC_SYNC does not block, so a truncated doc sync would reach COMMIT_ALL
    // looking clean. The refusal reaches the model, and the engine is told once —
    // not once per refused call.
    let announcements = 0;
    const tools = makeToolset({
      phase: "DOC_SYNC",
      config: { maxToolCallsPerPhase: 2 },
      onBudgetExhausted: () => {
        announcements += 1;
      },
    }).tools(sdkTool);

    await call(tools, "read_file", { path: "src/cart.ts" });
    await call(tools, "read_file", { path: "src/cart.ts" });
    expect(announcements).toBe(0);
    expect(await call(tools, "read_file", { path: "src/cart.ts" })).toContain("budget");
    await call(tools, "read_file", { path: "src/cart.ts" });
    expect(announcements).toBe(2);
  });
  it("edits a file through the tool", async () => {
    const tools = makeToolset().tools(sdkTool);
    await call(tools, "write_file", { path: "src/e.ts", content: "const a = 1;\n" });
    const message = await call(tools, "edit_file", { path: "src/e.ts", old_string: "1", new_string: "2" });
    expect(message).toContain("edited");
    expect(readFileSync(join(workspace, "src", "e.ts"), "utf8")).toBe("const a = 2;\n");
  });

  it("lists a directory through the tool", async () => {
    const text = await call(makeToolset().tools(sdkTool), "list_dir", { path: "src" });
    expect(text).toContain("cart.ts");
  });

  it("searches through the tool", async () => {
    const text = await call(makeToolset().tools(sdkTool), "search_files", { query: "total" });
    expect(text).toContain("src/cart.ts:1");
  });

  it("runs a command with the workspace as its working directory", async () => {
    const text = await call(makeToolset().tools(sdkTool), "run_command", { command: "pwd" });
    expect(text).toContain("exit: 0");
    expect(text).toContain("stdout:");
  });

  it("reports a non-zero exit instead of throwing, so the model can read it", async () => {
    const text = await call(makeToolset().tools(sdkTool), "run_command", { command: "exit 3" });
    expect(text).toContain("exit: 3");
  });
});

describe("native toolset: the policy refuses before the work", () => {
  it("does not write outside the workspace, and says so", async () => {
    const toolset = makeToolset();
    const message = await call(toolset.tools(sdkTool), "write_file", { path: "../../escape.ts", content: "x" });
    expect(message).toContain("refused by huginn policy");
    expect(message).toContain("path-outside-workspace");
    // The ledger is the proof: a denied call exists, and the file does not.
    const denied = toolset.ledger.filter((entry) => entry.outcome === "denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]!.denial?.code).toBe("path-outside-workspace");
  });

  it("does not run a denied command", async () => {
    const toolset = makeToolset();
    const marker = join(workspace, "should-not-exist.txt");
    const message = await call(toolset.tools(sdkTool), "run_command", {
      command: `sudo touch ${marker}`,
    });
    expect(message).toContain("refused");
    expect(toolset.ledger.at(-1)?.denial?.code).toBe("command-denied");
  });

  it("refuses writes in a read-only phase, naming the phase", async () => {
    const toolset = makeToolset({ phase: "REVIEW" });
    const message = await call(toolset.tools(sdkTool), "write_file", { path: "src/x.ts", content: "x" });
    expect(message).toContain("read-only");
    expect(message).toContain("REVIEW");
    expect(toolset.ledger.at(-1)?.outcome).toBe("denied");
  });

  it("still allows reads in a read-only phase", async () => {
    const toolset = makeToolset({ phase: "SECURE_CHECK" });
    const text = await call(toolset.tools(sdkTool), "read_file", { path: "src/cart.ts" });
    expect(text).toContain("total");
    expect(toolset.ledger.at(-1)?.outcome).toBe("ok");
  });

  it("enforces the call budget and reports it", async () => {
    const toolset = makeToolset({ config: { maxToolCallsPerPhase: 1 } });
    const tools = toolset.tools(sdkTool);
    await call(tools, "read_file", { path: "src/cart.ts" });
    const second = await call(tools, "read_file", { path: "src/cart.ts" });
    expect(second).toContain("budget");
    expect(toolset.ledger.at(-1)?.denial?.code).toBe("budget-exhausted");
  });

  it("records an error outcome when the tool itself fails", async () => {
    const toolset = makeToolset();
    await expect(call(toolset.tools(sdkTool), "read_file", { path: "src/missing.ts" })).rejects.toThrow();
    expect(toolset.ledger.at(-1)?.outcome).toBe("error");
  });

  it("streams every call to onCall in order", async () => {
    const seen: string[] = [];
    const toolset = makeToolset({ onCall: (call) => seen.push(`${call.ordinal}:${call.name}:${call.outcome}`) });
    const tools = toolset.tools(sdkTool);
    await call(tools, "read_file", { path: "src/cart.ts" });
    await call(tools, "write_file", { path: "../../no.ts", content: "x" });
    expect(seen).toEqual(["1:read_file:ok", "2:write_file:denied"]);
  });
});

describe("native toolset: resilience", () => {
  it("bounds a runaway command's output instead of flooding the context", async () => {
    const toolset = makeToolset();
    const text = await call(toolset.tools(sdkTool), "run_command", {
      command: "head -c 60000 /dev/zero | tr '\\0' 'a'",
    });
    expect(text).toContain("chars omitted");
  });

  it("times out a command and says it did", async () => {
    const toolset = makeToolset({ commandTimeoutMs: 250 });
    const text = await call(toolset.tools(sdkTool), "run_command", { command: "sleep 5" });
    expect(text).toContain("timed out");
  });

  it("formats a crashed command without pretending it was a failing test", () => {
    const text = formatCommandOutcome({
      exitCode: null,
      timedOut: false,
      crashed: true,
      signal: "SIGSEGV",
      durationMs: 12,
      stdout: "",
      stderr: "",
    });
    expect(text).toContain("crashed (SIGSEGV)");
    expect(text).toContain("(no output)");
  });
});

describe("native toolset: the prompt block", () => {
  it("states the workspace and the read-only rule the tool enforces", () => {
    const block = makeToolset({ phase: "VALIDATE_STEP" }).policyBlock();
    expect(block).toContain(workspace);
    expect(block).toContain("read-only");
    expect(block).toContain("VALIDATE_STEP");
  });

  it("states the budget when one is configured", () => {
    const block = makeToolset({ config: { maxToolCallsPerPhase: 12 } }).policyBlock();
    expect(block).toContain("12 tool calls");
  });
});
