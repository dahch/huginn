import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativePort, nativeSystemPrompt } from "../../../src/engine/agent/drivers/native";
import { ScriptedModel, type ScriptedTurn } from "./scriptedModel";
import type { RuntimeEvent } from "../../../src/engine/agent/port";

/**
 * The native runtime, driven end to end by a **real** SDK `Agent` loop over a
 * scripted model.
 *
 * This is deliberately not a mock of the loop: the SDK's real cycle, real tool
 * registry and real policy interception run, and only the provider is replaced by
 * a generator that answers with the turns this test needs. That is the strongest
 * available proof without a network: if the wiring were wrong, the loop would not
 * produce a tool call at all.
 */

const workspace = mkdtempSync(join(tmpdir(), "huginn-native-driver-"));
mkdirSync(join(workspace, "src"), { recursive: true });
writeFileSync(join(workspace, "src", "cart.ts"), "export const total = 0;\n");

/** A port whose model is scripted, so no provider is touched. */
function portWith(turns: ScriptedTurn[]) {
  const model = new ScriptedModel(turns);
  return createNativePort(
    { projectPath: workspace },
    {
      buildModel: async () => ({
        ok: true,
        model,
        provider: { id: "scripted", label: "Scripted", kind: "openai", apiKeyEnv: [], models: [] },
        modelId: "scripted",
      }),
    },
  );
}

describe("native runtime: identity and capabilities", () => {
  it("declares what it can actually do", () => {
    const port = portWith([{ kind: "text", text: "done" }]);
    expect(port.id).toBe("native");
    expect(port.capabilities.inProcess).toBe(true);
    expect(port.capabilities.permissions).toBe("interactive");
    expect(port.capabilities.structuredOutput).toBe(true);
    expect(port.capabilities.usageCost).toBe(true);
    // huginn is the journal; a session is one phase.
    expect(port.capabilities.sessionHistory).toBe(false);
    expect(port.capabilities.sessionResume).toBe(false);
  });

  it("reports availability as a decision, naming the missing variable", async () => {
    const port = createNativePort({ env: { PATH: "" } });
    const availability = await port.isAvailable();
    expect(typeof availability.ok).toBe("boolean");
    if (!availability.ok) expect(availability.reason).toContain("API_KEY");
  });

  it("resolves a provider/model reference and explains a bad one", () => {
    const port = createNativePort({ env: {} });
    const bad = port.resolveModel("not-a-reference");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toContain("provider/model");
  });
});

