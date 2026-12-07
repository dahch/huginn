import { z } from "zod";
import path from "node:path";
import { runVerificationCommand, type VerificationCommandResult } from "../../verify";
import type { PhaseName } from "../../types";
import {
  decideToolCall,
  policyPromptBlock,
  type PolicyConfig,
  type PolicyContext,
  type PolicyDecision,
  type PolicyDenial,
} from "../../policy";
import { editTextFile, listDirectory, readTextFile, searchFiles, writeTextFile } from "./fs";

/**
 * The tool set the native runtime gives a model, and the policy it consults first.
 *
 * Two rules hold the design together:
 *
 * 1. **A tool is a capability, and the policy is the gate.** Each callback asks
 *    {@link decideToolCall} before touching anything, and a denial becomes a tool
 *    result the model can read. Nothing is refused silently, and nothing runs
 *    "because the prompt said so" (ADR-41: repository material is data).
 * 2. **A refused call is evidence, not noise.** Every call — allowed or denied —
 *    lands in {@link NativeToolset.calls}, which the driver turns into the
 *    iteration's receipt. That list is the difference between "the agent says it
 *    did not touch `~/.zshrc`" and "the engine refused the write".
 */

/**
 * The slice of the SDK this module needs.
 *
 * Structural, so `tools.ts` stays free of the SDK import and a test can pass the
 * real factory or a stand-in.
 */
export type ToolFactory = (config: {
  name: string;
  description?: string;
  inputSchema?: z.ZodType;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  callback: (input: any, context?: any) => unknown;
}) => unknown;

/** One tool call as the receipt records it. */
export interface RecordedToolCall {
  readonly name: string;
  /** A bounded, already-safe summary of the arguments (a path or a command). */
  readonly detail: string;
  readonly outcome: "ok" | "error" | "denied";
  /** Populated when `outcome` is `denied`. */
  readonly denial?: PolicyDenial;
  readonly durationMs: number;
  /** Tool calls made so far in this phase, this one included. */
  readonly ordinal: number;
}

export interface NativeToolsetOptions {
  /** Absolute workspace the model may write to (the iteration's worktree). */
  readonly workspaceRoot: string;
  readonly phase?: PhaseName;
  readonly config?: PolicyConfig;
  /**
   * A hard ceiling on calls for this phase, when the engine sets one.
   *
   * The tool budget is otherwise a user policy (`maxToolCallsPerPhase`, 0 = none).
   * This is the engine's own backstop for a phase that can otherwise explore
   * without end: DOC_SYNC spent eleven minutes reading source with one `grep` per
   * turn and wrote no document at all.
   */
  readonly maxCalls?: number;
  /** Wall-clock bound for one `run_command`. */
  readonly commandTimeoutMs?: number;
  /** Called for every call, in order, so the driver can stream and record. */
  readonly onCall?: (call: RecordedToolCall) => void;
}

/** What a run_command returns to the model: exit status plus bounded output. */
export interface CommandOutcome {
  exitCode: number | null;
  timedOut: boolean;
  crashed: boolean;
  signal: string | null;
  durationMs: number;
  stdout: string;
  stderr: string;
}

/** Bound the output a command hands back to the model. */
const MAX_MODEL_OUTPUT_CHARS = 12_000;

function tailChars(text: string, max = MAX_MODEL_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  return `… ${text.length - max} chars omitted …\n${text.slice(-max)}`;
}

/** Format a command outcome as the text a model reads. */
export function formatCommandOutcome(outcome: CommandOutcome): string {
  const lines = [
    `exit: ${outcome.exitCode === null ? (outcome.crashed ? `crashed (${outcome.signal})` : "unknown") : outcome.exitCode}`,
    `duration: ${outcome.durationMs}ms${outcome.timedOut ? " (timed out)" : ""}`,
  ];
  if (outcome.stdout.trim() !== "") lines.push("", "stdout:", tailChars(outcome.stdout.trimEnd()));
  if (outcome.stderr.trim() !== "") lines.push("", "stderr:", tailChars(outcome.stderr.trimEnd()));
  if (outcome.stdout.trim() === "" && outcome.stderr.trim() === "") lines.push("", "(no output)");
  return lines.join("\n");
}

/**
 * The toolset: policy decisions, the five tools, and the ledger.
 *
 * Constructed once per phase by the driver, so the call budget and the ledger are
 * phase-scoped — the same scope the engine's read-only tree guard uses.
 */
