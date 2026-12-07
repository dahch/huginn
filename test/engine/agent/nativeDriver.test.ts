import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativePort, nativeSystemPrompt, withPhaseBudget } from "../../../src/engine/agent/drivers/native";
import { ScriptedModel, type ScriptedTurn } from "./scriptedModel";
import type { RuntimeEvent } from "../../../src/engine/agent/port";
import { CycleEngine } from "../../../src/engine/cycle";
import { LiveEngine } from "../../../src/engine/liveMode";
import { createRuntimeSink } from "../../../src/engine/runtimeEvents";
import { parseAuditGateVerdict } from "../../../src/engine/gate";
import { events } from "../../../src/engine/engineEvents";
import { git } from "../../../src/engine/diff";
import type { RunConfig } from "../../../src/config";
import type { Iteration } from "../../../src/plan/types";

/** A green audit report: the shared shape of a passing SECURE_CHECK / REVIEW. */
const GREEN_AUDIT = [
  "## Audit Report",
  "",
  "### Audit status: 🟢 PASS",
  "",
  "No blocking findings.",
].join("\n");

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
describe("native runtime: the prompt contract is honoured, not just declared", () => {
  /**
   * These three assertions are the regression guard for a real defect: the driver
   * read `sessionOptions` only, so `request.model`, `request.timeoutMs` and the
   * per-turn effort were silently dropped. Every other driver honours them, and a
   * cycle therefore ran `REVIEW` on the author's model while the console named a
   * model no request ever used.
   */

  it("uses the model the turn names, not only the one the session opened with", async () => {
    const models: string[] = [];
    const turns: ScriptedTurn[] = [{ kind: "text", text: "reviewed" }];
    const port = createNativePort(
      { projectPath: workspace },
      {
        buildModel: async (reference) => {
          models.push(reference);
          return {
            ok: true,
            model: new ScriptedModel([...turns]),
            provider: { id: "scripted", label: "Scripted", kind: "openai", apiKeyEnv: [], models: [] },
            modelId: reference,
          };
        },
      },
    );
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: workspace,
      model: "scripted/executor",
    });
    // The engine sends the judge's model on the REVIEW turn (ADR-80).
    await session.prompt({ text: "review it", model: "scripted/judge" });
    await session.close();

    expect(models).toContain("scripted/executor");
    expect(models).toContain("scripted/judge");
  });

  it("builds one model per reference, so a repeated turn does not rebuild it", async () => {
    const built: string[] = [];
    const port = createNativePort(
      { projectPath: workspace },
      {
        buildModel: async (reference) => {
          built.push(reference);
          return {
            ok: true,
            model: new ScriptedModel([{ kind: "text", text: "ok" }]),
            provider: { id: "scripted", label: "Scripted", kind: "openai", apiKeyEnv: [], models: [] },
            modelId: reference,
          };
        },
      },
    );
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: workspace,
      model: "scripted/executor",
    });
    await session.prompt({ text: "one", model: "scripted/judge" });
    await session.prompt({ text: "two", model: "scripted/judge" });
    await session.close();

    // The session's own model is built once, and the judge's once — not per turn.
    expect(built.filter((id) => id === "scripted/judge")).toHaveLength(1);
    expect(built.filter((id) => id === "scripted/executor")).toHaveLength(1);
  });

  it("fails the turn, naming it, when the turn's model cannot be built", async () => {
    const port = createNativePort(
      { projectPath: workspace },
      {
        buildModel: async (reference) =>
          reference === "scripted/judge"
            ? { ok: false as const, reason: "no credentials for that provider" }
            : {
                ok: true as const,
                model: new ScriptedModel([{ kind: "text", text: "ok" }]),
                provider: { id: "scripted", label: "Scripted", kind: "openai" as const, apiKeyEnv: [], models: [] },
                modelId: reference,
              },
      },
    );
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: workspace,
      model: "scripted/executor",
    });
    await expect(
      session.prompt({ text: "review", model: "scripted/judge" }),
    ).rejects.toThrow(/scripted\/judge.*no credentials/s);
    await session.close();
  });

  it("stops a turn that outlives its timeout, with a message that says so", async () => {
    // A model that never finishes: the loop awaits it forever unless the requested
    // wall clock aborts it. Before this, `phaseTimeoutMs` never reached the driver.
    class HangingModel extends ScriptedModel {
      // An async generator that yields nothing and never returns: the SDK loop
      // parks on it exactly as it would on a stalled provider socket.
      override async *stream(): AsyncIterable<never> {
        await new Promise((resolve) => setTimeout(resolve, 60_000));
      }
    }
    const port = createNativePort(
      { projectPath: workspace },
      {
        buildModel: async (reference) => ({
          ok: true,
          model: new HangingModel([]) as never,
          provider: { id: "scripted", label: "Scripted", kind: "openai", apiKeyEnv: [], models: [] },
          modelId: reference,
        }),
      },
    );
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: workspace,
      model: "scripted/slow",
    });
    await expect(session.prompt({ text: "work", timeoutMs: 40 })).rejects.toThrow(
      /timed out after 40ms/,
    );
    await session.close();
  });
});


