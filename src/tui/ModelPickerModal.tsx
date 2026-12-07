import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { ModelInfo } from "../engine/agent/types.js";
import type { ModelCatalogSource } from "../engine/agent/port.js";
import { discoverModelCatalog } from "../engine/agent/modelCatalog.js";
import { sanitizeTerminalText } from "../util/text.js";
import { FEEDBACK_WARN } from "./feedback.js";
import { Modal } from "./Modal.js";
import { filterByQuery, visibleWindow } from "./pickerWindow.js";
import { THEME } from "./theme.js";

export interface ModelPickerResult {
  thinker: string;
  executor: string;
  /**
   * The judge role (ADR-80). Blank means "follow the executor", which is what an
   * unset judge has always meant; the picker offers the executor as its seed so
   * the common case is one Enter away.
   */
  judge: string;
  /**
   * The thinking effort chosen per role, only for the models whose catalog
   * reported levels (ADR-80). A role absent from this map keeps its model's own
   * default, which is what every runtime does when no effort is sent.
   */
  reasoning?: Partial<Record<"thinker" | "executor" | "judge", string>>;
  saveScope: "project" | "global" | "session";
}

export interface ModelPickerModalProps {
  runtime: ModelCatalogSource;
  initialThinker?: string;
  initialExecutor?: string;
  initialJudge?: string;
  onSelect: (result: ModelPickerResult) => void;
  onCancel: () => void;
  /**
   * Whether the third "where do I save this" step is asked. The live console
   * asks (default); `huginn init` skips it because the wizard already decided
   * where the config goes before it opened the picker, and a scope step there
   * would offer a choice the wizard cannot honour.
   */
  saveScopeStep?: "ask" | "skip";
  /** Scope reported when {@link saveScopeStep} is `skip`. Defaults to `project`. */
  defaultSaveScope?: ModelPickerResult["saveScope"];
}

type PickerStep = "thinker" | "executor" | "judge" | "reasoning" | "saveScope";

/** The roles, in the order the picker walks them. */
const ROLE_ORDER = ["thinker", "executor", "judge"] as const;
type PickerRole = (typeof ROLE_ORDER)[number];

const ROLE_LABEL: Record<PickerRole, string> = {
  thinker: "Thinker (Orchestrator)",
  executor: "Executor (Implementation)",
  judge: "Judge (Review & Corrections)",
};

/**
 * The thinking-effort levels for one role, read from an explicit snapshot of the
 * picker's state.
 *
 * Deliberately a pure function of its argument rather than a closure over the
 * component's render variables: `useInput`'s handler is an `useEffectEvent`,
 * so the identity it captures on the first render is the one that reads
 * `selectedThinker`/`availableModels` — and on the first render the catalog is
 * still loading (`[]`). Every `levels.length` read taken through that closure
 * is therefore 0, which made ↑/↓ and the label a silent no-op while the
 * *render* path (which reads fresh state) showed the three rows. Passing the
 * snapshot the caller already keeps in `stateRef.current` makes both paths
 * read the same values, so the cursor moves on the first keypress.
 */
function effortsFor(
  reasoningRole: number,
  state: {
    effortRoles: readonly PickerRole[];
    availableModels: readonly ModelInfo[];
    selectedThinker: string;
    selectedExecutor: string;
    selectedJudge: string;
  },
): string[] {
  const role = state.effortRoles[reasoningRole];
  if (!role) return [];
  const chosen =
    role === "thinker"
      ? state.selectedThinker
      : role === "executor"
        ? state.selectedExecutor
        : state.selectedJudge;
  const entry = state.availableModels.find((model) => model.id === chosen);
  return entry?.reasoningEfforts ?? [];
}

