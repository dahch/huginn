import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conformanceCases } from "../../../src/engine/agent/conformance";
import { createNativePort } from "../../../src/engine/agent/drivers/native";
import type { RuntimePort } from "../../../src/engine/agent/port";
import { ScriptedModel } from "./scriptedModel";

/**
 * The native runtime against the same driver-agnostic contract every other
 * runtime passes (`conformance.ts`). A driver that skips this suite is a driver
 * whose capabilities are a claim rather than a promise.
 */

const workspace = mkdtempSync(join(tmpdir(), "huginn-native-conformance-"));
mkdirSync(join(workspace, ".huginn"), { recursive: true });
writeFileSync(join(workspace, "spec.md"), "# spec\n");

/** A port that records the model each turn asked for, over the scripted model. */
function makeRecordingPort(): { port: RuntimePort; asked: string[] } {
  const asked: string[] = [];
  const port = createNativePort(
    {
      projectPath: workspace,
      env: { OPENAI_API_KEY: "conformance-key" },
      defaultModel: "scripted/session",
    },
    {
      buildModel: async (reference) => {
        asked.push(reference);
        return {
          ok: true,
          model: new ScriptedModel([{ kind: "text", text: "ok" }]),
          provider: { id: "scripted", label: "Scripted", kind: "openai", apiKeyEnv: [], models: [] },
          modelId: reference,
        };
      },
    },
  );
  return { port, asked };
}

/** A port whose turns park forever, so only a real timeout can settle them. */
function makeHangingPort(): RuntimePort {
  class HangingModel extends ScriptedModel {
    override async *stream(): AsyncIterable<never> {
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    }
  }
  return createNativePort(
    { projectPath: workspace, env: { OPENAI_API_KEY: "conformance-key" }, defaultModel: "scripted/slow" },
    {
      buildModel: async (reference) => ({
        ok: true,
        model: new HangingModel([]) as never,
        provider: { id: "scripted", label: "Scripted", kind: "openai", apiKeyEnv: [], models: [] },
        modelId: reference,
      }),
    },
  );
}

/** A port that records the effort the provider actually received. */
function makeEffortRecordingPort(): { port: RuntimePort; efforts: string[] } {
  const efforts: string[] = [];
  const port = createNativePort(
    {
      projectPath: workspace,
      env: { OPENAI_API_KEY: "conformance-key" },
      defaultModel: "scripted/session",
    },
    {
      buildModel: async (reference, opts) => {
        // The native driver bakes the level into the provider construction, so
        // "the effort reached the model" is exactly "this was built with it".
        if (opts?.reasoning !== undefined) efforts.push(opts.reasoning);
        return {
          ok: true,
          model: new ScriptedModel([{ kind: "text", text: "ok" }]),
          provider: { id: "scripted", label: "Scripted", kind: "openai", apiKeyEnv: [], models: [] },
          modelId: reference,
        };
      },
    },
  );
  return { port, efforts };
}

/** A port whose first turn calls a tool, so tool reporting can be asserted. */
function makeToolCallingPort(): RuntimePort {
  return createNativePort(
    { projectPath: workspace, env: { OPENAI_API_KEY: "conformance-key" }, defaultModel: "scripted/tools" },
    {
      buildModel: async (reference) => ({
        ok: true,
        model: new ScriptedModel([
          { kind: "tool", name: "read_file", input: { path: "spec.md" } },
          { kind: "text", text: "ok" },
        ]),
        provider: { id: "scripted", label: "Scripted", kind: "openai", apiKeyEnv: [], models: [] },
        modelId: reference,
      }),
    },
  );
}

function makePort() {
  return createNativePort(
    {
      projectPath: workspace,
      // A catalog that answers regardless of the machine's credentials: conformance
      // asks whether the port can *describe* itself, not whether this box is billed.
      env: { OPENAI_API_KEY: "conformance-key" },
      defaultModel: "scripted/scripted",
    },
    {
      // The contract suite exercises the port's lifecycle, not a provider: a
      // scripted model keeps it offline and deterministic.
      buildModel: async () => ({
        ok: true,
        model: new ScriptedModel([{ kind: "text", text: "pong" }]),
        provider: { id: "scripted", label: "Scripted", kind: "openai", apiKeyEnv: [], models: [] },
        modelId: "scripted",
      }),
    },
  );
}

describe("native runtime conformance", () => {
  const cases = conformanceCases({
    makePort,
    makeRecordingPort,
    makeHangingPort,
    makeEffortRecordingPort,
    makeToolCallingPort,
  });
  for (const testCase of cases) {
    it(testCase.name, async () => {
      await testCase.run();
    });
  }
});