describe("native runtime: a role's model actually reaches the provider", () => {
  it("builds the judge's model for the audits instead of reusing the executor's", async () => {
    // End-to-end through the real `CycleEngine` with the real native port: the
    // engine opens SECURE_CHECK and REVIEW with `models.judge`, and before this
    // fix the driver ignored `request.model` — so the judge's model was never
    // built at all and the author reviewed its own work (ADR-80 flattened).
    //
    // The assertion is on what the *provider seam* was asked to build, which is
    // the only place that can distinguish "the judge ran" from "the judge's name
    // was printed".
    const dir = mkdtempSync(join(tmpdir(), "huginn-native-roles-"));
    git(dir, ["init", "-q"]);
    const builtFor: string[] = [];
    const port = createNativePort(
      { projectPath: dir, env: { OPENAI_API_KEY: "k" } },
      {
        buildModel: async (reference) => {
          builtFor.push(reference);
          return {
            ok: true as const,
            model: new ScriptedModel([
              { kind: "structured", value: { verdict: "pass", summary: "ok", findings: [] } },
              { kind: "text", text: GREEN_AUDIT },
            ]) as never,
            provider: { id: "p", label: "P", kind: "openai" as const, apiKeyEnv: [], models: [] },
            modelId: reference,
          };
        },
      },
    );
    const cfg: RunConfig = {
      projectPath: dir,
      planPath: join(dir, "plan.md"),
      specPath: join(dir, "spec.md"),
      adrPath: join(dir, "adr.md"),
      thinker: "p/thinker",
      executor: "p/executor",
      judge: "p/judge",
      mode: "auto",
      permissions: "auto",
      maxRetries: 0,
      tui: false,
      port: 0,
      serverTimeoutMs: 1000,
      phaseTimeoutMs: 30_000,
      ignorePlanChanges: false,
      sandbox: false,
      profile: "quality",
    };
    const plan = {
      content: "# Plan\n",
      iterations: [{ index: 1, title: "Scaffold", prompt: "work", startLine: 1 } as Iteration],
    };
    const off = events.on("decision", () => {});
    try {
      const engine = new CycleEngine({ cfg, plan, runtime: port });
      await engine.run();
    } finally {
      off();
      rmSync(dir, { recursive: true, force: true });
    }

    // The executor's model is the session's seed; the judge's model can only come
    // from a turn naming it, which is exactly what used to be dropped.
    expect(builtFor).toContain("p/executor");
    expect(builtFor).toContain("p/judge");
    // The cache is per *session*, and the engine opens one session per phase, so
    // the two judge-owned audits build the judge model once each. Reuse within a
    // session is covered by the "one model per reference" case above; claiming
    // cross-phase reuse here would be claiming a cache this driver does not have.
    expect(builtFor.filter((id) => id === "p/judge").length).toBeGreaterThanOrEqual(1);
  }, 30_000);
});

describe("native runtime in the live console", () => {
  it("sends the live turn on the thinker's model, which the header shows", async () => {
    // The header paints `thinker/executor/judge` from the same `cfg` the live
    // engine reads. Before the per-turn fix the driver ignored `request.model`,
    // so the console could name the thinker and silently call the executor — the
    // exact mismatch the user saw in Command Code's usage table. This asserts on
    // the provider seam, which is the only place that can tell them apart.
    const builtFor: string[] = [];
    const port = createNativePort(
      { projectPath: workspace, env: { OPENAI_API_KEY: "k" } },
      {
        buildModel: async (reference) => {
          builtFor.push(reference);
          return {
            ok: true as const,
            model: new ScriptedModel([{ kind: "text", text: "live reply" }]) as never,
            provider: { id: "p", label: "P", kind: "openai" as const, apiKeyEnv: [], models: [] },
            modelId: reference,
          };
        },
      },
    );
    const live = new LiveEngine({
      cfg: {
        projectPath: workspace,
        planPath: join(workspace, "plan.md"),
        specPath: join(workspace, "spec.md"),
        adrPath: join(workspace, "adr.md"),
        thinker: "p/thinker",
        executor: "p/executor",
        judge: "p/judge",
        mode: "auto",
        permissions: "auto",
        maxRetries: 0,
        tui: false,
        port: 0,
        serverTimeoutMs: 1000,
        phaseTimeoutMs: 10_000,
        ignorePlanChanges: false,
        sandbox: false,
      },
      runtime: port,
    });
    try {
      const reply = await live.chat("hola");
      expect(reply).toContain("live reply");
    } finally {
      await live.requestAbort();
    }
    // `sendBody` asks for the thinker's model; the driver must build that one.
    expect(builtFor).toContain("p/thinker");
  }, 20_000);
});


