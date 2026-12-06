import type { AgentTarget, RuntimeId } from "../../agents/integrator.js";
import type {
  McpServerListing,
  McpStatusReport,
  ModelCatalog,
  ModelInfo,
  PromptResult,
} from "./types.js";

// The runtime id is defined next to the provisioning targets so the mapping
// between the two concepts lives in one place (M4b).
export type { RuntimeId } from "../../agents/integrator.js";

/**
 * What a driver can actually do, declared instead of guessed.
 *
 * The rule every surface must follow: a capability that is false is never
 * advertised, and a surface never waits for an event its driver cannot emit.
 */
export interface RuntimeCapabilities {
  /** The agent loop runs inside the huginn process (no bridge process). */
  readonly inProcess: boolean;
  /** Emits typed {@link RuntimeEvent}s, not just the final text. */
  readonly structuredEvents: boolean;
  /** Emits incremental `text` events while the turn runs. */
  readonly streaming: boolean;
  /**
   * `none` — the driver has no channel back mid-turn, so `--permissions ask|deny`
   * cannot be honoured and must fail closed. `gate` — allow/deny decided up front
   * from the configured policy. `interactive` — the driver can ask per tool call.
   */
  /**
   * `none` — no permission surface at all (pi, generic).
   * `gate` — the runtime accepts a *policy* at start (codex's approvalPolicy) but
   *   cannot ask huginn mid-turn, so `ask|deny` still fails closed.
   * `interactive` — a real callback: the driver asks and waits for the answer.
   */
  readonly permissions: "none" | "gate" | "interactive";
  /** The backend keeps the conversation; later turns ride on it. */
  readonly sessionHistory: boolean;
  /** A session can be reopened by id after the process or run restarts. */
  readonly sessionResume: boolean;
  /** `dynamic` — the driver can enumerate or be asked for its catalog. */
  readonly modelCatalog: "none" | "static" | "dynamic";
  /**
   * The driver accepts a thinking-effort setting per prompt (ADR-80).
   *
   * Declared here rather than inferred, for the same reason `streaming` is: the
   * picker must not offer a control the driver would silently drop, and a driver
   * that cannot honour it must leave it false and say so.
   */
  readonly reasoningEffort: boolean;
  /** The driver can return a schema-validated JSON answer. */
  readonly structuredOutput: boolean;
  /** The driver reports token usage or cost. */
  readonly usageCost: boolean;
  /** The driver can enumerate the MCP servers it has configured. */
  readonly mcpListing: boolean;
  /** A running turn can be interrupted. */
  readonly interrupt: boolean;
  /**
   * How much of the filesystem the driver keeps the agent out of.
   *
   * `none` — nothing is contained. `worktree` — the agent is *pointed* at the
   * iteration's worktree, and nothing stops it from writing anywhere else: this
   * is what every driver here can honestly claim today. `home-read-only` — the
   * process additionally runs with the home directory read-only, so the worktree
   * and a cache directory are the only writable places.
   *
   * A run whose driver cannot do better is not unsafe by accident of design, but
   * the user deserves to know that "sandboxed" means "edits land in a worktree",
   * not "the agent cannot touch my files".
   */
  readonly filesystemIsolation: FilesystemIsolation;
}

export type FilesystemIsolation = "none" | "worktree" | "home-read-only";

/** Why a driver cannot run here, in words a human can act on. */
export interface Availability {
  readonly ok: boolean;
  /** Why the runtime cannot run, when `ok` is false. */
  readonly reason?: string;
  /**
   * A caveat that does not make the runtime unusable — today, a loaded SDK whose
   * model catalog is empty. It is separate from `reason` on purpose: a runtime
   * that can execute with an explicit model must not be reported as unavailable
   * just because it cannot enumerate what it could run.
   */
  readonly note?: string;
  /** Resolved binary path, when the driver knows it. */
  readonly path?: string;
}

/** A permission question a driver wants answered before it runs a tool. */
export interface PermissionRequest {
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
}

export type PermissionDecision = "allow-once" | "allow-always" | "deny";

/** Answer `request`, never throw: an unanswered permission must deny. */
export type PermissionHandler = (request: PermissionRequest) => Promise<PermissionDecision>;

