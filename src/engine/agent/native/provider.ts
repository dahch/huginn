import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { ModelCatalog, ModelInfo } from "../types";
import type { ModelResolution } from "../port";

/**
 * Which models the native runtime can build, and from which credentials.
 *
 * The rule the rest of this repository already follows applies here with more
 * force: **never invent a capability**. A provider is listed only when this
 * module can construct a working `Model` for it, and a model reference that
 * cannot be built fails with a sentence naming the missing variable rather than
 * falling back to a default the user did not choose (which is how one run came to
 * bill a different model than the UI showed).
 *
 * Providers come in two shapes:
 *
 * - **Native adapters** (`anthropic`, `openai`, `google`, `bedrock`) where the
 *   SDK ships a first-class client.
 * - **OpenAI-compatible endpoints** (`deepseek`, `ollama`, and anything the user
 *   declares), which are the same `OpenAIModel` with `api: "chat"` pointed at a
 *   different `baseURL`. That is what makes "any model" true instead of
 *   aspirational: a local Ollama, a DeepSeek key, or an internal gateway all work
 *   without a new driver.
 */

/** How to build one provider: which client, and what it needs from the environment. */
export interface ProviderSpec {
  /** Provider prefix in `provider/model`. */
  readonly id: string;
  /** Human name for `huginn runtime list` and error messages. */
  readonly label: string;
  /** Client family. */
  readonly kind: "anthropic" | "openai" | "google" | "bedrock";
  /** Environment variables that may carry the key, in order of preference. */
  readonly apiKeyEnv: readonly string[];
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
}

/**
 * The providers this driver can build today.
 *
 * `deepseek` and `ollama` are here because this machine — and every machine that
 * runs a local model — reaches them through the OpenAI wire format, not because
 * they are special-cased anywhere else in the driver.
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
    models: ["qwen3-coder", "llama3.3", "lfm3:homelab"],
    keyless: true,
  },
];

/** Look a provider up by its `provider/model` prefix. */
export function providerSpec(provider: string): ProviderSpec | undefined {
  return PROVIDERS.find((spec) => spec.id === provider.toLowerCase());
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
 * This is the escape hatch that keeps the driver from needing a code change per
 * endpoint, and it is the reason the catalog can say "unknown provider" with a
 * fix instead of a shrug.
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

/**
 * The providers whose served models are cheap and credential-free to ask about.
 *
 * Only the local one: probing a paid gateway on every `runtime list` would be a
 * network call and a bill, and its catalog is not huginn's to enumerate.
 */
export function discoverableProviders(): ProviderSpec[] {
  return PROVIDERS.filter((spec) => spec.keyless === true);
}

/** Resolve a provider spec from the built-in table, then the declared list. */
export function resolveProvider(provider: string, env: Record<string, string | undefined>): ProviderSpec | undefined {
  return providerSpec(provider) ?? declaredProvider(provider, env);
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
 * Add the models a **local** OpenAI-compatible endpoint actually serves.
 *
 * The static table cannot know what a user has pulled, and listing a name the
 * server does not have is the same failure as an empty catalog. So the driver asks
 * the endpoint, for the one provider where that is cheap and credential-free
 * (`ollama`'s `/v1/models`), and merges the answer with a short timeout. Any
 * failure returns `undefined`: an unreachable server is reported by
 * {@link explainModelReference}, not invented here.
 */
export async function discoveredModels(
  spec: ProviderSpec,
  env: Record<string, string | undefined>,
  timeoutMs = 1_500,
): Promise<string[] | undefined> {
  const baseUrl = baseUrlFor(spec, env);
  if (!baseUrl) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, {
      signal: controller.signal,
      headers: apiKeyFrom(spec, env) ? { authorization: `Bearer ${apiKeyFrom(spec, env)}` } : {},
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { data?: Array<{ id?: unknown }> };
    const ids = (body.data ?? [])
      .map((entry) => (typeof entry.id === "string" ? entry.id : ""))
      .filter((id) => id !== "");
    return ids.length > 0 ? ids : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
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
 * Every branch names something the user can do: install nothing, set a variable,
 * declare a provider, or pass a different reference.
 */
export function explainModelReference(
  reference: string,
  env: Record<string, string | undefined> = process.env,
  homeDir: string = homedir(),
): string {
  const parts = splitModelReference(reference);
  if (!parts) {
    return `"${reference}" is not a "provider/model" reference (for example "ollama/qwen3-coder")`;
  }
  const spec = resolveProvider(parts.provider, env);
  if (!spec) {
    const known = PROVIDERS.map((p) => p.id).join(", ");
    return (
      `the native runtime has no "${parts.provider}" provider. Known providers: ${known}. ` +
      `For another OpenAI-compatible endpoint, set HUGINN_NATIVE_PROVIDERS=${parts.provider} and ` +
      `${parts.provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_BASE_URL=<url>`
    );
  }
  if (!spec.keyless && spec.kind !== "bedrock" && !apiKeyFrom(spec, env, homeDir)) {
    const file = spec.keyFile ? `, or a key in ~/${spec.keyFile.path}` : "";
    return `the "${spec.id}" provider needs ${spec.apiKeyEnv.join(" or ")} in the environment${file}`;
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
 * user declared moments ago in `HUGINN_NATIVE_PROVIDERS`, for a reason the caller
 * cannot see.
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

/**
 * The catalog: what this build knows by name, plus what the environment makes
 * usable.
 *
 * A model is listed as available only when its provider's credentials exist. The
 * alternative — listing everything and failing at the first turn — is the
 * "empty catalog is indistinguishable from failure" problem the other drivers
 * spent ADR-27 solving.
 */
export function nativeCatalog(
  env: Record<string, string | undefined> = process.env,
  extra: Record<string, string[]> = {},
  homeDir: string = homedir(),
): ModelCatalog {
  const models: ModelInfo[] = [];
  for (const spec of PROVIDERS) {
    if (spec.kind === "bedrock") {
      // Bedrock resolves credentials through the AWS chain. The chain itself is the
      // SDK's, but its entry points are checkable, and listing Bedrock on a machine
      // with no AWS credentials is the same lie as listing a CLI that is not
      // installed.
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
    // and `native` would look available on a machine with nothing configured. A
    // gateway that needs a key is usable as soon as the key exists.
    const discovered = extra[spec.id] ?? [];
    const hasKey =
      spec.keyless === true ? discovered.length > 0 : apiKeyFrom(spec, env, homeDir) !== undefined;
    if (!hasKey) continue;
    // Discovered models first: they are what the endpoint actually serves. The
    // static list fills in the rest for a provider that answered.
    for (const model of new Set([...discovered, ...spec.models])) {
      models.push({
        id: `${spec.id}/${model}`,
        name: model,
        provider: spec.id,
        description: spec.baseUrl ? `${spec.label} at ${baseUrlFor(spec, env)}` : spec.label,
      });
    }
  }

  // Declared providers contribute nothing to the static list: their models are
  // discoverable only by asking the endpoint, which is the caller's choice.
  if (models.length === 0) {
    return {
      models,
      reason:
        "no native provider is usable in this environment: set ANTHROPIC_API_KEY, OPENAI_API_KEY, " +
        "DEEPSEEK_API_KEY or GOOGLE_API_KEY, sign in to a gateway (commandcode reads ~/.pi/agent/auth.json), " +
        "or point OLLAMA_BASE_URL at a local server that is running",
    };
  }
  return { models };
}
