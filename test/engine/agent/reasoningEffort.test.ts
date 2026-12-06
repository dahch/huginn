import { describe, expect, it } from "vitest";
import {
  NATIVE_REASONING_EFFORTS,
  nativeCatalog,
  reasoningEffortsFor,
  reasoningRequestFields,
} from "../../../src/engine/agent/native/provider.js";

describe("native thinking effort (ADR-80)", () => {
  it("offers effort levels only for the formats whose field it documents", () => {
    expect(reasoningEffortsFor("openai", "deepseek-chat")).toEqual([...NATIVE_REASONING_EFFORTS]);
    expect(reasoningEffortsFor("anthropic", "claude-opus-4-5")).toEqual([...NATIVE_REASONING_EFFORTS]);
    // The two formats huginn cannot honestly honour stay silent rather than
    // offering a control the endpoint would reject.
    expect(reasoningEffortsFor("google", "gemini-2.5-pro")).toBeUndefined();
    expect(reasoningEffortsFor("bedrock", "anthropic.claude")).toBeUndefined();
  });

  it("does not offer an effort to a model that takes none", () => {
    expect(reasoningEffortsFor("openai", "text-embedding-3-large")).toBeUndefined();
    expect(reasoningEffortsFor("openai", "whisper-1")).toBeUndefined();
  });

  it("maps the level to each provider's own field", () => {
    expect(reasoningRequestFields("openai", "high")).toEqual({ reasoning_effort: "high" });
    // Anthropic's knob is a budget, and huginn owns the mapping so one level
    // means one thing across providers.
    expect(reasoningRequestFields("anthropic", "low")).toEqual({
      thinking: { type: "enabled", budget_tokens: 2_048 },
    });
    expect(reasoningRequestFields("anthropic", "high")).toEqual({
      thinking: { type: "enabled", budget_tokens: 12_288 },
    });
  });

  it("drops an unknown or absent level instead of failing the model", () => {
    expect(reasoningRequestFields("openai", undefined)).toEqual({});
    expect(reasoningRequestFields("openai", "   ")).toEqual({});
    expect(reasoningRequestFields("openai", "turbo")).toEqual({});
    expect(reasoningRequestFields("google", "high")).toEqual({});
  });

  it("reports the levels in the catalog, next to the window", () => {
    const env = { OPENAI_API_KEY: "sk-test", HUGINN_HOME: "/nonexistent" };
    const catalog = nativeCatalog(env, { discovered: { openai: [{ id: "gpt-5.4" }] } as never });
    const entry = catalog.models.find((model) => model.id === "openai/gpt-5.4");
    expect(entry?.reasoningEfforts).toEqual([...NATIVE_REASONING_EFFORTS]);
    const embedding = catalog.models.find((model) => /embed/i.test(model.id));
    expect(embedding?.reasoningEfforts).toBeUndefined();
  });
});