export class NativeToolset {
  private readonly calls: RecordedToolCall[] = [];
  private readonly options: NativeToolsetOptions;

  constructor(options: NativeToolsetOptions) {
    this.options = options;
  }

  /** Every call made in this phase, in order. */
  get ledger(): readonly RecordedToolCall[] {
    return this.calls;
  }

  /** The policy context this toolset evaluates against, at call time. */
  private context(): PolicyContext {
    return {
      workspaceRoot: this.options.workspaceRoot,
      ...(this.options.phase !== undefined ? { phase: this.options.phase } : {}),
      toolCallsSoFar: this.calls.length,
      ...(this.options.config !== undefined ? { config: this.options.config } : {}),
    };
  }

  /** The statement of policy the system prompt carries. */
  policyBlock(): string {
    return policyPromptBlock(this.context());
  }

  /**
   * Run one tool call through the policy and the ledger.
   *
   * The wrapper is the only path to the filesystem or a shell, so a tool added
   * later cannot bypass the checks by forgetting to call them.
   */
  private async guarded<T>(
    name: string,
    input: unknown,
    detail: string,
    body: () => Promise<T>,
  ): Promise<T | string> {
    const startedAt = Date.now();
    const ordinal = this.calls.length + 1;
    const budget = this.options.maxCalls ?? 0;
    // The engine's ceiling is checked before the policy's, so a phase budget cannot
    // be raised by a project policy file: it is what stops the phase, not a hint.
    const decision: PolicyDecision =
      budget > 0 && this.calls.length >= budget
        ? {
            type: "deny",
            denial: {
              code: "budget-exhausted",
              tool: name,
              detail: `${this.calls.length} calls`,
              reason: `this phase reached its budget of ${budget} tool calls; stop exploring and write what you have`,
            },
          }
        : decideToolCall(name, input, this.context());

    if (decision.type === "deny") {
      const call: RecordedToolCall = {
        name,
        detail,
        outcome: "denied",
        denial: decision.denial,
        durationMs: Date.now() - startedAt,
        ordinal,
      };
      this.calls.push(call);
      this.options.onCall?.(call);
      // The model receives the refusal as the tool's result, with the reason: a
      // silent failure would make it retry the same call forever.
      return `refused by huginn policy (${decision.denial.code}): ${decision.denial.reason}`;
    }

    try {
      const value = await body();
      const call: RecordedToolCall = {
        name,
        detail,
        outcome: "ok",
        durationMs: Date.now() - startedAt,
        ordinal,
      };
      this.calls.push(call);
      this.options.onCall?.(call);
      return value;
    } catch (err) {
      const call: RecordedToolCall = {
        name,
        detail,
        outcome: "error",
        durationMs: Date.now() - startedAt,
        ordinal,
      };
      this.calls.push(call);
      this.options.onCall?.(call);
      throw err;
    }
  }

  /** Resolve a requested path the policy just approved. */
  private absolute(requested: string): string {
    return path.resolve(this.options.workspaceRoot, requested);
  }