const PERSISTENCE_OPTIONS: Array<{
  id: "project" | "global" | "session";
  label: string;
  detail: string;
}> = [
  {
    id: "project",
    label: "Project Default",
    detail: "Save to .huginn/config.json (recommended for this repository)",
  },
  {
    id: "global",
    label: "Global Default",
    detail: "Save to ~/.huginn/config.json (used across all projects without config)",
  },
  {
    id: "session",
    label: "Session Only",
    detail: "Apply for current session only without writing to disk",
  },
];

const VISIBLE_ITEMS = 6;

function sanitizeKeyInput(input: string): string {
  return input
    .replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "")
    .replace(/[\x00-\x1F\x7F-\x9F]/g, "");
}

/**
 * Three-step model picker (thinker → executor → persistence).
 *
 * REQ-27 / AC-27.7: discovery is rendered truthfully — a loading state, the
 * (sanitized) discovery error, a distinct "no models discovered" empty state
 * with free-text entry, or the real catalog. There is deliberately no
 * `DEFAULT_FALLBACK_MODELS` substitution: the seeds come from the first
 * discovered model, or from the current values passed via props. Large
 * catalogs (≈600–8 000 entries) stay responsive because filtering happens in a
 * `useMemo` and only a 6-row window is rendered.
 */
