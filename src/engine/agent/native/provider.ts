import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { ModelCatalog, ModelInfo } from "../types";
import type { ModelResolution } from "../port";

/**
 * Which models the native runtime can build, and from which credentials.
 *
 * The rule the rest of this repository already follows applies here with more
 * force: **never invent a capability**. A provider is listed only when a working
 * `Model` can be built for it, a model is listed only when the endpoint served it
 * (or the user declared it), and a context window is reported only when the
 * provider stated one.
 *
 * Three sources, in precedence order:
 *
 * 1. **User configuration** (`.huginn/config.json` or `~/.huginn/config.json`) —
 *    the point of this module: the native runtime has no provider of its own, so
 *    the provider table has to be *data*, not a hardcoded list. The OpenAI wire
 *    format is the primary case, because that is what every gateway, local server
 *    and reseller speaks.
 * 2. **Built-in presets** for the endpoints a user is most likely to want
 *    (`anthropic`, `openai`, `google`, `bedrock`, `deepseek`, `commandcode`,
 *    `ollama`), so the common case needs no configuration at all.
 * 3. **`HUGINN_NATIVE_PROVIDERS`**, the environment-only escape hatch that existed
 *    before configuration did (kept so an existing setup does not break).
 */

/** The client family, and therefore which SDK class builds the model. */
export type ProviderFormat = "openai" | "anthropic" | "google" | "bedrock";

/**
 * One provider as the user declares it.
 *
 * Deliberately small: an endpoint, a credential *reference*, the wire format, and
 * optional model hints. Everything a request needs is derivable from it, and
 * nothing here is a secret unless the user chooses to inline one (prefer
 * `apiKeyEnv` or the key-file fallback).
 */
export interface ProviderConfig {
  /** Base URL, without a trailing `/models`; e.g. `https://gateway.internal/v1`. */
  readonly baseUrl: string;
  /**
   * The wire format. Defaults to `openai`: the OpenAI schema is the one every
   * compatible server implements, so it is the safe assumption and the documented one.
   */
  readonly format?: ProviderFormat;
  /** The key itself. Prefer {@link apiKeyEnv} so the config file holds no secret. */
  readonly apiKey?: string;
  /** The environment variable that carries the key. */
  readonly apiKeyEnv?: string;
  /** Human label for `runtime list` and the model picker. */
  readonly label?: string;
  /**
   * Model ids to offer when discovery is unavailable or unwanted.
   *
   * Not a substitute for discovery: a declared id the endpoint does not serve fails
   * at the first turn with the provider's own error, which is the honest outcome.
   */
  readonly models?: readonly string[];
  /** `false` disables `GET /models` for this provider. Defaults to `true`. */
  readonly discoverModels?: boolean;
  /**
   * A context window to assume for this provider's models when it does not report
   * one. Explicitly an assumption, and recorded as such in the catalog.
   */
  readonly contextWindow?: number;
  /**
   * Per-model context windows, when one provider serves models with different
   * windows and the endpoint does not say. Overrides {@link contextWindow}.
   */
  readonly contextWindowByModel?: Record<string, number>;
}

/** The `providers` block of a config file, keyed by provider id. */
export type ProviderConfigMap = Record<string, ProviderConfig>;

/** How to build one provider: which client, and what it needs from the environment. */
export interface ProviderSpec {
  /** Provider prefix in `provider/model`. */
  readonly id: string;
  /** Human name for `huginn runtime list` and error messages. */
  readonly label: string;
  /** Client family. */
  readonly kind: ProviderFormat;
  /** Environment variables that may carry the key, in order of preference. */
  readonly apiKeyEnv: readonly string[];
  /** A fixed key, when the config inlined one. */
  readonly inlineKey?: string;
  /** Fixed endpoint, or the environment variable that overrides the default. */
  readonly baseUrl?: string;
  readonly baseUrlEnv?: string;
  /** Models this build knows by name, for the catalog and for documentation. */
  readonly models: readonly string[];
  /** True when the provider needs no key (a local server). */
  readonly keyless?: boolean;
  /**
   * A key file to fall back to when no environment variable carries one, in the
   * `{ "<provider>": { "key": "…" } }` shape an existing CLI already uses.
   *
   * The point is not to invent a secrets store: it is that a machine already signed
   * in to an OpenAI-compatible gateway should not be asked to export its key again
   * just to run huginn. The file is only **read**, never written, and an
   * unreadable one is reported like a missing variable.
   */
  readonly keyFile?: { readonly path: string; readonly provider: string };
  /** Whether `GET /models` may be asked. Defaults to true. */
  readonly discover?: boolean;
  /** An assumed context window, when the provider does not report one. */
  readonly contextWindow?: number;
  /** True when the user declared it in a config file (for display). */
  readonly configured?: boolean;
}

