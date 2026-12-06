import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allProviders,
  apiKeyFrom,
  baseUrlFor,
  configuredProviders,
  contextWindowFor,
  declaredProvider,
  discoverableProviders,
  discoveredModels,
  explainModelReference,
  nativeCatalog,
  normalizeProviderConfig,
  providerConfigProblems,
  PROVIDERS,
  resolveProvider,
} from "../../../src/engine/agent/native/provider";

/**
 * Provider configuration (ADR-79).
 *
 * The native runtime ships no provider of its own, so every provider is either a
 * built-in preset or something the user declared. These cases pin the declaration
 * itself: the OpenAI wire format is the default, a malformed entry is reported with
 * a path instead of silently dropped, discovery reads the context window out of
 * every spelling a real gateway sends, and a declared assumption never overrides a
 * number the provider actually stated.
 */

const emptyHome = mkdtempSync(join(tmpdir(), "huginn-prov-nohome-"));

describe("declaring a provider", () => {
  it("turns a config entry into a usable spec, OpenAI format by default", () => {
    const specs = configuredProviders({
      mygateway: { baseUrl: "https://gateway.internal/v1", apiKeyEnv: "MY_KEY" },
    });
    expect(specs).toHaveLength(1);
    const spec = specs[0]!;
    expect(spec.id).toBe("mygateway");
    expect(spec.kind).toBe("openai");
    expect(spec.baseUrl).toBe("https://gateway.internal/v1");
    expect(spec.apiKeyEnv).toEqual(["MY_KEY"]);
    expect(spec.keyless).toBe(false);
    expect(spec.configured).toBe(true);
  });

  it("honours every format the SDK can build", () => {
    for (const format of ["openai", "anthropic", "google", "bedrock"] as const) {
      const [spec] = configuredProviders({ gw: { baseUrl: "https://x/v1", format } });
      expect(spec?.kind).toBe(format);
    }
  });

  it("treats an endpoint with no key as a local server", () => {
    const [spec] = configuredProviders({ local: { baseUrl: "http://127.0.0.1:8080/v1" } });
    expect(spec?.keyless).toBe(true);
  });

  it("resolves a configured provider before a built-in of the same name", () => {
    const config = { openai: { baseUrl: "https://proxy.internal/v1", apiKeyEnv: "PROXY_KEY" } };
    const spec = resolveProvider("openai", {}, config)!;
    expect(spec.baseUrl).toBe("https://proxy.internal/v1");
    // The built-in is still there for every other name.
    expect(resolveProvider("anthropic", {}, config)?.id).toBe("anthropic");
  });

  it("lists configured providers before the presets", () => {
    const all = allProviders({ mine: { baseUrl: "https://x/v1" } });
    expect(all[0]!.id).toBe("mine");
    expect(all.map((spec) => spec.id)).toContain("anthropic");
    // A configured name replaces the preset of the same name rather than duplicating it.
    const replaced = allProviders({ ollama: { baseUrl: "http://10.0.0.5:11434/v1" } });
    expect(replaced.filter((spec) => spec.id === "ollama")).toHaveLength(1);
    expect(replaced.find((spec) => spec.id === "ollama")!.baseUrl).toBe("http://10.0.0.5:11434/v1");
  });

  it("still honours the environment-only escape hatch", () => {
    const spec = declaredProvider("legacy", {
      HUGINN_NATIVE_PROVIDERS: "legacy",
      LEGACY_BASE_URL: "https://legacy/v1",
    })!;
    expect(spec.kind).toBe("openai");
    expect(spec.baseUrl).toBe("https://legacy/v1");
  });

  it("keeps an inline key off the spec until it is asked for", () => {
    const [spec] = configuredProviders({ gw: { baseUrl: "https://x/v1", apiKey: "sk-inline" } });
    expect(spec?.keyless).toBe(false);
    expect(apiKeyFrom(spec!, {})).toBe("sk-inline");
  });
});

