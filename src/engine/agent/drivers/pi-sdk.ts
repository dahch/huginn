import { homedir } from "node:os";
import { join } from "node:path";
import type {
  McpListingStatus,
  McpServerListing,
  McpServerStatus,
  McpStatusReport,
  ModelCatalog,
  ModelInfo,
} from "../types.js";
import type {
  Availability,
  RuntimeCapabilities,
  RuntimePort,
  RuntimeSession,
  RuntimeSessionOptions,
} from "../port.js";
import { runModelListCommand } from "../adapters/modelList.js";
import { readMcpConfigFile } from "../mcpConfig.js";
import { resolveMcpPaths } from "../../../agents/integrator.js";
import { sanitizeTerminalText } from "../../../util/text.js";

/** The slice of a pi session huginn needs. */
export interface PiSessionHandle {
  readonly id: string;
  /** Run one turn and resolve with the assistant's final text. */
  prompt(text: string): Promise<string>;
  /**
   * Switch the model for the next turns, without persisting it to pi's own
   * settings. huginn passes the model **per prompt** (thinker for fixes, executor
   * for everything else), so a driver that drops it silently runs whatever pi has
   * configured.
   */
  setModel?(reference: string): Promise<void>;
  /**
   * Cumulative token/cost totals for this session, when the SDK reports them.
   * The driver diffs two readings, so one prompt's event carries only what that
   * prompt spent — never the whole session twice.
   */
  usage?(): { inputTokens: number; outputTokens: number; costUsd: number } | undefined;
  interrupt(): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * The pi SDK, narrowed to what the driver uses.
 *
 * A seam, not a leak: tests inject a fake, and the default implementation is the
 * only place that imports `@earendil-works/pi-coding-agent`, so the driver stays
 * unit-testable without credentials or a provider.
 */
export interface PiSdkAdapter {
  createSession(options: { cwd?: string; model?: string }): Promise<PiSessionHandle>;
  listModels(): Promise<ModelInfo[]>;
  /**
   * `pi mcp list --json`: the agent's own answer, with real state and tool
   * counts. Optional so a test fake (or an older SDK without the command) can
   * omit it; the caller then falls back to config discovery.
   */
  listMcpServers?(): Promise<McpServerListing[]>;
  /** Config-file view of pi's servers, reported as configured (never "connected"). */
  getMcpStatus?(): Promise<McpStatusReport>;
}

/** Where the pi driver looks for project-scoped config and how it spawns the CLI. */
export interface PiPortOptions {
  projectPath?: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  /** pi binary used for `mcp list`; defaults to `pi` on PATH. */
  command?: string;
}

/** `pi mcp list --json` connects to every server, so it gets a generous bound. */
export const PI_MCP_LIST_TIMEOUT_MS = 30000;

/**
 * Bound one in-process turn, interrupting the loop when the engine's timeout
 * expires. The original promise stays observed (the race attaches handlers), so
 * a late settlement cannot surface as an unhandled rejection.
 */
async function withTurnTimeout<T>(
  turn: Promise<T>,
  timeoutMs: number,
  interrupt: () => Promise<void>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void interrupt().finally(() =>
        reject(new Error(`pi turn timed out after ${timeoutMs}ms`)),
      );
    }, timeoutMs);
  });
  try {
    return await Promise.race([turn, expiry]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const CAPABILITIES: RuntimeCapabilities = {
  // The agent loop runs in huginn's own process: no CLI, no daemon.
  inProcess: true,
  // Final text only; token usage is read from the session stats after each turn.
  structuredEvents: false,
  streaming: false,
  // Verified against 1.5.2: the SDK surface (config, cli, bundle) exposes no
  // approval callback or policy hook — pi's approval flow is extension UI, out of
  // the SDK contract. `ask|deny` therefore keeps failing closed; this is a gap in
  // the SDK, not a decision to skip the wiring.
  permissions: "none",
  sessionHistory: true,
  sessionResume: false,
  modelCatalog: "dynamic",
  reasoningEffort: false,
  structuredOutput: false,
  // `AgentSession.getSessionStats()` exposes billed input/output tokens and cost.
  usageCost: true,
  // Config discovery is always available; `pi mcp list --json` adds real liveness.
  mcpListing: true,
  interrupt: true,
  // The worktree is where the agent is pointed; nothing stops it
  // writing elsewhere.
  filesystemIsolation: "worktree",
};

/** Split huginn's canonical `provider/model` reference. */
function splitReference(reference: string): { provider: string; model: string } | undefined {
  const value = reference.trim();
  const separator = value.indexOf("/");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  return { provider: value.slice(0, separator), model: value.slice(separator + 1) };
}

function mapPiMcpState(state: unknown, enabled: unknown): McpListingStatus {
  if (enabled === false) return "disabled";
  const clean = sanitizeTerminalText(String(state ?? "")).toLowerCase();
  // `disconnected` and `not connected` both contain the word "connected".
  if (clean.includes("disconnected") || clean.includes("not connected")) return "unknown";
  if (clean.includes("connected")) return "connected";
  if (clean.includes("error") || clean.includes("fail")) return "error";
  if (clean.includes("pending")) return "pending";
  if (clean.includes("disabled")) return "disabled";
  if (clean.includes("enabled") || clean.includes("configured")) return "enabled";
  return "unknown";
}

/**
 * Pure parser for `pi mcp list --json` (verified against pi 1.4.0).
 *
 * Shape: `{ servers: [{ name, scope, source, enabled, exposure, transport,
 * state, tools: string[] }] }`. Every displayed string is sanitized, and only
 * `state: connected` may become `connected` — `enabled: true` alone is
 * configured, not live. Exported for fixture tests.
 */
export function parsePiMcpListJson(stdout: string): McpServerListing[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const servers = Array.isArray(parsed)
    ? parsed
    : (parsed as { servers?: unknown }).servers;
  if (!Array.isArray(servers)) return [];

  const listings: McpServerListing[] = [];
  const seen = new Set<string>();
  for (const raw of servers) {
    if (!raw || typeof raw !== "object") continue;
    const server = raw as Record<string, unknown>;
    const name = sanitizeTerminalText(String(server.name ?? "")).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);

    const tools = Array.isArray(server.tools)
      ? server.tools
          .filter((tool): tool is string => typeof tool === "string")
          .map((tool) => sanitizeTerminalText(tool))
          .filter((tool) => tool.length > 0)
      : undefined;
    const scope = sanitizeTerminalText(String(server.scope ?? "")).trim();
    const source = sanitizeTerminalText(String(server.source ?? "")).trim();
    const exposure = sanitizeTerminalText(String(server.exposure ?? "")).trim();
    const transport = sanitizeTerminalText(String(server.transport ?? "")).trim();

    listings.push({
      name,
      transport: transport || undefined,
      status: mapPiMcpState(server.state, server.enabled),
      detail: [scope, exposure, source].filter((part) => part.length > 0).join(" · ") || undefined,
      toolsCount: tools?.length ?? 0,
      tools,
    });
  }
  return listings;
}

/** Config files pi would read, project entry last (it overrides the user one). */
function configuredPiServers(options: PiPortOptions): McpStatusReport {
  const paths = resolveMcpPaths("pi", {
    projectPath: options.projectPath ?? process.cwd(),
    homeDir: options.homeDir ?? homedir(),
    env: options.env,
  });
  const byName = new Map<string, McpServerStatus>();
  for (const path of paths) {
    for (const server of readMcpConfigFile(path)) {
      byName.set(server.name, server);
    }
  }
  const servers = [...byName.values()];
  return {
    servers,
    totalTools: 0,
    // A config declaration is never liveness (AC-30.1).
    healthy: false,
    unverified: servers.some((server) => server.status === "unknown"),
    degraded: servers.some((server) => server.status === "error"),
  };
}

/**
 * A config-file server expressed as a listing row, for merging into the CLI's
 * own answer.
 *
 * The status mapping is the heart of the honesty rule: a declaration is never
 * a liveness proof, so every non-error config state (`connected`/`disconnected`/
 * `unknown`) becomes `unknown` here. Only an explicit `error` survives, because
 * it means the file already records a real failure — the difference between
 * "I do not know" and "it is broken".
 */
function configuredListing(server: McpServerStatus): McpServerListing {
  const status: McpListingStatus = server.status === "error" ? "error" : "unknown";
  return {
    name: server.name,
    transport: server.transport || undefined,
    status,
    detail: server.error ?? server.detail,
    // A config declaration reports no probed tools; never invent a count.
    toolsCount: 0,
  };
}

/**
 * Merges the config view into an agent's own listing without letting config
 * override liveness.
 *
 * The listing stays the source of truth: a name it already mentions is kept
 * verbatim (including a real `error`), and only servers it does **not** mention
 * are appended as configured-but-unverified. That is what keeps a broken server
 * from erasing a healthy one — or a configured one from disappearing entirely
 * when the CLI cannot probe.
 */
export function mergePiConfiguredListings(
  listings: McpServerListing[],
  configured: McpStatusReport,
): McpServerListing[] {
  const merged = [...listings];
  const seen = new Set(listings.map((listing) => listing.name));
  for (const server of configured.servers) {
    if (seen.has(server.name)) continue;
    seen.add(server.name);
    merged.push(configuredListing(server));
  }
  return merged;
}

/**
 * The in-process pi driver.
 *
 * Advertised capabilities are deliberately conservative: the session is real (it
 * keeps history and survives across prompts), but events are not surfaced and
 * resume is not wired, so they are declared `false` rather than promised and
 * dropped. Permissions are `none` because 1.5.2 exposes no approval API at all —
 * a gap in the SDK, recorded where it can be checked.
 */
export function createPiSdkPort(
  adapter?: PiSdkAdapter,
  options: PiPortOptions = {},
): RuntimePort {
  const resolvedAdapter = adapter ?? createDefaultPiAdapter(options);
  // A test fake (or an older adapter) that cannot enumerate MCP must not claim
  // it can: the conformance suite enforces the implication.
  const capabilities: RuntimeCapabilities = {
    ...CAPABILITIES,
    mcpListing: Boolean(resolvedAdapter.listMcpServers || resolvedAdapter.getMcpStatus),
  };
  const adapterList = resolvedAdapter.listMcpServers?.bind(resolvedAdapter);
  return {
    id: "pi",
    target: "pi",
    name: "Pi (in-process)",
    capabilities,

    async isAvailable(): Promise<Availability> {
      try {
        // The question is "can this runtime execute", not "can it enumerate".
        // pi's providers are declared in ~/.pi/agent/models.json, which the SDK's
        // ModelRuntime does not read the same way the CLI does, so an empty
        // catalog is a caveat, not an outage: `--model provider/id` still works.
        const models = await resolvedAdapter.listModels();
        if (models.length > 0) return { ok: true };
        return {
          ok: true,
          note: "no model catalog from the SDK; pass --model explicitly (pi providers live in ~/.pi/agent/models.json)",
        };
      } catch (err) {
        return {
          ok: false,
          reason: `the pi SDK could not be loaded: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },

    async listModels(): Promise<ModelCatalog> {
      try {
        const models = await resolvedAdapter.listModels();
        return models.length > 0 ? { models } : { models: [], reason: "pi reported no available model" };
      } catch (err) {
        return { models: [], reason: err instanceof Error ? err.message : String(err) };
      }
    },

    resolveModel(reference: string) {
      const parsed = splitReference(reference);
      return parsed
        ? { ok: true as const, model: `${parsed.provider}/${parsed.model}` }
        : { ok: false as const, reason: 'expected a "provider/model" reference (for example "anthropic/claude-opus-4-5")' };
    },

    ...(adapterList
      ? {
          /**
           * `pi mcp list --json` is the live answer, but it can fail or return
           * nothing while servers are still configured (for example one server
           * cannot start). The config files are therefore merged in as
           * `unknown`/unverified rows for every name the listing did not mention,
           * so the report never loses sight of what is configured — and never
           * upgrades a declaration to a connection.
           */
          listMcpServers: async () => {
            let listings: McpServerListing[] = [];
            try {
              const result = await adapterList();
              listings = Array.isArray(result) ? result : [];
            } catch {
              // A failed listing is "nothing enumerated"; config below still
              // tells the truth about what is configured.
            }
            return mergePiConfiguredListings(listings, configuredPiServers(options));
          },
        }
      : {}),
    ...(resolvedAdapter.getMcpStatus
      ? { mcpStatus: () => resolvedAdapter.getMcpStatus!() }
      : {}),

    async createSession(options: RuntimeSessionOptions): Promise<RuntimeSession> {
      const handle = await resolvedAdapter.createSession({
        cwd: options.directory,
        model: options.model,
      });
      const sink = options.sink;
      // Session stats are cumulative; keep the last reading so each prompt emits
      // its own delta. A driver whose handle reports nothing emits nothing.
      let lastUsage: { inputTokens: number; outputTokens: number; costUsd: number } = {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      };
      return {
        id: handle.id,
        resumable: false,
        async prompt(request) {
          try {
            // The engine asks for a model on every prompt; honour it or fail, never
            // fall back to pi's own setting in silence (that is how the TUI came to
            // show DeepSeek while the API billed Claude).
            if (request.model) {
              if (!handle.setModel) {
                throw new Error(
                  `the pi driver cannot switch models per prompt (asked for "${request.model}")`,
                );
              }
              await handle.setModel(request.model);
            }
            // The engine's `timeoutMs` is a wall-clock bound on a turn. When it
            // expires the in-process loop is interrupted instead of letting a
            // stalled provider hold the phase open.
            const text = request.timeoutMs
              ? await withTurnTimeout(handle.prompt(request.text), request.timeoutMs, () =>
                  handle.interrupt(),
                )
              : await handle.prompt(request.text);
            const result = { messageId: `${handle.id}:last`, text };
            if (text) sink?.({ type: "text", text });
            const measured = handle.usage?.();
            if (measured) {
              const delta = {
                inputTokens: Math.max(0, measured.inputTokens - lastUsage.inputTokens),
                outputTokens: Math.max(0, measured.outputTokens - lastUsage.outputTokens),
                costUsd: Math.max(0, measured.costUsd - lastUsage.costUsd),
              };
              lastUsage = measured;
              if (delta.inputTokens > 0 || delta.outputTokens > 0 || delta.costUsd > 0) {
                sink?.({ type: "usage", ...delta });
              }
            }
            sink?.({ type: "done", result });
            return result;
          } catch (err) {
            sink?.({ type: "error", message: err instanceof Error ? err.message : String(err) });
            throw err;
          }
        },
        async interrupt() {
          await handle.interrupt();
        },
        async close() {
          await handle.dispose();
        },
      };
    },
  };
}

/**
 * The real SDK behind the seam.
 *
 * `import()` keeps the 23 MB package out of the startup path, and every call is
 * typed by the SDK's own declarations, so a breaking change in the package shows
 * up as a typecheck failure rather than at runtime.
 */
export function createDefaultPiAdapter(options: PiPortOptions = {}): PiSdkAdapter {
  let runtimePromise: Promise<import("@earendil-works/pi-coding-agent").ModelRuntime> | undefined;

  async function sdk() {
    return import("@earendil-works/pi-coding-agent");
  }

  /**
   * The model runtime, built through the SDK's own service bootstrap.
   *
   * `ModelRuntime.create({})` was enough until 1.5.2: it now only knows the
   * built-in providers, so a `models.json` provider registered by an extension
   * (`~/.pi/agent/extensions`) resolved to zero models and the turn failed with
   * "No API key found for the selected model". `createAgentSessionServices`
   * loads that config and registers the extension providers, which is what the
   * CLI does; huginn reuses the runtime it returns.
   */
  async function modelRuntime(cwd?: string) {
    if (!runtimePromise) {
      runtimePromise = sdk().then(async (pi) => {
        const agentDir = options.homeDir ? join(options.homeDir, ".pi", "agent") : undefined;
        const services = await pi.createAgentSessionServices({
          cwd: cwd ?? options.projectPath ?? process.cwd(),
          ...(agentDir ? { agentDir } : {}),
        });
        return services.modelRuntime;
      });
    }
    return runtimePromise;
  }

  return {
    async createSession({ cwd, model }) {
      const pi = await sdk();
      const runtime = await modelRuntime(cwd);
      const resolved = model ? pi.resolveCliModel({ ...splitReferenceOrThrow(model), modelRuntime: runtime }) : undefined;
      const { session } = await pi.createAgentSession({
        cwd,
        model: resolved?.model,
        modelRuntime: runtime,
      });
      const stats = session.getSessionStats();
      // What the session currently runs; `undefined` means pi's own default.
      let appliedModel: string | undefined = model;
      return {
        id: stats.sessionId,
        async setModel(reference: string) {
          const wanted = reference.trim();
          if (wanted === appliedModel) return;
          const ticked = pi.resolveCliModel({
            ...splitReferenceOrThrow(wanted),
            modelRuntime: runtime,
          });
          if (!ticked.model) {
            throw new Error(ticked.error ?? `pi cannot resolve the model "${wanted}"`);
          }
          // `persist: false` keeps this a session choice: switching the executor
          // must never rewrite the model the user has configured in pi itself.
          await session.setModel(ticked.model, { persist: false });
          appliedModel = wanted;
        },
        usage() {
          const stats = session.getSessionStats();
          // Cache reads/writes are input tokens the provider billed too, so they
          // belong in the "in" side; `output` already includes reasoning tokens.
          return {
            inputTokens: stats.tokens.input + stats.tokens.cacheRead + stats.tokens.cacheWrite,
            outputTokens: stats.tokens.output,
            costUsd: stats.cost,
          };
        },
        async prompt(text: string) {
          await session.prompt(text);
          await session.waitForIdle();
          return session.getLastAssistantText() ?? "";
        },
        async interrupt() {
          await session.abort();
        },
        async dispose() {
          session.dispose();
        },
      };
    },

    async listModels() {
      const pi = await sdk();
      const runtime = await modelRuntime();
      const registry = new pi.ModelRegistry(runtime);
      await registry.refresh();
      return registry.getAvailable().map((entry) => ({
        id: `${entry.provider}/${entry.id}`,
        name: entry.name ?? entry.id,
        provider: entry.provider,
      }));
    },

    async listMcpServers() {
      // The CLI is the only source that can say "connected" and report tools;
      // the in-process SDK does not expose its MCP registry through this seam.
      const result = await runModelListCommand(
        options.command ?? "pi",
        ["mcp", "list", "--json"],
        {
          env: options.env,
          timeoutMs: PI_MCP_LIST_TIMEOUT_MS,
          cwd: options.projectPath,
        },
      );
      if (result.error || result.stdout === undefined) return [];
      return parsePiMcpListJson(result.stdout);
    },

    async getMcpStatus() {
      return configuredPiServers(options);
    },
  };
}

function splitReferenceOrThrow(reference: string): { cliProvider: string; cliModel: string } {
  const parsed = splitReference(reference);
  if (!parsed) throw new Error(`expected a "provider/model" reference, got "${reference}"`);
  return { cliProvider: parsed.provider, cliModel: parsed.model };
}