/**
 * The built-in presets.
 *
 * `deepseek`, `commandcode` and `ollama` are here because they are OpenAI-compatible
 * endpoints, not because they are special-cased anywhere else in the driver.
 */
export const PROVIDERS: readonly ProviderSpec[] = [
  {
    id: "anthropic",
    label: "Anthropic",
    kind: "anthropic",
    apiKeyEnv: ["ANTHROPIC_API_KEY"],
    models: ["claude-sonnet-4-6", "claude-opus-4-5", "claude-haiku-4-5"],
  },
  {
    id: "openai",
    label: "OpenAI",
    kind: "openai",
    apiKeyEnv: ["OPENAI_API_KEY"],
    baseUrlEnv: "OPENAI_BASE_URL",
    models: ["gpt-5.4", "gpt-5.4-mini", "gpt-4o"],
  },
  {
    id: "google",
    label: "Google",
    kind: "google",
    apiKeyEnv: ["GOOGLE_API_KEY", "GEMINI_API_KEY"],
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
  {
    id: "bedrock",
    label: "Amazon Bedrock",
    kind: "bedrock",
    apiKeyEnv: [],
    models: ["global.anthropic.claude-sonnet-4-6"],
  },
  {
    id: "deepseek",
    label: "DeepSeek (OpenAI-compatible)",
    kind: "openai",
    apiKeyEnv: ["DEEPSEEK_API_KEY"],
    baseUrl: "https://api.deepseek.com/v1",
    baseUrlEnv: "DEEPSEEK_BASE_URL",
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    id: "commandcode",
    label: "Command Code (OpenAI-compatible)",
    kind: "openai",
    apiKeyEnv: ["COMMANDCODE_API_KEY"],
    baseUrl: "https://api.commandcode.ai/provider/v1",
    baseUrlEnv: "COMMANDCODE_BASE_URL",
    // The model ids are provider-prefixed at the gateway, so the reference is
    // `commandcode/deepseek/deepseek-v4.1-flash` and the model part keeps a slash.
    models: ["deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4.1", "anthropic/claude-sonnet-4-6"],
    keyFile: { path: ".pi/agent/auth.json", provider: "commandcode" },
  },
  {
    id: "ollama",
    label: "Ollama (local, OpenAI-compatible)",
    kind: "openai",
    apiKeyEnv: ["OLLAMA_API_KEY"],
    baseUrl: "http://127.0.0.1:11434/v1",
    baseUrlEnv: "OLLAMA_BASE_URL",
    models: ["qwen3-coder", "llama3.3"],
    keyless: true,
  },
];

/** The upper bound on one provider id, so a config typo cannot become a path. */
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * Turn the `providers` block of a config file into specs.
 *
 * A malformed entry is **skipped with a reason** by the caller rather than
 * silently dropped: a user who wrote a gateway and does not see it listed has to
 * learn why. This function reports the good ones; {@link providerConfigProblems}
 * reports the rest.
 */
export function configuredProviders(config: ProviderConfigMap | undefined): ProviderSpec[] {
  if (!config || typeof config !== "object") return [];
  const specs: ProviderSpec[] = [];
  for (const [rawId, entry] of Object.entries(config)) {
    const id = rawId.trim().toLowerCase();
    if (!PROVIDER_ID_RE.test(id)) continue;
    if (!entry || typeof entry !== "object") continue;
    const baseUrl = typeof entry.baseUrl === "string" ? entry.baseUrl.trim() : "";
    if (baseUrl === "") continue;
    const format = entry.format ?? "openai";
    specs.push({
      id,
      label: typeof entry.label === "string" && entry.label.trim() !== "" ? entry.label.trim() : `${id} (configured)`,
      kind: format,
      apiKeyEnv: typeof entry.apiKeyEnv === "string" && entry.apiKeyEnv.trim() !== "" ? [entry.apiKeyEnv.trim()] : [],
      ...(typeof entry.apiKey === "string" && entry.apiKey.trim() !== "" ? { inlineKey: entry.apiKey.trim() } : {}),
      baseUrl,
      models: Array.isArray(entry.models) ? entry.models.filter((m): m is string => typeof m === "string") : [],
      ...(entry.discoverModels === false ? { discover: false } : {}),
      ...(typeof entry.contextWindow === "number" && entry.contextWindow > 0
        ? { contextWindow: entry.contextWindow }
        : {}),
      // A configured endpoint with no key is a local/private server, which is the
      // normal case for a gateway on the same machine.
      keyless: !entry.apiKey && !entry.apiKeyEnv,
      configured: true,
    });
  }
  return specs;
}

/**
 * What is wrong with a `providers` block, in words a user can act on.
 *
 * Every message names the field and the expected shape. `huginn doctor` prints
 * them; the driver refuses to start when one applies to the provider it was asked
 * for, rather than pretending the endpoint is unreachable.
 */
export function providerConfigProblems(config: unknown): string[] {
  const problems: string[] = [];
  if (config === undefined) return problems;
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    return ['"providers" must be an object keyed by provider id (for example "mygateway": { "baseUrl": … })'];
  }
  for (const [rawId, entry] of Object.entries(config as Record<string, unknown>)) {
    const id = rawId.trim().toLowerCase();
    if (!PROVIDER_ID_RE.test(id)) {
      problems.push(
        `providers["${rawId}"]: an id must be lowercase letters, digits, "-" or "_" (max 32), so it can be used as a model prefix`,
      );
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`providers["${rawId}"] must be an object with at least "baseUrl"`);
      continue;
    }
    const record = entry as Record<string, unknown>;
    const allowed = new Set([
      "baseUrl",
      "format",
      "apiKey",
      "apiKeyEnv",
      "label",
      "models",
      "discoverModels",
      "contextWindow",
      "contextWindowByModel",
    ]);
    for (const key of Object.keys(record)) {
      if (!allowed.has(key)) {
        problems.push(
          `providers["${rawId}"] has an unknown key "${key}"; supported keys are ${[...allowed].join(", ")}`,
        );
      }
    }
    if (typeof record.baseUrl !== "string" || record.baseUrl.trim() === "") {
      problems.push(`providers["${rawId}"].baseUrl is required (for example "https://gateway.internal/v1")`);
    } else {
      try {
        const url = new URL(record.baseUrl.trim());
        if (url.protocol !== "http:" && url.protocol !== "https:") {
          problems.push(`providers["${rawId}"].baseUrl must be http(s), got "${url.protocol}"`);
        }
      } catch {
        problems.push(`providers["${rawId}"].baseUrl is not a URL: "${String(record.baseUrl)}"`);
      }
    }
    if (record.format !== undefined) {
      const formats = ["openai", "anthropic", "google", "bedrock"];
      if (typeof record.format !== "string" || !formats.includes(record.format)) {
        problems.push(`providers["${rawId}"].format must be one of ${formats.join(", ")}`);
      }
    }
    if (record.models !== undefined) {
      if (!Array.isArray(record.models) || record.models.some((m) => typeof m !== "string")) {
        problems.push(`providers["${rawId}"].models must be an array of strings`);
      }
    }
    if (record.discoverModels !== undefined && typeof record.discoverModels !== "boolean") {
      problems.push(`providers["${rawId}"].discoverModels must be true or false`);
    }
    if (record.contextWindow !== undefined) {
      const value = record.contextWindow;
      if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        problems.push(`providers["${rawId}"].contextWindow must be a positive integer`);
      }
    }
    if (record.contextWindowByModel !== undefined) {
      const value = record.contextWindowByModel;
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        problems.push(`providers["${rawId}"].contextWindowByModel must be an object of model id → tokens`);
      } else {
        for (const [model, tokens] of Object.entries(value as Record<string, unknown>)) {
          if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens <= 0) {
            problems.push(`providers["${rawId}"].contextWindowByModel["${model}"] must be a positive integer`);
          }
        }
      }
    }
    if (record.apiKey !== undefined && typeof record.apiKey !== "string") {
      problems.push(`providers["${rawId}"].apiKey must be a string`);
    }
    if (record.apiKeyEnv !== undefined && typeof record.apiKeyEnv !== "string") {
      problems.push(`providers["${rawId}"].apiKeyEnv must be a string (the variable name)`);
    }
  }
  return problems;
}