describe("validating the providers block", () => {
  it("accepts what it should", () => {
    expect(
      providerConfigProblems({
        gw: {
          baseUrl: "https://x/v1",
          format: "openai",
          apiKeyEnv: "K",
          label: "GW",
          models: ["a"],
          discoverModels: true,
          contextWindow: 128000,
          contextWindowByModel: { a: 32000 },
        },
      }),
    ).toEqual([]);
    // An absent block is not a problem.
    expect(providerConfigProblems(undefined)).toEqual([]);
  });

  it("reports a missing or malformed baseUrl with the provider path", () => {
    const problems = providerConfigProblems({ gw: {}, other: { baseUrl: "not a url" } });
    expect(problems.some((p) => p.includes('providers["gw"].baseUrl is required'))).toBe(true);
    expect(problems.some((p) => p.includes("is not a URL"))).toBe(true);
  });

  it("refuses a non-http scheme, because a provider is a network endpoint", () => {
    const problems = providerConfigProblems({ gw: { baseUrl: "file:///etc/passwd" } });
    expect(problems.some((p) => p.includes("must be http(s)"))).toBe(true);
  });

  it("reports an unknown key instead of ignoring a typo", () => {
    const problems = providerConfigProblems({ gw: { baseUrl: "https://x/v1", apiKye: "typo" } });
    expect(problems.some((p) => p.includes('unknown key "apiKye"'))).toBe(true);
  });

  it("reports a bad id, a bad format and bad model metadata", () => {
    const problems = providerConfigProblems({
      "Bad Id!": { baseUrl: "https://x/v1" },
      gw: { baseUrl: "https://x/v1", format: "grpc", models: [1], contextWindow: 0, discoverModels: "yes" },
    });
    expect(problems.some((p) => p.includes("lowercase letters"))).toBe(true);
    expect(problems.some((p) => p.includes("format must be one of"))).toBe(true);
    expect(problems.some((p) => p.includes("models must be an array of strings"))).toBe(true);
    expect(problems.some((p) => p.includes("contextWindow must be a positive integer"))).toBe(true);
    expect(problems.some((p) => p.includes("discoverModels must be true or false"))).toBe(true);
  });

  it("reports the whole block when it is not an object", () => {
    expect(providerConfigProblems(["nope"])[0]).toContain('"providers" must be an object');
  });

  it("normalizes only what it can, so a bad entry never reaches the driver", () => {
    const normalized = normalizeProviderConfig({
      good: { baseUrl: "https://x/v1", contextWindow: 1000 },
      "bad id": { baseUrl: "https://y/v1" },
      broken: { baseUrl: "" },
      nokey: 42,
    });
    expect(Object.keys(normalized)).toEqual(["good"]);
    expect(normalized.good?.contextWindow).toBe(1000);
  });
});

describe("auto-discovery", () => {
  const spec = {
    id: "gw",
    label: "GW",
    kind: "openai" as const,
    apiKeyEnv: ["GW_KEY"],
    baseUrl: "https://gateway.internal/v1",
    models: [],
  };

  it("reads the context window from every spelling a gateway is known to send", async () => {
    const originals = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({
        data: [
          { id: "a", context_length: 131072 },
          { id: "b", context_window: 64000 },
          { id: "c", max_model_len: 32768 },
          { id: "d", top_provider: { context_length: 200000 } },
          { id: "e", meta: { n_ctx_train: 8192 } },
          { id: "f", limits: { contextWindow: 1000000 } },
          { id: "g" },
          { id: "" },
          { not: "a model" },
          "ignored",
        ],
      })) as unknown as typeof fetch;
    try {
      const models = (await discoveredModels(spec, { GW_KEY: "k" }, { homeDir: emptyHome }))!;
      const byId = new Map(models.map((model) => [model.id, model.contextWindow]));
      expect(byId.get("a")).toBe(131072);
      expect(byId.get("b")).toBe(64000);
      expect(byId.get("c")).toBe(32768);
      expect(byId.get("d")).toBe(200000);
      expect(byId.get("e")).toBe(8192);
      expect(byId.get("f")).toBe(1000000);
      // A model with no metadata is still a model; "no window" is not "no model".
      expect(byId.has("g")).toBe(true);
      expect(byId.get("g")).toBeUndefined();
      expect(models.map((model) => model.id)).not.toContain("");
    } finally {
      globalThis.fetch = originals;
    }
  });

  it("sends the configured key as a bearer token", async () => {
    let seen: string | undefined;
    const originals = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      seen = (init?.headers as Record<string, string> | undefined)?.authorization;
      return Response.json({ data: [{ id: "a" }] });
    }) as unknown as typeof fetch;
    try {
      await discoveredModels(spec, { GW_KEY: "sk-test" }, { homeDir: emptyHome });
      expect(seen).toBe("Bearer sk-test");
    } finally {
      globalThis.fetch = originals;
    }
  });

  it("returns undefined, not an empty list, when the endpoint is unreachable", async () => {
    // The distinction matters: a catalog that says "no models" and one that says
    // "the endpoint did not answer" are different facts for the user.
    const unreachable = { ...spec, baseUrl: "http://127.0.0.1:9/v1" };
    expect(await discoveredModels(unreachable, { GW_KEY: "k" }, { timeoutMs: 300 })).toBeUndefined();
  });

  it("returns undefined on a non-2xx answer instead of pretending the list is empty", async () => {
    const originals = globalThis.fetch;
    globalThis.fetch = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
    try {
      expect(await discoveredModels(spec, { GW_KEY: "k" }, { homeDir: emptyHome })).toBeUndefined();
    } finally {
      globalThis.fetch = originals;
    }
  });

  it("can be disabled per provider", async () => {
    let called = false;
    const originals = globalThis.fetch;
    globalThis.fetch = (async () => {
      called = true;
      return Response.json({ data: [] });
    }) as unknown as typeof fetch;
    try {
      await discoveredModels({ ...spec, discover: false }, { GW_KEY: "k" });
      expect(called).toBe(false);
    } finally {
      globalThis.fetch = originals;
    }
  });

  it("probes only providers that can answer", () => {
    const config = {
      nokey: { baseUrl: "https://a/v1", apiKeyEnv: "MISSING" },
      withkey: { baseUrl: "https://b/v1", apiKeyEnv: "PRESENT" },
      local: { baseUrl: "http://127.0.0.1:8080/v1" },
      off: { baseUrl: "https://c/v1", discoverModels: false },
    };
    const env = { PRESENT: "k", OLLAMA_BASE_URL: "http://127.0.0.1:9/v1" };
    const probed = discoverableProviders(env, config, emptyHome).map((spec) => spec.id);
    expect(probed).not.toContain("nokey");
    expect(probed).toContain("withkey");
    expect(probed).toContain("local");
    expect(probed).not.toContain("off");
    // Bedrock has no `/models` route on its runtime API.
    expect(probed).not.toContain("bedrock");
  });
});

