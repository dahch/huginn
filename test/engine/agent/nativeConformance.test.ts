import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conformanceCases } from "../../../src/engine/agent/conformance";
import { createNativePort } from "../../../src/engine/agent/drivers/native";
import { ScriptedModel } from "./scriptedModel";

/**
 * The native runtime against the same driver-agnostic contract every other
 * runtime passes (`conformance.ts`). A driver that skips this suite is a driver
 * whose capabilities are a claim rather than a promise.
 */

const workspace = mkdtempSync(join(tmpdir(), "huginn-native-conformance-"));
mkdirSync(join(workspace, ".huginn"), { recursive: true });
writeFileSync(join(workspace, "spec.md"), "# spec\n");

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
  const cases = conformanceCases({ makePort });
  for (const testCase of cases) {
    it(testCase.name, async () => {
      await testCase.run();
    });
  }
});