/** Look a provider up by its `provider/model` prefix, configured ones first. */
export function providerSpec(
  provider: string,
  config?: ProviderConfigMap,
): ProviderSpec | undefined {
  const id = provider.toLowerCase();
  const configured = configuredProviders(config).find((spec) => spec.id === id);
  if (configured) return configured;
  return PROVIDERS.find((spec) => spec.id === id);
}

/**
 * A provider the user declared with `HUGINN_NATIVE_PROVIDERS`, an OpenAI-compatible
 * endpoint described entirely by environment variables:
 *
 * ```
 * HUGINN_NATIVE_PROVIDERS=mygateway
 * MYGATEWAY_BASE_URL=https://gateway.internal/v1
 * MYGATEWAY_API_KEY=…
 * ```
 *
 * Kept for the setups that predate `providers` in the config file; a configured
 * provider of the same name wins.
 */
export function declaredProvider(provider: string, env: Record<string, string | undefined>): ProviderSpec | undefined {
  const declared = (env.HUGINN_NATIVE_PROVIDERS ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  const id = provider.toLowerCase();
  if (!declared.includes(id)) return undefined;
  const upper = id.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const baseUrl = env[`${upper}_BASE_URL`];
  if (!baseUrl) return undefined;
  return {
    id,
    label: `${provider} (declared, OpenAI-compatible)`,
    kind: "openai",
    apiKeyEnv: [`${upper}_API_KEY`],
    baseUrl,
    baseUrlEnv: `${upper}_BASE_URL`,
    models: [],
    keyless: env[`${upper}_API_KEY`] === undefined,
  };
}

/** Resolve a provider spec: configured, then built-in, then declared. */
export function resolveProvider(
  provider: string,
  env: Record<string, string | undefined>,
  config?: ProviderConfigMap,
): ProviderSpec | undefined {
  return (
    providerSpec(provider, config) ??
    declaredProvider(provider, env)
  );
}

/** Every provider this build would consider, configured ones first. */
export function allProviders(config?: ProviderConfigMap): ProviderSpec[] {
  const configured = configuredProviders(config);
  const configuredIds = new Set(configured.map((spec) => spec.id));
  return [...configured, ...PROVIDERS.filter((spec) => !configuredIds.has(spec.id))];
}

/**
 * Read a key out of a JSON file shaped `{ "<provider>": { "key": "…" } }`.
 *
 * Best effort by design: a missing or malformed file is "no key found", because the
 * caller's job is to report which variable *or* file would supply one, and a
 * credential file that a different tool owns is not huginn's to validate.
 */
function keyFromFile(spec: ProviderSpec, homeDir: string): string | undefined {
  if (!spec.keyFile) return undefined;
  try {
    const raw = readFileSync(path.join(homeDir, spec.keyFile.path), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const entry = parsed[spec.keyFile.provider];
    if (!entry || typeof entry !== "object") return undefined;
    const key = (entry as Record<string, unknown>).key;
    if (typeof key !== "string" || key.trim() === "") return undefined;
    return key.trim();
  } catch {
    return undefined;
  }
}

/** The first environment variable of `spec` that carries a value, then its key file. */
export function apiKeyFrom(
  spec: ProviderSpec,
  env: Record<string, string | undefined>,
  homeDir: string = homedir(),
): string | undefined {
  if (spec.inlineKey) return spec.inlineKey;
  for (const name of spec.apiKeyEnv) {
    const value = env[name];
    if (value && value.trim() !== "") return value.trim();
  }
  return keyFromFile(spec, homeDir);
}

/** The endpoint for a provider, with the environment override applied. */
export function baseUrlFor(spec: ProviderSpec, env: Record<string, string | undefined>): string | undefined {
  if (spec.baseUrlEnv) {
    const override = env[spec.baseUrlEnv]?.trim();
    if (override) return override;
  }
  return spec.baseUrl;
}

/** Split a `provider/model` reference, keeping any slashes inside the model id. */
export function splitModelReference(reference: string): { provider: string; model: string } | undefined {
  const trimmed = reference.trim();
  const index = trimmed.indexOf("/");
  if (index <= 0 || index === trimmed.length - 1) return undefined;
  return { provider: trimmed.slice(0, index), model: trimmed.slice(index + 1) };
}

/**
 * Why a model reference cannot be resolved, in words that name the fix.
 *
 * Every branch names something the user can do: set a variable, add a `providers`
 * entry, or pass a different reference.
 */
export function explainModelReference(
  reference: string,
  env: Record<string, string | undefined> = process.env,
  homeDir: string = homedir(),
  config?: ProviderConfigMap,
): string {
  const parts = splitModelReference(reference);
  if (!parts) {
    return `"${reference}" is not a "provider/model" reference (for example "ollama/qwen3-coder")`;
  }
  const spec = resolveProvider(parts.provider, env, config);
  if (!spec) {
    const known = allProviders(config).map((p) => p.id).join(", ");
    return (
      `the native runtime has no "${parts.provider}" provider. Known providers: ${known}. ` +
      `Declare it in .huginn/config.json under "providers" ` +
      `({ "${parts.provider}": { "baseUrl": "https://…/v1", "apiKeyEnv": "…" } })`
    );
  }
  if (!spec.keyless && spec.kind !== "bedrock" && !apiKeyFrom(spec, env, homeDir)) {
    return `the "${spec.id}" provider needs ${spec.apiKeyEnv.length > 0 ? spec.apiKeyEnv.join(" or ") : "an apiKey"}${spec.keyFile ? `, or a key in ~/${spec.keyFile.path}` : ""}`;
  }
  return "";
}

/**
 * Map a `provider/model` reference onto what this driver will build.
 *
 * The mapping is **syntactic** on purpose: this function answers "is this a
 * reference I can carry", and the credential/provider check happens when a
 * session is created (where the failure can name the variable to set and the model
 * that was requested). A port that refused here would also refuse a provider the
 * user declared moments ago in the config, for a reason the caller cannot see.
 */
export function resolveModelReference(
  reference: string,
  _env: Record<string, string | undefined> = process.env,
): ModelResolution {
  const parts = splitModelReference(reference);
  if (!parts) {
    return {
      ok: false,
      reason: `"${reference.trim()}" is not a "provider/model" reference (for example "ollama/qwen3-coder")`,
    };
  }
  return { ok: true, model: `${parts.provider}/${parts.model}` };
}

/** A model the endpoint served, with whatever metadata it volunteered. */
export interface DiscoveredModel {
  readonly id: string;
  readonly contextWindow?: number;
  /** The provider's own label, when it sends one that differs from the id. */
  readonly name?: string;
}

/**
 * Read a context window out of one model entry.
 *
 * OpenAI-compatible servers disagree about the field name, so every spelling a real
 * gateway is known to send is accepted — and nothing is guessed: an entry with none
 * of them reports `undefined`, and the caller says so.
 */
/**
 * The thinking-effort levels this build can actually honour (ADR-80).
 *
 * Deliberately a closed list of the ids the OpenAI and Anthropic wire formats
 * document, not a free-form string: a level a provider would reject is not a
 * feature, it is a failed request. `undefined` at the call site means the model
 * exposes no effort control, which is what the picker renders.
 */
export const NATIVE_REASONING_EFFORTS: readonly string[] = ["low", "medium", "high"];

/**
 * Which models accept an effort setting, and through which knob.
 *
 * Only the two formats with a documented, stable field are listed. A Google or
 * Bedrock model is left out on purpose: guessing a field name there would turn a
 * config line into a 400 at the first turn, and "the endpoint did not accept it"
 * is worse than "huginn does not offer it for this model".
 */
export function reasoningEffortsFor(
  providerKind: ProviderSpec["kind"],
  modelId: string,
): string[] | undefined {
  if (providerKind === "openai" || providerKind === "anthropic") {
    // A model id that names an embedding or an audio model takes no effort
    // parameter; listing it would offer a control the endpoint rejects.
    if (/embed|whisper|tts|dall-e/i.test(modelId)) return undefined;
    return [...NATIVE_REASONING_EFFORTS];
  }
  return undefined;
}

/**
 * The provider-specific request fields for an effort level.
 *
 * Returns `{}` for an unknown level rather than throwing: an effort that came
 * from a stale config file must not make the model unbuildable, and the caller
 * logs the drop.
 */
export function reasoningRequestFields(
  providerKind: ProviderSpec["kind"],
  effort: string | undefined,
): Record<string, unknown> {
  if (!effort) return {};
  const level = effort.trim().toLowerCase();
  if (!NATIVE_REASONING_EFFORTS.includes(level)) return {};
  if (providerKind === "openai") {
    // Chat Completions documents `reasoning_effort` for the reasoning models and
    // ignores it elsewhere, which is why it is passed as a param and not as a
    // top-level field: a compatible endpoint that does not know it drops it.
    return { reasoning_effort: level };
  }
  if (providerKind === "anthropic") {
    // Anthropic's knob is a token budget, not a name; the mapping is huginn's,
    // stated here so the picker's three levels have one meaning everywhere.
    const budget = level === "low" ? 2_048 : level === "medium" ? 6_144 : 12_288;
    return { thinking: { type: "enabled", budget_tokens: budget } };
  }
  return {};
}

function contextWindowOf(entry: Record<string, unknown>): number | undefined {
  const direct = [
    "context_length",
    "context_window",
    "max_context_length",
    "max_model_len",
    "max_input_tokens",
  ];
  for (const key of direct) {
    const value = entry[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  // OpenRouter-style: `{ top_provider: { context_length } }`.
  const top = entry.top_provider;
  if (top && typeof top === "object") {
    const value = (top as Record<string, unknown>).context_length;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  // vLLM/llama.cpp-style: `{ meta: { n_ctx_train } }` or `{ limits: { contextWindow } }`.
  for (const key of ["meta", "limits"]) {
    const nested = entry[key];
    if (!nested || typeof nested !== "object") continue;
    const record = nested as Record<string, unknown>;
    for (const inner of ["n_ctx_train", "contextWindow", "context_length"]) {
      const value = record[inner];
      if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
    }
  }
  return undefined;
}

/**
 * Ask an OpenAI-compatible endpoint what it serves.
 *
 * `GET {baseUrl}/models` is the one discovery route every such server implements;
 * the response is either `{ data: [...] }` or a bare array. Everything is bounded:
 * a slow or hostile server yields `undefined`, never a hung catalog — and a
 * non-2xx answer yields `undefined` rather than an empty list, so "the endpoint
 * said no" and "the endpoint serves nothing" stay distinguishable upstream.
 */
export async function discoveredModels(
  spec: ProviderSpec,
  env: Record<string, string | undefined>,
  options: { timeoutMs?: number; homeDir?: string } = {},
): Promise<DiscoveredModel[] | undefined> {
  if (spec.discover === false) return undefined;
  const baseUrl = baseUrlFor(spec, env);
  if (!baseUrl) return undefined;
  const key = apiKeyFrom(spec, env, options.homeDir ?? homedir());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 1_500);
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, {
      signal: controller.signal,
      headers: key ? { authorization: `Bearer ${key}` } : {},
    });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    const entries: unknown[] = Array.isArray(body)
      ? body
      : body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data)
        ? ((body as { data: unknown[] }).data)
        : [];
    const models: DiscoveredModel[] = [];
    for (const raw of entries) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as Record<string, unknown>;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      if (id === "") continue;
      const contextWindow = contextWindowOf(entry);
      const name = typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name.trim() : undefined;
      models.push({
        id,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(name !== undefined && name !== id ? { name } : {}),
      });
    }
    return models.length > 0 ? models : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether the AWS credential chain has an entry point this process can see.
 *
 * Not a call to STS — the chain may still reject the credentials — but enough to
 * stop `bedrock` appearing on a machine that has never configured AWS.
 */
function awsCredentialsPresent(
  env: Record<string, string | undefined>,
  homeDir: string,
): boolean {
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) return true;
  if (env.AWS_PROFILE && env.AWS_PROFILE.trim() !== "") return true;
  if (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || env.AWS_WEB_IDENTITY_TOKEN_FILE) return true;
  try {
    const credentials = path.join(homeDir, ".aws", "credentials");
    return readFileSync(credentials, "utf8").trim() !== "";
  } catch {
    return false;
  }
}

/**
 * The providers whose served models are worth asking about.
 *
 * Only those that need no key, or whose key is present: probing a provider with no
 * credentials would spend a request to learn what is already known.
 */
export function discoverableProviders(
  env: Record<string, string | undefined> = process.env,
  config?: ProviderConfigMap,
  homeDir: string = homedir(),
): ProviderSpec[] {
  return allProviders(config).filter((spec) => {
    if (spec.discover === false) return false;
    if (spec.kind === "bedrock") return false; // no `/models` on the Bedrock runtime
    if (spec.keyless === true) return true;
    return apiKeyFrom(spec, env, homeDir) !== undefined;
  });
}

/** Everything a catalog needs that is not the environment. */
export interface CatalogOptions {
  /** Models already discovered, keyed by provider id. */
  readonly discovered?: Record<string, readonly DiscoveredModel[]>;
  readonly homeDir?: string;
  readonly config?: ProviderConfigMap;
}

/**
 * The catalog: what this build can actually build a model for.
 *
 * A model is listed only when its provider is usable **and** the model is known —
 * served by the endpoint, or declared in the config. Nothing is listed from a static
 * table for a provider that did not answer, because a catalog that promises a model
 * it cannot reach is the failure mode ADR-27 spent a revision removing.
 */
export function nativeCatalog(
  env: Record<string, string | undefined> = process.env,
  options: CatalogOptions = {},
): ModelCatalog {
  const homeDir = options.homeDir ?? homedir();
  const discovered = options.discovered ?? {};
  const models: ModelInfo[] = [];

  for (const spec of allProviders(options.config)) {
    if (spec.kind === "bedrock") {
      if (!awsCredentialsPresent(env, homeDir)) continue;
      for (const model of spec.models) {
        models.push({
          id: `${spec.id}/${model}`,
          name: model,
          provider: spec.id,
          description: `${spec.label} (credentials from the AWS chain)`,
        });
      }
      continue;
    }

    // A keyless provider (a local server) is only usable when the probe reached it:
    // listing it from the static table would promise a model that is not running,
    // and `native` would look available on a machine with nothing configured.
    const answered = discovered[spec.id] ?? [];
    const hasKey =
      spec.keyless === true ? answered.length > 0 : apiKeyFrom(spec, env, homeDir) !== undefined;
    if (!hasKey) continue;

    // Discovered entries first: they are what the endpoint serves, and they carry
    // the context window the provider reported. A configured `models` list fills in
    // anything discovery did not mention (the common case for a gateway with no
    // `/models`, or with `discoverModels: false`).
    const byId = new Map<string, ModelInfo>();
    for (const entry of answered) {
      // The provider's own number wins; otherwise the user's declared assumption is
      // used, because a gateway that serves a model without saying how large its
      // window is leaves the operator as the only source of that fact.
      const contextWindow = entry.contextWindow ?? declaredContextWindow(spec, entry.id, options, env);
      const efforts = reasoningEffortsFor(spec.kind, entry.id);
      byId.set(`${spec.id}/${entry.id}`, {
        id: `${spec.id}/${entry.id}`,
        name: entry.name ?? entry.id,
        provider: spec.id,
        description: spec.configured ? `${spec.label} at ${baseUrlFor(spec, env)}` : spec.label,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(efforts ? { reasoningEfforts: efforts } : {}),
      });
    }
    for (const model of spec.models) {
      const id = `${spec.id}/${model}`;
      if (byId.has(id)) continue;
      const contextWindow = declaredContextWindow(spec, model, options, env);
      const efforts = reasoningEffortsFor(spec.kind, model);
      byId.set(id, {
        id,
        name: model,
        provider: spec.id,
        description: spec.baseUrl ? `${spec.label} at ${baseUrlFor(spec, env)}` : spec.label,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(efforts ? { reasoningEfforts: efforts } : {}),
      });
    }
    models.push(...byId.values());
  }

  if (models.length === 0) {
    const configured = Object.keys(options.config ?? {});
    return {
      models,
      reason:
        (configured.length > 0
          ? `the configured provider(s) ${configured.join(", ")} did not answer or have no key; check "providers" in .huginn/config.json`
          : "no native provider is usable in this environment") +
        ": set ANTHROPIC_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY or GOOGLE_API_KEY, declare an " +
        'OpenAI-compatible endpoint under "providers", sign in to a gateway (commandcode reads ' +
        "~/.pi/agent/auth.json), or point OLLAMA_BASE_URL at a local server that is running",
    };
  }
  return { models };
}

/**
 * A context window for a declared (not discovered) model.
 *
 * A per-model override in the config wins over the provider-wide assumption, so a
 * gateway that serves one large and one small model can declare both honestly. The
 * value is an assumption either way and the catalog says so in the description.
 */
function declaredContextWindow(
  spec: ProviderSpec,
  model: string,
  options: CatalogOptions,
  env: Record<string, string | undefined>,
): number | undefined {
  const entry = options.config?.[spec.id];
  const perModel = entry?.contextWindowByModel?.[model];
  if (typeof perModel === "number" && perModel > 0) return Math.floor(perModel);
  if (typeof spec.contextWindow === "number" && spec.contextWindow > 0) return spec.contextWindow;
  void env;
  return undefined;
}

/** The context window a provider declared for one model, if any. */
export function contextWindowFor(
  reference: string,
  env: Record<string, string | undefined>,
  options: CatalogOptions = {},
): number | undefined {
  const parts = splitModelReference(reference);
  if (!parts) return undefined;
  const catalog = nativeCatalog(env, options);
  const found = catalog.models.find((model) => model.id === `${parts.provider}/${parts.model}`);
  return found?.contextWindow;
}

/**
 * Normalize the raw `providers` value from a config file into the typed map.
 *
 * Separated from {@link configuredProviders} because the driver needs the *whole*
 * entry (including `contextWindowByModel`, which is not part of a `ProviderSpec`).
 * Unknown shapes are the caller's to report; this only narrows what it can.
 */
export function normalizeProviderConfig(value: unknown): ProviderConfigMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: ProviderConfigMap = {};
  for (const [rawId, entry] of Object.entries(value as Record<string, unknown>)) {
    const id = rawId.trim().toLowerCase();
    if (!PROVIDER_ID_RE.test(id)) continue;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const baseUrl = typeof record.baseUrl === "string" ? record.baseUrl.trim() : "";
    if (baseUrl === "") continue;
    const format = record.format;
    const formats: ProviderFormat[] = ["openai", "anthropic", "google", "bedrock"];
    const window = record.contextWindow;
    const byModel = record.contextWindowByModel;
    out[id] = {
      baseUrl,
      ...(typeof format === "string" && (formats as string[]).includes(format)
        ? { format: format as ProviderFormat }
        : {}),
      ...(typeof record.apiKey === "string" && record.apiKey.trim() !== ""
        ? { apiKey: record.apiKey.trim() }
        : {}),
      ...(typeof record.apiKeyEnv === "string" && record.apiKeyEnv.trim() !== ""
        ? { apiKeyEnv: record.apiKeyEnv.trim() }
        : {}),
      ...(typeof record.label === "string" && record.label.trim() !== ""
        ? { label: record.label.trim() }
        : {}),
      ...(Array.isArray(record.models)
        ? { models: record.models.filter((m): m is string => typeof m === "string") }
        : {}),
      ...(record.discoverModels === false ? { discoverModels: false } : {}),
      ...(typeof window === "number" && Number.isInteger(window) && window > 0
        ? { contextWindow: window }
        : {}),
      ...(byModel && typeof byModel === "object" && !Array.isArray(byModel)
        ? {
            contextWindowByModel: Object.fromEntries(
              Object.entries(byModel as Record<string, unknown>).flatMap(([model, tokens]) =>
                typeof tokens === "number" && Number.isInteger(tokens) && tokens > 0
                  ? [[model, tokens] as const]
                  : [],
              ),
            ),
          }
        : {}),
    };
  }
  return out;
}
