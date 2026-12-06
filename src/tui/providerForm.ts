import { providerConfigProblems } from "../engine/agent/native/provider.js";
import type { UserConfig } from "../config.js";

/**
 * The provider wizard's form, as data (ADR-80).
 *
 * Adding an endpoint to the native runtime used to mean hand-editing
 * `.huginn/config.json` and running `doctor` to find out whether the edit was
 * valid — the one remaining piece of the provider story that was documentation
 * rather than a product. The form itself is a list of *fields*, and this module
 * is the pure half of it: which question comes next, what counts as an answer,
 * and what the config entry looks like once the answers are in.
 *
 * Kept apart from the Ink component on purpose. The modal is then a renderer of
 * this state machine, and every rule below is testable without a terminal.
 */

/** The fields, in the order the wizard asks them. */
export const PROVIDER_FIELDS = [
  "id",
  "baseUrl",
  "format",
  "auth",
  "apiKeyEnv",
  "apiKey",
  "models",
  "discoverModels",
  "contextWindow",
  "label",
] as const;

export type ProviderField = (typeof PROVIDER_FIELDS)[number];

/** The fields as a plain mutable array, for callers that walk them backwards. */
export const PROVIDER_FIELD_ORDER: readonly ProviderField[] = PROVIDER_FIELDS;

/** What the wizard has collected so far. Every field is a string: a form is text. */
export interface ProviderDraft {
  id: string;
  baseUrl: string;
  format: string;
  /** `env` (recommended: no secret in the file), `inline`, or `none` (keyless). */
  auth: string;
  apiKeyEnv: string;
  apiKey: string;
  /** Comma-separated model ids, as typed. */
  models: string;
  /** `yes` / `no`. */
  discoverModels: string;
  /** Tokens, or blank for "the provider should say". */
  contextWindow: string;
  label: string;
}

export const EMPTY_PROVIDER_DRAFT: ProviderDraft = {
  id: "",
  baseUrl: "",
  format: "openai",
  auth: "env",
  apiKeyEnv: "",
  apiKey: "",
  models: "",
  discoverModels: "yes",
  contextWindow: "",
  label: "",
};

/** The formats the native runtime can actually build a client for. */
export const PROVIDER_FORMATS = ["openai", "anthropic", "google", "bedrock"] as const;

/** What to ask, in words a user can answer without reading the docs. */
export interface ProviderFieldSpec {
  field: ProviderField;
  question: string;
  hint: string;
  /** Blank is a valid answer (the field is optional). */
  optional: boolean;
  /** Suggested values, offered as a picker when the terminal can show one. */
  choices?: readonly string[];
}

export const PROVIDER_FIELD_SPECS: Record<ProviderField, ProviderFieldSpec> = {
  id: {
    field: "id",
    question: "Provider id",
    hint: "lower-case, used as the <id>/ prefix: mygateway",
    optional: false,
  },
  baseUrl: {
    field: "baseUrl",
    question: "Base URL",
    hint: "without /models: https://gateway.internal/v1",
    optional: false,
  },
  format: {
    field: "format",
    question: "Wire format",
    hint: "openai is what every compatible gateway speaks",
    optional: false,
    choices: PROVIDER_FORMATS,
  },
  auth: {
    field: "auth",
    question: "Authentication",
    hint: "env keeps the key out of the file; none is for a local server",
    optional: false,
    choices: ["env", "inline", "none"],
  },
  apiKeyEnv: {
    field: "apiKeyEnv",
    question: "Environment variable holding the key",
    hint: "e.g. MY_GATEWAY_KEY (the key itself is never written)",
    optional: false,
  },
  apiKey: {
    field: "apiKey",
    question: "API key",
    hint: "stored in the config file in clear text; prefer env",
    optional: false,
  },
  models: {
    field: "models",
    question: "Model ids to offer when discovery is off",
    hint: "comma-separated, or blank to rely on discovery",
    optional: true,
  },
  discoverModels: {
    field: "discoverModels",
    question: "Discover models from /models?",
    hint: "yes unless the endpoint rejects that route",
    optional: false,
    choices: ["yes", "no"],
  },
  contextWindow: {
    field: "contextWindow",
    question: "Context window to assume (tokens)",
    hint: "blank lets the provider state it; a guess becomes a truncation",
    optional: true,
  },
  label: {
    field: "label",
    question: "Display name",
    hint: "blank uses the provider id",
    optional: true,
  },
};

/**
 * Which fields this draft still needs answered, in order.
 *
 * The two conditional jumps are the whole reason this is a function rather than a
 * constant list: `apiKeyEnv` is only asked when the user chose `env`, and
 * `apiKey` only when they chose `inline`. A keyless provider is asked neither.
 */
export function pendingFields(draft: ProviderDraft): ProviderField[] {
  return PROVIDER_FIELDS.filter((field) => {
    if (field === "apiKeyEnv") return draft.auth === "env";
    if (field === "apiKey") return draft.auth === "inline";
    return true;
  }).filter((field) => {
    // The two list-ish optional fields are still *asked* (to be skipped), so
    // "pending" means "not answered yet", not "invalid".
    return !isAnswered(draft, field);
  });
}

