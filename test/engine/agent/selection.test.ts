import { describe, expect, it } from "vitest";
import {
  pickerRows,
  probeSelectableRuntimes,
  runtimeLabel,
  selectableRuntimes,
} from "../../../src/engine/agent/selection";
import {
  AGENT_TARGETS,
  NATIVE_RUNTIME_ID,
  RUNTIME_IDS,
  runtimeIdForTarget,
  type AgentTarget,
} from "../../../src/agents/integrator";
import { isRuntimeSelection } from "../../../src/engine/agent/registry";
import type { Availability } from "../../../src/engine/agent/port";

/**
 * The layer that was missing (ADR-77).
 *
 * Every surface that could execute a cycle validated against `AgentTarget` — the
 * thirteen **provisioning** destinations — so `native`, which has no CLI and no MCP
 * file to write, was invisible or rejected: `/agent native` said "unknown agent
 * target", the live picker built its rows from `AGENT_TARGETS`, and `huginn init`
 * refused the flag. These cases pin the layer that answers the question those
 * surfaces actually ask.
 */

describe("selectable runtimes", () => {
  it("lists native first, then every provisioning target", () => {
    const all = selectableRuntimes();
    expect(all[0]).toBe(NATIVE_RUNTIME_ID);
    expect(all).toHaveLength(AGENT_TARGETS.length + 1);
    for (const target of AGENT_TARGETS) expect(all).toContain(target);
  });

  it("agrees with the runtime catalog, so no surface can invent a fourth answer", () => {
    // Every selectable value resolves to a runtime the engine can execute: native
    // is its own, and each provisioning target maps onto its driver (the CLI-only
    // ones onto the configured `generic` bridge).
    for (const id of selectableRuntimes()) {
      const runtimeId = id === NATIVE_RUNTIME_ID ? NATIVE_RUNTIME_ID : runtimeIdForTarget(id as AgentTarget);
      expect(RUNTIME_IDS).toContain(runtimeId);
    }
    // `generic` is a bridge, never something a user selects by name.
    expect(selectableRuntimes()).not.toContain("generic");
  });

  it("validates native through the same predicate the CLI uses", () => {
    expect(isRuntimeSelection("native")).toBe(true);
    expect(isRuntimeSelection("opencode")).toBe(true);
    expect(isRuntimeSelection("nonsense")).toBe(false);
    expect(isRuntimeSelection("")).toBe(false);
  });

  it("labels native and the targets without falling back to the raw id", () => {
    expect(runtimeLabel("native")).toContain("huginn owns the loop");
    expect(runtimeLabel("opencode")).toBe("OpenCode");
    expect(runtimeLabel("claude")).toContain("Claude");
  });
});

describe("availability probing", () => {
  const detectTargets = async (): Promise<Array<{ id: AgentTarget; available: boolean; path?: string }>> => [
    { id: "opencode", available: true, path: "/usr/local/bin/opencode" as unknown as string },
    { id: "claude", available: false },
  ];

  it("includes native in the list even when its probe fails", async () => {
    const rows = await probeSelectableRuntimes({
      nativeAvailability: async () => ({ ok: false, reason: "no provider has credentials" }),
      detectTargets,
    });
    const native = rows.find((row) => row.id === "native")!;
    expect(native).toBeDefined();
    expect(native.available).toBe(false);
    expect(native.kind).toBe("native");
    // The reason travels: a picker that drops a broken runtime is how a bug report
    // becomes "it doesn't support that".
    expect(native.detail).toContain("no provider has credentials");
  });

  it("reports native available with the models it can actually build", async () => {
    const rows = await probeSelectableRuntimes({
      nativeAvailability: async () => ({ ok: true, note: "7 model(s) across the configured providers" }),
      detectTargets,
    });
    const native = rows.find((row) => row.id === "native")!;
    expect(native.available).toBe(true);
    expect(native.detail).toContain("7 model(s)");
  });

  it("never throws when a probe throws, and keeps the row", async () => {
    const rows = await probeSelectableRuntimes({
      nativeAvailability: async () => {
        throw new Error("the SDK exploded");
      },
      detectTargets: async () => {
        throw new Error("PATH is gone");
      },
    });
    expect(rows).toHaveLength(selectableRuntimes().length);
    expect(rows[0]!.available).toBe(false);
    expect(rows[0]!.detail).toContain("probe failed");
  });

  it("carries the resolved binary path for a target", async () => {
    const rows = await probeSelectableRuntimes({
      nativeAvailability: async () => ({ ok: true }),
      detectTargets,
    });
    const opencode = rows.find((row) => row.id === "opencode")!;
    expect(opencode.available).toBe(true);
    expect(opencode.detail).toBe("/usr/local/bin/opencode");
    expect(opencode.kind).toBe("target");
  });

  it("probes the real machine without throwing", async () => {
    // No seam: the same call the picker makes. It must answer, not explode, on a
    // box with neither credentials nor a native SDK in the cache.
    const rows = await probeSelectableRuntimes({ pathEnv: "" });
    expect(rows).toHaveLength(selectableRuntimes().length);
    for (const row of rows) expect(typeof row.available).toBe("boolean");
  });
});

describe("picker rows", () => {
  const choice = (id: string, available: boolean) => ({
    id: id as never,
    label: id,
    available,
    kind: "target" as const,
  });

  it("shows available runtimes only, native included", () => {
    const rows = pickerRows([choice("native", true), choice("opencode", true), choice("claude", false)]);
    expect(rows.map((row) => row.id)).toEqual(["native", "opencode"]);
  });

  it("falls back to the whole list when nothing is available, so the modal explains itself", () => {
    const rows = pickerRows([choice("native", false), choice("opencode", false)]);
    expect(rows).toHaveLength(2);
  });
});