describe("native runtime: a phase reports what it is doing while it does it", () => {
  it("streams tool activity, not only the final text", async () => {
    // The run console's "live agent output" panel is fed by `phaseStream`, and the
    // driver used to emit a tool event **only when the policy denied the call**.
    // A phase that read, edited and ran commands therefore showed a blank panel
    // for minutes — indistinguishable from a hang — and then one burst of prose.
    // The ledger is the one path every call takes, so the pair is emitted there.
    const dir = mkdtempSync(join(tmpdir(), "huginn-native-stream-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
    const port = createNativePort(
      { projectPath: dir, env: { OPENAI_API_KEY: "k" } },
      {
        buildModel: async (reference) => ({
          ok: true as const,
          model: new ScriptedModel([
            { kind: "tool", name: "read_file", input: { path: "src/a.ts" } },
            { kind: "text", text: "done reading" },
          ]) as never,
          provider: { id: "p", label: "P", kind: "openai" as const, apiKeyEnv: [], models: [] },
          modelId: reference,
        }),
      },
    );

    // The console path, end to end: driver → sink → the two surfaces it feeds.
    // The panel (`phaseStream`) now carries only the phase's own prose; the calls
    // go to the log tail, which already timestamps them.
    const streamed: string[] = [];
    const logged: string[] = [];
    const off = events.on("phaseStream", (event) => streamed.push(event.text));
    const offLog = events.on("log", (event) => logged.push(event.message));
    try {
      const session = await port.createSession({
        title: "iter 1: EXECUTE",
        directory: dir,
        model: "p/x",
        sink: createRuntimeSink({ streaming: true }),
      });
      try {
        await session.prompt({ text: "read it" });
      } finally {
        await session.close();
      }
    } finally {
      off();
      offLog();
      rmSync(dir, { recursive: true, force: true });
    }

    // The call is announced, with its detail, in the LOG…
    const logText = logged.join("\n");
    expect(logText).toContain("⚡ [tool: read_file] src/a.ts");
    // …and the panel keeps what only it can show: the phase's prose.
    const panel = streamed.join("");
    expect(panel).toContain("done reading");
    expect(panel).not.toContain("tool: read_file");
  }, 20_000);
});


describe("native runtime: prose blocks do not run together", () => {
  it("starts a new paragraph when a turn speaks again after a tool call", async () => {
    // A real turn is several content blocks — answer, tool call, answer again —
    // and the provider's deltas carry no separator between them. The console used
    // to receive `…related files.` immediately followed by `Now I'll implement…`,
    // which reads as one broken sentence. Each prose block after the first opens a
    // paragraph of its own.
    const dir = mkdtempSync(join(tmpdir(), "huginn-native-prose-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
    const port = createNativePort(
      { projectPath: dir, env: { OPENAI_API_KEY: "k" } },
      {
        buildModel: async (reference) => ({
          ok: true as const,
          model: new ScriptedModel([
            // Narration and the tool call in one turn, then the follow-up prose:
            // exactly the two prose blocks the console used to glue together.
            { kind: "textAndTool", text: "I'll inspect the files.", name: "read_file", input: { path: "src/a.ts" } },
            { kind: "text", text: "Now I'll make the change." },
          ]) as never,
          provider: { id: "p", label: "P", kind: "openai" as const, apiKeyEnv: [], models: [] },
          modelId: reference,
        }),
      },
    );
    const streamed: string[] = [];
    const off = events.on("phaseStream", (event) => streamed.push(event.text));
    try {
      const session = await port.createSession({
        title: "iter 1: EXECUTE",
        directory: dir,
        model: "p/x",
        sink: createRuntimeSink({ streaming: true }),
      });
      try {
        await session.prompt({ text: "go" });
      } finally {
        await session.close();
      }
    } finally {
      off();
      rmSync(dir, { recursive: true, force: true });
    }

    const prose = streamed.join("");
    // The two answers must not be adjacent: a paragraph break separates them.
    expect(prose).toContain("I'll inspect the files.");
    expect(prose).toContain("Now I'll make the change.");
    expect(prose).not.toContain("files.Now");
    expect(prose).toMatch(/files\.[\s\S]*\n\n[\s\S]*Now/);
  }, 20_000);
});


describe("native runtime: a retried turn does not inherit the failed one", () => {
  it("starts each prompt with a clean conversation", async () => {
    // Found live: a REVIEW that hit an empty tool result retried four times and
    // every attempt failed with the SAME toolUseId, because the SDK Agent
    // accumulates `messages` across stream() calls and the driver kept the same
    // agent for the session. The engine retries inside one session, and this
    // driver declares `sessionHistory: false` — a phase is one self-contained
    // prompt, so a retry must not replay the previous attempt.
    const dir = mkdtempSync(join(tmpdir(), "huginn-native-retry-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;");
    const seenMessageCounts: number[] = [];
    // One text turn per prompt keeps the two openings aligned: with a tool turn the
    // first prompt makes two model calls and the second makes one, which would
    // compare a turn's second call against its first.
    // Three plain turns. `ScriptedModel` repeats its last turn past the script, so
    // every prompt resolves and the sequence below is purely about the history the
    // driver hands the model.
    const model = new ScriptedModel([{ kind: "text", text: "an attempt" }]);
    // One model call per scripted turn, so the counts below are per turn: the
    // first is turn 1's opening history, the second is turn 2's.
    const originalStream = model.stream.bind(model);
    model.stream = ((messages: never, options?: never) => {
      seenMessageCounts.push((messages as unknown as unknown[]).length);
      return originalStream(messages, options);
    }) as typeof model.stream;

    const port = createNativePort(
      { projectPath: dir, env: { OPENAI_API_KEY: "k" } },
      {
        buildModel: async (reference) => ({
          ok: true as const,
          model: model as never,
          provider: { id: "p", label: "P", kind: "openai" as const, apiKeyEnv: [], models: [] },
          modelId: reference,
        }),
      },
    );
    const session = await port.createSession({ title: "iter 1: REVIEW", directory: dir, model: "p/x" });
    try {
      for (const turn of ["first", "second", "third"]) {
        await session.prompt({ text: turn }).catch(() => undefined);
      }
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // Every turn starts from a one-message baseline. Without the reset the history
    // accumulates as 1, 1, 2, 2, 3, 3 … — which is how the live REVIEW replayed the
    // same poisoned tool result four times, failing with the SAME toolUseId.
    expect(seenMessageCounts.length).toBeGreaterThanOrEqual(3);
    expect(seenMessageCounts.every((count) => count === 1)).toBe(true);
  }, 20_000);
});


describe("native runtime: a structured verdict reaches the gate it was written for", () => {
  it("carries an Audit status marker so an audit gate can read it", async () => {
    // Found live: a SECURE_CHECK answered `{"verdict":"pass"}` in the forced schema,
    // and the run recorded it as BLOCKED. The gate reads `### Audit status:`; the
    // native driver only appended a ```json block, so `parseAuditStatus` returned
    // null and `gateDecision` failed closed. The structured answer is authoritative
    // (verdict.ts says "the gate reads the tool call, not the paragraph"), so the
    // report must state it in the marker the gate already understands.
    const dir = mkdtempSync(join(tmpdir(), "huginn-native-gate-"));
    const port = createNativePort(
      { projectPath: dir, env: { OPENAI_API_KEY: "k" } },
      {
        buildModel: async (reference) => ({
          ok: true as const,
          model: new ScriptedModel([
            { kind: "structured", value: { verdict: "pass", summary: "no findings", findings: [] } },
          ]) as never,
          provider: { id: "p", label: "P", kind: "openai" as const, apiKeyEnv: [], models: [] },
          modelId: reference,
        }),
      },
    );
    const session = await port.createSession({ title: "iter 1: SECURE_CHECK", directory: dir, model: "p/x" });
    let text = "";
    try {
      text = (await session.prompt({ text: "audit it" })).text;
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // The marker the gate parses must be present, and must say what the schema said.
    expect(parseAuditGateVerdict(text)).toBe("pass");
  }, 20_000);
});


describe("native runtime: an escalated verdict explains itself", () => {
  it("says why a pass that carries findings was recorded as a warning", async () => {
    // Found live: a VALIDATE_STEP answered {"verdict":"pass"} with one minor finding,
    // the gate recorded WARNING (correctly — a pass with problems is a warning), and
    // the report gave no reason at all. From outside it looked like the engine
    // disagreeing with the model for no reason.
    const dir = mkdtempSync(join(tmpdir(), "huginn-native-escalate-"));
    const port = createNativePort(
      { projectPath: dir, env: { OPENAI_API_KEY: "k" } },
      {
        buildModel: async (reference) => ({
          ok: true as const,
          model: new ScriptedModel([
            {
              kind: "structured",
              value: {
                verdict: "pass",
                summary: "all criteria exercised",
                findings: ["[MINOR] one extra test beyond the criteria"],
              },
            },
          ]) as never,
          provider: { id: "p", label: "P", kind: "openai" as const, apiKeyEnv: [], models: [] },
          modelId: reference,
        }),
      },
    );
    const session = await port.createSession({ title: "iter 1: VALIDATE_STEP", directory: dir, model: "p/x" });
    let text = "";
    try {
      text = (await session.prompt({ text: "audit it" })).text;
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // The gate reads WARNING…
    expect(parseAuditGateVerdict(text)).toBe("warning");
    // …and the report says why, in the same breath.
    expect(text).toContain("Why this is WARNING and not PASS");
    // Exactly one marker: the parser reads the first `### Audit status:`, so a
    // second one would make it pick a verdict by accident.
    expect((text.match(/### Audit status:/g) ?? []).length).toBe(1);
    expect(text).toMatch(/declared `pass` but listed 1 finding/);
  }, 20_000);
});

describe("native runtime: a timed-out turn releases the agent", () => {
  it("lets the next prompt run after a timeout instead of failing with a busy agent", async () => {
    // Found live: a turn timed out after 1 200 000 ms and the very next attempt died
    // with "Agent is already processing an invocation" — forever, because the SDK
    // holds an invocation lock it clears in the generator's `finally`, and winning a
    // Promise.race by rejecting leaves that generator parked.
    class HangingOnce extends ScriptedModel {
      private first = true;
      override async *stream(messages: never, options?: never): AsyncIterable<any> {
        if (this.first) {
          this.first = false;
          // A real provider stream ends when the SDK cancels it; a promise that
          // ignores the signal would hang past the fix and prove nothing.
          await new Promise<void>((_, reject) => {
            const timer = setTimeout(() => reject(new Error("never cancelled")), 60_000);
            (options as { cancelSignal?: AbortSignal } | undefined)?.cancelSignal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new Error("cancelled"));
              },
              { once: true },
            );
          });
          return;
        }
        yield* super.stream(messages, options);
      }
    }
    const model = new HangingOnce([{ kind: "text", text: "second turn works" }]);
    const port = createNativePort(
      { projectPath: workspace, env: { OPENAI_API_KEY: "k" } },
      {
        buildModel: async (reference) => ({
          ok: true as const,
          model: model as never,
          provider: { id: "p", label: "P", kind: "openai" as const, apiKeyEnv: [], models: [] },
          modelId: reference,
        }),
      },
    );
    // EXECUTE, not REVIEW: a gate phase forces a structured answer, and this test is
    // about the invocation lock, not about the schema.
    const session = await port.createSession({
      title: "iter 1: EXECUTE",
      directory: workspace,
      model: "p/x",
    });
    try {
      await expect(session.prompt({ text: "first", timeoutMs: 40 })).rejects.toThrow(/timed out/);
      // The retry must be able to start: no "already processing an invocation".
      const second = await session.prompt({ text: "second", timeoutMs: 5_000 });
      expect(second.text).toContain("second turn works");
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe("native runtime: the phase budget is a default, not a rule", () => {
  it("lets a project raise what the engine assumes a phase needs", () => {
    // A fixed ceiling is a guess: right for a small repository, wrong for a large
    // one. It is therefore ordinary policy with a default, and a project that
    // needs more says so.
    expect(withPhaseBudget(undefined, "DOC_SYNC")).toEqual({ maxToolCallsPerPhase: 80 });
    expect(withPhaseBudget({}, "DOC_SYNC")).toEqual({ maxToolCallsPerPhase: 80 });
    // The project wins, in both directions.
    expect(withPhaseBudget({ maxToolCallsPerPhase: 500 }, "DOC_SYNC")).toEqual({ maxToolCallsPerPhase: 500 });
    expect(withPhaseBudget({ maxToolCallsPerPhase: 5 }, "DOC_SYNC")).toEqual({ maxToolCallsPerPhase: 5 });
    // Phases with no default inherit the project unchanged: bounding EXECUTE or
    // REVIEW would cut real work.
    expect(withPhaseBudget({}, "EXECUTE")).toEqual({});
    expect(withPhaseBudget({ denyCommands: ["rm"] }, "REVIEW")).toEqual({ denyCommands: ["rm"] });
  });
});
