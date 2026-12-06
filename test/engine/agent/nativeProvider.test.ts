import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  apiKeyFrom,
  baseUrlFor,
  declaredProvider,
  discoverableProviders,
  explainModelReference,
  nativeCatalog,
  PROVIDERS,
  providerSpec,
  resolveModelReference,
  resolveProvider,
  splitModelReference,
} from "../../../src/engine/agent/native/provider";

/**
 * Which models the native runtime can build, and from which credentials.
 *
 * The rule the whole repository follows applies here with extra force: a provider
 * is listed only when a working `Model` can be built for it. These cases pin the
 * two failure modes that rule exists to prevent — inventing a model, and hiding
 * the reason a reference cannot be used — and the two escape hatches that make
 * "any model" true instead of aspirational (a declared gateway, and the key file a
 * signed-in CLI already wrote).
 */

describe("provider table", () => {
  it("knows the providers the driver can actually construct", () => {
    const ids = PROVIDERS.map((spec) => spec.id);
    expect(ids).toContain("anthropic");
    expect(ids).toContain("openai");
    expect(ids).toContain("google");
    expect(ids).toContain("bedrock");
    expect(ids).toContain("deepseek");
    expect(ids).toContain("ollama");
    expect(ids).toContain("commandcode");
  });

  it("declares the endpoint and the key variable for each OpenAI-compatible provider", () => {
    for (const id of ["deepseek", "ollama", "commandcode"]) {
      const spec = providerSpec(id)!;
      expect(spec.kind).toBe("openai");
      expect(baseUrlFor(spec, {})).toBeDefined();
    }
  });

  it("marks only the local server as keyless", () => {
    expect(providerSpec("ollama")!.keyless).toBe(true);
    expect(providerSpec("deepseek")!.keyless).toBeUndefined();
  });

  it("probes a provider only when it can answer", () => {
    // Keyless (a local server) always; a keyed one only when its key is present,
    // because asking a paid gateway what it serves without credentials is a request
    // that cannot succeed. `commandcode` reads the key file a signed-in CLI wrote.
    const ids = discoverableProviders({ OLLAMA_BASE_URL: "http://127.0.0.1:9/v1" }).map(
      (spec) => spec.id,
    );
    expect(ids).toContain("ollama");
    for (const id of ids) expect(id).not.toBe("bedrock");
  });
});

describe("model references", () => {
  it("splits at the first slash so a provider-prefixed model id survives", () => {
    expect(splitModelReference("commandcode/deepseek/deepseek-v4.1-flash")).toEqual({
      provider: "commandcode",
      model: "deepseek/deepseek-v4.1-flash",
    });
    expect(splitModelReference("ollama/qwen3-coder")).toEqual({ provider: "ollama", model: "qwen3-coder" });
    expect(splitModelReference("noslash")).toBeUndefined();
    expect(splitModelReference("/model")).toBeUndefined();
    expect(splitModelReference("provider/")).toBeUndefined();
  });

  it("accepts a reference syntactically, even when the key is missing", () => {
    // The mapping answers "can I carry this", not "is this box billed": a session
    // is where a missing credential can be reported with the model in hand.
    const resolution = resolveModelReference("anthropic/claude-sonnet-4-6", {});
    expect(resolution).toEqual({ ok: true, model: "anthropic/claude-sonnet-4-6" });
  });

  it("explains an unknown provider and names where to declare it", () => {
    // Since ADR-79 the documented way is the `providers` block in the config file;
    // the environment variable survives, but it is no longer the answer to give.
    const reason = explainModelReference("mygateway/some-model", {});
    expect(reason).toContain('no "mygateway" provider');
    expect(reason).toContain('"providers"');
    expect(reason).toContain("baseUrl");
  });

  it("names the environment variable a missing key needs", () => {
    expect(explainModelReference("deepseek/deepseek-chat", {})).toContain("DEEPSEEK_API_KEY");
  });

  it("names the key file when a provider can read one", () => {
    // `explainModelReference` reports the variable; whether a key file already
    // exists is a property of the machine, and this box is signed in, so the
    // reference resolves. The message shape is what is under test, not the box.
    const reason = explainModelReference("commandcode/deepseek/deepseek-v4.1-flash", {}, "/nonexistent-home");
    expect(reason).toContain("COMMANDCODE_API_KEY");
    expect(reason).toContain("auth.json");
  });

  it("accepts a local model with no key at all", () => {
    expect(explainModelReference("ollama/llama3.3", {})).toBe("");
  });
});