describe("the catalog", () => {
  const config = {
    gw: {
      baseUrl: "https://gateway.internal/v1",
      apiKeyEnv: "GW_KEY",
      models: ["declared-only"],
      contextWindow: 64000,
      contextWindowByModel: { "declared-only": 200000 },
    },
  };

  it("lists discovered models with the window the provider reported", () => {
    const catalog = nativeCatalog(
      { GW_KEY: "k" },
      { config, homeDir: emptyHome, discovered: { gw: [{ id: "a", contextWindow: 131072 }] } },
    );
    const a = catalog.models.find((model) => model.id === "gw/a")!;
    expect(a.contextWindow).toBe(131072);
    // The declared list fills in what discovery did not mention.
    const declared = catalog.models.find((model) => model.id === "gw/declared-only")!;
    expect(declared.contextWindow).toBe(200000);
  });

  it("uses the provider-wide assumption for a model the provider did not describe", () => {
    const catalog = nativeCatalog(
      { GW_KEY: "k" },
      { config, homeDir: emptyHome, discovered: { gw: [{ id: "silent" }] } },
    );
    expect(catalog.models.find((model) => model.id === "gw/silent")?.contextWindow).toBe(64000);
  });

  it("lists nothing for a configured provider that has neither a key nor an answer", () => {
    const catalog = nativeCatalog({}, { config, homeDir: emptyHome });
    expect(catalog.models.some((model) => model.provider === "gw")).toBe(false);
  });

  it("explains itself when the configured providers did not answer", () => {
    const catalog = nativeCatalog({}, { config, homeDir: emptyHome });
    expect(catalog.reason).toContain("gw");
    expect(catalog.reason).toContain("providers");
  });

  it("resolves a context window per model, then per provider, then nothing", () => {
    const env = { GW_KEY: "k" };
    const options = {
      config,
      homeDir: emptyHome,
      discovered: { gw: [{ id: "silent" }] },
    };
    // Per-model override wins over the provider-wide assumption.
    expect(contextWindowFor("gw/declared-only", env, options)).toBe(200000);
    // A discovered model with no number inherits the provider assumption.
    expect(contextWindowFor("gw/silent", env, options)).toBe(64000);
    // A model nobody described has no window, and none is invented.
    expect(contextWindowFor("gw/unknown", env, options)).toBeUndefined();
    expect(contextWindowFor("not-a-reference", env, options)).toBeUndefined();
  });
});

describe("errors name the fix", () => {
  it("lists the known providers and shows the declaration shape", () => {
    const reason = explainModelReference("ghost/model", {}, emptyHome);
    expect(reason).toContain('no "ghost" provider');
    expect(reason).toContain('"providers"');
    expect(reason).toContain("anthropic");
  });

  it("accepts a declared provider without a key, because that is a local server", () => {
    const config = { local: { baseUrl: "http://127.0.0.1:8080/v1" } };
    expect(explainModelReference("local/a", {}, emptyHome, config)).toBe("");
  });

  it("names the variable a declared provider needs", () => {
    const config = { gw: { baseUrl: "https://x/v1", apiKeyEnv: "GW_KEY" } };
    expect(explainModelReference("gw/a", {}, emptyHome, config)).toContain("GW_KEY");
  });
});

describe("the built-in presets still work", () => {
  it("keeps the documented provider ids", () => {
    const ids = PROVIDERS.map((spec) => spec.id);
    for (const id of ["anthropic", "openai", "google", "bedrock", "deepseek", "commandcode", "ollama"]) {
      expect(ids).toContain(id);
    }
  });

  it("resolves an endpoint override from the environment", () => {
    const spec = PROVIDERS.find((entry) => entry.id === "ollama")!;
    expect(baseUrlFor(spec, { OLLAMA_BASE_URL: "http://10.0.0.5:11434/v1" })).toBe(
      "http://10.0.0.5:11434/v1",
    );
    expect(baseUrlFor(spec, {})).toBe(spec.baseUrl);
  });
});