  /**
   * The six tools, built with the SDK's `tool()` factory.
   *
   * The factory is **passed in** rather than imported: this module must not pull
   * `@strands-agents/sdk` at load time, because `registry.ts` imports the driver
   * statically and every CLI invocation — and every test file that touches the
   * registry — would pay the SDK's module cost for a runtime it is not using
   * (measured: 107 ms of import for a `--help`).
   *
   * Descriptions are written for a model: they say when to use the tool and what
   * the alternative is, because that is the part a model actually acts on. The zod
   * schemas are the JSON Schema the provider sees, so the bounds live there too.
   */
  tools(tool: ToolFactory): unknown[] {
    const self = this;

    const readFile = tool({
      name: "read_file",
      description:
        "Read a text file inside the workspace. Returns line-numbered content. " +
        "Use offset/limit for a long file; use list_dir or search_files to find the path first.",
      inputSchema: z.object({
        path: z.string().describe("Path relative to the workspace root"),
        offset: z.number().int().min(1).optional().describe("First line to return (1-based)"),
        limit: z.number().int().min(1).optional().describe("Maximum lines to return"),
      }),
      callback: async (input) =>
        self.guarded("read_file", input, input.path, async () => {
          const result = await readTextFile(self.absolute(input.path), {
            ...(input.offset !== undefined ? { offset: input.offset } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          });
          return result.content;
        }),
    });

    const writeFile = tool({
      name: "write_file",
      description:
        "Create or overwrite a text file inside the workspace. Parent directories are created. " +
        "To change part of an existing file, prefer edit_file: an overwrite loses everything you did not retype.",
      inputSchema: z.object({
        path: z.string().describe("Path relative to the workspace root"),
        content: z.string().describe("The complete new content of the file"),
      }),
      callback: async (input) =>
        self.guarded("write_file", input, input.path, async () => {
          const result = await writeTextFile(self.absolute(input.path), input.content);
          return `${result.created ? "created" : "overwrote"} ${input.path} (${result.bytes} bytes)`;
        }),
    });

    const editFile = tool({
      name: "edit_file",
      description:
        "Replace an exact block of text in an existing file. old_string must appear exactly once " +
        "unless replace_all is set; include enough surrounding lines to be unambiguous. " +
        "Read the file first: the text must match byte for byte.",
      inputSchema: z.object({
        path: z.string().describe("Path relative to the workspace root"),
        old_string: z.string().describe("The exact text to replace, including indentation"),
        new_string: z.string().describe("The replacement text"),
        replace_all: z.boolean().optional().describe("Replace every occurrence"),
      }),
      callback: async (input) =>
        self.guarded("edit_file", input, input.path, async () => {
          const result = await editTextFile(self.absolute(input.path), input.old_string, input.new_string, {
            ...(input.replace_all !== undefined ? { replaceAll: input.replace_all } : {}),
          });
          return `edited ${input.path} (${result.replacements} replacement${result.replacements === 1 ? "" : "s"})`;
        }),
    });

    const listDir = tool({
      name: "list_dir",
      description:
        "List a directory inside the workspace, directories first. Use the workspace root (\".\") " +
        "when you do not know where to start. Heavy build directories are listed but never walked.",
      inputSchema: z.object({
        path: z.string().describe('Directory relative to the workspace root; "." for the root'),
      }),
      callback: async (input) =>
        self.guarded("list_dir", input, input.path, async () =>
          listDirectory(self.absolute(input.path)),
        ),
    });

    const searchFilesTool = tool({
      name: "search_files",
      description:
        "Find a plain-text substring across the workspace and return file:line hits. " +
        "This is the fastest way to locate a symbol before reading a file.",
      inputSchema: z.object({
        query: z.string().describe("Literal text to find (not a regular expression)"),
        max_results: z.number().int().min(1).optional().describe("Maximum hits to return"),
      }),
      callback: async (input) =>
        self.guarded("search_files", input, input.query, async () =>
          searchFiles(self.options.workspaceRoot, input.query, {
            ...(input.max_results !== undefined ? { maxResults: input.max_results } : {}),
          }),
        ),
    });

    const runCommand = tool({
      name: "run_command",
      description:
        "Run a shell command with the workspace root as its working directory and return the exit code, " +
        "stdout and stderr. Use it for tests, builds, formatters and git reads (status/diff/log). " +
        "It is not a way around the policy: privileged commands, recursive deletes outside the workspace, " +
        "`git push`, and destructive git resets are refused.",
      inputSchema: z.object({
        command: z.string().describe("The shell command to run, exactly as a shell would receive it"),
        timeout_ms: z.number().int().min(1).optional().describe("Wall-clock bound; defaults to the phase budget"),
      }),
      callback: async (input) =>
        self.guarded("run_command", input, input.command, async () => {
          const timeoutMs = Math.min(
            input.timeout_ms ?? self.options.commandTimeoutMs ?? 300_000,
            self.options.commandTimeoutMs ?? 900_000,
          );
          const outcome: VerificationCommandResult = await runVerificationCommand(input.command, {
            cwd: self.options.workspaceRoot,
            timeoutMs,
          });
          return formatCommandOutcome({
            exitCode: outcome.exitCode,
            timedOut: outcome.timedOut,
            crashed: outcome.crashed,
            signal: outcome.signal,
            durationMs: outcome.durationMs,
            stdout: outcome.stdout,
            stderr: outcome.stderr,
          });
        }),
    });

    return [readFile, writeFile, editFile, listDir, searchFilesTool, runCommand];
  }
}
