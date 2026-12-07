import type {
  Availability,
  PermissionDecision,
  RuntimeCapabilities,
  RuntimePort,
  RuntimeSession,
  RuntimeSessionOptions,
} from "../port";
import type { ModelCatalog, PromptResult } from "../types";
import type { Verdict } from "../../types";
import { resolveDatabasePath } from "@dahch/muninn";
import type { BeforeToolCallEvent, InterventionHandler } from "@strands-agents/sdk";
import { z } from "zod";
import { homedir } from "node:os";
import { readPolicyFile } from "../native/fs";
import { policyRuleNames, type PolicyConfig } from "../../policy";
import { NativeToolset, type RecordedToolCall } from "../native/tools";
import {
  apiKeyFrom,
  baseUrlFor,
  contextWindowFor,
  discoverableProviders,
  discoveredModels,
  explainModelReference,
  nativeCatalog,
  normalizeProviderConfig,
  reasoningRequestFields,
  resolveModelReference,
  resolveProvider,
  splitModelReference,
  type DiscoveredModel,
  type ProviderConfigMap,
  type ProviderSpec,
} from "../native/provider";
import { loadConfigLayers } from "../../../config.js";
import { parseAuditGateVerdict } from "../../gate";
import { buildMemoryBlock, normalizeStructuredVerdict, STRUCTURED_VERDICT_INSTRUCTION } from "../../verdict";
import type { PhaseName } from "../../types";

/**
 * The native runtime: huginn owns the agent loop.
 *
 * This is the inversion ADR-77 argues for. Every other driver hands the turn to
 * somebody else's SDK and then asks what happened; here the loop is ours, so the
 * three things huginn could never do become ordinary:
 *
 * 1. **The policy runs in process, before the tool.** A write outside the worktree
 *    is refused, not reported afterwards (ADR-75's gap).
 * 2. **The context is ours.** Muninn retrieval happens before the model call, at
 *    a budget this file sets, instead of requiring an MCP server per agent.
 * 3. **The receipt carries the calls.** Every tool call, its policy decision and
 *    the token usage land in `.huginn/receipts/`.
 *
 * What it deliberately does **not** do: run the phases. The pipeline stays in
 * `cycle.ts` (ADR-1). The model executes one phase's prompt; the gate decides
 * whether that phase passed. A runtime that could reorder the audit would delete
 * the product.
 *
 * `@strands-agents/sdk` is imported lazily, exactly like the other SDK drivers, so
 * a machine that never selects this runtime pays nothing for it at startup.
 */

/**
 * The glyph `### Audit status:` uses per verdict.
 *
 * Kept here rather than imported from the parser so the direction is explicit: the
 * driver *emits* the marker, the gate *reads* it. Sharing the table with the reader
 * would make a typo invisible to both.
 */
const AUDIT_STATUS_GLYPH: Partial<Record<Verdict, string>> = {
  pass: "🟢 PASS",
  warning: "🟡 WARNING",
  blocked: "🔴 BLOCKED",
};

/**
 * A DEFAULT tool budget per phase, used only when the project sets none.
 *
 * Deliberately a default and not a rule. "How many calls a doc-sync turn needs"
 * depends on the repository, so a fixed ceiling is a guess: it is right for a small
 * project and wrong for a large one. Making it ordinary policy means a project can
 * raise it, while the engine still keeps a phase from exploring without end by
 * default (DOC_SYNC spent eleven minutes reading source and wrote no document).
 */
const PHASE_TOOL_BUDGET: Partial<Record<PhaseName, number>> = { DOC_SYNC: 80 };

/**
 * The policy config a phase actually runs under: the project's, unless the project
 * stated no budget and the phase has a default.
 */
export function withPhaseBudget(config: PolicyConfig | undefined, phase: PhaseName | undefined): PolicyConfig {
  if (phase === undefined) return config ?? {};
  // The project wins, in both directions: a repository that states a budget knows
  // its own size, and this default is only a guess about it.
  const stated = config?.maxToolCallsPerPhase ?? 0;
  if (stated > 0) return config ?? {};
  const fallback = PHASE_TOOL_BUDGET[phase];
  if (fallback === undefined) return config ?? {};
  return { ...config, maxToolCallsPerPhase: fallback };
}

/** The capability set, declared rather than implied, and all of it true. */
const CAPABILITIES: RuntimeCapabilities = {
  inProcess: true,
  structuredEvents: true,
  streaming: true,
  permissions: "interactive",
  // huginn is the journal: a session is one phase, deliberately short-lived, and
  // resuming a conversation is the engine's job (`state.json`), not ours. Claiming
  // `sessionHistory` would invite the engine to ride on a conversation the phase
  // model was designed to keep clean.
  sessionHistory: false,
  sessionResume: false,
  modelCatalog: "static",
  // Declared once the effort reaches the model: see `nativeReasoningEffort`.
  reasoningEffort: true,
  structuredOutput: true,
  usageCost: true,
  mcpListing: false,
  interrupt: true,
  // The agent's writes go through tool callbacks this file owns, and each one
  // consults the policy first. That is stronger than "the worktree is where it was
  // pointed": a path outside it is *refused*. Commands are a separate matter —
  // `run_command` runs with the workspace as cwd but inherits the user's
  // filesystem, which is why this stays `worktree` rather than `home-read-only`.
  filesystemIsolation: "worktree",
};

/**
 * Read the `providers` block from the project and user config.
 *
 * Project wins a name collision with the user config, exactly like every other
 * layered key. A config that cannot be read is an empty map: the driver reports a
 * missing provider when a model reference needs one, which is a better place to
 * fail than at startup for a file the user edits for other reasons.
 */
