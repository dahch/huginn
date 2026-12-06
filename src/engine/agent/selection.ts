import {
  AGENT_REGISTRY,
  AGENT_TARGETS,
  NATIVE_RUNTIME_ID,
  type AgentTarget,
  type RuntimeSelection,
} from "../../agents/integrator.js";
import { isRuntimeSelection } from "./registry.js";
import {
  discoverableProviders,
  discoveredModels,
  nativeCatalog,
  type DiscoveredModel,
} from "./native/provider.js";
import type { Availability } from "./port.js";

/**
 * What a probe may answer: the full row, or the bare detection a pre-ADR-77 host
 * still produces.
 *
 * The picker accepted `{ id, available, path }` for several releases, so an
 * embedder (and every existing test) can keep handing that shape in; the row is
 * normalized by {@link normalizeChoices}. Refusing it would be a breaking change
 * for a seam that has no need to break.
 */
export interface PartialRuntimeChoice {
  readonly id: string;
  readonly available: boolean;
  readonly path?: string;
  readonly label?: string;
  readonly detail?: string;
  readonly kind?: RuntimeChoice["kind"];
}

/**
 * What a surface can *select* — which is not the same list as what `huginn setup`
 * can provision (ADR-77).
 *
 * `AgentTarget` is a provisioning destination: a CLI to install, an MCP file to
 * write, a rules block to inject. The native runtime has none of that, so it never
 * belonged in that union — and because thirteen call sites treated the union as
 * "everything that can run", `/agent native`, the live picker, `huginn init` and
 * `huginn config set` all either hid it or refused it. This module is the missing
 * layer: one list of selectable runtimes, one detector that answers "can this
 * machine run it", and one label lookup, so a surface cannot invent a fourth
 * answer.
 *
 * The rule every surface must keep: a selection is **selectable** when it is a
 * provisioning target or the native runtime, and it is **available** only when its
 * own probe says so. Nothing is hidden because it is inconvenient, and nothing is
 * offered because it might work.
 */

/** One selectable runtime, as a picker needs it. */
export interface RuntimeChoice {
  readonly id: RuntimeSelection;
  readonly label: string;
  readonly available: boolean;
  /** Where the binary lives, or why the native runtime is (un)available. */
  readonly detail?: string;
  /** Which family it belongs to, so a surface can group or explain it. */
  readonly kind: "native" | "target";
}

/** The human label for a runtime, native included. */
export function runtimeLabel(id: RuntimeSelection): string {
  if (id === NATIVE_RUNTIME_ID) return "Native (huginn owns the loop)";
  return AGENT_REGISTRY[id as AgentTarget]?.label ?? id;
}

/**
 * The one ordered list of selectable runtimes: native first, then the targets.
 *
 * Native is first because it is the runtime huginn owns and the one a new user on
 * this repository is most likely to want; the targets follow in their documented
 * order so `huginn setup --status` and the picker agree.
 */
export function selectableRuntimes(): RuntimeSelection[] {
  return [NATIVE_RUNTIME_ID, ...AGENT_TARGETS];
}

/**
 * Whether the native runtime can execute on this machine.
 *
 * Two conditions, both honest: the SDK must load, and at least one provider must
 * have credentials (an env var, or the key file a signed-in CLI already wrote).
 * Unlike a CLI target there is no binary to find — "installed" means "billable".
 */
