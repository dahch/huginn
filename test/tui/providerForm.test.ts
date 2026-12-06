import { describe, expect, it } from "vitest";
import {
  EMPTY_PROVIDER_DRAFT,
  PROVIDER_FORMATS,
  draftToConfigPatch,
  draftToProviderEntry,
  pendingFields,
  providerDraftProblems,
  validateField,
} from "../../src/tui/providerForm.js";
import { nativeCatalog } from "../../src/engine/agent/native/provider.js";

/** A draft that is complete and valid, so each test can break one field. */
function completeDraft() {
  return {
    ...EMPTY_PROVIDER_DRAFT,
    id: "gw",
    baseUrl: "https://gateway.internal/v1",
    format: "openai",
    auth: "env",
    apiKeyEnv: "GW_KEY",
    models: "big-model, small-model",
    discoverModels: "yes",
    contextWindow: "128000",
    label: "Internal gateway",
    apiKey: "",
  };
}

describe("provider wizard form", () => {
  it("asks the env variable only for env auth, and the key only for inline", () => {
    const envAuth = pendingFields(EMPTY_PROVIDER_DRAFT);
    expect(envAuth).toContain("apiKeyEnv");
    expect(envAuth).not.toContain("apiKey");
    const inline = pendingFields({ ...EMPTY_PROVIDER_DRAFT, auth: "inline" });
    expect(inline).toContain("apiKey");
    expect(inline).not.toContain("apiKeyEnv");
    const keyless = pendingFields({ ...EMPTY_PROVIDER_DRAFT, auth: "none" });
    expect(keyless).not.toContain("apiKey");
    expect(keyless).not.toContain("apiKeyEnv");
  });

  it("accepts the shapes the loader accepts and explains the ones it does not", () => {
    expect(validateField("id", "my_gw-2")).toBeUndefined();
    expect(validateField("id", "Bad Id")).toContain("lower-case");
    expect(validateField("baseUrl", "https://x/v1")).toBeUndefined();
    expect(validateField("baseUrl", "x/v1")).toContain("not a URL");
    expect(validateField("baseUrl", "ftp://x/v1")).toContain("http(s)");
    expect(validateField("format", "openai")).toBeUndefined();
    expect(validateField("format", "grpc")).toContain("one of");
    expect(validateField("contextWindow", "0")).toContain("positive");
    expect(validateField("contextWindow", "abc")).toContain("positive");
    expect(validateField("apiKeyEnv", "GW KEY")).toContain("variable name");
    expect(validateField("label", "")).toBeUndefined();
    expect(validateField("id", "")).toContain("required");
  });

  it("builds the same entry a hand edit would", () => {
    const entry = draftToProviderEntry(completeDraft());
    expect(entry).toEqual({
      baseUrl: "https://gateway.internal/v1",
      apiKeyEnv: "GW_KEY",
      models: ["big-model", "small-model"],
      contextWindow: 128000,
      label: "Internal gateway",
    });
  });

  it("omits what the defaults already mean", () => {
    const entry = draftToProviderEntry({
      ...EMPTY_PROVIDER_DRAFT,
      id: "local",
      baseUrl: "http://127.0.0.1:11434/v1",
      format: "openai",
      auth: "none",
      discoverModels: "yes",
    });
    // openai is the default format, discoverModels true is the default, and a
    // keyless provider carries no key fields at all.
    expect(entry).toEqual({ baseUrl: "http://127.0.0.1:11434/v1" });
  });

  it("validates through the loader it is writing for", () => {
    expect(providerDraftProblems(completeDraft())).toEqual([]);
    const bad = providerDraftProblems({ ...completeDraft(), baseUrl: "ftp://x" });
    expect(bad.join(" ")).toContain("http(s)");
  });

  it("merges into the existing providers instead of replacing them", () => {
    const patch = draftToConfigPatch(completeDraft(), {
      providers: { other: { baseUrl: "https://other/v1" } },
      thinker: "a/b",
    });
    const providers = patch.providers as Record<string, unknown>;
    expect(Object.keys(providers).sort()).toEqual(["gw", "other"]);
    expect(patch.thinker).toBeUndefined();
  });

  it("writes a provider the native catalog then offers", () => {
    // The end-to-end promise: what the wizard writes is what the runtime reads.
    const patch = draftToConfigPatch(completeDraft());
    const catalog = nativeCatalog({ GW_KEY: "sk-x", HUGINN_HOME: "/nonexistent" }, {
      config: patch.providers as never,
      discovered: {},
    });
    expect(catalog.models.some((model) => model.id === "gw/big-model")).toBe(true);
    expect(PROVIDER_FORMATS).toContain("openai");
  });
});