function loadConfiguredProviders(
  projectPath: string | undefined,
  homeDir: string,
): ProviderConfigMap | undefined {
  if (!projectPath) return undefined;
  try {
    const layers = loadConfigLayers(projectPath, homeDir);
    const merged = normalizeProviderConfig({
      ...(layers.user.providers as Record<string, unknown> | undefined),
      ...(layers.project.providers as Record<string, unknown> | undefined),
    });
    return Object.keys(merged).length > 0 ? merged : undefined;
  } catch {
    return undefined;
  }
}

/** What the driver needs from its environment to run one phase. */
export interface NativeRuntimeOptions {
  readonly projectPath?: string;
  readonly env?: Record<string, string | undefined>;
  /** Muninn database, for the context hook. Omitted means no retrieval. */
  readonly dbPath?: string;
  /** The primary project root memory rows are attributed to. */
  readonly primaryProjectRoot?: string;
  /**
   * The model a session gets when the caller names none.
   *
   * The engine always names one (`--thinker`/`--executor` are resolved before a
   * session exists), so this exists for a direct caller and for the conformance
   * suite. It is deliberately **not** a silent default: with no value here, a
   * session without a model refuses to start rather than billing a model the user
   * did not choose.
   */
  readonly defaultModel?: string;
  /**
   * Providers declared in `.huginn/config.json`, merged over the built-in presets.
   *
   * The native runtime ships no provider of its own, so this is how a user adds an
   * OpenAI-compatible gateway, a local server or an internal endpoint: data, not a
   * code change (see `provider.ts`). Omitted means "read the config file".
   */
  readonly providers?: ProviderConfigMap;
  /** Home directory used for key files and the config lookup. */
  readonly homeDir?: string;
}

/** A live session over one SDK `Agent`. */
interface NativeSessionState {
  readonly id: string;
  /**
   * The model the *next* turn will use. Mutable because a turn may name its own
   * (`request.model`); it is the session's seed model until one does.
   */
  model: string;
  readonly directory: string;
  readonly phase?: PhaseName;
  readonly toolset: NativeToolset;
  readonly calls: RecordedToolCall[];
  abortController?: AbortController;
  /**
   * Rejects the turn in flight, so `interrupt()` actually stops it.
   *
   * The SDK's `cancelSignal` is advisory — tools and hooks read it, the model
   * stream does not — so aborting the controller alone leaves a turn parked on a
   * provider that never yields. This is the same reason the wall clock races the
   * stream instead of trusting the signal.
   */
  cancelCurrentTurn?: (reason: Error) => void;
  /**
   * True when a turn was abandoned mid-flight (timeout or interrupt).
   *
   * The SDK clears its invocation lock in the stream generator's `finally`, and a
   * generator parked on a provider that never answers cannot reach it. The agent is
   * retired rather than reused, so the next turn starts from a clean one instead of
   * failing with "Agent is already processing an invocation".
   */
  agentPoisoned?: boolean;
  lastUsage: { inputTokens: number; outputTokens: number };
}

/**
 * Build the SDK `Model` for a `provider/model` reference.
 *
 * Kept as a separate exported function so a test can prove the wiring (provider →
 * client constructor → model id) without a network call, and so the `import()`
 * cost is paid once per process.
 */
export async function buildModel(
  reference: string,
  env: Record<string, string | undefined> = process.env,
  options: {
    providers?: ProviderConfigMap;
    homeDir?: string;
    contextWindow?: number;
    /** The thinking effort the caller picked, when the model accepts one (ADR-80). */
    reasoning?: string;
  } = {},
): Promise<{ ok: true; model: unknown; provider: ProviderSpec; modelId: string } | { ok: false; reason: string }> {
  const resolution = resolveModelReference(reference, env);
  if (!resolution.ok) return { ok: false, reason: resolution.reason };
  const parts = splitModelReference(reference)!;
  const provider = resolveProvider(parts.provider, env, options.providers);
  if (!provider) {
    return { ok: false, reason: explainModelReference(reference, env, options.homeDir, options.providers) };
  }
  const apiKey = apiKeyFrom(provider, env, options.homeDir);
  const baseURL = baseUrlFor(provider, env);
  // A context window the provider reported (or declared) is passed to the SDK, so
  // its context manager sizes the window instead of assuming a default: the
  // difference between keeping a 128k prompt and truncating it to 40k.
  const window = options.contextWindow;
  // The effort reaches the request as the provider's own field. A level this
  // provider does not document becomes `{}` — the request is unchanged, which is
  // the honest outcome of asking a model for something it never advertised.
  const reasoningParams = reasoningRequestFields(provider.kind, options.reasoning);
  const reasoningFields =
    Object.keys(reasoningParams).length > 0 ? { params: reasoningParams } : {};

  switch (provider.kind) {
    case "anthropic": {
      const { AnthropicModel } = await import("@strands-agents/sdk/models/anthropic");
      return {
        ok: true,
        provider,
        modelId: parts.model,
        model: new AnthropicModel({
          modelId: parts.model,
          ...(apiKey ? { apiKey } : {}),
          ...(window ? { contextWindowLimit: window } : {}),
          ...reasoningFields,
        }),
      };
    }
    case "openai": {
      const { OpenAIModel } = await import("@strands-agents/sdk/models/openai");
      return {
        ok: true,
        provider,
        modelId: parts.model,
        model: new OpenAIModel({
          // Chat Completions, not Responses: every OpenAI-compatible endpoint
          // (DeepSeek, Ollama, an internal gateway) speaks this shape, and the
          // Responses API is what silently breaks on them.
          api: "chat",
          modelId: parts.model,
          ...(apiKey ? { apiKey } : { apiKey: "not-needed" }),
          ...(baseURL ? { clientConfig: { baseURL } } : {}),
          ...(window ? { contextWindowLimit: window } : {}),
          ...reasoningFields,
        }),
      };
    }
    case "google": {
      const { GoogleModel } = await import("@strands-agents/sdk/models/google");
      return {
        ok: true,
        provider,
        modelId: parts.model,
        model: new GoogleModel({
          modelId: parts.model,
          ...(apiKey ? { apiKey } : {}),
          ...(window ? { contextWindowLimit: window } : {}),
        }),
      };
    }
    case "bedrock": {
      const { BedrockModel } = await import("@strands-agents/sdk");
      return {
        ok: true,
        provider,
        modelId: parts.model,
        model: new BedrockModel({ modelId: parts.model, ...(window ? { contextWindowLimit: window } : {}) }),
      };
    }
  }
}