describe("declared providers", () => {
  it("builds a spec from the environment, so a gateway needs no code change", () => {
    const spec = declaredProvider("mygateway", {
      HUGINN_NATIVE_PROVIDERS: "mygateway",
      MYGATEWAY_BASE_URL: "https://gateway.internal/v1",
      MYGATEWAY_API_KEY: "k",
    })!;
    expect(spec.kind).toBe("openai");
    expect(spec.baseUrl).toBe("https://gateway.internal/v1");
    expect(spec.keyless).toBe(false);
    // The key travels through the environment the caller passes, never the spec.
    expect(apiKeyFrom(spec, { MYGATEWAY_API_KEY: "k" })).toBe("k");
  });

  it("requires a base URL, because a declared provider with no endpoint is a guess", () => {
    expect(declaredProvider("mygateway", { HUGINN_NATIVE_PROVIDERS: "mygateway" })).toBeUndefined();
  });

  it("does not declare what was not declared", () => {
    expect(declaredProvider("other", { HUGINN_NATIVE_PROVIDERS: "mygateway" })).toBeUndefined();
  });

  it("resolves a declared provider before giving up", () => {
    const spec = resolveProvider("mygateway", {
      HUGINN_NATIVE_PROVIDERS: "mygateway",
      MYGATEWAY_BASE_URL: "https://x/v1",
    });
    expect(spec?.id).toBe("mygateway");
  });
});

describe("credentials", () => {
  it("reads the key file a signed-in CLI already wrote, without a code change", () => {
    const home = mkdtempSync(join(tmpdir(), "huginn-home-"));
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(home, ".pi", "agent", "auth.json"),
      JSON.stringify({ commandcode: { type: "api_key", key: "  file-key  " } }),
    );
    const spec = providerSpec("commandcode")!;
    expect(apiKeyFrom(spec, {}, home)).toBe("file-key");
  });

  it("prefers the environment over the file", () => {
    const home = mkdtempSync(join(tmpdir(), "huginn-home2-"));
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "auth.json"), JSON.stringify({ commandcode: { key: "file" } }));
    expect(apiKeyFrom(providerSpec("commandcode")!, { COMMANDCODE_API_KEY: "env" }, home)).toBe("env");
  });

  it("treats a missing or malformed key file as no key, never as an error", () => {
    const home = mkdtempSync(join(tmpdir(), "huginn-home3-"));
    expect(apiKeyFrom(providerSpec("commandcode")!, {}, home)).toBeUndefined();
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "auth.json"), "{ not json");
    expect(apiKeyFrom(providerSpec("commandcode")!, {}, home)).toBeUndefined();
  });
});

describe("the catalog", () => {
  const emptyHome = mkdtempSync(join(tmpdir(), "huginn-nohome-"));

  it("lists only providers whose credentials exist, and never invents a model", () => {
    const catalog = nativeCatalog({}, { homeDir: emptyHome });
    const providers = new Set(catalog.models.map((model) => model.provider));
    expect(providers.has("anthropic")).toBe(false);
    expect(providers.has("deepseek")).toBe(false);
    expect(providers.has("commandcode")).toBe(false);
    // Bedrock needs an entry point in the AWS chain, and Ollama needs a server that
    // answered the probe: listing either on faith would make `native` look
    // available on a machine with nothing configured (ADR-78).
    expect(providers.has("bedrock")).toBe(false);
    expect(providers.has("ollama")).toBe(false);
  });

  it("lists bedrock only when the AWS chain has an entry point", () => {
    const catalog = nativeCatalog({ AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b" }, { homeDir: emptyHome });
    expect(catalog.models.some((model) => model.provider === "bedrock")).toBe(true);
  });

  it("lists a local server only when it answered the probe", () => {
    const absent = nativeCatalog({ OLLAMA_BASE_URL: "http://127.0.0.1:9/v1" }, { homeDir: emptyHome });
    expect(absent.models.some((model) => model.provider === "ollama")).toBe(false);
    const present = nativeCatalog(
      { OLLAMA_BASE_URL: "http://127.0.0.1:9/v1" },
      { homeDir: emptyHome, discovered: { ollama: [{ id: "pulled-model" }] } },
    );
    expect(present.models.some((model) => model.provider === "ollama")).toBe(true);
  });

  it("never returns an empty catalog with no reason", () => {
    // "Empty" and "broken" must not look the same (ADR-27). Any catalog this
    // function returns either has entries or explains itself.
    const catalog = nativeCatalog({}, { homeDir: emptyHome });
    expect(catalog.models.length > 0 || typeof catalog.reason === "string").toBe(true);
  });

  it("includes a discovered model ahead of the static list", () => {
    const catalog = nativeCatalog(
      { OLLAMA_BASE_URL: "http://127.0.0.1:9/v1" },
      { homeDir: emptyHome, discovered: { ollama: [{ id: "pulled-model" }] } },
    );
    const ollama = catalog.models.filter((model) => model.provider === "ollama").map((model) => model.id);
    expect(ollama[0]).toBe("ollama/pulled-model");
  });

  it("gives every entry an id, a name and a provider", () => {
    const catalog = nativeCatalog({ DEEPSEEK_API_KEY: "k", ANTHROPIC_API_KEY: "k" }, { homeDir: emptyHome });
    expect(catalog.models.length).toBeGreaterThan(0);
    for (const model of catalog.models) {
      expect(model.id).toContain("/");
      expect(model.name.length).toBeGreaterThan(0);
      expect(model.provider.length).toBeGreaterThan(0);
    }
  });
});