/** A question the backend asks before continuing (opencode's native channel). */
export interface QuestionRequest {
  readonly id: string;
  readonly sessionId: string;
  readonly questions: ReadonlyArray<{
    readonly question: string;
    readonly options?: ReadonlyArray<{ readonly label: string; readonly description?: string }>;
  }>;
}

/** The answers to send back, or `deny` to reject the question. */
export type QuestionAnswer = { readonly answers: string[][] } | "deny";

/** Answer a question, never throw: an unanswered question must deny. */
export type QuestionHandler = (request: QuestionRequest) => Promise<QuestionAnswer>;

/** Everything a driver can report while a turn runs. */
export type RuntimeEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
  | { readonly type: "tool.start"; readonly name: string; readonly detail?: string }
  | { readonly type: "tool.end"; readonly name: string; readonly ok: boolean; readonly detail?: string }
  | { readonly type: "permission.request"; readonly request: PermissionRequest }
  | {
      readonly type: "usage";
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly costUsd?: number;
    }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "done"; readonly result: PromptResult };

export type EventSink = (event: RuntimeEvent) => void;

/**
 * One tool call a runtime can report after the fact, for the iteration receipt.
 *
 * Driver-neutral on purpose: a runtime that owns its loop knows every call and
 * every policy decision; a guest runtime knows almost none. A runtime that cannot
 * report one omits {@link RuntimeSession.toolLedger} entirely, and the receipt
 * records no ledger rather than an empty one — "no calls" and "no ledger" must not
 * look the same to a reader.
 */
export interface RuntimeToolCall {
  readonly name: string;
  /** A bounded summary of the arguments: a path or a command line, never a blob. */
  readonly detail: string;
  readonly outcome: "ok" | "error" | "denied";
  /** The rule that refused the call, when `outcome` is `denied`. */
  readonly rule?: string;
  readonly durationMs?: number;
}

export interface RuntimeSessionOptions {
  readonly title: string;
  readonly directory?: string;
  readonly model?: string;
  /**
   * The thinking effort the caller picked for this role (ADR-80).
   *
   * Optional and verbatim: a driver that cannot honour it leaves
   * `capabilities.reasoningEffort` false and ignores the field, and one that can
   * maps it to its provider's own knob. An unknown level is dropped rather than
   * failing the turn — a stale config must not make a model unbuildable.
   */
  readonly reasoning?: string;
  /** The opencode built-in agent that must service the turn (the only one the engine sends). */
  readonly agent?: "build";
  /** The run's `--permissions` mode, for drivers that can wire it to the CLI. */
  readonly permissions?: "auto" | "ask" | "deny";
  /** Where this session reports progress; omit when the caller only wants the result. */
  readonly sink?: EventSink;
  /**
   * The one channel that returns a value: a driver that may ask mid-turn asks
   * here. An omitted handler means the driver must fail closed (deny), never
   * silently proceed.
   */
  readonly onPermission?: PermissionHandler;
  /** The backend's own question channel (opencode); other drivers never ask. */
  readonly onQuestion?: QuestionHandler;
}

/**
 * One turn's request.
 *
 * **Every field here is a per-turn decision, and a driver is expected to honour
 * it.** `model` in particular is not advisory: the cycle opens a phase with the
 * role's model (`thinker`/`executor`/`judge`, ADR-80) and sends the same model
 * on the prompt so a driver that can switch per turn does. A driver that reads
 * only the session's `model` collapses every role onto one model and lets the
 * console name a model no request ever used — which is exactly the defect that
 * made the native runtime's `REVIEW` run on the author's model.
 *
 * `agent` and `directory` are the two documented exceptions: `agent` names
 * opencode's built-in `build` agent (other drivers ignore it), and `directory`
 * is fixed when the session opens, because a turn that moved it would escape the
 * policy the session was created with.
 */
export interface RuntimePromptRequest {
  readonly text: string;
  /** The model this turn must use. A driver that can switch must switch. */
  readonly model?: string;
  /**
   * Per-turn thinking effort, when the driver supports it (ADR-80).
   *
   * A driver that claims `capabilities.reasoningEffort` must forward it; one that
   * does not must leave it unused rather than guess a provider field.
   */
  readonly reasoning?: string;
  /** The opencode built-in agent that services this turn; other drivers ignore it. */
  readonly agent?: "build";
  readonly timeoutMs?: number;
  readonly directory?: string;
}