export async function probeNativeAvailability(
  env: Record<string, string | undefined> = process.env,
): Promise<Availability> {
  try {
    await import("@strands-agents/sdk");
  } catch (err) {
    return {
      ok: false,
      reason: `the Strands SDK could not be loaded: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  // Ask the keyless endpoints what they serve before deciding: a local server that
  // is running is a usable provider, and one that is not must not make `native`
  // look available (the catalog only lists what a probe reached, ADR-78).
  const discovered: Record<string, DiscoveredModel[]> = {};
  await Promise.all(
    discoverableProviders(env).map(async (spec) => {
      const models = await discoveredModels(spec, env);
      if (models) discovered[spec.id] = models;
    }),
  );
  const catalog = nativeCatalog(env, { discovered });
  if (catalog.models.length === 0) {
    return { ok: false, reason: catalog.reason ?? "no native provider is usable in this environment" };
  }
  return { ok: true, note: `${catalog.models.length} model(s) across the configured providers` };
}

/**
 * Probe every selectable runtime, native included.
 *
 * The PATH scan is the same one `detectAvailableAgents` performs; the native entry
 * is answered by {@link probeNativeAvailability}. A probe that throws makes its
 * runtime unavailable-with-a-reason rather than disappearing from the list — a
 * picker that silently drops a broken runtime is how "it doesn't support that"
 * becomes a bug report.
 */
export async function probeSelectableRuntimes(options: {
  env?: Record<string, string | undefined>;
  pathEnv?: string;
  /** Test seam: skip the real native probe. */
  nativeAvailability?: () => Promise<Availability>;
  /** Test seam: skip the real binary scan. */
  detectTargets?: (
    pathEnv: string,
  ) => Promise<Array<{ id: AgentTarget; available: boolean; path?: string }>>;
} = {}): Promise<RuntimeChoice[]> {
  const env = options.env ?? process.env;
  const pathEnv = options.pathEnv ?? env.PATH ?? "";
  const nativeProbe = options.nativeAvailability ?? (() => probeNativeAvailability(env));
  const detectTargets = options.detectTargets ?? defaultDetectTargets;

  const [nativeAvailability, targets] = await Promise.all([
    nativeProbe().catch(
      (err: unknown): Availability => ({
        ok: false,
        reason: `the native probe failed: ${err instanceof Error ? err.message : String(err)}`,
      }),
    ),
    detectTargets(pathEnv).catch(() => [] as Array<{ id: AgentTarget; available: boolean; path?: string }>),
  ]);

  const byId = new Map(targets.map((entry) => [entry.id, entry]));
  const rows: RuntimeChoice[] = [
    {
      id: NATIVE_RUNTIME_ID,
      label: runtimeLabel(NATIVE_RUNTIME_ID),
      available: nativeAvailability.ok === true,
      ...(nativeAvailability.ok
        ? nativeAvailability.note
          ? { detail: nativeAvailability.note }
          : {}
        : { detail: nativeAvailability.reason ?? "unavailable" }),
      kind: "native",
    },
  ];
  for (const id of AGENT_TARGETS) {
    const found = byId.get(id);
    rows.push({
      id,
      label: runtimeLabel(id),
      available: found?.available ?? false,
      ...(found?.path ? { detail: found.path } : {}),
      kind: "target",
    });
  }
  return rows;
}

/** The PATH scan, behind a seam so `probeSelectableRuntimes` stays testable. */
async function defaultDetectTargets(
  pathEnv: string,
): Promise<Array<{ id: AgentTarget; available: boolean; path?: string }>> {
  const { detectAvailableAgents } = await import("./registry.js");
  return detectAvailableAgents(pathEnv);
}

/**
 * Normalize whatever a probe answered into full rows.
 *
 * A bare `{ id, available }` is a legitimate answer from a host that has not been
 * updated, and from every test written before the selection layer existed: the
 * label is derived, the detail falls back to the optional path, and a missing kind
 * is inferred from the id. An id that is not selectable is dropped — a surface
 * cannot be taught to offer a runtime the engine cannot resolve.
 */
export function normalizeChoices(choices: readonly PartialRuntimeChoice[]): RuntimeChoice[] {
  const rows: RuntimeChoice[] = [];
  for (const choice of choices) {
    if (!isRuntimeSelection(choice.id)) continue;
    const id = choice.id;
    const kind = choice.kind ?? (id === NATIVE_RUNTIME_ID ? "native" : "target");
    const detail = choice.detail ?? choice.path;
    rows.push({
      id,
      label: choice.label ?? runtimeLabel(id),
      available: choice.available,
      kind,
      ...(detail !== undefined ? { detail } : {}),
    });
  }
  return rows;
}

/**
 * The rows a picker should show: what this machine can actually run.
 *
 * Same policy the target-only picker had, now covering the runtime huginn owns:
 * available entries first; when nothing is available (or the probe failed), every
 * selectable runtime is shown as unavailable, because an empty modal explains
 * nothing.
 */
export function pickerRows(choices: readonly RuntimeChoice[]): RuntimeChoice[] {
  const available = choices.filter((choice) => choice.available);
  if (available.length > 0) return available;
  return [...choices];
}

/** Re-exported so callers validate against the same predicate the CLI uses. */
export { isRuntimeSelection, NATIVE_RUNTIME_ID };
export type { RuntimeSelection };
