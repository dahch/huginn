# Module → requirement map

A navigation index for `SPEC.md`, the single authoritative requirements ledger. It replaces
`SPEC_ORCHESTRATOR.md`, which restated the orchestrator with its own REQ numbering and collided with
this one (its REQ-8 and REQ-12 meant different things than `SPEC.md`'s). The IDs below are the
canonical `SPEC.md` ones.

| Module | Requirements |
|---|---|
| `src/cli.ts` | REQ-9, REQ-14, REQ-26, REQ-42, REQ-53, REQ-67 |
| `src/plan/parser.ts` | REQ-55 |
| `src/engine/cycle.ts`, `src/engine/phases.ts` | REQ-40, REQ-49, REQ-56, REQ-57, REQ-60…REQ-63 |
| `src/engine/gate.ts` | REQ-40, REQ-60 |
| `src/engine/decisionBroker.ts`, `src/engine/types.ts` | REQ-37 |
| `src/state/store.ts`, `src/state/schema.ts` | REQ-44, REQ-57, REQ-67 |
| `src/engine/planMode.ts` | REQ-55 |
| `src/engine/steps/` | REQ-40, REQ-41, REQ-60, REQ-61, REQ-64…REQ-66 |
| `src/engine/memory/`, `src/engine/steps/retrieval.ts` | REQ-64…REQ-66 |
| `src/engine/sandbox.ts`, `src/engine/verify.ts` | REQ-56 |
| `src/engine/homeGuard.ts` | REQ-78 |
| `src/tui/*`, `src/headless.ts` | REQ-21, REQ-29, REQ-31, REQ-51, REQ-52, REQ-68, REQ-69, REQ-70, REQ-71, REQ-72, REQ-73, REQ-74, REQ-75, REQ-76, REQ-77 |
| `src/tui/Modal.tsx`, `src/tui/footer.ts` | REQ-75, REQ-77 |
| `src/tui/sessionContext.ts`, `src/tui/RavenHeader.tsx`, `src/tui/InfoPanel.tsx` | REQ-47, REQ-76, REQ-77 |
| `src/tui/search.ts`, `src/tui/clipboard.ts` | REQ-72 |
| `src/tui/markdown.tsx` | REQ-74 |
| `src/tui/pickerWindow.ts`, `src/tui/PickerList.tsx` | REQ-27, REQ-33, REQ-54, REQ-75 |
| `src/engine/permissionPolicy.ts`, `src/engine/runtimeEvents.ts`, `src/engine/agent/drivers/opencode.ts` | REQ-37, REQ-42, REQ-67 |
| `src/engine/liveMode.ts`, `src/engine/liveRepo.ts` | REQ-44, REQ-54 |
| `src/state/liveSession.ts` | REQ-44, REQ-53 |
| `src/engine/gitRepo.ts` | REQ-39 |
| `src/engine/agent/` | REQ-22, REQ-27, REQ-32, REQ-33, REQ-43, REQ-58, REQ-67, REQ-78 |
| `src/engine/agent/selection.ts` | ADR-78: the selectable-runtime list and availability probe (`native` + targets) |
| `src/engine/agent/drivers/native.ts`, `src/engine/agent/native/` | ADR-77: huginn's own loop, its toolset, byte-bounded fs helpers, and the provider table |
| `src/engine/policy.ts` | ADR-77: the tool-call policy (containment, read-only phases, command denylist, budget) |
| `src/engine/verdict.ts` | ADR-77: structured verdicts and the Muninn memory hook |
| `src/engine/agent/native/provider.ts` | ADR-79: configured providers, model discovery, context-window capture; ADR-80: thinking-effort levels and request fields |
| `src/engine/modelRouter.ts`, `src/engine/roles.ts` | ADR-80: the three roles, and the (agent) each one runs on |
| `src/engine/correctionPlan.ts` | ADR-80: the judge's structured correction plan, parsed and rendered for the executor |
| `src/engine/judgeContext.ts` | ADR-80: the worktree diff and changed files the judge reads for itself |
| `src/engine/orchestrator.ts`, `src/engine/phaseGraph.ts` | ADR-80: which read-only stages may overlap, and the constrained choice the thinker answers |
| `src/engine/streamRedact.ts` | ADR-80: keeps the question protocol out of the live stream |
| `src/tui/providerForm.ts`, `src/tui/ProviderWizardModal.tsx` | ADR-80: the provider wizard, validated against the native loader |
| `src/update.ts` | background version check (no numbered requirement) |