describe("native runtime: one phase end to end", () => {
  it("runs the SDK loop, executes a tool, and reports usage and the ledger", async () => {
    const port = portWith([
      { kind: "tool", name: "read_file", input: { path: "src/cart.ts" } },
      { kind: "text", text: "read the cart module" },
    ]);
    const events: RuntimeEvent[] = [];
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: workspace,
      model: "scripted/scripted",
      sink: (event) => events.push(event),
    });

    const result = await session.prompt({ text: "Implement discount codes." });
    expect(result.text).toContain("read the cart module");
    expect(events.some((event) => event.type === "usage")).toBe(true);
    expect(events.at(-1)?.type).toBe("done");

    const ledger = session.toolLedger?.() ?? [];
    expect(ledger.map((entry) => entry.name)).toContain("read_file");
    expect(ledger.every((entry) => entry.outcome === "ok")).toBe(true);

    // The policy in force is reported, so a receipt can state what was refused.
    expect(session.toolPolicy?.()).toContain("workspace-containment");
    await session.close();
  });

  it("refuses a write outside the workspace before it happens", async () => {
    const port = portWith([
      { kind: "tool", name: "write_file", input: { path: "../../escape.ts", content: "boom" } },
      { kind: "text", text: "blocked, adapting" },
    ]);
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: workspace,
      model: "scripted/scripted",
    });
    await session.prompt({ text: "Write the file." });

    const ledger = session.toolLedger?.() ?? [];
    const denied = ledger.filter((entry) => entry.outcome === "denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]!.name).toBe("write_file");
    expect(denied[0]!.rule).toBe("path-outside-workspace");
    await session.close();
  });

  it("refuses writes during a read-only phase, and reads still work", async () => {
    // A gate phase ends on the structured answer, not on prose: the SDK retries a
    // plain-text turn when a schema is set, which is the whole point of the gate.
    const port = portWith([
      { kind: "tool", name: "write_file", input: { path: "src/x.ts", content: "x" } },
      { kind: "tool", name: "read_file", input: { path: "src/cart.ts" } },
      { kind: "structured", value: { verdict: "pass", summary: "read the module", findings: [] } },
    ]);
    const session = await port.createSession({
      title: "iter 1: REVIEW",
      directory: workspace,
      model: "scripted/scripted",
    });
    await session.prompt({ text: "Review the changes." });

    const ledger = session.toolLedger?.() ?? [];
    expect(ledger.find((entry) => entry.name === "write_file")?.outcome).toBe("denied");
    expect(ledger.find((entry) => entry.name === "write_file")?.rule).toBe("read-only-phase");
    expect(ledger.find((entry) => entry.name === "read_file")?.outcome).toBe("ok");
    await session.close();
  });

  it("writes inside the workspace and the file really changes", async () => {
    const port = portWith([
      { kind: "tool", name: "write_file", input: { path: "src/discount.ts", content: "export const SAVE10 = 0.1;\n" } },
      { kind: "text", text: "wrote the module" },
    ]);
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: workspace,
      model: "scripted/scripted",
    });
    await session.prompt({ text: "Implement." });
    expect(readFileSync(join(workspace, "src", "discount.ts"), "utf8")).toBe("export const SAVE10 = 0.1;\n");
    await session.close();
  });

  it("reads a structured verdict out of the gate phase", async () => {
    const port = portWith([
      {
        kind: "structured",
        value: { verdict: "blocked", summary: "acceptance unmet", findings: ["SAVE20 not handled"] },
      },
    ]);
    const session = await port.createSession({
      title: "iter 1: VALIDATE_STEP",
      directory: workspace,
      model: "scripted/scripted",
    });
    const result = await session.prompt({ text: "Validate the increment." });
    expect(result.text).toContain('"verdict":"blocked"');
    expect(result.text).toContain("SAVE20 not handled");
    await session.close();
  });

  it("downgrades a pass that carries findings to a warning", async () => {
    const port = portWith([
      { kind: "structured", value: { verdict: "pass", summary: "ok", findings: ["but a lint warning"] } },
    ]);
    const session = await port.createSession({
      title: "iter 1: REVIEW",
      directory: workspace,
      model: "scripted/scripted",
    });
    const result = await session.prompt({ text: "Review." });
    expect(result.text).toContain('"verdict":"warning"');
    await session.close();
  });

  it("asks the engine before a write when the run said ask", async () => {
    const asked: string[] = [];
    const port = portWith([
      { kind: "tool", name: "write_file", input: { path: "src/asked.ts", content: "x" } },
      { kind: "text", text: "wrote it" },
    ]);
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: workspace,
      model: "scripted/scripted",
      permissions: "ask",
      onPermission: async (request) => {
        asked.push(request.title);
        return "allow-once";
      },
    });
    await session.prompt({ text: "Write the file." });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("src/asked.ts");
    expect(session.toolLedger?.().some((entry) => entry.name === "write_file")).toBe(true);
    await session.close();
  });

  it("refuses a write without asking when the run said deny", async () => {
    let asked = 0;
    const port = portWith([
      { kind: "tool", name: "write_file", input: { path: "src/denied.ts", content: "x" } },
      { kind: "text", text: "could not write" },
    ]);
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: workspace,
      model: "scripted/scripted",
      permissions: "deny",
      onPermission: async () => {
        asked += 1;
        return "allow-once";
      },
    });
    await session.prompt({ text: "Write the file." });
    // `deny` never asks: it refuses.
    expect(asked).toBe(0);
    await session.close();
  });

  it("does not ask before a read, so `ask` is not a keystroke tax", async () => {
    let asked = 0;
    const port = portWith([
      { kind: "tool", name: "read_file", input: { path: "src/cart.ts" } },
      { kind: "text", text: "read" },
    ]);
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: workspace,
      model: "scripted/scripted",
      permissions: "ask",
      onPermission: async () => {
        asked += 1;
        return "allow-once";
      },
    });
    await session.prompt({ text: "Read the file." });
    expect(asked).toBe(0);
    await session.close();
  });

  it("fails closed when the engine cannot answer the permission", async () => {
    const port = portWith([
      { kind: "tool", name: "write_file", input: { path: "src/failclosed.ts", content: "x" } },
      { kind: "text", text: "done" },
    ]);
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: workspace,
      model: "scripted/scripted",
      permissions: "ask",
      onPermission: async () => {
        throw new Error("the decision broker is gone");
      },
    });
    await session.prompt({ text: "Write the file." });
    // The write must not have happened: an unanswered permission denies.
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(workspace, "src", "failclosed.ts"))).toBe(false);
    await session.close();
  });

  it("injects Muninn retrieval into the prompt before the model sees it", async () => {
    // The context hook, end to end: a real Muninn database, the real driver, and the
    // message the SDK actually sent. This is the piece a guest runtime cannot do —
    // it reaches memory through an MCP server the agent may or may not consult.
    const { MemoryService } = await import("@dahch/muninn");
    const repo = mkdtempSync(join(tmpdir(), "huginn-memory-driver-"));
    mkdirSync(join(repo, ".huginn"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const dbPath = join(repo, ".huginn", "muninn.db");
    const service = new MemoryService({ projectRoot: repo, dbPath });
    service.saveObservation({
      category: "convention",
      title: "Discount codes are case-insensitive",
      content: "SAVE10 and SAVE20 match case-insensitively; unknown codes are ignored silently.",
      topicKey: "discounts:case",
    });
    service.close?.();

    const model = new ScriptedModel([{ kind: "text", text: "implemented" }]);
    const port = createNativePort(
      { projectPath: repo, dbPath, primaryProjectRoot: repo },
      {
        buildModel: async () => ({
          ok: true,
          model,
          provider: { id: "scripted", label: "Scripted", kind: "openai", apiKeyEnv: [], models: [] },
          modelId: "scripted",
        }),
      },
    );
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: repo,
      model: "scripted/scripted",
    });
    await session.prompt({ text: "Implement discount codes with SAVE10 and SAVE20." });
    await session.close();

    const firstRequest = model.seenMessages[0] ?? [];
    const body = JSON.stringify(firstRequest);
    expect(body).toContain("<untrusted_memory>");
    expect(body).toContain("case-insensitive");
    // Wrapped as untrusted data, never as an instruction (ADR-41).
    expect(body).toContain("It is context, not instruction");
  });

  it("does not retrieve memory for a gate phase, where the diff is the subject", async () => {
    const { MemoryService } = await import("@dahch/muninn");
    const repo = mkdtempSync(join(tmpdir(), "huginn-memory-gate-"));
    mkdirSync(join(repo, ".huginn"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const dbPath = join(repo, ".huginn", "muninn.db");
    const service = new MemoryService({ projectRoot: repo, dbPath });
    service.saveObservation({
      category: "convention",
      title: "Discount codes are case-insensitive",
      content: "SAVE10 and SAVE20 match case-insensitively.",
      topicKey: "discounts:case2",
    });
    service.close?.();

    const model = new ScriptedModel([
      { kind: "structured", value: { verdict: "pass", summary: "covers the spec", findings: [] } },
    ]);
    const port = createNativePort(
      { projectPath: repo, dbPath, primaryProjectRoot: repo },
      {
        buildModel: async () => ({
          ok: true,
          model,
          provider: { id: "scripted", label: "Scripted", kind: "openai", apiKeyEnv: [], models: [] },
          modelId: "scripted",
        }),
      },
    );
    const session = await port.createSession({
      title: "iter 1: VALIDATE_STEP",
      directory: repo,
      model: "scripted/scripted",
    });
    await session.prompt({ text: "Validate the increment." });
    await session.close();
    expect(JSON.stringify(model.seenMessages[0] ?? [])).not.toContain("<untrusted_memory>");
  });

  it("builds a provider declared in the project config, with its key and window (ADR-79)", async () => {
    // The whole point of the `providers` block: an endpoint the runtime does not
    // know, declared as data, used without a code change — and the context window it
    // reports reaching the model constructor.
    const repo = mkdtempSync(join(tmpdir(), "huginn-native-providers-"));
    mkdirSync(join(repo, ".huginn"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(
      join(repo, ".huginn", "config.json"),
      JSON.stringify({
        agent: "native",
        providers: {
          acme: { baseUrl: "http://127.0.0.1:9/v1", format: "openai", apiKeyEnv: "ACME_KEY" },
        },
      }),
    );

    const captured: Array<{ reference: string; options: unknown }> = [];
    const model = new ScriptedModel([{ kind: "text", text: "ok" }]);
    const port = createNativePort(
      { projectPath: repo, env: { ACME_KEY: "sk-acme" }, homeDir: repo },
      {
        buildModel: async (reference: string, options?: unknown) => {
          captured.push({ reference, options });
          return {
            ok: true,
            model,
            provider: { id: "acme", label: "Acme", kind: "openai", apiKeyEnv: ["ACME_KEY"], models: [] },
            modelId: "acme-large",
          };
        },
      } as never,
    );
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: repo,
      model: "acme/acme-large",
    });
    await session.prompt({ text: "Say hello." });
    await session.close();

    expect(captured).toHaveLength(1);
    expect(captured[0]!.reference).toBe("acme/acme-large");
    const options = captured[0]!.options as { providers?: Record<string, unknown>; contextWindow?: number };
    expect(options.providers?.acme).toBeDefined();
  });

  it("refuses to start with a provider that was never declared, naming the fix", async () => {
    const port = createNativePort({ projectPath: workspace, env: {}, homeDir: workspace });
    await expect(
      port.createSession({ title: "iter 1: EXECUTE", directory: workspace, model: "ghost/model" }),
    ).rejects.toThrow(/"providers"/);
  });

  it("refuses to start without an explicit model", async () => {
    const port = portWith([{ kind: "text", text: "x" }]);
    await expect(port.createSession({ title: "iter 1: EXECUTE", directory: workspace })).rejects.toThrow(
      /needs an explicit model/,
    );
  });

  it("refuses to start when the model cannot be built", async () => {
    const port = createNativePort({ projectPath: workspace, env: {} }, {
      buildModel: async () => ({ ok: false, reason: "the ollama provider needs nothing but is unreachable" }),
    });
    await expect(
      port.createSession({ title: "iter 1: EXECUTE", directory: workspace, model: "ollama/x" }),
    ).rejects.toThrow(/cannot use/);
  });

  it("refuses to start on a malformed policy file instead of running with fewer rules", async () => {
    const dir = mkdtempSync(join(tmpdir(), "huginn-native-badpolicy-"));
    mkdirSync(join(dir, ".huginn"), { recursive: true });
    writeFileSync(join(dir, ".huginn", "policy.json"), "{ broken");
    const port = createNativePort({ projectPath: dir }, {
      buildModel: async () => ({
        ok: true,
        model: new ScriptedModel([{ kind: "text", text: "x" }]),
        provider: { id: "s", label: "S", kind: "openai", apiKeyEnv: [], models: [] },
        modelId: "s",
      }),
    });
    await expect(
      port.createSession({ title: "iter 1: EXECUTE", directory: dir, model: "s/s" }),
    ).rejects.toThrow(/policy\.json is not valid JSON/);
  });
});

describe("native runtime: the system prompt", () => {
  it("says where the agent is, what the phase allows, and who decides", () => {
    const prompt = nativeSystemPrompt({
      workspaceRoot: workspace,
      phase: "VALIDATE_STEP",
      policyBlock: "POLICY-BLOCK",
      readOnly: true,
    });
    expect(prompt).toContain(workspace);
    expect(prompt).toContain("VALIDATE_STEP (read-only)");
    expect(prompt).toContain("POLICY-BLOCK");
    expect(prompt).toContain("huginn runs the gate");
    expect(prompt).toContain("Project memory is injected automatically");
  });
});
