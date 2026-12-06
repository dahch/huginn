import { randomUUID } from "node:crypto";
import type { ModelCatalog } from "../types.js";
import type {
  Availability,
  RuntimeCapabilities,
  RuntimePort,
  RuntimeSession,
  RuntimeSessionOptions,
} from "../port.js";

/** The slice of a Codex thread huginn needs. */
export interface CodexThreadHandle {
  /** The provider's thread id, known only after the first turn. */
  currentId(): string | null;
  run(prompt: string, options?: { signal?: AbortSignal }): Promise<string>;
}

/**
 * The Codex SDK, narrowed to what the driver uses.
 *
 * Same seam as the pi driver: the default implementation is the only place that
 * imports `@openai/codex-sdk`, so the driver is unit-testable without the CLI,
 * credentials or a provider.
 */
/**
 * Codex's approval policy, as the SDK names it.
 *
 * There is no per-tool callback in this SDK: the policy is fixed when the thread
 * starts, so the runtime can *declare* a posture but cannot answer a prompt
 * mid-turn. That is exactly what the `gate` capability means.
 */
export type CodexApprovalPolicy = "never" | "on-request" | "on-failure" | "untrusted";

export interface CodexSdkAdapter {
  /** Resolve the SDK (and its bundled CLI) without starting a turn. */
  probe(): Promise<void>;
  startThread(options: {
    model?: string;
    workingDirectory?: string;
    permissions?: "auto" | "ask" | "deny";
    /**
     * The thinking effort the caller picked (ADR-80). Codex takes it as a thread
     * option, so it is fixed at thread start exactly like the model is.
     */
    reasoning?: string;
  }): Promise<CodexThreadHandle>;
}

/**
 * The effort levels this driver forwards, as the SDK spells them.
 *
 * Kept as a filter rather than passed through: the SDK's own union is wider
 * (`minimal`…`persistent`) and an id it does not know is a failed thread start.
 */