/**
 * The system prompt for one phase.
 *
 * Deliberately thin. huginn already composes the phase's whole instruction
 * (`steps/prompts.ts`) and sends it as the user turn; this block adds only what a
 * harness-owned loop must state and a hosted agent used to imply: where you are,
 * what you may do, and that the gate is not yours to pass.
 */
export function nativeSystemPrompt(opts: {
  workspaceRoot: string;
  phase?: PhaseName;
  policyBlock: string;
  readOnly: boolean;
}): string {
  return [
    "You are the executing agent inside huginn, a gated build cycle.",
    "",
    `Workspace: ${opts.workspaceRoot}`,
    opts.phase ? `Phase: ${opts.phase}${opts.readOnly ? " (read-only)" : ""}` : "",
    "",
    "## How this turn ends",
    "",
    "- Do the work the instruction asks for, then answer with a short report of what you did and what you verified.",
    "- Your report is evidence, not a verdict: huginn runs the gate and decides whether the phase passed.",
    "- Never claim a command passed unless you ran it with `run_command` and saw the exit code.",
    "",
    opts.policyBlock,
    "",
    "## What huginn does for you",
    "",
    "- Project memory is injected automatically before your turns; you do not need a memory tool.",
    "- Reading and writing go through the tools below. There is no other way into the filesystem.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/**
 * The intervention action shapes, spelled literally.
 *
 * The SDK exports constructors (`InterventionActions.proceed()`), but importing
 * them would load the SDK whenever the driver module is loaded — and the driver is
 * imported statically by `registry.ts`, so every `huginn --help` would pay for a
 * runtime it is not using. These are the same tagged objects the constructors
 * return, and the SDK only ever reads `type` and the payload.
 */
const PROCEED = { type: "proceed" } as const;
const denyAction = (reason: string) => ({ type: "deny" as const, reason });
const confirmAction = (prompt: string, response: unknown) =>
  ({ type: "confirm" as const, prompt, response }) as never;

/**
 * The one intervention the native runtime registers: ask the engine before an
 * irreversible call, when the run asked to be asked.
 *
 * `huginn --permissions ask` and `--permissions deny` are honoured here or
 * nowhere: the driver declares `permissions: "interactive"`, and this handler is
 * the callback behind that declaration. `deny` never asks — it refuses, because a
 * run that asked to deny should not be given the chance to be talked into a yes.
 *
 * The handler returns a *preemptive* `response`, so the SDK does not have to pause
 * the loop and resume it: the engine's decision broker already blocks inside the
 * prompt, and a nested interrupt would need a second resume protocol.
 *
 * **Built at session time, from the already-loaded SDK.** The class has to extend
 * the SDK's `InterventionHandler`: the registry decides which lifecycle hooks to
 * install by comparing each method against `InterventionHandler.prototype`, so a
 * plain object with only `beforeToolCall` leaves the other four "overridden but
 * missing", and the first dispatch calls an undefined method — which `onError:
 * "deny"` correctly turns into a refusal of the whole invocation. Subclassing
 * avoids that, and taking the base as a parameter keeps `native.ts` free of a
 * load-time SDK import (only `import type` remains).
 */
function makePermissionIntervention(
  Base: typeof InterventionHandler,
  mode: "auto" | "ask" | "deny",
  ask: (request: { id: string; title: string; detail?: string }) => Promise<
    "allow-once" | "allow-always" | "deny"
  >,
): InterventionHandler {
  return new (class extends Base {
    readonly name = "huginn-permissions";
    /** A broken ask fails closed: an unanswered permission denies (ADR-3). */
    readonly onError = "deny" as const;

    async beforeToolCall(event: BeforeToolCallEvent) {
      if (mode === "auto") return PROCEED;
      const tool = event.toolUse.name;
      // Reads are not a permission question: asking about every `read_file` turns
      // `--permissions ask` into a keystroke tax nobody accepts. The mode governs
      // the tools that change something.
      if (!WRITE_OR_EXEC_TOOLS.has(tool)) return PROCEED;
      if (mode === "deny") {
        return denyAction(`--permissions deny refused ${tool}`);
      }
      const detail = permissionDetail(event.toolUse.input);
      let decision: "allow-once" | "allow-always" | "deny";
      try {
        decision = await ask({ id: event.toolUse.toolUseId, title: `${tool} ${detail}`, detail });
      } catch {
        return denyAction(`${tool} was not approved`);
      }
      return confirmAction(`Allow ${tool}?`, decision !== "deny");
    }
  })();
}

/** The tools `--permissions ask|deny` governs. */
const WRITE_OR_EXEC_TOOLS = new Set(["write_file", "edit_file", "run_command"]);

/** A bounded, safe summary of a tool call's arguments, for the permission prompt. */
function permissionDetail(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  for (const key of ["command", "path", "file_path"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") {
      const flat = value.replace(/\s+/g, " ").trim();
      return flat.length <= 120 ? flat : `${flat.slice(0, 119)}…`;
    }
  }
  return "";
}

/** The phase name a session title carries, when the engine put one there. */
function phaseFromTitle(title: string): PhaseName | undefined {
  const known: PhaseName[] = [
    "SPEC_AUDIT",
    "FIX_SPEC",
    "EXECUTE",
    "VALIDATE_STEP",
    "FIX_VALIDATE",
    "TEST_MODULE",
    "FIX_TEST",
    "VERIFY",
    "FIX_VERIFY",
    "SECURE_CHECK",
    "FIX_SECURITY",
    "REVIEW",
    "FIX_REVIEW",
    "DOC_SYNC",
    "COMMIT_ALL",
    "REPAIR_PROMOTION",
  ];
  const upper = title.toUpperCase();
  return known.find((phase) => upper.includes(phase));
}

/**
 * The port.
 *
 * `createSession` is where the phase's world is assembled: the policy (file plus
 * phase), the toolset (with its ledger), the memory hook, and the model. Each is
 * injectable so the tests can drive a whole phase with a scripted model and no
 * network.
 */
export function createNativePort(
  options: NativeRuntimeOptions = {},
  deps: {
    /** Test seam: build the model without touching a provider. */
    buildModel?: (
      reference: string,
      options?: {
        providers?: ProviderConfigMap;
        homeDir?: string;
        contextWindow?: number;
        reasoning?: string;
      },
    ) => Promise<
      { ok: true; model: unknown; provider: ProviderSpec; modelId: string } | { ok: false; reason: string }
    >;
    /** Test seam: the SDK module, so a fake `Agent` can be injected. */
    sdk?: unknown;
  } = {},
): RuntimePort {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const providers = options.providers ?? loadConfiguredProviders(options.projectPath, homeDir);
  /**
   * Build a model for one prompt.
   *
   * The context window is resolved from the same catalog the picker and `doctor`
   * read, so the window the UI reports and the window the loop uses cannot disagree
   * — which is the whole point of capturing it from the endpoint.
   */
  const build = (reference: string, reasoning?: string) => {
    const contextWindow = contextWindowFor(reference, env, {
      ...(providers ? { config: providers } : {}),
      homeDir,
    });
    const options = {
      ...(providers ? { providers } : {}),
      homeDir,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(reasoning ? { reasoning } : {}),
    };
    // The test seam takes the same option bag as the real builder, so a test can
    // assert what the driver resolves (provider, window, effort) without an
    // endpoint.
    return deps.buildModel ? deps.buildModel(reference, options) : buildModel(reference, env, options);
  };

  return {
    id: "native",
    name: "Native (huginn owns the loop)",
    capabilities: CAPABILITIES,

    async isAvailable(): Promise<Availability> {
      try {
        await import("@strands-agents/sdk");
      } catch (err) {
        return {
          ok: false,
          reason: `the Strands SDK could not be loaded: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const catalog = nativeCatalog(env);
      if (catalog.models.length === 0) {
        return {
          ok: false,
          reason: catalog.reason ?? "no provider has credentials in this environment",
        };
      }
      return { ok: true };
    },

    async listModels(): Promise<ModelCatalog> {
      // Ask the local endpoints what they serve, then fall back to the static
      // table. A slow or missing server contributes nothing and never blocks the
      // command: `discoveredModels` bounds itself.
      const discovered: Record<string, DiscoveredModel[]> = {};
      const probes = discoverableProviders(env, providers).map(async (spec) => {
        const models = await discoveredModels(spec, env, { homeDir });
        if (models) discovered[spec.id] = models;
      });
      await Promise.all(probes);
      return nativeCatalog(env, { discovered, homeDir, ...(providers ? { config: providers } : {}) });
    },

    resolveModel(reference: string) {
      return resolveModelReference(reference, env);
    },

    async createSession(sessionOptions: RuntimeSessionOptions): Promise<RuntimeSession> {
      const workspaceRoot = sessionOptions.directory ?? options.projectPath ?? process.cwd();
      const phase = phaseFromTitle(sessionOptions.title);

      // A malformed `.huginn/policy.json` is a refusal, not a warning: the user who
      // wrote a deny rule believes it is enforced, and running with fewer rules than
      // they wrote is the failure mode this whole module exists to prevent.
      const policyFile = readPolicyFile(workspaceRoot);
      if (!policyFile.ok) {
        throw new Error(`the native runtime cannot start: ${policyFile.reason}`);
      }

      const reference = sessionOptions.model ?? options.defaultModel;
      if (!reference) {
        throw new Error(
          'the native runtime needs an explicit model: pass --thinker/--executor (for example "ollama/llama3.3") or set one in the config',
        );
      }
      const built = await build(reference, sessionOptions.reasoning);
      if (!built.ok) throw new Error(`the native runtime cannot use "${reference}": ${built.reason}`);

      /**
       * One built model per `provider/model` reference this session has used.
       *
       * A turn may name its own model (`RuntimePromptRequest.model`), and that is
       * how a cycle runs `REVIEW` on the judge while everything else runs on the
       * executor (ADR-80). Building a model is a provider construction, so the
       * results are cached per reference: a whole cycle normally touches two.
       *
       * The *agent* is NOT rebuilt: `Agent.model` is a mutable field, and swapping
       * it keeps the conversation, the tool registry and the ledger of the session
       * intact — which is what makes "the model changed" different from "a
       * different session started".
       *
       * The cache is per session on purpose. Hoisting it to the port would save one
       * model construction per phase, and `buildModel` is a constructor call plus an
       * already-loaded module import — cheap next to the model turn it precedes. A
       * port-level cache would hold provider clients (and their keys) alive across
       * sessions that may target different worktrees, which is a worse trade than
       * the construction it saves.
       */
      const modelKey = (reference: string, effort: string | undefined): string =>
        effort ? `${reference}\u0000${effort}` : reference;
      const modelsByReference = new Map<string, unknown>([
        [modelKey(reference, sessionOptions.reasoning), built.model],
      ]);

      // The ONE place the SDK is loaded. Everything above this line runs on a
      // machine that may never use `native`, and must not pay for it: the module
      // is 107 ms of import locally and several seconds on a cold CI filesystem.
      const sdk = (await import("@strands-agents/sdk")) as typeof import("@strands-agents/sdk");
      const { Agent } = sdk;
      const calls: RecordedToolCall[] = [];
      /** Warn once per turn, not once per refused call. */
      let budgetWarned = false;
      const toolset = new NativeToolset({
        workspaceRoot,
        ...(phase !== undefined ? { phase } : {}),
        // A default budget for the phase, not an imposed one: it goes into the same
        // config field the project policy uses, so a repository that legitimately
        // needs more can raise it. A heuristic must be overridable — only an
        // invariant (path containment, a read-only phase) outranks a project file.
        config: withPhaseBudget(policyFile.config, phase),
        onBudgetExhausted: () => {
          // Once, not per refused call.
          if (budgetWarned) return;
          budgetWarned = true;
          sessionOptions.sink?.({
            type: "error",
            message: `${phase ?? "this phase"} hit its tool budget of ${withPhaseBudget(policyFile.config, phase).maxToolCallsPerPhase} calls; it will finish with the documents it has. Raise maxToolCallsPerPhase in .huginn/policy.json if this repository needs more.`,
          });
        },
        commandTimeoutMs: 15 * 60_000,
        // The console's live output panel is what a reader watches during a long
        // phase; a driver that reports nothing is a blank panel for minutes, which
        // reads as a hang. `onCall` fires *after* a call finishes, so the pair is
        // emitted here rather than from the loop's own tool events: the ledger is
        // the one place every call passes through, including a denied one.
        //
        // `tool.start` is emitted with the call's own detail the moment the ledger
        // entry exists; `tool.end` closes it. Both are what the sink renders as
        // `⚡ [tool: name] detail` / `✓ [tool: name] completed`.
        onCall: (call) => {
          calls.push(call);
          sessionOptions.sink?.({ type: "tool.start", name: call.name, detail: call.detail });
          sessionOptions.sink?.(
            call.outcome === "denied"
              ? {
                  type: "tool.end",
                  name: call.name,
                  ok: false,
                  detail: `refused by policy: ${call.denial?.reason ?? "unknown rule"}`,
                }
              : {
                  type: "tool.end",
                  name: call.name,
                  ok: call.outcome === "ok",
                  ...(call.outcome === "error" ? { detail: "the tool raised an error" } : {}),
                },
          );
        },
      });

      // Memory is durable state of the PRIMARY project, never of the sandbox
      // worktree: the same rule the engine follows for its own retrieval (ADR-20).
      const memoryRoot = options.primaryProjectRoot ?? options.projectPath ?? workspaceRoot;
      const memoryDbPath = options.dbPath ?? resolveDatabasePath(undefined, memoryRoot);

      const state: NativeSessionState = {
        id: `native-${crypto.randomUUID()}`,
        model: reference,
        directory: workspaceRoot,
        ...(phase !== undefined ? { phase } : {}),
        toolset,
        calls,
        lastUsage: { inputTokens: 0, outputTokens: 0 },
      };

      // The memory hook: one retrieval per model call, seeded from the turn's own
      // text. It is bounded, wrapped as untrusted data, and never fails the phase.
      const memorySeed = sessionOptions.title;

      let agent = new Agent({
        model: built.model as never,
        tools: toolset.tools(sdk.tool as never) as never,
        systemPrompt: nativeSystemPrompt({
          workspaceRoot,
          ...(phase !== undefined ? { phase } : {}),
          policyBlock: toolset.policyBlock(),
          readOnly: phase !== undefined && ["SPEC_AUDIT", "VALIDATE_STEP", "SECURE_CHECK", "REVIEW"].includes(phase),
        }),
        // No conversation manager of its own: the phase is one turn, and a window
        // that summarises would hide the very history the receipt describes.
        contextManager: false,
        // huginn prints nothing from inside a turn; the engine's sink owns output.
        printer: false,
        // No retry strategy: a failed model call is the engine's to retry, with its
        // own budget and its own decision prompt.
        retryStrategy: null,
        // The callback behind `permissions: "interactive"`. Registered as an
        // intervention (not a hook) because a handler's `deny` is a first-class
        // decision and its `onError` can fail closed.
        ...(sessionOptions.onPermission
          ? {
              interventions: [
                makePermissionIntervention(
                  sdk.InterventionHandler,
                  sessionOptions.permissions ?? "auto",
                  sessionOptions.onPermission,
                ),
              ],
            }
          : sessionOptions.permissions === "deny"
            ? {
                interventions: [
                  makePermissionIntervention(sdk.InterventionHandler, "deny", async () => "deny" as const),
                ],
              }
            : {}),
      });

      // Structured verdicts: when the phase is a gate, the model must answer in the
      // schema. `structuredOutputSchema` is what makes that enforced rather than
      // requested (the SDK converts it into a forced tool call).
      const gatePhase =
        phase === "VALIDATE_STEP" || phase === "SPEC_AUDIT" || phase === "REVIEW" || phase === "SECURE_CHECK";

      return {
        id: state.id,
        resumable: false,

        async prompt(request) {
          const controller = new AbortController();
          state.abortController = controller;
          const startedAt = Date.now();
          const text = gatePhase ? `${request.text}\n\n${STRUCTURED_VERDICT_INSTRUCTION}` : request.text;

          // `request.agent` is the one prompt option this driver does not honour,
          // and that is by design rather than an omission: the field names
          // opencode's built-in `build` agent, and this runtime has no named
          // agents — the toolset is huginn's own and is fixed per phase. The
          // contract already says other drivers ignore it, so nothing is claimed
          // that is not delivered. `request.directory` is likewise fixed at
          // session creation: the workspace is the session's root, and a turn
          // that moved it would escape the policy the session was opened with.

          // The turn's own model wins over the session's (ADR-80). Every other
          // driver honours `request.model`; this one used to read the session's
          // only, so `REVIEW` silently ran on the author's model and the live
          // header named a model no request ever used.
          //
          // The effort is part of the same decision: the contract says a driver
          // that claims `reasoningEffort` forwards the level *per turn*, and an
          // effort is baked into the provider construction, so the cache key is
          // `reference + effort` and not the reference alone.
          const wanted = request.model ?? state.model;
          const effort = request.reasoning ?? sessionOptions.reasoning ?? "";
          const key = effort === "" ? wanted : `${wanted}\u0000${effort}`;
          if (!modelsByReference.has(key)) {
            const next = await build(wanted, effort === "" ? undefined : effort);
            if (!next.ok) {
              // Fail the turn, not the session: a bad reference is the caller's
              // mistake and the message names it.
              throw new Error(`the native runtime cannot use "${wanted}": ${next.reason}`);
            }
            modelsByReference.set(key, next.model);
          }
          if (agent.model !== modelsByReference.get(key)) {
            agent.model = modelsByReference.get(key) as never;
          }
          // A previous turn was abandoned and may still hold the SDK's invocation
          // lock. Replacing the agent is the only reliable release: the old one may
          // never finish.
          if (state.agentPoisoned) {
            agent = new Agent({
              model: modelsByReference.get(key) as never,
              tools: toolset.tools(sdk.tool as never) as never,
              systemPrompt: nativeSystemPrompt({
                workspaceRoot,
                ...(phase !== undefined ? { phase } : {}),
                policyBlock: toolset.policyBlock(),
                readOnly:
                  phase !== undefined &&
                  ["SPEC_AUDIT", "VALIDATE_STEP", "SECURE_CHECK", "REVIEW"].includes(phase),
              }),
              contextManager: false,
              printer: false,
              retryStrategy: null,
            });
            state.agentPoisoned = false;
          }
          state.model = wanted;

          // A turn-level wall clock, which this driver used to ignore entirely:
          // `phaseTimeoutMs` and the live chat's own budget were both dropped, so
          // a stalled provider hung the phase until the user pressed Esc.
          const timeoutMs = request.timeoutMs;
          const timer =
            timeoutMs !== undefined && timeoutMs > 0
              ? setTimeout(() => controller.abort(), timeoutMs)
              : undefined;
          /**
           * Stop the SDK's own loop, not only our wait for it.
           *
           * `agent.cancel()` flips the cancel state the SDK loop checks at its own
           * checkpoints, so a turn that is mid-loop stops promptly instead of being
           * abandoned. It is not, on its own, what frees the agent: the invocation
           * lock is cleared in the *stream generator's* `finally`, which only runs when
           * the generator is closed — that is the `stream.return()` above. Verified by
           * removing each half: without the close, the next turn fails with "Agent is
           * already processing an invocation"; without the cancel, it still works.
           */
          const stopAgent = (message: string): void => {
            try {
              agent.cancel({ message });
            } catch {
              /* a cancel on an idle agent is a no-op, not an error */
            }
          };
          const timedOut = (): Error => {
            stopAgent("the turn timed out");
            return new Error(
              `native turn timed out after ${timeoutMs}ms` +
                (state.model ? ` (model ${state.model})` : ""),
            );
          };

          // The retrieval block is prepended as its own paragraph so the model can
          // tell whose words these are (ADR-41: repository content is data).
          const memory = gatePhase
            ? undefined
            : buildMemoryBlock({
                dbPath: memoryDbPath,
                projectRoot: memoryRoot,
                query: `${memorySeed}\n${text.slice(0, 2_000)}`,
                limit: 4,
              });
          const prompt = memory ? `${memory.text}\n\n${text}` : text;

          try {
            // Each turn starts a **fresh** conversation on this one agent.
            //
            // The engine opens one session per phase and retries inside it, and this
            // driver declares `sessionHistory: false` for exactly that reason: huginn
            // is the journal, a phase is one self-contained prompt. The SDK's Agent,
            // however, accumulates `messages` across `stream()` calls, so a retry used
            // to replay the previous attempt's assistant turn and its tool results.
            // Reproduced live: a REVIEW that failed on an empty tool result retried
            // four times and every attempt failed with the SAME `toolUseId`, because
            // the poisoned history never went away.
            if (agent.messages.length > 0) agent.messages = [];

            // `stream()` rather than `invoke()`: the driver claims `streaming`, and
            // a claim that is not exercised is a lie the conformance suite catches.
            // Only text deltas are forwarded; tool calls reach the console through
            // the toolset's own `onCall` ledger.
            const stream = agent.stream(prompt, {
              cancelSignal: controller.signal,
              ...(gatePhase ? { structuredOutputSchema: VERDICT_SCHEMA as never } : {}),
            });
            // The SDK's `cancelSignal` is advisory: it is handed to tools and hooks
            // and is **not** consulted by the model stream, so aborting alone leaves
            // the loop parked on a stalled provider (verified with a model that
            // never yields). The wall clock therefore has to win the race here, in
            // huginn's own code, or `timeoutMs` would be honoured on paper only.
            //
            // The same race is what makes `interrupt()` work: aborting the
            // controller fires the signal, and the deadline below turns it into a
            // rejection instead of leaving the loop parked.
            let onCancel: ((reason: Error) => void) | undefined;
            const cancelled = new Promise<never>((_, reject) => {
              onCancel = (reason: Error) => reject(reason);
              state.cancelCurrentTurn = onCancel;
            });
            const nextOrTimeout = async (): Promise<Awaited<ReturnType<typeof stream.next>>> => {
              let onTimeout: (() => void) | undefined;
              const deadline =
                timer === undefined
                  ? undefined
                  : new Promise<never>((_, reject) => {
                      onTimeout = () => reject(timedOut());
                      controller.signal.addEventListener("abort", onTimeout, { once: true });
                    });
              try {
                const pending = stream.next();
                return await (deadline
                  ? Promise.race([pending, deadline, cancelled])
                  : Promise.race([pending, cancelled]));
              } catch (err) {
                // The SDK holds an invocation lock that it clears in the *generator's*
                // `finally`. Winning the race by rejecting leaves the generator parked,
                // so its `finally` never runs and `_isInvoking` stays true — the next
                // turn then fails with "Agent is already processing an invocation".
                // Found live: the turn timed out after 1 200 000 ms, and the retry could
                // never start again. Closing the stream runs that `finally` and releases
                // the lock; best-effort, because the generator may already be done.
                // Ask the generator to close so its `finally` runs and the SDK
                // clears its invocation flag. It cannot *resolve* while it is parked on
                // a provider that never answered, so it is not awaited here — the
                // rejection below must win, or the timeout becomes a hang.
                try {
                  void Promise.resolve(stream.return?.(undefined as never)).catch(() => undefined);
                } catch {
                  /* the stream was already finished or broken; nothing to release */
                }
                // The lock may still be held: an abandoned generator keeps
                // `_isInvoking` true until it finishes, which may be never. The agent
                // is therefore retired — the next turn builds a fresh one instead of
                // dying with "already processing an invocation". Found live: a turn
                // timed out after 1 200 000 ms and every retry after it failed that
                // way, for the rest of the run.
                state.agentPoisoned = true;
                throw err;
              } finally {
                if (onTimeout) controller.signal.removeEventListener("abort", onTimeout);
              }
            };
            let result: Awaited<ReturnType<typeof agent.invoke>>;
            let sentText = false;
            /**
             * Whether the previous block already put prose on the console.
             *
             * A turn is several content blocks — answer, tool call, answer again —
             * and the provider's deltas carry no separator between them, so
             * `…related files.` + `Now I'll implement…` arrived glued as
             * `related files.Now I'll implement…`. Each new *prose* block after one
             * that already spoke starts on its own paragraph.
             */
            let emittedProse = false;
            while (true) {
              const next = await nextOrTimeout();
              if (next.done) {
                result = next.value;
                break;
              }
              const event = next.value;
              if (event.type === "modelStreamUpdateEvent") {
                const inner = event.event;
                if (inner.type === "modelContentBlockStartEvent") {
                  // A fresh block. When it is prose and the turn already spoke, it
                  // starts a paragraph of its own instead of continuing the sentence
                  // the previous block happened to end mid-way.
                  const start = (inner as { start?: { type?: string } }).start;
                  const isProse = start?.type === undefined || start.type === "textStart";
                  if (isProse && emittedProse) {
                    sessionOptions.sink?.({ type: "text", text: "\n\n" });
                  }
                }
                if (inner.type === "modelContentBlockDeltaEvent") {
                  if (inner.delta.type === "textDelta") {
                    sentText = true;
                    emittedProse = true;
                    sessionOptions.sink?.({ type: "text", text: inner.delta.text });
                  } else if (inner.delta.type === "reasoningContentDelta") {
                    // The thinking a model emits *before* its answer. The port has
                    // carried a `reasoning` event since the opencode driver landed
                    // and this driver never emitted one, so a reasoning model
                    // looked silent until its first token of prose (ADR-80).
                    // Signature and redacted blocks are not text and are skipped.
                    const thought = inner.delta.text;
                    if (thought) sessionOptions.sink?.({ type: "reasoning", text: thought });
                  }
                }
              }
            }
            // A provider that answered without a text delta (a structured answer is
            // a tool call) still owes the console the final text once.
            if (!sentText) {
              const fallback = String(result);
              if (fallback.trim() !== "") sessionOptions.sink?.({ type: "text", text: fallback });
            }

            const body = String(result);
            const usage = result.metrics?.accumulatedUsage;
            const delta = {
              inputTokens: Math.max(0, (usage?.inputTokens ?? 0) - state.lastUsage.inputTokens),
              outputTokens: Math.max(0, (usage?.outputTokens ?? 0) - state.lastUsage.outputTokens),
            };
            state.lastUsage = {
              inputTokens: usage?.inputTokens ?? state.lastUsage.inputTokens,
              outputTokens: usage?.outputTokens ?? state.lastUsage.outputTokens,
            };
            if (delta.inputTokens > 0 || delta.outputTokens > 0) {
              sessionOptions.sink?.({ type: "usage", ...delta });
            }

            const structured = normalizeStructuredVerdict(result.structuredOutput);
            // `AgentResult.toString()` already serialises `structuredOutput`, so the
            // raw JSON is in the body whenever the model called the tool. That raw
            // copy is the one that can CONTRADICT the gate: it says `"verdict":"pass"`
            // while `normalizeStructuredVerdict` escalated it to `warning`, and the
            // report then carried both — two JSONs disagreeing with each other and a
            // marker disagreeing with the first. Replace the raw copy with the
            // normalized one so the report states one verdict, the one the gate uses.
            const rawJson = structured ? JSON.stringify(result.structuredOutput) : undefined;
            const withJson =
              structured === null
                ? body
                : rawJson !== undefined && body.includes(rawJson)
                  ? body.split(rawJson).join(JSON.stringify(structured))
                  : `${body}\n\n\`\`\`json\n${JSON.stringify(structured)}\n\`\`\``;
            // A gated phase must carry the marker its gate parses.
            //
            // The schema is the authoritative answer — `STRUCTURED_VERDICT_INSTRUCTION`
            // says the gate reads the tool call, not the paragraph — but
            // `parseAuditStatus` looks for `### Audit status:`, and a model that
            // answered only through the tool calls writes no prose at all. Found
            // live: a SECURE_CHECK returned `{"verdict":"pass"}` and the run recorded
            // it BLOCKED, because the marker was absent and the gate fails closed.
            //
            // Emitting the marker is not a second opinion: it is the same normalized
            // verdict, stated in the one form `gateDecision` already understands, so
            // the report and the gate cannot disagree.
            const marker = structured ? AUDIT_STATUS_GLYPH[structured.verdict] : undefined;
            // When the marker disagrees with the model's own JSON, say WHY in the
            // report instead of silently rewriting it.
            //
            // `normalizeStructuredVerdict` escalates `pass` to `warning` when the
            // answer carries findings ("a pass with problems is a warning"), and
            // `parseAuditGateVerdict` merges that with any warning signal in the
            // prose. The result looked arbitrary from outside: a report whose first
            // line said `"verdict":"pass"` and ended on a green-looking summary was
            // recorded WARNING, with nothing on screen explaining the escalation.
            // Read the escalation from the RAW answer, not the normalized report: the
            // report has already been rewritten to say `warning`, so looking for
            // `"pass"` in it would never match and the explanation would never print.
            const rawVerdict = structured
              ? String((result.structuredOutput as { verdict?: unknown } | undefined)?.verdict ?? "")
                  .trim()
                  .toLowerCase()
              : "";
            const escalated =
              structured !== null &&
              structured.findings.length > 0 &&
              structured.verdict === "warning" &&
              rawVerdict === "pass";
            // Careful with the heading: `parseAuditStatus` reads the FIRST
            // `### Audit status:` line it finds, so the explanation must not start
            // another one — that would make the parser read two markers and pick the
            // worse of them by accident.
            const reason = escalated
              ? [
                  "",
                  "**Why this is WARNING and not PASS:** the answer declared \`pass\` but listed " +
                    `${structured.findings.length} finding(s). A pass that carries findings is a ` +
                    "warning — a gate cannot pass an increment while naming a problem with it. " +
                    "Resolve the findings, or re-audit and state \`pass\` with none, and this " +
                    "marker will read PASS.",
                ].join("\n")
              : "";
            const finalText =
              structured && marker && gatePhase && parseAuditGateVerdict(withJson) !== structured.verdict
                ? `${withJson}\n\n### Audit status: ${marker}\n${reason}`
                : withJson;

            const promptResult: PromptResult = {
              messageId: `${state.id}:${Date.now() - startedAt}`,
              text: finalText,
              raw: { stopReason: result.stopReason, structured, usage: state.lastUsage, calls },
            };
            sessionOptions.sink?.({ type: "done", result: promptResult });
            return promptResult;
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            sessionOptions.sink?.({ type: "error", message });
            throw err;
          } finally {
            if (timer !== undefined) clearTimeout(timer);
            state.abortController = undefined;
            state.cancelCurrentTurn = undefined;
          }
        },

        async interrupt(reason) {
          // Three halves matter: `agent.cancel()` is what the SDK's loop actually
          // checks; aborting the controller tells tools and hooks to stop; and
          // rejecting the pending turn is what ends our `await` when the loop is
          // parked on a provider that never answers.
          try {
            agent.cancel({ message: reason ?? "interrupted by the caller" });
          } catch {
            /* idle agent: nothing to cancel */
          }
          state.abortController?.abort();
          state.cancelCurrentTurn?.(
            new Error(reason ? `the turn was interrupted (${reason})` : "the turn was interrupted"),
          );
        },

        async close() {
          state.abortController?.abort();
        },

        /**
         * The phase's ledger, in call order.
         *
         * This is the capability that makes the receipt evidence instead of a
         * summary: a guest runtime can say a phase ran, this one says which files
         * were read, which commands were run, and which calls huginn refused.
         */
        toolPolicy() {
          return policyRuleNames({
            workspaceRoot,
            ...(phase !== undefined ? { phase } : {}),
            config: policyFile.config,
          });
        },

        toolLedger() {
          return state.calls.map((call) => ({
            name: call.name,
            detail: call.detail,
            outcome: call.outcome,
            ...(call.denial ? { rule: call.denial.code } : {}),
            durationMs: call.durationMs,
          }));
        },
      };
    },

  };
}

/**
 * The schema a gate phase answers in.
 *
 * A real `zod` schema, not a JSON-schema literal: the SDK converts it into the
 * `structured_output` tool, and that conversion is what turns "please answer in
 * this shape" into an enforced tool call (`toolChoice` forced, validated on
 * return, retried on mismatch).
 */
export const VERDICT_SCHEMA = z.object({
  verdict: z.enum(["pass", "warning", "blocked"]).describe("pass: safe to continue. warning: continue with risk. blocked: fix first."),
  summary: z.string().min(1).max(600).describe("One or two sentences stating what was audited and the conclusion."),
  findings: z.array(z.string().min(1).max(600)).max(20).describe("Concrete problems; empty only when verdict is pass."),
});

/** Re-exported so the registry and the tests share one constructor. */
export { CAPABILITIES as NATIVE_CAPABILITIES };
/** The permission answer shape the engine's `onPermission` returns. */
export type NativePermissionDecision = PermissionDecision;