export interface RuntimeSession {
  readonly id: string;
  /** True only when {@link RuntimeCapabilities.sessionResume} is true. */
  readonly resumable: boolean;
  prompt(request: RuntimePromptRequest): Promise<PromptResult>;
  interrupt(reason?: string): Promise<void>;
  /** Release whatever the session holds. Idempotent. */
  close(): Promise<void>;
  /**
   * The calls this session made, when the runtime keeps a ledger of them.
   *
   * Present only on a runtime that can honestly enumerate its own tool use. The
   * engine collects whatever it returns into the iteration receipt (v3) and never
   * infers a ledger from an absent method.
   */
  toolLedger?(): readonly RuntimeToolCall[];
  /**
   * The policy rule names this session enforced, when it enforced any.
   *
   * Listed so the receipt can say what was *not* allowed, not only what happened.
   * A runtime that has no policy of its own omits this and the receipt carries an
   * empty rule list.
   */
  toolPolicy?(): readonly string[];
}

export type ModelResolution =
  | { readonly ok: true; readonly model: string }
  | { readonly ok: false; readonly reason: string };

/**
 * One driver, as the cycle sees it.
 *
 * Everything above this line is driver-neutral: the engine never learns whether
 * a runtime is an HTTP daemon, a spawned CLI or an in-process agent loop.
 */
/**
 * What a model picker needs from either shape: the port's `listModels()` or a
 * legacy adapter's catalog methods. Structural so a modal takes `engine.runtime`
 * or an injected fake without knowing which era it is.
 */
export interface ModelCatalogSource {
  readonly id: string;
  readonly name: string;
  listModels?(): Promise<ModelCatalog>;
  getModelCatalog?(): Promise<ModelCatalog>;
  getAvailableModels?(): Promise<ModelInfo[]>;
}

/** What the MCP inspector needs: the port's probe or the legacy `getMcpStatus`. */
export interface McpStatusSource {
  readonly id?: string;
  readonly name: string;
  readonly target?: string;
  listMcpServers?(): Promise<McpServerListing[]>;
  mcpStatus?(): Promise<McpStatusReport>;
  getMcpStatus?(): Promise<McpStatusReport>;
}

export interface RuntimePort {
  readonly id: RuntimeId;
  readonly name: string;
  /** The provisioning target this port was configured for, when one was chosen. */
  readonly target?: AgentTarget;
  readonly capabilities: RuntimeCapabilities;
  /** Whether this driver can run here, and why not when it cannot. */
  isAvailable(): Promise<Availability>;
  /** The driver's model catalog; an empty list is always explained. */
  listModels(): Promise<ModelCatalog>;
  /**
   * Map huginn's canonical `provider/model` reference onto what this driver
   * accepts, or explain why it cannot.
   */
  resolveModel(reference: string): ModelResolution;
  createSession(options: RuntimeSessionOptions): Promise<RuntimeSession>;
  /** Start the daemon/process the driver owns. Idempotent; never called from `isAvailable`. */
  start?(): Promise<void>;
  /** Where the driver listens, when it listens somewhere (for the startup log line). */
  endpoint?(): string | undefined;
  /**
   * Reopen a stored session by id. Only when `capabilities.sessionResume`;
   * probing is the caller's job so it can word the failure.
   */
  resumeSession?(id: string, options: RuntimeSessionOptions): Promise<RuntimeSession>;
  /** Three-valued existence probe so "gone" and "lookup failed" stay distinguishable. */
  probeSession?(id: string): Promise<"exists" | "gone" | "failed">;
  /** Abort a session the engine no longer holds a handle for (e.g. after a restart). */
  abortSession?(id: string): Promise<void>;
  /**
   * The servers this driver's agent has configured, through its own CLI when it
   * has one. `undefined` means the driver has no listing; `[]` means it asked
   * and nothing was enumerated (the caller may fall back to config discovery).
   */
  listMcpServers?(): Promise<McpServerListing[]>;
  /**
   * The driver's config/probe view of its MCP servers. Optional for the same
   * reason as {@link listMcpServers}: a driver that cannot see MCP says so by
   * omitting it, never by fabricating a healthy report.
   */
  mcpStatus?(): Promise<McpStatusReport>;
  /** Stop any daemon or pooled resource the driver owns. */
  dispose?(): Promise<void>;
}