const CODEX_REASONING_EFFORTS: ReadonlySet<string> = new Set([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

/** The effort to send, or `undefined` when the SDK would not accept it. */
function codexReasoning(reasoning: string | undefined): string | undefined {
  const level = reasoning?.trim().toLowerCase();
  return level && CODEX_REASONING_EFFORTS.has(level) ? level : undefined;
}

const CAPABILITIES: RuntimeCapabilities = {
  // Codex runs through its app-server child process, not in huginn's loop.
  inProcess: false,
  structuredEvents: false,
  streaming: false,
  // The SDK accepts a policy at thread start (approvalPolicy) but exposes no
  // callback, so this is `gate`: a posture can be declared, a question cannot be
  // answered mid-turn. `ask|deny` keeps failing closed at the CLI gate.
  permissions: "gate",
  // Threads are persisted under ~/.codex/sessions and continue across turns.
  sessionHistory: true,
  sessionResume: false,
  modelCatalog: "none",
  // `reasoningEffort` is a thread option the SDK accepts; it is wired per session.
  reasoningEffort: true,
  structuredOutput: false,
  usageCost: false,
  mcpListing: false,
  // The SDK exposes no abort for a running turn.
  interrupt: false,
  // The worktree is where the agent is pointed; nothing stops it
  // writing elsewhere.
  filesystemIsolation: "worktree",
};

/**
 * The Codex driver.
 *
 * `sessionHistory` is the only capability claimed beyond the basics, and it is
 * the real thing: a `Thread` keeps the conversation server-side. Resume by id is
 * possible in the SDK but not wired here, so it is not advertised.
 */
/**
 * The policy a huginn `--permissions` mode maps onto.
 *
 * `auto` runs without asking (the CLI gate refuses `ask|deny` for this runtime
 * anyway, because there is no answer channel), and the other modes are mapped so
 * the declaration in the capability table is not fiction if codex ever gains a
 * callback.
 */
export function codexApprovalPolicy(
  permissions: "auto" | "ask" | "deny" | undefined,
): CodexApprovalPolicy {
  if (permissions === "ask") return "on-request";
  if (permissions === "deny") return "untrusted";
  return "never";
}

export function createCodexSdkPort(adapter: CodexSdkAdapter = createDefaultCodexAdapter()): RuntimePort {
  return {
    id: "codex",
    target: "codex",
    name: "Codex (SDK)",
    capabilities: CAPABILITIES,

    async isAvailable(): Promise<Availability> {
      try {
        await adapter.probe();
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async listModels(): Promise<ModelCatalog> {
      return { models: [], reason: "the Codex SDK exposes no model catalog; pass a model id explicitly" };
    },

    resolveModel(reference: string) {
      const model = reference.trim();
      return model === ""
        ? { ok: false as const, reason: "the model reference is empty" }
        : { ok: true as const, model };
    },

    async createSession(options: RuntimeSessionOptions): Promise<RuntimeSession> {
      // The thread is created in the session's directory, so the agent edits the
      // sandbox rather than whatever cwd huginn itself was launched from.
      let thread = await adapter.startThread({
        model: options.model,
        workingDirectory: options.directory,
        permissions: options.permissions,
        ...(options.reasoning ? { reasoning: options.reasoning } : {}),
      });
      let threadModel = options.model;
      const sink = options.sink;
      // The provider id is null until the first turn, so huginn's handle is its
      // own: a session must have an id before it has run anything.
      const id = randomUUID();
      return {
        id,
        resumable: false,
        async prompt(request) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            // The SDK fixes the model when the thread starts, so a per-turn
            // switch needs a new thread. It drops the conversation, which is the
            // honest trade: huginn rotates a session per phase anyway.
            if (
              (request.model && request.model !== threadModel) ||
              (request.reasoning && request.reasoning !== options.reasoning)
            ) {
              thread = await adapter.startThread({
                model: request.model ?? threadModel,
                workingDirectory: options.directory,
                permissions: options.permissions,
                ...(request.reasoning ? { reasoning: request.reasoning } : {}),
              });
              threadModel = request.model ?? threadModel;
            }
            const controller = new AbortController();
            if (request.timeoutMs && request.timeoutMs > 0) {
              timer = setTimeout(() => controller.abort(), request.timeoutMs);
            }
            const text = await thread.run(request.text, { signal: controller.signal });
            const result = { messageId: `${id}:last`, text };
            if (text) sink?.({ type: "text", text });
            sink?.({ type: "done", result });
            return result;
          } catch (err) {
            if (err instanceof Error && err.name === "AbortError" && request.timeoutMs) {
              const timeoutError = new Error(
                `codex turn timed out after ${request.timeoutMs}ms`,
              );
              sink?.({ type: "error", message: timeoutError.message });
              throw timeoutError;
            }
            sink?.({ type: "error", message: err instanceof Error ? err.message : String(err) });
            throw err;
          } finally {
            if (timer) clearTimeout(timer);
          }
        },
        async interrupt() {
          // Not supported by the SDK; a no-op is the honest behaviour and the
          // capability says so, so no surface offers the button.
        },
        async close() {
          // The thread owns no handle huginn must release.
        },
      };
    },
  };
}

/** The real SDK behind the seam. */
export function createDefaultCodexAdapter(): CodexSdkAdapter {
  async function sdk() {
    return import("@openai/codex-sdk");
  }

  return {
    async probe() {
      const { Codex } = await sdk();
      // Constructing the client is what surfaces a missing bundled CLI.
      new Codex();
    },

    async startThread({ model, workingDirectory, permissions, reasoning }) {
      const { Codex } = await sdk();
      const codex = new Codex();
      const effort = codexReasoning(reasoning);
      const thread = codex.startThread({
        ...(model ? { model } : {}),
        ...(workingDirectory ? { workingDirectory } : {}),
        ...(effort ? { modelReasoningEffort: effort as never } : {}),
        approvalPolicy: codexApprovalPolicy(permissions),
      });
      return {
        currentId() {
          return thread.id;
        },
        async run(prompt: string, options?: { signal?: AbortSignal }) {
          const turn = await thread.run(prompt, options?.signal ? { signal: options.signal } : undefined);
          return turn.finalResponse;
        },
      };
    },
  };
}