/** Whether the wizard has moved past a field (a blank is an answer when optional). */
export function isAnswered(draft: ProviderDraft, field: ProviderField): boolean {
  const value = draft[field]?.trim() ?? "";
  if (field === "format") return value !== "";
  if (field === "auth") return value !== "";
  if (field === "discoverModels") return value !== "";
  // Required fields are only answered when they hold something.
  if (!PROVIDER_FIELD_SPECS[field].optional) return value !== "";
  return value !== "";
}

/**
 * Whether the wizard may advance past `field` with `value`.
 *
 * Returns the reason when it may not, so the modal can show it instead of a
 * generic "invalid". `undefined` means the answer is acceptable (including a
 * blank one for an optional field).
 */
export function validateField(field: ProviderField, value: string): string | undefined {
  const text = value.trim();
  const spec = PROVIDER_FIELD_SPECS[field];
  if (text === "") return spec.optional ? undefined : `${spec.question} is required`;

  switch (field) {
    case "id":
      // The same rule the provider loader enforces, stated early so the mistake
      // is caught here instead of at the first turn.
      return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(text)
        ? undefined
        : "use lower-case letters, digits, - and _, starting with a letter or digit";
    case "baseUrl": {
      let url: URL;
      try {
        url = new URL(text);
      } catch {
        return "not a URL (expected https://host/v1)";
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return `must be http(s), got "${url.protocol}"`;
      }
      return undefined;
    }
    case "format":
      return (PROVIDER_FORMATS as readonly string[]).includes(text)
        ? undefined
        : `must be one of ${PROVIDER_FORMATS.join(", ")}`;
    case "auth":
      return ["env", "inline", "none"].includes(text)
        ? undefined
        : "must be env, inline or none";
    case "discoverModels":
      return ["yes", "no"].includes(text.toLowerCase()) ? undefined : "must be yes or no";
    case "contextWindow":
      return /^[0-9]+$/.test(text) && Number(text) > 0
        ? undefined
        : "must be a positive whole number of tokens";
    case "apiKeyEnv":
      return /^[A-Za-z_][A-Za-z0-9_]*$/.test(text)
        ? undefined
        : "must be a variable name (letters, digits, underscores)";
    default:
      return undefined;
  }
}

/**
 * The provider entry the answers describe.
 *
 * Built as the *config file* sees it — `providers[<id>]` — so the wizard and a
 * hand edit produce byte-identical shapes, and `providerConfigProblems` can be
 * the single validator both go through.
 */
export function draftToProviderEntry(draft: ProviderDraft): Record<string, unknown> {
  const entry: Record<string, unknown> = { baseUrl: draft.baseUrl.trim() };
  const format = draft.format.trim() || "openai";
  if (format !== "openai") entry.format = format;
  if (draft.auth === "env" && draft.apiKeyEnv.trim() !== "") entry.apiKeyEnv = draft.apiKeyEnv.trim();
  if (draft.auth === "inline" && draft.apiKey.trim() !== "") entry.apiKey = draft.apiKey.trim();
  if (draft.auth === "none") {
    // Keyless in the config's own vocabulary: no key and no variable.
    delete entry.apiKeyEnv;
  }
  const models = draft.models
    .split(",")
    .map((model) => model.trim())
    .filter((model) => model.length > 0);
  if (models.length > 0) entry.models = models;
  if (draft.discoverModels.trim().toLowerCase() === "no") entry.discoverModels = false;
  const window = draft.contextWindow.trim();
  if (window !== "" && /^[0-9]+$/.test(window)) entry.contextWindow = Number(window);
  if (draft.label.trim() !== "") entry.label = draft.label.trim();
  return entry;
}

/** The config patch for a finished draft: one new key under `providers`. */
export function draftToConfigPatch(
  draft: ProviderDraft,
  existing?: UserConfig,
): UserConfig {
  const id = draft.id.trim().toLowerCase();
  const providers = {
    ...((existing?.providers as Record<string, unknown> | undefined) ?? {}),
    [id]: draftToProviderEntry(draft),
  };
  return { providers };
}

/**
 * The last check before writing: the candidate config, run through the very
 * validator the native runtime uses at start-up.
 *
 * This is what makes "validated before writing" true rather than aspirational: a
 * wizard that invents its own rules drifts from the loader, and the drift shows up
 * as a provider that looks configured and fails on the first turn.
 */
export function providerDraftProblems(draft: ProviderDraft): string[] {
  const id = draft.id.trim().toLowerCase();
  if (id === "") return ["Provider id is required"];
  const problems = providerConfigProblems({ [id]: draftToProviderEntry(draft) });
  // The validator speaks in `providers["id"].field`; the person typing is looking
  // at a form, so the id is already known and the prefix is noise.
  return problems.map((problem) => problem.replace(new RegExp(`^providers\\["${id}"\\]\\.`), ""));
}
