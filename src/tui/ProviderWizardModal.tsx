import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { sanitizeTerminalText } from "../util/text.js";
import { FEEDBACK_WARN } from "./feedback.js";
import { Modal } from "./Modal.js";
import { THEME } from "./theme.js";
import {
  EMPTY_PROVIDER_DRAFT,
  PROVIDER_FIELD_ORDER,
  PROVIDER_FIELD_SPECS,
  draftToConfigPatch,
  pendingFields,
  providerDraftProblems,
  validateField,
  type ProviderDraft,
  type ProviderField,
} from "./providerForm.js";
import type { UserConfig } from "../config.js";

export interface ProviderWizardResult {
  /** The id the provider was saved under, for the confirmation line. */
  id: string;
  /** The config patch to merge and persist (ADR-80). */
  patch: UserConfig;
}

export interface ProviderWizardModalProps {
  /** The config the patch is merged into, so an existing key is not lost. */
  existing?: UserConfig;
  onSave: (result: ProviderWizardResult) => void;
  onCancel: () => void;
}

const VISIBLE_CHOICES = 4;

function cleanKeyInput(input: string): string {
  return input
    .replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "")
    .replace(/[\x00-\x1F\x7F-\x9F]/g, "");
}

/**
 * The interactive provider wizard (ADR-80).
 *
 * Adding a provider used to be a hand edit plus a `doctor` run. This walks the
 * fields the native runtime actually reads, validates each answer as it is typed
 * (so a bad URL is corrected where it was typed, not at the first turn), and
 * finishes by running the *same* validator the loader uses before it writes.
 *
 * The state machine lives in `providerForm.ts`; this file is its renderer plus
 * the key handling, which is why every rule above is testable without a TTY.
 */
export function ProviderWizardModal({
  existing,
  onSave,
  onCancel,
}: ProviderWizardModalProps): React.ReactElement {
  const [draft, setDraft] = useState<ProviderDraft>(EMPTY_PROVIDER_DRAFT);
  const [buffer, setBuffer] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [choiceIndex, setChoiceIndex] = useState(0);
  const [review, setReview] = useState(false);

  const pending = pendingFields(draft);
  const field: ProviderField | undefined = pending[0];
  const spec = field ? PROVIDER_FIELD_SPECS[field] : undefined;
  const choices = spec?.choices;
  const totalFields = Object.keys(PROVIDER_FIELD_SPECS).length;
  const answeredCount = totalFields - pending.length;

  /** Take the current answer and move to the next field, or to the review step. */
  const commit = (value: string): void => {
    if (!field) return;
    const reason = validateField(field, value);
    if (reason) {
      setError(reason);
      return;
    }
    const next: ProviderDraft = { ...draft, [field]: value.trim() };
    // Choosing `none` or `inline` must not leave a stale `env` answer behind,
    // or the written entry would carry both.
    if (field === "auth" && value.trim() === "none") {
      next.apiKeyEnv = "";
      next.apiKey = "";
    }
    setDraft(next);
    setBuffer("");
    setError(null);
    setChoiceIndex(0);
    if (pendingFields(next).length === 0) setReview(true);
  };

  const save = (): void => {
    const problems = providerDraftProblems(draft);
    if (problems.length > 0) {
      setError(problems.join("; "));
      setReview(false);
      return;
    }
    onSave({ id: draft.id.trim().toLowerCase(), patch: draftToConfigPatch(draft, existing) });
  };

  useInput((input, key) => {
    if (key.escape) {
      onCancel();
      return;
    }
    if (review) {
      if (key.return) save();
      // Backspace at the review step re-opens the last answer, so a typo does
      // not cost the whole form.
      if (key.backspace || key.delete) {
        // Re-open the last *asked* field so a typo does not cost the whole form.
        const order = PROVIDER_FIELD_ORDER;
        const lastAsked = [...order].reverse().find((name) => {
          if (name === "apiKeyEnv") return draft.auth === "env";
          if (name === "apiKey") return draft.auth === "inline";
          return true;
        });
        if (lastAsked) {
          setDraft((d) => ({ ...d, [lastAsked]: "" }));
          setBuffer("");
        }
        setReview(false);
        setError(null);
      }
      return;
    }
    if (!field) return;

    // A field with choices is navigated, not typed: the wizard offers the values
    // the loader accepts instead of letting a typo become a config problem.
    if (choices) {
      if (key.upArrow || input === "k") {
        setChoiceIndex((i) => (i > 0 ? i - 1 : choices.length - 1));
        setError(null);
        return;
      }
      if (key.downArrow || input === "j") {
        setChoiceIndex((i) => (i < choices.length - 1 ? i + 1 : 0));
        setError(null);
        return;
      }
      if (key.return) {
        commit(choices[choiceIndex] ?? choices[0]!);
        return;
      }
      // A digit picks a choice directly, like the other modals.
      const digit = Number(input);
      if (Number.isInteger(digit) && digit >= 1 && digit <= choices.length) {
        commit(choices[digit - 1]!);
        return;
      }
      return;
    }

    if (key.return) {
      commit(buffer);
      return;
    }
    if (key.backspace || key.delete) {
      setError(null);
      setBuffer((b) => b.slice(0, -1));
      return;
    }
    const clean = cleanKeyInput(input);
    if (clean) {
      setError(null);
      setBuffer((b) => b + clean);
    }
  });

  const summary = Object.entries(draft)
    .filter(([, value]) => value !== "")
    .map(([key, value]) => key + ": " + (key === "apiKey" ? "***" : value));

  const subtitle = review
    ? "Review and press Enter to save"
    : field
      ? "Field " + String(answeredCount + 1) + " of " + String(totalFields) + ": " + (spec?.question ?? field)
      : "Complete";

  return (
    <Modal
      title="PROVIDER WIZARD · Add a native provider"
      subtitle={subtitle}
      hint={
        review
          ? "Enter save · Esc cancel"
          : choices
            ? "↑/↓ choose · 1-9 pick · Enter confirm · Esc cancel"
            : "Enter confirm · Backspace erase · Esc cancel"
      }
    >
      {error ? (
        <Box marginY={0}>
          <Text bold color={THEME.danger}>
            {FEEDBACK_WARN} {sanitizeTerminalText(error)}
          </Text>
        </Box>
      ) : null}
      {review ? (
        <Box flexDirection="column" marginY={1}>
          <Text bold color={THEME.warn}>
            Provider "{sanitizeTerminalText(draft.id)}" is valid
          </Text>
          <Text color={THEME.muted}>These values will be written to .huginn/config.json:</Text>
          {summary.map((line) => (
            <Text key={line} color={THEME.text}>
              {"  "}{sanitizeTerminalText(line)}
            </Text>
          ))}
        </Box>
      ) : field && choices ? (
        <Box flexDirection="column" marginY={1}>
          <Text color={THEME.muted}>{spec?.hint}</Text>
          {choices.slice(0, VISIBLE_CHOICES).map((choice, idx) => {
            const selected = idx === choiceIndex;
            return (
              <Text key={choice} bold color={selected ? THEME.accent : THEME.muted}>
                {selected ? " › " : "   "}[{idx + 1}] {choice}
              </Text>
            );
          })}
        </Box>
      ) : (
        <Box flexDirection="column" marginY={1}>
          <Text color={THEME.muted}>{spec?.hint}</Text>
          <Box>
            <Text color={THEME.accent}>{"> "}</Text>
            <Text color={THEME.text}>{sanitizeTerminalText(buffer)}</Text>
            <Text color={THEME.accent}>▎</Text>
          </Box>
        </Box>
      )}
    </Modal>
  );
}