export const ModelPickerModal = React.memo(function ModelPickerModal({
  runtime,
  initialThinker,
  initialExecutor,
  initialJudge,
  onSelect,
  onCancel,
  saveScopeStep = "ask",
  defaultSaveScope = "project",
}: ModelPickerModalProps) {
  const [step, setStep] = useState<PickerStep>("thinker");
  const [availableModels, setAvailableModels] = useState<ModelInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [discoveryReason, setDiscoveryReason] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [selectedThinker, setSelectedThinker] = useState(initialThinker ?? "");
  const [selectedExecutor, setSelectedExecutor] = useState(initialExecutor ?? "");
  const [selectedJudge, setSelectedJudge] = useState(initialJudge ?? "");
  /**
   * The effort chosen per role. `undefined` per role means "not chosen", which
   * the result omits so the model keeps its own default; the reasoning step only
   * offers a role whose model reported levels (ADR-80).
   */
  const [reasoning, setReasoning] = useState<Partial<Record<PickerRole, string>>>({});
  const [reasoningRole, setReasoningRole] = useState(0);
  const [reasoningIndex, setReasoningIndex] = useState(0);
  const [persistenceIndex, setPersistenceIndex] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const safeRuntimeName = sanitizeTerminalText(runtime.name);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        // AC-27.4 / REV-010: discovery is delegated to the shared helper
        // (REV-503/REV-504/REV-508) so this modal and `huginn init` share one
        // source of truth: it prefers the richer catalog (an empty result can
        // then carry the *reason* it is empty), falls back to the plain accessor,
        // and degrades any failure to an empty catalog. The `reason` is already
        // sanitized at that boundary, so it is never re-sanitized (or rendered
        // raw) here.
        const catalog = await discoverModelCatalog(runtime);

        if (!active) return;
        setAvailableModels(catalog.models);
        setDiscoveryReason(catalog.reason ?? null);
        // Seed from the runtime's own catalog (never a hardcoded list); fall
        // back to the current values passed via props when filled already.
        setSelectedThinker((prev) => prev || catalog.models[0]?.id || "");
        setSelectedExecutor(
          (prev) => prev || catalog.models[1]?.id || catalog.models[0]?.id || "",
        );
        // The judge seeds from the executor (where REVIEW ran before the role
        // existed) or from the caller's current judge; with no catalog at all it
        // stays blank until the executor step fills it, so an empty-discovery
        // runtime still walks all three roles instead of stalling here.
        setSelectedJudge(
          (prev) =>
            prev ||
            catalog.models[2]?.id ||
            catalog.models[1]?.id ||
            catalog.models[0]?.id ||
            initialJudge ||
            "",
        );
      } catch (err) {
        // The helper absorbs every discovery failure, so this branch only guards
        // against an unforeseen error: it keeps the distinct "discovery failed"
        // state rather than leaving the modal stuck on "loading".
        if (active) {
          setDiscoveryError(
            sanitizeTerminalText(err instanceof Error ? err.message : String(err)) ||
              "model discovery failed",
          );
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [runtime]);

  const filteredModels = useMemo(
    () =>
      filterByQuery(availableModels, filter, (model) => [
        model.id,
        model.name,
        model.provider,
        model.description,
      ]),
    [availableModels, filter],
  );

  // Keep selected index within bounds
  useEffect(() => {
    if (selectedIndex >= filteredModels.length) {
      setSelectedIndex(Math.max(0, filteredModels.length - 1));
    }
  }, [filteredModels.length, selectedIndex]);

  // Per-runtime seeds: the current values supplied by the caller (where known),
  // used only as free-text examples — no catalog is fabricated.
  const exampleHints = useMemo(() => {
    const hints: string[] = [];
    if (initialThinker) hints.push(`${sanitizeTerminalText(initialThinker)} (current thinker)`);
    if (initialExecutor) hints.push(`${sanitizeTerminalText(initialExecutor)} (current executor)`);
    if (initialJudge) hints.push(`${sanitizeTerminalText(initialJudge)} (current judge)`);
    return hints;
  }, [initialThinker, initialExecutor, initialJudge]);

  /** The catalog entry behind a `provider/model` reference, when it is listed. */
  const modelInfo = (reference: string): ModelInfo | undefined =>
    availableModels.find((model) => model.id === reference);

  /**
   * The roles the reasoning step applies to: those whose chosen model reported
   * levels. A model with none is not offered, because a control that the runtime
   * would drop is worse than no control (ADR-80).
   */
  const effortRoles = useMemo(() => {
    const chosen: Record<PickerRole, string> = {
      thinker: selectedThinker,
      executor: selectedExecutor,
      judge: selectedJudge,
    };
    return ROLE_ORDER.filter((role) => {
      const efforts = modelInfo(chosen[role])?.reasoningEfforts;
      return Array.isArray(efforts) && efforts.length > 0;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedThinker, selectedExecutor, selectedJudge, availableModels]);

  /** The levels for the role currently being configured (render side). */
  const currentEfforts = (): string[] =>
    effortsFor(
      reasoningRole,
      { effortRoles, availableModels, selectedThinker, selectedExecutor, selectedJudge },
    );

  // Ref bridge ensures useInput callbacks always access the freshest state/props
  // even under React 19's useEffectEvent memoization in Ink reconciler.
  const stateRef = useRef({
    step,
    selectedIndex,
    filter,
    filteredModels,
    availableModels,
    selectedThinker,
    selectedExecutor,
    selectedJudge,
    reasoning,
    reasoningRole,
    reasoningIndex,
    effortRoles,
    persistenceIndex,
    runtime,
    onSelect,
    onCancel,
    saveScopeStep,
    defaultSaveScope,
  });
  stateRef.current = {
    step,
    selectedIndex,
    filter,
    filteredModels,
    availableModels,
    selectedThinker,
    selectedExecutor,
    selectedJudge,
    reasoning,
    reasoningRole,
    reasoningIndex,
    effortRoles,
    persistenceIndex,
    runtime,
    onSelect,
    onCancel,
    saveScopeStep,
    defaultSaveScope,
  };

  useInput((input, key) => {
    const cur = stateRef.current;
    if (key.escape) {
      cur.onCancel();
      return;
    }

    if (cur.step === "saveScope") {
      if (key.upArrow || input === "k") {
        setErrorMsg(null);
        setPersistenceIndex((i) => (i > 0 ? i - 1 : PERSISTENCE_OPTIONS.length - 1));
        return;
      }
      if (key.downArrow || input === "j") {
        setErrorMsg(null);
        setPersistenceIndex((i) => (i < PERSISTENCE_OPTIONS.length - 1 ? i + 1 : 0));
        return;
      }
      if (key.return) {
        const chosen = PERSISTENCE_OPTIONS[cur.persistenceIndex]?.id ?? "project";
        try {
          cur.onSelect({
            thinker: cur.selectedThinker,
            executor: cur.selectedExecutor,
            judge: cur.selectedJudge,
            ...(Object.keys(cur.reasoning).length > 0 ? { reasoning: cur.reasoning } : {}),
            saveScope: chosen,
          });
        } catch (err) {
          setErrorMsg((err as Error).message || "Failed to confirm model selection");
        }
        return;
      }
      if (input === "1") {
        setErrorMsg(null);
        setPersistenceIndex(0);
        return;
      }
      if (input === "2") {
        setErrorMsg(null);
        setPersistenceIndex(1);
        return;
      }
      if (input === "3") {
        setErrorMsg(null);
        setPersistenceIndex(2);
        return;
      }
      return;
    }

    if (cur.step === "reasoning") {
      const levels = effortsFor(cur.reasoningRole, cur);
      if (key.upArrow || input === "k") {
        setErrorMsg(null);
        setReasoningIndex((i) => (i > 0 ? i - 1 : levels.length - 1));
        return;
      }
      if (key.downArrow || input === "j") {
        setErrorMsg(null);
        setReasoningIndex((i) => (i < levels.length - 1 ? i + 1 : 0));
        return;
      }
      if (key.return) {
        setErrorMsg(null);
        const role = cur.effortRoles[cur.reasoningRole];
        const level = levels[cur.reasoningIndex];
        if (role && level) {
          setReasoning((prev) => ({ ...prev, [role]: level }));
        }
        // The next role that still needs a level, or the persistence step.
        const nextRole = cur.reasoningRole + 1;
        if (nextRole < cur.effortRoles.length) {
          setReasoningRole(nextRole);
          setReasoningIndex(0);
        } else if (cur.saveScopeStep === "skip") {
          try {
            cur.onSelect({
              thinker: cur.selectedThinker,
              executor: cur.selectedExecutor,
              judge: cur.selectedJudge,
              ...(Object.keys(cur.reasoning).length > 0 ? { reasoning: cur.reasoning } : {}),
              saveScope: cur.defaultSaveScope,
            });
          } catch (err) {
            setErrorMsg((err as Error).message || "Failed to confirm model selection");
          }
        } else {
          setStep("saveScope");
        }
        return;
      }
      // A role is skippable: an unset effort is the model's own default.
      if (input === "s" || input === "S") {
        const nextRole = cur.reasoningRole + 1;
        if (nextRole < cur.effortRoles.length) {
          setReasoningRole(nextRole);
          setReasoningIndex(0);
        } else if (cur.saveScopeStep === "skip") {
          cur.onSelect({
            thinker: cur.selectedThinker,
            executor: cur.selectedExecutor,
            judge: cur.selectedJudge,
            ...(Object.keys(cur.reasoning).length > 0 ? { reasoning: cur.reasoning } : {}),
            saveScope: cur.defaultSaveScope,
          });
        } else {
          setStep("saveScope");
        }
        return;
      }
      return;
    }

    // Step thinker, executor or judge
    if (key.upArrow) {
      setErrorMsg(null);
      setSelectedIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (key.downArrow) {
      setErrorMsg(null);
      setSelectedIndex((i) => Math.min(Math.max(0, cur.filteredModels.length - 1), i + 1));
      return;
    }
    if (key.return) {
      setErrorMsg(null);
      const chosenModel = cur.filteredModels[cur.selectedIndex];
      let modelId: string | undefined;
      // Whether the `provider/model` shape is required. It is waived for a catalog
      // selection and for runtimes whose own catalog exposes bare ids (REQ-27 /
      // AC-27.3): `agy` and Command Code legitimately list ids with no `/`, and a
      // bare id must reach the CLI verbatim so it can resolve its own short name.
      let requireQualified = true;
      const catalogHasBareIds = cur.availableModels.some((m) => !m.id.includes("/"));
      if (chosenModel) {
        modelId = chosenModel.id;
        requireQualified = false;
      } else {
        const trimmed = cur.filter.trim();
        if (trimmed) {
          if (trimmed.includes("/") || catalogHasBareIds) {
            modelId = trimmed;
            requireQualified = trimmed.includes("/");
          } else {
            // Bare text for a fully-qualified runtime is scoped to this runtime.
            modelId = `${cur.runtime.id}/${trimmed}`;
          }
        } else {
          modelId =
            cur.step === "thinker"
              ? cur.selectedThinker
              : cur.step === "executor"
                ? cur.selectedExecutor
                : cur.selectedJudge;
          if (catalogHasBareIds) requireQualified = false;
        }
      }

      if (!modelId) {
        setErrorMsg(
          `No models discovered from ${safeRuntimeName} — type a provider/model id and press Enter`,
        );
        return;
      }

      if (requireQualified) {
        const slashIdx = modelId.indexOf("/");
        if (slashIdx <= 0 || slashIdx === modelId.length - 1) {
          setErrorMsg("Custom models must be in provider/model format (e.g. anthropic/claude-3-5-sonnet)");
          return;
        }
      }

      if (cur.step === "thinker") {
        setSelectedThinker(modelId);
        setStep("executor");
        setFilter("");
        setSelectedIndex(0);
        return;
      }
      if (cur.step === "executor") {
        setSelectedExecutor(modelId);
        // A judge chosen before this point stays; an unset (or still-following)
        // judge becomes the executor, which is exactly what "unset" means for the
        // role and what keeps a runtime with no catalog usable.
        setSelectedJudge((prev) =>
          prev && prev !== cur.selectedExecutor && prev !== cur.selectedThinker ? prev : modelId,
        );
        setStep("judge");
        setFilter("");
        setSelectedIndex(0);
        return;
      }

      // The judge step: choosing it finishes the model walk. The thinking step
      // follows only for the roles whose model reported levels (ADR-80).
      const chosenEfforts = cur.availableModels.find((m) => m.id === modelId)?.reasoningEfforts;
      const anyEfforts =
        (chosenEfforts && chosenEfforts.length > 0) ||
        cur.availableModels.some(
          (m) =>
            (m.id === cur.selectedThinker || m.id === cur.selectedExecutor) &&
            (m.reasoningEfforts?.length ?? 0) > 0,
        );
      if (anyEfforts) {
        setSelectedJudge(modelId);
        setReasoningRole(0);
        setReasoningIndex(0);
        setStep("reasoning");
        setFilter("");
        setSelectedIndex(0);
        return;
      }
      setSelectedJudge(modelId);
      setFilter("");
      setSelectedIndex(0);
      if (cur.saveScopeStep === "skip") {
        // No scope step: the host already owns the destination.
        try {
          cur.onSelect({
            thinker: cur.selectedThinker,
            executor: cur.selectedExecutor,
            judge: modelId,
            saveScope: cur.defaultSaveScope,
          });
        } catch (err) {
          setErrorMsg((err as Error).message || "Failed to confirm model selection");
        }
      } else {
        setStep("saveScope");
      }
      return;
    }
    if (key.backspace || key.delete) {
      setErrorMsg(null);
      setFilter((f) => f.slice(0, -1));
      setSelectedIndex(0);
      return;
    }

    const clean = sanitizeKeyInput(input);
    if (clean) {
      setErrorMsg(null);
      setFilter((f) => f + clean);
      setSelectedIndex(0);
    }
  });

  // Calculate scroll slice for long model lists
  const modelWindow = visibleWindow(filteredModels.length, selectedIndex, VISIBLE_ITEMS, "center");
  const scrollOffset = modelWindow.offset;
  const visibleModels = filteredModels.slice(modelWindow.offset, modelWindow.end);

  const emptyCatalog = !loading && !discoveryError && availableModels.length === 0;

  const renderHints = () =>
    exampleHints.length > 0 ? (
      <Text color={THEME.muted} wrap="truncate-end">
        e.g. {exampleHints.join("  ·  ")}
      </Text>
    ) : null;

  return (
    <Modal
      title={
        step === "thinker"
          ? "MODEL SELECTOR · Step 1: Choose Thinker (Orchestrator)"
          : step === "executor"
            ? "MODEL SELECTOR · Step 2: Choose Executor (Implementation)"
            : step === "judge"
              ? "MODEL SELECTOR · Step 3: Choose Judge (Review & Corrections)"
              : step === "reasoning"
                ? "MODEL SELECTOR · Step 4: Thinking Effort"
                : "MODEL SELECTOR · Step 5: Save Model Preferences"
      }
      subtitle={`Runtime: ${safeRuntimeName} · Current: T: ${
        sanitizeTerminalText(selectedThinker) || "—"
      } · E: ${sanitizeTerminalText(selectedExecutor) || "—"} · J: ${
        sanitizeTerminalText(selectedJudge) || "—"
      }`}
      hint={
        step === "saveScope"
          ? "↑/↓ or k/j: navigate · 1/2/3: direct pick · Enter: confirm · Esc: cancel"
          : step === "reasoning"
            ? "↑/↓: choose level · Enter: set · s: skip this role · Esc: cancel"
            : "↑/↓: navigate · Enter: select · Type: filter/custom · Esc: cancel"
      }
    >

      {step !== "saveScope" && (
        <Box marginY={0}>
          <Text bold color={THEME.muted}>
            Search:{" "}
          </Text>
          <Text color={THEME.text}>{filter}</Text>
          <Text color={THEME.accent}>▎</Text>
          {filter ? (
            <Text color={THEME.muted}> ({filteredModels.length} matches)</Text>
          ) : (
            <Text color={THEME.muted}> (type to filter or type custom provider/model)</Text>
          )}
        </Box>
      )}

      {errorMsg ? (
        <Box marginY={0}>
          <Text bold color={THEME.danger}>
            {FEEDBACK_WARN} {sanitizeTerminalText(errorMsg)}
          </Text>
        </Box>
      ) : null}

      {loading ? (
        <Box paddingY={1}>
          <Text color={THEME.warn}>Discovering available models from {safeRuntimeName}...</Text>
        </Box>
      ) : step === "reasoning" ? (
        <Box flexDirection="column" marginY={1}>
          <Text bold color={THEME.warn}>
            Thinking effort for {ROLE_LABEL[effortRoles[reasoningRole] ?? "thinker"]}
          </Text>
          <Text color={THEME.muted}>
            Only the levels this model reported are offered; skipping keeps the model's own default.
          </Text>
          {currentEfforts().map((level, idx) => {
            const isSelected = idx === reasoningIndex;
            return (
              <Box key={level} marginY={0}>
                <Text bold color={isSelected ? THEME.accent : THEME.muted}>
                  {isSelected ? " › " : "   "}[{idx + 1}] {level}
                </Text>
              </Box>
            );
          })}
        </Box>
      ) : step === "saveScope" ? (
        <Box flexDirection="column" marginY={1}>
          <Box marginBottom={1}>
            <Text>
              Selected: <Text bold color={THEME.thinker}>{sanitizeTerminalText(selectedThinker)}</Text> (Thinker) ·{" "}
              <Text bold color={THEME.executor}>{sanitizeTerminalText(selectedExecutor)}</Text> (Executor) ·{" "}
              <Text bold color={THEME.accent}>{sanitizeTerminalText(selectedJudge)}</Text> (Judge)
            </Text>
          </Box>
          {Object.keys(reasoning).length > 0 ? (
            <Box marginBottom={1}>
              <Text color={THEME.muted}>
                Thinking: {Object.entries(reasoning).map(([role, level]) => `${role}=${level}`).join(" · ")}
              </Text>
            </Box>
          ) : null}
          <Text bold color={THEME.warn}>
            Where would you like to save these model settings as default?
          </Text>
          {PERSISTENCE_OPTIONS.map((opt, idx) => {
            const isSelected = idx === persistenceIndex;
            return (
              <Box key={opt.id} marginY={0}>
                <Text bold color={isSelected ? THEME.accent : THEME.muted}>
                  {isSelected ? " › " : "   "}
                  [{idx + 1}] {opt.label.padEnd(18)}
                </Text>
                <Text color={isSelected ? THEME.text : THEME.muted}>— {opt.detail}</Text>
              </Box>
            );
          })}
        </Box>
      ) : discoveryError ? (
        <Box flexDirection="column" paddingY={1}>
          <Text bold color={THEME.danger}>
            {FEEDBACK_WARN} Model discovery from {safeRuntimeName} failed: {discoveryError}
          </Text>
          <Text color={THEME.muted}>Type a provider/model id and press Enter to continue.</Text>
          {/* AC-31.2: free-text entry *or* the `/model <id>` shortcut, never a bare cause. */}
          <Text color={THEME.muted}>Or press Esc and retry /model &lt;id&gt; once the CLI can list models again.</Text>
          {renderHints()}
        </Box>
      ) : emptyCatalog ? (
        <Box flexDirection="column" paddingY={1}>
          <Text color={THEME.warn}>
            No models discovered from {safeRuntimeName} —{" "}
            {discoveryReason ?? "type a provider/model id and press Enter"}
          </Text>
          {discoveryReason ? (
            <Text color={THEME.muted}>Type a provider/model id and press Enter to continue.</Text>
          ) : null}
          <Text color={THEME.muted}>Or press Esc and retry /model &lt;id&gt; once the CLI can list models again.</Text>
          {renderHints()}
        </Box>
      ) : (
        <Box flexDirection="column" marginY={0}>
          {filteredModels.length === 0 ? (
            <Box paddingY={1} flexDirection="column">
              <Text color={THEME.warn}>No models matching "{sanitizeTerminalText(filter)}"</Text>
              <Text color={THEME.muted}>
                Press Enter to use custom model string "{sanitizeTerminalText(filter.trim())}"
              </Text>
            </Box>
          ) : (
            visibleModels.map((m, relativeIdx) => {
              const actualIdx = scrollOffset + relativeIdx;
              const isSelected = actualIdx === selectedIndex;
              const providerBadge = `[${sanitizeTerminalText(m.provider)}]`;
              const modelName = sanitizeTerminalText(m.name);
              const modelId = sanitizeTerminalText(m.id);
              return (
                <Box key={m.id} justifyContent="space-between">
                  <Box>
                    <Text bold color={isSelected ? THEME.accent : THEME.muted}>
                      {isSelected ? " › " : "   "}
                    </Text>
                    <Text bold color={isSelected ? THEME.thinker : THEME.muted}>
                      {providerBadge.padEnd(12)}{" "}
                    </Text>
                    <Text bold color={isSelected ? THEME.text : THEME.muted}>
                      {modelName.padEnd(24)}{" "}
                    </Text>
                    <Text color={isSelected ? THEME.accent : THEME.muted}>
                      ({modelId})
                    </Text>
                  </Box>
                  {m.description && (
                    <Text color={THEME.muted} wrap="truncate-end">
                      {sanitizeTerminalText(m.description).slice(0, 32)}
                    </Text>
                  )}
                </Box>
              );
            })
          )}
          {filteredModels.length > VISIBLE_ITEMS && (
            <Box justifyContent="center" marginTop={0}>
              <Text color={THEME.muted}>
                showing {scrollOffset + 1}-{Math.min(filteredModels.length, scrollOffset + VISIBLE_ITEMS)} of {filteredModels.length} (use ↑/↓ to scroll)
              </Text>
            </Box>
          )}
        </Box>
      )}
    </Modal>
  );
});
