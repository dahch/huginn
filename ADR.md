# Huginn — Architecture Decision Records

These ADRs are inferred from the codebase as it exists today. Each record
states the context, the decision as implemented, and the consequences —
including the alternatives that the code structure rules out or deliberately
avoids. They are ordered by how central the decision is to the design.

---

## ADR-1: Pipeline-as-data over imperative control flow

- **Date**: 2026-08-07 (inferred)
- **Status**: Accepted
- **Context**: Huginn must run the same eight-phase cycle on every iteration of
  a plan, with retry, fix, and escalation behavior that is nearly identical
  across phases yet differs in the details: three gate styles (`spec-audit`,
  `validate-step`, `judge`), different fix phases, and two phases that must
  never block. An imperative `if (phase === ...)` chain in the engine would
  duplicate the retry loop for each phase and make the pipeline order invisible.
- **Decision**: The pipeline is a data table — `STEP_BY_PHASE` in
  `src/engine/cycle.ts` — where each step declares its `phase`, phase function
  `fn`, `gate` kind, `fixPhase`, `fixLabel`, and `blocking` flag. One generic
  `runPhase()` loop drives every step: run once → gate → record → fix on the
  thinker → retry → escalate. The table gives each phase its implementation, not
  the order: since ADR-35 the order is the active methodology profile
  (`phasesForProfile`, `src/engine/profiles.ts`), which `pipelineFor` resolves
  into steps, and `MAIN_PHASES` in `src/engine/types.ts` remains the
  vocabulary/index the state store's progress renderer and the CLI's
  `--only-phase` validation share. No frontend keeps its own copy of the order:
  the run dashboard's `PipelineCard` lists `phasesForProfile(cfg.profile)`.
- **Consequences**:
  - *Positive*: adding a phase is adding one table row plus its `phases.ts`
    function; retry/escalation semantics cannot diverge per phase; the
    non-blocking nature of `DOC_SYNC`/`COMMIT_ALL` is a one-word flag.
  - *Negative*: phase-specific control flow is hidden behind the table's
    `gate`/`fixPhase` indirection; reading the engine requires understanding
    the `PipelineStep` contract first.
  - *Alternative considered*: a chain of explicit per-phase methods with a
    shared retry helper — rejected because the helper would still need a
    switch, and the pipeline order would be scattered across the class.

## ADR-2: FIFO decision broker

- **Date**: 2026-08-07 (inferred)
- **Status**: Accepted
- **Context**: Two independent producers create decision requests: the engine
  (`gate-blocked` escalations) and the opencode permission event stream
  (`permission` requests in `--permissions ask` mode). Both can be pending at
  the same time. A naive "render the latest request, resolve whatever the user
  answered" approach can silently overwrite an earlier request — the code
  comment in `src/engine/decisionBroker.ts` states this previously "orphaned a
  promise and hung the run."
- **Decision**: All decisions flow through one `DecisionBroker` — a FIFO queue
  of `{req, resolve}` pairs. Only the head of the queue is surfaced via the
  `decision` event; resolving it resolves that promise and surfaces the next.
  `request()` emits `decision` only when the new request becomes the head.
  `resolveAll(choice)` drains the queue on abort/error so no pending `await`
  outlives the run.
- **Consequences**:
  - *Positive*: every request gets exactly one answer, in arrival order; the
    engine can safely `await` a decision without worrying about pre-emption;
    abort is a clean O(n) drain.
  - *Negative*: a stuck human blocks later decisions (correct — they are
    presented one at a time); the broker itself must be single-threaded.
  - *Alternative considered*: a per-request promise with a `last-wins` render —
    rejected for the hang it caused; a priority queue — rejected, no request
    kind is more important than another.

## ADR-3: Fail-closed gates

- **Date**: 2026-08-07 (inferred)
- **Status**: Accepted
- **Context**: Gate verdicts must be extracted from free-form LLM report text
  (`✅/⚠️/🛑` markers, `Overall fidelity:` lines, or a judge's JSON). LLM output
  can be empty, truncated, or hallucinated. The dangerous failure mode is
  silently treating an unreadable report as a pass and letting a broken
  iteration reach `commit-all`.
- **Decision**: The verdict parsers (`parseValidateStepVerdict`,
  `parseSpecAuditVerdict`) return `Verdict | null`; `null` means "no parseable
  marker." The engine's `gatedVerdict()` converts `null` to `blocked` and logs
  a warning pointing at the report file. The `judgePhase` path fails the same
  way: unparseable judge output falls back to keyword heuristics, and if those
  fail, it returns `blocked` with `parsed: false` (logged). There is no code
  path that upgrades an unreadable report to `pass`.
- **Consequences**:
  - *Positive*: the run never advances past an unverifiable gate; the failed
    gate is visible in the log and can be re-run with the fix loop.
  - *Negative*: a well-meaning report that omits the marker blocks the pipeline
    until fixed — by design; false negatives (report is actually fine) require
    a human `force-continue`, which is the intended escape hatch.
  - *Alternative considered*: defaulting unknown output to `pass` — rejected as
    the exact failure mode this ADR exists to prevent.

## ADR-4: Atomic state persistence + path-independent plan hash for resume

- **Date**: 2026-08-07 (inferred)
- **Status**: Accepted
- **Context**: Runs can be killed at any point (SIGINT, crash, CI timeout) and
  must resume from the exact phase. State is written after every phase, so a
  torn write could corrupt the only record of progress. Resume correctness also
  depends on knowing whether the input documents changed since the run began —
  but the repo may legitimately move between runs (clone elsewhere, different
  checkout path).
- **Decision**: `saveState` writes `state.json.tmp` then `renameSync`s over
  `state.json` — the rename is atomic on the filesystems huginn targets, so a
  crash leaves either the old or the new state, never a fragment. Corrupt state
  throws at load rather than being silently reset. `computePlanHash` hashes
  each document as `basename \0 content \0` (SHA-256), making the resume hash
  **path-independent**: moving or re-cloning the repo does not invalidate saved
  progress. The hash is compared on every run; mismatch refuses to resume unless
  `--ignore-plan-changes`; `--force-restart` wipes `.harness/` wholesale.
- **Consequences**:
  - *Positive*: resume is reliable across crashes and repo relocations; hash
    changes force an explicit decision instead of silently resuming against
    stale plans; `PROGRESS.md` regenerated on every persist gives a human
    checkpoint even when `state.json` is unreadable.
  - *Negative*: every phase does a full write of `state.json` (small — bounded
    by history size); basename-hashing means two different repos with identical
    `plan.md`/`spec.md`/`adr.md` contents share a hash (accepted: content
    equality is exactly what resume requires).
  - *Alternative considered*: hashing absolute paths — rejected, breaks resume
    after `git clone`; in-place `writeFileSync` without tmp+rename — rejected,
    risks truncation on crash.

## ADR-5: Bundling opencode agents/commands as markdown templates with opt-in installation

- **Date**: 2026-08-07 (inferred)
- **Status**: Accepted
- **Context**: The cycle depends on opencode subagents and slash commands
  (`spec-auditor`, `qa`, `security`, `doc-writer`, `reviewing` + six commands)
  that live in the user's opencode config (`~/.config/opencode/{agents,commands}`).
  They are not built into opencode (the `build` agent is — it is deliberately
  not bundled). The user needs these definitions present, up-to-date, and
  discoverable.
- **Decision**: The agent/command definitions ship inside the package as
  `templates/{agents,commands}/*.md` and are installed into the opencode config
  dir by `huginn install`, by the `bun install` postinstall hook, and — as a
  warning-only nudge — by `huginn run`/`plan` when pieces are missing
  (`getMissing`). The template location is resolved by walking up from the
  compiled module (works from `src/`, `dist/`, and `scripts/`) with a
  `HUGINN_TEMPLATES_DIR` override; the destination is overridable with
  `HUGINN_OPENCODE_CONFIG_DIR`.
- **Consequences**:
  - *Positive*: zero manual setup beyond `huginn install`; the definitions are
    plain markdown the user can read and personalize; tests can point the
    installer at a temp dir and assert the full 11-piece inventory.
  - *Negative*: the templates can drift from the engine's parser contract (the
    verdict-marker lines and the `## Iteration N —` format are the coupling
    points); a user's customized copy that omits the markers will fail closed —
    which the gate model then surfaces as a blockage.
  - *Alternative considered*: hardcoding prompts in the engine — rejected, less
    transparent and harder for users to tweak; a separate repo/setup script —
    rejected, adds a distribution step.

## ADR-6: No-overwrite installer policy

- **Date**: 2026-08-07 (inferred)
- **Status**: Accepted
- **Context**: The same config dir that huginn writes into is where a user may
  have personally edited their own `qa`/`reviewing` agents. A `bun install`
  that clobbered those files would destroy user configuration out from under
  them, silently.
- **Decision**: `installTemplates` copies a template only if the destination
  does not exist, unless `force: true` is passed. `huginn install` shows what
  will happen (installed / already present / will overwrite) before asking for
  confirmation, and reports `installed`/`skipped`/`overwritten`/`still missing`
  after. The postinstall hook stays silent when everything is already present.
- **Consequences**:
  - *Positive*: user customizations are never clobbered by `bun install`;
    idempotency is trivially testable (`installTemplates` twice → second run
    installs nothing).
  - *Negative*: a user's stale copy can diverge from the bundled contract;
    `--force` exists for that, but requires an explicit decision. Missing files
    are detected and warned about at run time, so the failure mode is visible,
    not silent.
  - *Alternative considered*: always overwrite (simplest) — rejected as hostile
    to config ownership; checksum-based "overwrite only if unchanged" — more
    machinery than the problem needs given the fail-closed gate safety net.

## ADR-7: Timeout/abort model — AbortController + session.abort + PhaseTimeoutError

- **Date**: 2026-08-07 (inferred)
- **Status**: Accepted
- **Context**: Every phase step blocks on a single opencode model call that can
  stall indefinitely (provider hiccup, agent loop). The engine must never hang
  the whole run on one call, and the default budget is generous (20 minutes per
  step, `--phase-timeout`; `0` disables).
- **Decision**: All `prompt`/`runCommand` calls go through `withTimeout`
  (`src/server/client.ts`): an `AbortController` + timer races the fetch; on
  expiry the server-side agent is interrupted via `client.session.abort` (best
  effort), the local fetch is aborted, and a typed `PhaseTimeoutError` is
  thrown. The engine treats it as a phase failure: retry up to `maxRetries`,
  then escalate to a human decision. Late settlements are detected and logged
  ("request settled after its timeout") rather than silently merging results.
  `timeoutMs <= 0` disables the mechanism entirely.
- **Consequences**:
  - *Positive*: a stalled provider cannot hang the run; the abort is two-sided
    (local signal + server interrupt); timeouts are indistinguishable from
    other phase errors by the retry loop, keeping the control flow uniform.
  - *Negative*: a slow-but-healthy phase past the deadline is killed — mitigated
    by the large default and the disable option; the late-settle detection adds
    a small post-race bookkeeping cost.
  - *Alternative considered*: abandoning `session.abort` and only aborting the
    local fetch — rejected, the server-side agent would keep running and burn
    tokens; no timeout at all — rejected, that was the hang this ADR fixes.

## ADR-8: Global typed event emitter over direct callbacks

- **Date**: 2026-08-07 (inferred)
- **Status**: Accepted
- **Context**: The engine, the permission subscriber, the TUI dashboard, and
  the headless frontend all need to observe the same runtime facts (phase
  start/end, streamed text, verdicts, decisions, logs, state updates,
  completion). Wiring these as constructor-injected callbacks would thread
  dozens of parameters through `CycleEngine` and make the two frontends a
  permanent part of the engine's API.
- **Decision**: A single typed `Emitter` (`src/engine/engineEvents.ts`) with a
  fixed `EngineEvents` event/payload map is imported wherever needed. Listeners
  register/unregister per event; exceptions thrown by one listener are caught
  and logged so a broken subscriber cannot kill the engine. The engine emits
  facts and never knows who is listening; both frontends subscribe in `finally`
  blocks. The only direct callback the engine accepts is the decision channel
  (`engine.ask()`), which itself just proxies into the DecisionBroker.
- **Consequences**:
  - *Positive*: decouples engine from UI; the event map doubles as the
    runtime's observable API; adding a frontend is additive.
  - *Negative*: global state — two engines in one process would share events
    (unused: one engine per process); the dashboard must re-derive UI state
    from event history rather than reading engine internals (bounded: it only
    needs the last phase, stream tail, log tail).
  - *Alternative considered*: observer classes per subsystem — rejected as
    heavier than the one global emitter; React context — rejected, headless
    mode has no React tree.

## ADR-9: Single-file bundled bin

- **Date**: 2026-08-07 (inferred)
- **Status**: Accepted
- **Context**: `package.json` declares `bin: { "huginn": "dist/cli.js" }` and
  the build is `bun build src/cli.ts --target=bun --outdir=dist --minify`.
  The tool must be installable/global via `bun link` and runnable anywhere,
  including when the repo layout has moved relative to the source.
- **Decision**: Ship a single bundled entry point (`dist/cli.js`, shebang
  `#!/usr/bin/env bun`) as the only public surface. Paths that must survive the
  bundle — the `templates/` directory and the opencode config dir — are
  resolved at runtime, not baked in: `findTemplatesRoot()` walks up from
  `import.meta.dir` (or honors `HUGINN_TEMPLATES_DIR`), and the config dir is
  `~/.config/opencode` (or `HUGINN_OPENCODE_CONFIG_DIR`). The shebang comes
  from `src/cli.ts`'s first line.
- **Consequences**:
  - *Positive*: one artifact to install/distribute; no module-resolution
    surprises for consumers; template discovery deliberately avoids embedding
    an absolute path.
  - *Negative*: the bundle is Bun-target-specific (not portable to Node); the
    `import.meta.dir` walk assumes `templates/` is reachable within 8 parent
    levels, which the env override exists to escape.
  - *Alternative considered*: publishing the full source tree with a bin
    wrapper (e.g. `bin/huginn.js` importing `src/cli.ts`) — rejected for
    distribution simplicity; a Node/tsx wrapper — rejected, Bun is the declared
    runtime and `bun run`/`bun link` is the documented install path.

## ADR-10: Greenfield SPEC_AUDIT skip with a `skipped` verdict

- **Date**: 2026-08-13
- **Status**: Accepted
- **Context**: The first gate of every iteration is `SPEC_AUDIT`, which has a
  subagent audit semantic alignment between `spec.md` and the implementation.
  On a greenfield repo — typically the first iteration after `huginn plan`
  bootstraps the documents, when nothing has been built yet — there is no
  implementation to audit. Running the auditor would burn a model call and
  produce vacuous MAJOR DEVIATION noise against an empty tree, and the
  `spec-auditor` prompt embeds documents the agent has nothing to check
  against. The pipeline needed a way to record "this gate is intentionally
  not run yet" without weakening fail-closed semantics.
- **Decision**: Before invoking the auditor, the engine classifies the repo
  with `hasImplementationCode` (`src/engine/diff.ts`): a file from
  `git ls-files --cached --others --exclude-standard` counts as implementation
  code when it has a source extension from `SOURCE_EXTENSIONS` and is not in an
  ignored directory (`.harness`, `.git`, `node_modules`, `dist`, …).
  Config/scaffolding/docs (`.json`, `tsconfig`, lockfiles, markdown) do not
  count. When no such file exists, `recordSkippedSpecAudit` writes a history
  entry with verdict `skipped` — no agent call, and `phaseAttempts` is
  deliberately *not* incremented so a real audit later (e.g. on resume after
  code appears) still starts at attempt 1. `skipped` is a fourth member of the
  `Verdict` union (`pass | warning | blocked | skipped`) that no gate parser or
  judge ever produces; it is exclusive to this skip path. The progress renderer
  and both frontends render it as a pass-equivalent (`⏭️`).
- **Consequences**:
  - *Positive*: greenfield bootstraps skip a pointless audit cheaply; the skip
    is fully visible (`state.json` history, `PROGRESS.md`, TUI, headless) and
    resumable; fail-closed semantics are untouched because `skipped` is
    recorded directly, not parsed, and never blocks or passes a gate.
  - *Negative*: a fourth verdict value that every consumer (schema, progress
    renderer, TUI, headless) must handle; a repo whose implementation exists
    only in non-source files (e.g. pure JSON config) is misclassified as
    greenfield — mitigated by the wide `SOURCE_EXTENSIONS` set and by counting
    untracked files; the classification adds a git call per iteration.
  - *Alternative considered*: running the auditor anyway and trusting a 🟢 on an
    empty repo — rejected, wasteful and misleading; treating greenfield as a
    plain `pass` — rejected, that would hide a broken `hasImplementationCode`
    classification behind a gate that never ran.

## ADR-11: npm trusted publishing — scoped package, provenance on version tags

- **Date**: 2026-08-13
- **Status**: Accepted
- **Context**: huginn is distributed as a public npm package. The initial
  1.0.0 was published under the unscoped name `huginn`; ahead of the 1.0.1
  release it was renamed to the scoped `@dahch/huginn`
  (`publishConfig.access: "public"`). Publishing must be deliberate (not on
  every push), tamper-evident, and consistent between the git tag and the
  published version. The repo also dropped `package-lock.json` in favor of
  Bun's `bun.lock`.
- **Decision**: `.github/workflows/publish.yml` publishes only when a `v*`
  tag is pushed. The workflow first verifies that the tag version
  (`GITHUB_REF_NAME` minus the `v` prefix) equals `package.json`'s `version`,
  failing the job otherwise; it then installs with
  `bun install --frozen-lockfile`, runs `bun run build`, `bun test` and
  `bun run typecheck`, and finally runs `npm publish --provenance` with the
  workflow's `id-token: write` permission — npm provenance via OIDC, so the
  published artifact is attestation-signed by GitHub. The publish step runs on
  **Node 24** (`actions/setup-node`), which npm's trusted-publishing/OIDC flow
  requires. `prepublishOnly` (`bun run build && bun test && bun run typecheck`)
  is an additional npm-side guard. The LICENSE is MIT.
- **Consequences**:
  - *Positive*: releases are tag-driven and reproducible; the tag↔version
    check prevents mislabeled publishes; npm provenance gives consumers
    machine-verifiable attestations; scoped naming avoids squatting on the
    bare `huginn` name.
  - *Negative*: publishing is all-or-nothing on a tag push — there is no
    manual "publish this exact commit" path; a version bump requires both
    `package.json` and a matching tag (`huginn`'s own release flow, e.g. the
    `huginn run` cycle, is what produces them); OIDC publishing pins the
    workflow to Node ≥ 24 for the npm step.
  - *Alternative considered*: publishing from `main` on every push — rejected,
    no version control and no provenance story; publishing manually via
    `npm publish` locally — rejected, no OIDC provenance and no
    tag↔version guard.

## ADR-12: Live mode as a thin orchestrator that reuses the cycle engine and plan-mode drafting

- **Date**: 2026-08-19
- **Status**: Accepted
- **Context**: `huginn plan` drafts the three documents in one shot and prints
  a `huginn run` command; the developer then manually edits/approves and runs
  the cycle separately. The iteration loop between "idea" and "execution" is
  where requirements actually get shaped, and it happened outside huginn.
  Building a separate drafting stack for an interactive mode would have
  duplicated the plan-mode prompts, the format contract, the decision flow, and
  the cycle itself.
- **Decision**: `huginn live` is implemented as `LiveEngine`
  (`src/engine/liveMode.ts`), a small state machine (refine → draft → approve
  → execute) that **reuses existing machinery** rather than replacing it:
  - the same opencode session + `prompt`/`withTimeout` path as the cycle, all
    on the thinker model with a 20-minute budget;
  - the same `DecisionBroker` FIFO queue for the three new decision kinds
    (`approve-draft`, `scope-extraction`, `draft-format`), with
    `ask`/`resolveDecision`/`requestAbort` delegating to the `CycleEngine`
    after handoff;
  - the plan-mode prompt builders and `OUTPUT_FORMAT_CONTRACT` /
    `validateDraftFormat` / `unwrapFences` (exported from `src/engine/planMode.ts`)
    for all drafting; live mode only adds the validate→retry-once→human-decision
    loop around them;
  - git as the review surface: `git add -N` intent-to-add staging so the human
    reviews `git diff HEAD -- spec.md adr.md plan.md`, then a `docs(scope)`
    commit and a fresh `CycleEngine` on approval.
  The only genuinely new contract is scope extraction: the thinker must reply
  to `/draft` with a `SCOPE:` line + fenced block, and a missing/unparseable
  block fails closed to a human decision instead of inventing a scope.
- **Consequences**:
  - *Positive*: one drafting implementation, one decision path, one cycle — live
    mode is ~400 lines of orchestration on top of existing code; the run-cycle
    rendering (Dashboard, headless summary, `runHeadless`) is reused verbatim
    after handoff; format-contract violations are caught mechanically instead of
    being shipped to the cycle.
  - *Negative*: live mode is the one path where huginn itself writes
    `spec.md`/`adr.md`/`plan.md` (breaking the "read-only documents" invariant
    for `run`) — mitigated by explicit human approval and a dedicated `docs(scope)`
    commit; headless live mode cannot chat (the CLI idea is used as-is), so the
    interactive value is TUI-only.
  - *Alternative considered*: a full separate chat/agent product — rejected, it
    would duplicate the session, decision, and drafting machinery; extending
    `huginn plan` with a REPL — rejected, plan mode has no executor/handoff path
    and the TUI would still be missing.

## ADR-13: Handling Opencode question tools and SSE events

- **Date**: 2026-08-19
- **Status**: Accepted
- **Context**: In Opencode, models have access to built-in tools including `question`
  (for interactive multiple-choice and clarifying questions). When an agent
  invokes the `question` tool during execution (e.g. during live refinement or
  build execution), the Opencode server suspends session progress and emits a
  `question.asked` SSE event waiting for an HTTP POST reply
  (`/session/:id/question/:reqId/reply`) or reject (`/session/:id/question/:reqId/reject`).
  Because huginn's event subscriber previously only handled `permission.updated`,
  an agent's invocation of `question` caused `prompt()` to hang indefinitely,
  freezing `live.chat()` and the TUI until timeout.
- **Decision**:
  - `subscribeToEvents` (`src/engine/permissions.ts`) handles `question.asked`,
    `question.v2.asked`, and `question.updated` alongside permission events.
  - In `--permissions auto` mode, huginn auto-answers with the first/recommended
    option from each question item (`respondQuestion`, `src/server/client.ts`)
    and logs the resolution, unblocking the agent immediately.
  - In `--permissions deny` mode, huginn rejects the question (`rejectQuestion`).
  - In `--permissions ask` mode, huginn creates a `question` decision request via
    `DecisionBroker`, rendering interactive prompts in both TUI (`LiveDashboard.tsx`,
    `Dashboard.tsx`) and headless mode (`src/headless.ts`).
  - In `liveMode.ts`, `refineSystemPrompt` explicitly guides the thinker model to
    emit clarifying questions directly in conversational markdown text.
- **Consequences**:
  - *Positive*: Opencode tools cannot deadlock or freeze the harness; consistent
    permission/question policy enforcement (`auto`/`ask`/`deny`); robust fail-safe
    with dynamic baseUrl resolution in `client.ts`.
  - *Negative*: Adds `respondQuestion` and `rejectQuestion` endpoints to the client
    adapter layer and adds `"question"` to the `DecisionKind` union.

## ADR-14: Persistent Semantic and Symbol Memory Engine ("Muninn") via SQLite FTS5 & MCP

- **Date**: 2026-09-26
- **Status**: Accepted
- **Context**: In AI-assisted development agent workflows (Claude Code, Cursor, Windsurf, OpenCode), every new session loses context regarding architectural decisions, local conventions, discoveries, and debugging findings. Existing tools like Engram provide plain-text SQLite FTS5 search, but plain text lacks topological code context: when an agent inspects a function or interface, it does not know which conventions or architectural decisions govern it. Huginn requires a persistent memory engine ("Muninn") that not only retains structured text observations, but also connects observations to AST symbols and file entities via a lightweight knowledge graph in SQLite, exposed through a standard Model Context Protocol (MCP) server.
- **Decision**:
  1. Structure the subsystem cleanly inside `src/muninn/` (`db/`, `service/`, `mcp/`).
  2. Use embedded SQLite with `better-sqlite3` and FTS5 enabled, supporting deterministic path resolution rules in `src/muninn/db/client.ts`:
     - If an explicit custom path (or `:memory:`) is provided, use it directly (empty string falls back to auto resolution).
     - Otherwise, search upward from `process.cwd()` for the nearest `.git` directory (`findGitRoot`); if located, resolve to `<git_root>/.huginn/muninn.db`.
     - When no git repository is present, fallback to user-global `~/.huginn/muninn.db`.
     - Ensure the parent directory is created automatically with restricted permissions (`mode: 0o700`).
  3. Configure essential SQLite PRAGMAs upon connection:
     - `PRAGMA foreign_keys = ON;`: Enforces referential integrity and cascading deletes across projects, observations, and entities.
     - `PRAGMA journal_mode = WAL;`: Enables Write-Ahead Logging for high concurrency, non-blocking reads, and crash resilience.
     - `PRAGMA busy_timeout = 5000;`: Waits up to 5 seconds during lock contention rather than failing immediately with `SQLITE_BUSY`.
     - `PRAGMA recursive_triggers = ON;`: Essential for cascade deletions to trigger FTS5 cleanup hooks (`obs_ad`) automatically when parent projects or observations are removed.
  4. Implement automatic schema initialization and migrations in `src/muninn/db/client.ts` executing `src/muninn/db/schema.sql` (or embedded `SCHEMA_SQL` fallback) defining `projects`, `observations`, `observations_fts` virtual table with automatic synchronization triggers (`obs_ai`, `obs_ad`, `obs_au`), `entities`, and `observation_entities`.
  5. Provide `ensureProject` for idempotent workspace registration, inspecting `.git/config` for origin URLs while stripping basic authentication credentials via `sanitizeGitRemote` to prevent token leakage.
  6. Implement `MemoryService` in `src/muninn/service/memory-service.ts` providing `saveObservation`, `search` (BM25 FTS5 ranking), `getContext`, `linkSymbol`, `getStats`, and JSONL disk sync/import (`.huginn/memories.jsonl`) for git sharing.
  7. Provide an MCP server in `src/muninn/mcp/server.ts` with `StdioServerTransport` and Zod-validated tool definitions: `muninn_save`, `muninn_search`, `muninn_context`, `muninn_link_symbol`, and `muninn_stats`.
  8. Extend the Huginn CLI (`src/commands/memory.ts`, `src/cli.ts`) with `huginn memory init`, `huginn memory search <query>`, `huginn memory sync [--import]`, and `huginn mcp run`.
  9. Maintain comprehensive test coverage using `vitest` under `test/muninn/`.
- **Consequences**:
  - *Positive*: Zero external dependencies or paid embedding APIs; lightning-fast BM25 lexical search combined with code symbol graph navigation; standard JSON-RPC 2.0 stdio MCP server pluggable into any agent IDE; deterministic context retrieval; portable JSONL git sync; robust data integrity via foreign keys, WAL mode, recursive triggers, and busy timeout.
  - *Negative*: Native SQLite binary bindings must compile cleanly across platforms (macOS, Linux, Windows), mitigated by `better-sqlite3` prebuilds.

## ADR-15: MemoryService — Safe BM25 FTS5 Search, Transactional Entity Graph, and Atomic 0o600 JSONL Sync

- **Date**: 2026-09-26
- **Status**: Accepted
- **Context**: The low-level database layer provides SQLite tables and FTS5 triggers, but application-level consumers (the CLI, future MCP server, and agent tools) require a unified service abstraction. Interacting directly with SQLite FTS5 introduces critical edge cases: raw user input with slashes, colons, or punctuation (common in file paths and code symbols like `src/auth.ts::verifyToken`) crashes SQLite FTS5 with syntax errors; loading entities for hundreds of search results can exceed SQLite's host parameter limit (`SQLITE_LIMIT_VARIABLE_NUMBER`, typically 999 or 32766); file exports could leave partial writes or expose sensitive project notes via default world-readable file permissions; and symbol association must be transactional and idempotent.
- **Decision**:
  1. Implement `MemoryService` in `src/muninn/service/memory-service.ts` managing the database lifecycle, current project context via `ensureProject`, and transactional memory operations.
  2. Implement `sanitizeFtsQuery` to tokenize raw search strings:
     - Extracts double-quoted phrases and standalone alphanumeric terms.
     - Wraps individual terms in quotes (`"term"`) to treat punctuation, slashes, and colons as literal search strings rather than FTS5 boolean operators.
     - Preserves valid prefix searches ending with `*` (`"prefix"*`).
     - Discards standalone syntax operators (`*`, `:::`, `///`) and returns an empty query to safely return `[]` without throwing FTS5 syntax exceptions.
  3. Enforce atomic transactional consistency in `saveObservation`:
     - Validates category against `VALID_CATEGORIES` (`decision`, `convention`, `discovery`, `bugfix`, `architecture`).
     - Normalizes symbols into `{ identifier, filePath, entityType }` via `normalizeSymbol`, deduplicating identical symbols within the observation input.
     - Reuses existing entities matching `(project_id, identifier)` and links them via `observation_entities` within a single `db.transaction()` block.
  4. Optimize chronological context retrieval with `idx_observations_project_updated`:
     - Adds composite index `idx_observations_project_updated ON observations(project_id, updated_at DESC, created_at DESC)`.
     - `getContext` queries use this index to avoid full table scans.
  5. Chunk entity association queries (`_fetchEntitiesForObservations`):
     - For both `search` and `getContext`, entity joins for matching observation IDs are fetched in chunks of at most 500 parameters (`IN (?, ?, ...)`), completely insulating the system against SQLite variable limit exhaustion.
  6. Implement atomic, secure disk synchronization (`syncToDisk`):
     - Formats observations and linked entities into JSON Lines (`.jsonl`).
     - Writes to `<targetPath>.tmp` with explicit restrictive file permissions `0o600` (`rw-------`), ensures mode via `chmod`, and replaces the target file via atomic filesystem `renameSync`. Cleans up `.tmp` on write failures.
  7. Implement idempotent, fault-tolerant ingestion (`importFromDisk`):
     - Parses line-by-line within a single database transaction.
     - Skips records with existing observation IDs (no duplicate inserts).
     - Validates string types for `id`, `title`, and `content`, falling back to `currentProject.id` if referenced projects are unknown, and defaulting invalid categories to `'decision'`.
- **Consequences**:
  - *Positive*: Complete immunity to SQLite FTS5 syntax injection/crashes; atomic writes ensure zero corrupt/partial `.jsonl` files; owner-only `0o600` permissions prevent local credential or architectural note leakage; chunked entity queries guarantee scalability over large result sets; symbol normalization simplifies agent integrations.
  - *Negative*: Two-tier data representation (SQLite relational database + `.huginn/memories.jsonl` export) requires deliberate synchronization via `syncToDisk` and `importFromDisk`.

## ADR-16: Muninn Model Context Protocol (MCP) Server Architecture, Declarative Registry, and Security Hardening

- **Date**: 2026-09-26
- **Status**: Accepted
- **Context**: Muninn needs to expose its memory persistence engine to autonomous AI coding agents (Claude Code, Cursor, OpenCode, Windsurf) through a standard protocol. The Model Context Protocol (MCP) using JSON-RPC 2.0 over standard I/O (`stdio`) is the designated standard. However, exposing database operations to LLM tool calls presents unique operational and security challenges:
  1. *Erratic LLM Argument Serialization*: Different LLM clients serialize optional arguments inconsistently, often transmitting explicit `null` or `undefined` values for omitted fields (which fail naive Zod `.optional()` checks) or passing `snake_case` aliases instead of `camelCase`.
  2. *Prototype Pollution*: Unsanitized JSON payloads from external tool invocations could contain `__proto__`, `constructor`, or `prototype` keys, leading to object prototype pollution vulnerabilities.
  3. *Unbounded Payload & Resource Exhaustion*: LLMs could generate arbitrarily large string payloads or oversized symbol arrays, leading to memory spikes or database degradation.
  4. *Transport Fragility*: Uncaught exceptions thrown during tool execution or schema validation crash the stdio stream, abruptly severing the agent's MCP session.
  5. *Architectural Coupling*: Binding the MCP server directly to the concrete `MemoryService` implementation impedes isolated unit testing, mocking, and alternative storage backends.
- **Decision**:
  1. **Transport & Protocol**:
     - Implement standard JSON-RPC 2.0 over stdio using `Server` and `StdioServerTransport` from `@modelcontextprotocol/sdk`.
     - Expose `createMcpServer(serviceOrOptions?)` for dependency injection and `startMcpServer(options?)` for standalone process execution.
  2. **Port Interface Decoupling (`IMemoryService`)**:
     - Formalize the `IMemoryService` port interface in `src/muninn/service/memory-service.ts` (re-exported by `src/muninn/mcp/server.ts`).
     - Decouple `createMcpServer` and tool handlers from concrete implementations, accepting any object satisfying `IMemoryService`.
  3. **Declarative `TOOL_REGISTRY`**:
     - Replace imperative routing with a declarative `TOOL_REGISTRY: Record<string, ToolDefinition>` mapping each tool to `{ name, description, schema, handler }`.
     - Automatically derive the static `MUNINN_TOOLS` array and MCP tool metadata via `z.toJSONSchema`.
  4. **Strict Payload Bounds & Zod Schemas**:
     - Validate all tool inputs with dedicated Zod schemas:
       - `muninn_save`: title bounded to 1–1,000 chars, content bounded to 1–1,000,000 chars, topicKey bounded to 256 chars, symbols array capped at 500 items.
       - `muninn_search`: query bounded to 1–2,000 chars, limit clamped to 1–500 (default: 10).
       - `muninn_context`: limit clamped to 1–500 (default: 20), topicKey bounded to 256 chars.
       - `muninn_link_symbol`: requires non-empty observationId and valid symbol.
       - `muninn_stats`: validates boolean `allProjects`.
     - `SymbolSchema` enforces `.refine()` requiring at least one identifier property (`name`, `identifier`, `filePath`, or `file_path`), rejecting empty `{}` symbol objects.
  5. **Nullish Argument Normalization & Prototype Pollution Defense**:
     - Implement `normalizeArgs(args)` invoked prior to Zod validation:
       - Skips `__proto__`, `constructor`, and `prototype` keys to prevent prototype pollution.
       - Prunes `null` and `undefined` properties, allowing Zod `.nullish()` and defaults to resolve cleanly.
       - Translates common `snake_case` aliases (`topic_key` -> `topicKey`, `observation_id` -> `observationId`, `all_projects` -> `allProjects`).
     - Wrap argument extraction and normalization within a defensive `try...catch` block.
  6. **Fail-Safe Tool Error Responses**:
     - All tool execution and validation errors are intercepted within `CallToolRequestSchema` handler and returned as standard `{ isError: true, content: [{ type: "text", text: ... }] }` responses.
     - Validation errors are formatted into readable property paths and messages via `formatZodErrors`.
     - Fatal SQLite storage errors (disk corruption, full disk, I/O errors) are explicitly detected, logged to stderr, and rethrown, while non-fatal search query failures log warnings and return empty results.
- **Consequences**:
  - *Positive*: Seamless compatibility with all modern MCP-compliant AI agents; complete protection against prototype pollution and payload flooding; resilience against erratic LLM null/snake_case serialization; rock-solid stdio transport stability with structured error reporting; testable and modular architecture via the `IMemoryService` port.
  - *Negative*: Schema definition duplication between TypeScript interfaces and Zod schemas; JSON serialization overhead for MCP tool payload responses over stdio.

## ADR-17: CLI Command Integration for Muninn Memory Subsystem and Stdio MCP Runner

- **Date**: 2026-09-26
- **Status**: Accepted
- **Context**: Muninn memory engine and its MCP server reside in `src/muninn/`, but developers and external tooling need direct command-line access to initialize databases, search observations with BM25 ranking, sync memories with git-portable `.jsonl` files, and launch the stdio MCP server. Huginn's CLI entry point (`src/cli.ts`) was historically designed for single-command executions (`run`, `plan`, `live`, `install`) with single positional argument parsing. Supporting hierarchical subcommands (`huginn memory init`, `huginn memory search <query>`, `huginn memory sync [--import]`, `huginn mcp run`) exposed several structural issues:
  1. *Boolean Flag Ingestion*: A naive argv loop treats any non-flag token following `--flag` as that flag's value. For standalone boolean flags (`--import`, `--yes`, `--force`), this caused the flag to mistakenly consume subsequent positional arguments or filenames.
  2. *Single Positional Loss*: `parseArgs` only stored the first non-command positional in `_positional`, dropping trailing arguments needed for subcommands and queries (e.g. `memory` -> command, `search` -> subcommand, `vector indexing` -> query).
  3. *Keyword Shadowing*: If a search query or sync target filename matched a command name (e.g. `huginn memory search search` or `huginn memory sync sync`), positional extraction could confuse the argument with the subcommand.
  4. *Stdio Transport Corruption*: When `huginn mcp run` launches, any standard output outputted to stdout (such as initialization banners or logs) corrupts JSON-RPC frame parsing in MCP clients (Cursor, Claude Code, OpenCode).
  5. *Process Teardown & Exit Codes*: Command validation errors (e.g. missing query) must set `process.exitCode = 1` rather than calling `process.exit(1)` immediately, allowing asynchronous stdout/stderr streams to drain cleanly.
  6. *Test Pipeline Orchestration*: Core unit tests run on `bun test` while Muninn's SQLite and MCP tests run on `vitest`. The test scripts needed unification.
- **Decision**:
  1. **Subcommand Module Architecture**:
     - Implement `src/commands/memory.ts` encapsulating CLI interaction logic: `handleMemoryCommand`, `handleMcpCommand`, `printMemoryUsage`, and `printMcpUsage`.
     - Route top-level `memory` and `mcp` commands from `src/cli.ts` without polluting the core harness engine.
  2. **Enhanced CLI Argument Parser (`parseArgs`)**:
     - Maintain an explicit `BOOLEAN_FLAGS` set (`--yes`, `--force`, `--resume`, `--force-restart`, `--ignore-plan-changes`, `--tui`, `--headless`, `--import`, `--help`, `-h`) so boolean flags never consume subsequent tokens.
     - Capture all positional arguments in an ordered `_positionals: string[]` array while maintaining backwards compatibility with `_positional`.
     - Implement robust numeric conversion helper `num(v: unknown, fallback: number)` handling non-string inputs safely.
  3. **Disambiguated Positional Subcommand Dispatch**:
     - Subcommands are extracted from `_positionals[0]`, passing the remaining `positionals.slice(1)` to command handlers.
     - Handles searches for the literal word "search" and sync operations on files named "sync" without argument shadowing or routing collisions.
  4. **Strict Stdio Hygiene for MCP Runner**:
     - `huginn mcp run` outputs zero text to `stdout`, keeping the channel clean for JSON-RPC 2.0 communication.
     - Manages process lifecycle via an unresolved Promise, listening on `transport.onclose` and binding `SIGINT` and `SIGTERM` signals for graceful teardown of both `MuninnServer` and `MemoryService`.
  5. **Clean Exit Code Propagation**:
     - Input validation failures log formatted messages via `chalk.red` and set `process.exitCode = 1`.
     - `cli.ts`'s `main()` resolves cleanly and calls `process.exit(process.exitCode ?? 0)`.
  6. **Unified Test Orchestration**:
     - Update `package.json` script `"test": "bun test && vitest run"` to execute both the Bun harness test suite and the Vitest Muninn test suite.
     - Update `"prepublishOnly": "bun run build && npm run test && bun run typecheck"`.
- **Consequences**:
  - *Positive*: Intuitive, Unix-compliant CLI interface for memory operations; robust parsing preventing flag ingestion bugs; immune to positional keyword collisions; perfectly compliant stdio MCP server execution; graceful process termination; unified CI test automation.
  - *Negative*: `parseArgs` maintains a manual `BOOLEAN_FLAGS` registry rather than full schema-driven CLI parsing (such as `yargs` or `commander`), chosen to avoid adding heavy CLI dependencies to huginn.

---

## ADR-18: Verified Execution Contracts via Compiler API & Automatic AST Symbol Graph

- **Date**: 2026-09-27
- **Status**: Accepted
- **Context**: In SDD/ODD-based autonomous agent architectures, verification has historically relied exclusively on running test suites (`npm test`) or asking an LLM to self-review its output. This approach presents two critical problems:
  1. *Wasted Thought Cycles*: Agents frequently introduce obvious syntax or type errors that slip past local generation and are only caught in late phases (`TEST_MODULE` or `REVIEW`), triggering expensive prompt recovery loops with thinker models.
  2. *Memory Disconnect*: Muninn's Phase 1 linked observations to code entities only when explicitly passed by agent tool calls. Without an automated AST indexer, Muninn remains blind to the code symbol topology, imports, and inheritance graphs.
  Huginn requires:
  1. A compiler verification contract ("Compiler Contract") operating in the pipeline (`VALIDATE_STEP` and pre-commit) that inspects syntactic and semantic diagnostics directly using the TypeScript Compiler API.
  2. A lightweight static AST symbol indexer that scans files modified during an iteration, extracts functions, classes, methods, interfaces, and dependencies, and populates `entities` and `entity_dependencies` in Muninn.
- **Decision**:
  1. **Compiler Verification Contract (`src/contracts/`)**:
     - Implement `verifyTypeScriptContracts` and `TypeValidator` using the TypeScript Compiler API (`ts.readConfigFile`, `ts.parseJsonConfigFileContent`, `ts.createProgram`, `ts.getPreEmitDiagnostics`).
     - Load project `tsconfig.json` or fall back to safe strict defaults (`strict: true`, `target: ES2022`, `moduleResolution: NodeNext`).
     - Filter diagnostics strictly to requested or modified files.
     - Implement `createVisualSnippet` to render formatted line/column snippets with ASCII underline carats (`^^^^`) and file line context.
     - Return `{ valid: boolean, errorsCount: number, diagnostics: FormattedDiagnostic[] }`.
  2. **Topological AST Indexer & Graph Storage (`src/muninn/indexer/`)**:
     - Add `entity_dependencies` table to Muninn SQLite schema with `(source_entity_id, target_entity_id, relation_type)` primary key and cascading foreign keys.
     - Traverse AST using `ts.createSourceFile` and `ts.forEachChild` identifying functions, classes, public methods, interfaces, and type aliases.
     - Format canonical identifiers as `<relPath>::<symbolName>` and `<relPath>::<ClassName>.<methodName>`.
     - Extract static dependency relationships (`imports`, `calls`, `implements`, `extends`, `references`).
     - Ingest symbols into `entities` and dependencies into `entity_dependencies` idempotently via `indexFilesIntoMuninn`.
  3. **Harness Cycle Integration (`src/engine/phases.ts`)**:
     - In `validateStep`: Before test execution, run `verifyTypeScriptContracts` on iteration modules. If severe compilation errors exist, block the gate and inject structured diagnostics into the prompt context for `FIX_VALIDATE`.
     - In `commitAll` or post-execution: Run `indexFilesIntoMuninn` over iteration modified files (`git diff`) to keep Muninn's symbol graph synchronized automatically.
  4. **MCP Tooling Extensions (`src/muninn/mcp/`)**:
     - Expose `muninn_inspect_symbol`: Returns symbol definition, file path, incoming/outgoing dependencies, and linked observations.
     - Expose `muninn_verify_contract`: Enables on-demand typecheck diagnostics for specified files.
  5. **CLI Extensions (`src/commands/check.ts`, `src/commands/memory.ts`, `src/cli.ts`)**:
     - Add `huginn check [files...]` for standalone compiler contract validation.
     - Add `huginn memory index [files...]` for AST re-indexing.
- **Consequences**:
  - *Positive*: Immediate, zero-overhead failure detection in `VALIDATE_STEP` before executing slow tests; clear, actionable diagnostics for thinker recovery loops; automated, transparent symbol and dependency topology for Muninn; dual runtime Node.js and Bun compatibility.
  - *Negative*: TypeScript Compiler API program creation has CPU/memory overhead, mitigated by filtering diagnostics to modified files.

## ADR-19: Live-First CLI Default, Universal Agent Integrator & Git Worktree Isolation

- **Date**: 2026-09-27
- **Status**: Accepted
- **Context**: Three friction points remain in the Huginn entrypoint and execution model:
  1. *Fragmented entrypoint*: running `huginn` without arguments required manually preparing `run` flags (`--project`, `--thinker`, `--executor`) and pre-existing `spec.md`/`adr.md`/`plan.md`, forcing a batch workflow even for first-time, exploratory use.
  2. *Configuration coupling*: wiring the Muninn MCP server and the mandatory agent directives into each agent/IDE (Cursor, Claude Code, Windsurf, OpenCode, Gemini CLI, Qwen Code, Codex, Antigravity, Kimi, Pi, Command Code, Oh My Pi, …) required hand editing a different config file per tool, so the "consult before coding, verify before emitting" contract was rarely actually installed.
  3. *Workspace contamination*: during `EXECUTE` and `FIX_*` the build agent mutates the developer's live working tree directly. A failed or aborted iteration leaves orphaned files or a dirty git working tree that the human must untangle by hand.
  Alternatives considered: keeping `run` as the default and adding a `live` alias (rejected — does not remove the pre-prepared-docs requirement); shipping a single monolithic agent config (rejected — IDEs disagree on file locations and schema); running agents in a full `git clone` or Docker container per iteration (rejected — too heavy and slow versus a shared-object-database worktree).
- **Decision**:
  1. **Live-First Entrypoint (`src/cli.ts`, `src/config.ts`)**: invoking `huginn` bare (or `huginn "<idea>"`) runs the interactive `live` TUI by default, detecting the current git repository (`process.cwd()`). Model roles resolve through a persistent configuration layer (`.huginn/config.json`, then `~/.huginn/config.json`, then `HUGINN_THINKER_MODEL` / `HUGINN_EXECUTOR_MODEL`, then documented defaults). `run` and `plan` remain explicit subcommands for batch/CI execution.
  2. **Universal Agent Integrator (`src/commands/setup.ts`, `src/agents/integrator.ts`)**: `huginn setup [--agent <id|all>] [--force]` idempotently registers the `huginn mcp run` server and injects/updates a marked rules block for every supported agent, driven by a **declarative target registry** so adding a new agent is a single registry row (id, label, config path(s), format, rules file). Supported ids: `cursor`, `claude`, `opencode`, `windsurf`, `gemini`, `qwen`, `codex`, `agy` (Antigravity CLI), `kimi`, `pi`, `commandcode`, `omp` (Oh My Pi), plus `all`. Three config formats are supported (`mcpServers` JSON, OpenCode's `mcp` key, and Codex's TOML `[mcp_servers.*]`), and a portable `<home>/.huginn/mcp.json` is always emitted for tools that consume an ad-hoc `--mcp-config-file`. `--list` prints the resolved registry. The rules block obligates the LLM to call `muninn_context` / `muninn_inspect_symbol` before designing changes and `muninn_verify_contract` before emitting final code. Per-target paths are overridable via `HUGINN_AGENT_<ID>_MCP_PATH` / `HUGINN_AGENT_RULES_PATH`, since a few of these agents are new and their config locations may move. `huginn doctor` reports the health of git, the Bun/Node runtime, the Opencode CLI, the agent integrations, and the Muninn database.
  3. **Git Worktree Sandboxing (`src/engine/worktree.ts`)**: each iteration runs in an isolated worktree (`.huginn/worktrees/task-iter-<N>` on ephemeral branch `huginn/task-iter-<N>`). `EXECUTE`, `VALIDATE_STEP`, `TEST_MODULE` and `FIX_*` point at the worktree directory. On `COMMIT_ALL` success the sandbox commits are integrated into the user's active branch (`git merge --ff-only`, falling back to `git cherry-pick`) and the worktree+branch are removed; on abort/failure they are discarded without touching the main working tree. `node_modules` and `.env` are symlinked into the sandbox to avoid redundant reinstalls. Enabled by default, disabled with `--no-sandbox`.
- **Consequences**:
  - *Positive*: zero-friction onboarding (`huginn` opens the interactive design console); universal agent compatibility through one `setup` command; absolute isolation so the developer's editor stays on the primary branch while the agent works; resumable, auditable commits.
  - *Negative*: worktrees must share dependencies (mitigated by symlinking `node_modules`/`.env`); merging a sandbox that diverged from the active branch may require cherry-pick conflict resolution; `huginn setup` writes to files outside the project (`~/.claude`, `~/.codeium`, `~/.config/opencode`, `~/.gemini`, `~/.qwen`, `~/.codex`, …), so it is opt-in per `--agent` target and honors a no-overwrite/`--force` policy; a few of the supported agents are new and their config paths may move, mitigated by the per-target `HUGINN_AGENT_<ID>_MCP_PATH` override and the registry being data-driven.

## ADR-20: Muninn Memory Persists to the Primary Project Root under Worktree Sandboxing

- **Date**: 2026-09-27
- **Status**: Accepted
- **Context**: Phase 3 runs each iteration in a git worktree (`.huginn/worktrees/task-iter-<N>`) and binds the agent and harness tools to that path (AC-17.6). `commitAll` automatically indexes the iteration's modified files into Muninn's AST symbol graph. Because `PhaseContext.projectPath` was the worktree, the indexer's `MemoryService` defaulted to `<worktree>/.huginn/muninn.db`, so every indexed symbol was written into the ephemeral sandbox and destroyed the moment the sandbox was promoted or discarded (`promoteSandbox`/`discardSandbox` both remove the worktree). Muninn is long-term memory that must accumulate across iterations, so this silently defeated the purpose of automatic indexing. Alternatives considered: (a) keep the worktree-local DB and copy it back into the primary `.huginn/` on promotion — rejected (racy with the WAL `-wal`/`-shm` sidecars, easy to lose on abort/conflict); (b) index only after a successful promotion, reading the now-primary files — rejected for this change (a larger architectural move that drops the `COMMIT_ALL` integration point; kept as a possible future follow-up); (c) resolve the database and the project record from the primary root while still scanning the worktree.
- **Decision**: `CycleEngine.runIteration` resolves `primaryDbPath = resolveDatabasePath(undefined, cfg.projectPath)` and injects both `PhaseContext.dbPath = primaryDbPath` and `PhaseContext.primaryProjectRoot = cfg.projectPath`, while `projectPath`/`directory` stay bound to the worktree so agent edits and compiler contracts still run in the sandbox. `commitAll` constructs `MemoryService` with `projectRoot = ctx.primaryProjectRoot ?? ctx.projectPath` and `dbPath = resolveDatabasePath(ctx.dbPath, muninnRoot)`, then calls `indexFilesIntoMuninn(memoryService, files, { projectRoot: ctx.projectPath })` — files are **scanned** from the sandbox but **persisted** to the primary database and attributed to the primary project record.
- **Consequences**:
  - *Positive*: durable symbol/memory state survives the sandbox lifecycle and grows across iterations; consistent with AC-2.1 (project-scoped DB) and AC-2.3 (explicit `dbPath` honored); a single path-resolution convention (`resolveDatabasePath`) is shared by both `CycleEngine` and `commitAll`.
  - *Negative*: indexing still runs during `COMMIT_ALL` (before promotion), so a failed or aborted promotion can leave "phantom" entities for code that never landed in the primary tree — accepted for now (the zombie pruning in `indexFilesIntoMuninn` only removes entities for files it re-scans), with a follow-up to prune by sandbox iteration or move indexing post-promotion. A non-sandbox run now resolves the DB via git-root detection rather than `projectPath`, which is more AC-2.1-correct but changes behavior when `--project` is a subdirectory of a larger repository.

---

## ADR-21: Decoupled Multi-Agent Runtime Architecture (IAgentRuntime)

- **Date**: 2026-09-27
- **Status**: Accepted
- **Context**: Huginn previously hardcoded its execution loop directly against the OpenCode SDK (`opencode serve` + `@opencode-ai/sdk`). While Huginn's universal setup registry recognized other agents (Claude Code, OpenAI Codex, OMP, Command Code, Qwen) for MCP config and rules injection, Huginn could not actually execute tasks using any runtime other than OpenCode. Developers with active subscriptions to Claude Code, Codex, or local tools (OMP, Qwen) were locked out of running Huginn with their preferred AI agents.
- **Decision**: Introduce a Ports & Adapters abstraction layer:
  1. Define `IAgentRuntime` and `IAgentSession` interfaces in `src/engine/agent/types.ts` abstracting process lifecycle, model discovery, MCP queries, and execution (`prompt`, `runCommand`, `abort`).
  2. Implement concrete runtime adapters:
     - `OpencodeRuntimeAdapter`: Wraps OpenCode daemon and SDK.
     - `ClaudeRuntimeAdapter`: Connects to Claude Code CLI / stdio.
     - `CodexRuntimeAdapter`: Connects to OpenAI Codex CLI.
     - `OmpRuntimeAdapter`: Connects to Oh My Pi (`omp`) CLI.
     - `CommandCodeRuntimeAdapter`: Connects to Command Code CLI.
     - `QwenRuntimeAdapter`: Connects to Qwen Code CLI.
     - `GenericSubprocessRuntimeAdapter`: Configurable stdio JSON-RPC adapter for Kimi, Pi, and custom agents.
  3. Route `CycleEngine` and `LiveEngine` to talk to the configured `IAgentRuntime` rather than concrete `OpencodeClient`.
  4. Allow runtime selection via CLI (`--agent <id>`), project config (`.huginn/config.json`), user config (`~/.huginn/config.json`), or auto-detection of available binaries on `PATH`.
  5. Enable in-session runtime switching via `/agent <id>` in the live console.
- **Consequences**:
  - *Positive*: True agent agnosticism; zero vendor lock-in; developers can run Huginn with Claude Code, OpenCode, Codex, or OMP interchangeably; clean test mocking via fake runtime adapters.
  - *Negative*: Subprocess communication with external agent CLIs requires robust streaming parsers and process signal handling.

---

## ADR-22: Fullscreen Terminal UI with Alternate Screen Buffer & Responsive Viewport

- **Date**: 2026-09-27
- **Status**: Accepted
- **Context**: Huginn's Ink-based TUI currently renders inline into standard stdout. Because startup banners and server logs are dumped prior to Ink mounting, the terminal scrollback buffer becomes polluted with 25+ lines of logs. Any mouse wheel or touchpad scrolling within the TUI overflows into the host terminal emulator history, destroying immersion and making the UI feel "without a life of its own" compared to tools like OpenCode, lazygit, or vim. Furthermore, card heights were hardcoded to fixed line limits (`VISIBLE_CHAT_LINES = 12; VISIBLE_STREAM_LINES = 8;`), failing to adapt to terminal window resizing.
- **Decision**:
  1. Enter Alternate Screen Buffer (`\x1b[?1049h\x1b[H`) upon TUI initialization and restore primary buffer (`\x1b[?1049l\x1b[?25h`) on exit or signal termination. To eliminate the risk of leaving the terminal cursor hidden upon abrupt process termination, register `\x1b[?1049l\x1b[?25h` directly in a synchronous `process.on('exit')` hook as well as in `try...finally`.
  2. Implement `useTerminalSize()` reacting to `process.stdout.on("resize")` to dynamically calculate viewport bounds (`rows` and `columns`).
  3. Scale card dimensions dynamically so chat, stream, and logs occupy 100% of available screen height without vertical clipping or overflow.
  4. Intercept `console.log`, `console.warn`, and `console.error` via `patchConsole()` while the TUI is active, piping messages into an internal ring-buffer drawer / event stream instead of writing to stdout, preventing screen tearing in the alternate screen.
  5. Trap mouse and keyboard scrolling within the focused container so terminal scrollback never leaks.
  6. Batch and throttle high-frequency stream events (`phaseStream`) using a 60ms flush interval and a 1,000-line ring buffer to protect Ink rendering performance from model token flooding.
- **Consequences**:
  - *Positive*: Immersive desktop-grade terminal UX on par with OpenCode, vim, and gentle-ai; responsive resizing; clean exit leaving the developer's console immaculate and cursor restored.
  - *Negative*: Ink in alternate screen mode requires strict lifecycle cleanup guards to ensure terminal escape sequences are always restored even upon unhandled rejections.

---

## ADR-23: Interactive Model Selection, Provider Auto-Discovery & In-Session Switching

- **Date**: 2026-09-27
- **Status**: Accepted
- **Context**: Huginn previously hardcoded fallbacks to `anthropic/claude-opus-4-5` (thinker) and `opencode/gpt-5.1-codex` (executor). If a user launched `huginn` without these specific models authenticated in OpenCode, Huginn printed warning messages and proceeded to fail at runtime. Users had no interactive way to browse available models or select their active models.
- **Decision**:
  1. Active runtime queries its provider/model catalog (`runtime.getAvailableModels()`).
  2. If thinker or executor models are unconfigured or invalid, Huginn presents an interactive terminal selector (arrow keys + search filter + enter).
  3. Provide an explicit *"Save as default? (Project / Global / Session only)"* prompt upon selection.
  4. Expose `/models` or `/model <thinker> [executor]` slash command inside Live TUI to switch models on the fly without session interruption.
- **Consequences**:
  - *Positive*: Frictionless onboarding; zero cryptic provider warnings on clean installs; seamless switching between lightweight models (for simple edits) and frontier thinker models (for architecture/fixes).
  - *Negative*: Model catalogs must be cached or queried asynchronously with fallback handling when agent runtimes are offline.

---

## ADR-24: Unified Multi-MCP Status Monitoring & Extensible Skills System

- **Date**: 2026-09-27
- **Status**: Accepted
- **Context**: Modern agent environments heavily utilize the Model Context Protocol (MCP) and custom project skills. Huginn previously provided zero visual feedback on MCP server health or tool availability. Additionally, live mode only supported `/draft`, `/go`, `/quit`, and `/abort`, with no support for project-specific skills or helper commands.
- **Decision**:
  1. Add a real-time MCP status indicator to the TUI header: `MCP: 🟢 <count> active (<tools> tools)`.
  2. Enforce a strict non-blocking timeout (1500 ms) via `Promise.race` on `runtime.getMcpStatus()` to guarantee that slow or hanging external MCP servers never block Ink rendering or freeze the TUI.
  3. Provide an interactive `/mcp` command displaying connected servers (Muninn + external MCPs), registered tool definitions, and transport latency.
  4. Load project-level MCP configurations from `.huginn/mcp.json` automatically.
  5. Implement dynamic skills discovery scanning `.huginn/skills/*.md`.
  6. Expand live slash commands: `/help`, `/agent`, `/models`, `/mcp`, `/skills`, `/status`, `/clear`, `/draft`, `/quit`.
- **Consequences**:
  - *Positive*: Complete observability into agent tools and MCP state; modular workflow extensibility through markdown skills; standard, discoverable CLI/TUI command interface; guaranteed responsive UI regardless of remote MCP latency.
  - *Negative*: Periodic MCP health probing requires non-blocking timeout handling so a sluggish third-party MCP server never freezes the UI.

---

## ADR-25: File-Based Skills Loader Security Boundary & Shared Terminal-Sanitization Module

- **Date**: 2026-09-27
- **Status**: Accepted
- **Context**: ADR-24 introduced skills discovery and the Live slash-command set; this ADR records the security boundary and code organisation that actually shipped. Two forces shaped it. First, skills are plain markdown files read from the checked-out repository — i.e. from untrusted input — so a hostile repo could otherwise exfiltrate files via a symlinked `.opencode/skills` directory, read an unbounded or non-regular file, pollute `Object.prototype` through frontmatter keys, or emit ANSI/C1 escape sequences that hijack the terminal. Second, `sanitizeTerminalText` lived inside `src/engine/agent/mcpConfig.ts`, an MCP-subsystem module, which meant the new skills loader and the TUI modals would either import a subsystem-specific module or duplicate the primitive. The Live input bar also silently forwarded any unrecognised `/…` string to the model, so a mistyped command produced a confusing model reply instead of an error.
- **Decision**:
   1. **Skills as data (`src/engine/skills/`)**: discover `*.md` skills in `<project>/.huginn/skills/` then `<project>/.opencode/skills/` (first-seen id wins, so `.huginn` takes precedence), parse a deliberately flat YAML subset (`name`/`title`, `description`/`desc`, `triggers` as a dash list / `[a, b]` flow list / comma list, inline `#` comments stripped), fall back to basename + first paragraph when no frontmatter is present, and append three built-in skills (`audit`, `refactor`, `explain`) unless shadowed (`includeBuiltins`).
   2. **Hardened loader boundary**: reject symlinked / non-directory scan roots (`lstatSync` + `realpathSync` containment under the project root), read files through an `O_NOFOLLOW` fd with a 1 MB cap (`readSkillFile`), skip prototype-pollution keys (`__proto__`, `constructor`, `prototype`), and run every parsed field through the shared sanitizer.
   3. **Relocate the sanitizer**: move `sanitizeTerminalText` out of `src/engine/agent/mcpConfig.ts` into the neutral shared module `src/util/text.ts` and broaden the control-character class to include the C1 range (`\x7F–\x9F`, covering 8-bit CSI/DCS/OSC introducers). Every consumer (TUI, agent adapters, MCP monitor, skills loader) imports it from `src/util/text.js`.
   4. **Always-on slash dispatcher**: the Live input bar intercepts `/<…>` before model dispatch; unknown commands are answered with a system message and never forwarded. `/quit` and `/abort` require a two-step confirmation.
   5. **Engine support (`LiveEngine`)**: add `switchRuntime(agentId)` (fails closed when `isAvailable()` is false, aborts the old session, re-seeds the architect system prompt on the next prompt), `getDiagnostics()`, an injectable `runtimeFactory` option for tests, and expose `runtime` via a public getter over a private field.
- **Consequences**:
   - *Positive*: projects gain reusable, version-controlled prompt fragments with zero source edits; the single shared sanitizer removes copy-paste drift and now also neutralises C1 escape sequences; a hostile repository cannot escape the project tree, read unbounded files, or inject terminal escapes through skills; command typos surface an actionable error instead of reaching the model; runtime and model switching work in-session.
   - *Negative*: the flat frontmatter parser intentionally does not support block scalars, nested keys or multi-line values (they degrade to plain text), so authors must keep metadata on one line; moving the sanitizer is a breaking import-path change for any out-of-tree consumer; the loader's containment checks reject a legitimate symlinked skill directory, which is the deliberate fail-closed trade-off.

---

## ADR-26: Guided `huginn init` Wizard, Two-Tier Help Hierarchy & Greenfield Onboarding

- **Date**: 2026-09-28
- **Status**: Accepted
- **Context**: Huginn's first-run experience was hostile. A developer who cloned a repo and typed `huginn` got either a raw live-mode launch against an unconfigured project or the terse failure `"<path>" is not a git repository.`, with no path to the agent/model/MCP configuration the engine needs; `huginn --help` dumped one flat ~90-line string mixing core commands with installer internals, model-resolution precedence and TUI flags, so the five commands a newcomer needs were indistinguishable from advanced ones. Two forces shaped this iteration. First, every primitive the onboarding needs already existed and was already hardened — `setup()`/`handleSetupCommand` (Muninn MCP + rules registration, idempotent, `--force` aware), `saveUserConfig` (atomic, `0o700`/`0o600`, symlink-safe, unknown-key preserving), `detectAvailableAgents` (PATH scan for all `AGENT_TARGETS`), `getOpencodeConfigDir`, and `promptYesNo` (returns its fallback when `CI` is set or stdio is not a TTY). Second, the CLI is a live-first dispatcher (REQ-14.4): an unknown or absent subcommand is *already* meaningful input (a free-text idea), so onboarding could not simply hijack the no-argument case without breaking `huginn "crear módulo de pagos"`.
- **Decision**:
  1. **`huginn init` is a thin orchestrator (`src/commands/init.ts`), not new I/O.** The wizard adds exactly two new primitives — `existsSync` probes (`.git`, lockfiles) and sectioned `console.log` output — and delegates everything else: agent discovery to `detectAvailableAgents`, MCP registration to `handleSetupCommand` (`--agent/--project/--home/--opencode-config-dir/--force`), and persistence to `saveUserConfig(projectPath, { agent, thinker, executor })`. No new config format, no second MCP writer, no re-implementation of the atomic write, and therefore no way for the wizard and the rest of the CLI to drift apart.
  2. **Six reported steps**: (1) git detection via `existsSync(join(project, ".git"))` — informational only, it prints a `git init` tip and never fails; (2) package manager via the exported pure helper `detectPackageManager(projectPath)` (bun.lock/bun.lockb → bun, pnpm-lock.yaml → pnpm, yarn.lock → yarn, package-lock.json → npm, `package.json` alone → npm, nothing → "unknown"; bun wins when several lockfiles coexist); (3) the `detectAvailableAgents` scan, listing the four primary CLIs (opencode, claude, codex, omp) first and then the remaining targets, where available entries show a green `✔` and unavailable ones are dimmed; (4) agent + thinker/executor selection; (5) `huginn setup` for the chosen agent; (6) the initial `.huginn/config.json`. Every step's finding is mirrored into the returned `InitReport`.
  3. **Agent precedence inside the wizard is flag → first detected → `DEFAULT_AGENT`.** `--agent` short-circuits detection; otherwise the default is the first `available: true` entry of the **same primary-first list the wizard just printed** (`PRIMARY_AGENT_CLIS` = opencode, claude, codex, omp, then the remaining registry targets), so the pre-selected agent can never contradict the first line of the section, falling back to `DEFAULT_AGENT` (`opencode`) when nothing is installed. This keeps the wizard's terminal detection step consistent with `resolveAgent`'s (same first-available-agent semantics and opencode fallback), minus the config/env layers that don't exist yet on a greenfield run; the one deliberate difference is the primary-first order, chosen so display and default agree. An unusable `--agent` is the one hard error: it prints the supported targets, sets `process.exitCode = 1` and writes nothing.
  4. **Non-blocking by construction.** The wizard prompts only when stdio is a TTY, `CI` is unset and `--yes` was not passed; otherwise it silently takes the flags and the documented defaults (`DEFAULT_THINKER_MODEL`/`DEFAULT_EXECUTOR_MODEL`). The one TTY-only question is overwriting an existing `.huginn/config.json` (skipped by `--force`), whose `promptYesNo` fallback is `true`, so a non-interactive re-run stays idempotent. `--skip-setup` skips step 5 but still writes the config. Handlers use `process.exitCode`, never `process.exit`.
  5. **Two-tier help with a `--all` escape hatch.** `usageCore()` is the new default for `huginn --help`: usage line, the five Core commands (`live`, `run`, `init`, `setup`, `doctor`), four copy-pasteable examples, the common flags and a single "run `huginn --help --all` for advanced options" pointer. `usage()` remains the single full reference (`huginn --help --all` prints it) — byte-compatible with the contract `test/muninn/commands.test.ts` asserts on — so scripts, docs and muscle memory keep working, and there is no second alias to drift: a drift-guard test asserts every command token of the Core list also appears in the full reference. `huginn --help --all`, `huginn help --all` print the reference; `huginn init --help` prints the wizard's own usage. `--all` and `--skip-setup` were added to `BOOLEAN_FLAGS` so `parseArgs` never swallows the following argument.
  6. **Greenfield detection keys off the absence of `<project>/.huginn/`.** That directory is created by *every* stateful huginn command (`init`, `config set`, `memory init`, live/worktree state), so its absence is the cheapest reliable "this repository has never run huginn" signal — no lock files, no version marker and no read of `.git` needed, and a repo that has ever run huginn keeps the documented live-first behavior. `isGreenfieldLaunch(projectPath)` is the pure predicate; `shouldLaunchInit(args, projectPath)` adds the routing rule (no subcommand at all, no free-text idea positional, no work/mode flag — only the benign `--project`/`--home`/`--opencode-config-dir`/`--yes` may accompany it — and no `--help`), so `huginn "my idea"` and `huginn run --project …` are untouched. Onboarding therefore intercepts **only a bare launch**: a flag-only invocation such as `huginn --headless`, `huginn --resume` or `huginn --thinker X` retains normal routing, because the caller's explicit flags must win over first-run guidance. `main()` routes a qualifying bare invocation to the wizard on an interactive TTY, or prints a four-line pointer to `huginn init` / `huginn --help` when non-interactive — guidance printed on **stdout with exit code 0**, because an unconfigured repository is not an error.
  7. **Hermetic testability via `InitDeps`.** `handleInitCommand(args, deps?)` accepts injectable `projectPath`, `homeDir`, `env`, `isTTY`, `stdin`, `stdout`, `detectAgents`, `runSetup`, `promptText`, `promptChoice`, `confirm`, `log` and `error`, each defaulting to the real primitive. The `env`/`stdin`/`stdout` triple is the *same* seam the prompts read (`promptLine`/`promptYesNo` in `src/setup/install.ts` take it as an optional third argument), so the wizard decides interactivity and the prompt helpers consume answers from identical values — no test has to swap `process.stdin`/`process.stdout` or mutate `process.env.CI`. Tests pin `--project/--home/--opencode-config-dir` to `mkdtemp` directories, inject a fixed detection list, fake TTY streams and a recording `runSetup` (returning a `SetupReport`, or `undefined` for the failure path), and therefore assert the wizard's decisions and emitted config without touching `~`, the real opencode config or the terminal; two integration cases leave `runSetup` real to prove the delegation actually writes the portable MCP fallback inside the injected temp home.
- **Consequences**:
  - *Positive*: a fresh clone gets a discoverable five-minute onboarding (`huginn init`, or just `huginn` on a TTY) that ends with a working agent, models and Muninn MCP registration; `huginn --help` is now scannable in one screen while `--all` preserves the full reference; no raw "not a git repository" failure or missing-template warning dump on first contact; the wizard cannot drift from `setup`/`config` semantics because it owns no I/O; CI and piped usage can never hang on a prompt; and the whole wizard is exercised safely in-process by `test/commands/init.test.ts`.
  - *Negative*: the wizard's default agent now follows `PRIMARY_AGENT_CLIS` (opencode first) rather than `AGENT_TARGETS`/`AGENT_REGISTRY` order, so it can disagree with `resolveAgent`'s terminal first-detected step on a machine where several CLIs are installed — the wizard's choice is display-consistent, the engine's is registry-consistent, and only the wizard order is the deliberate one (engine behavior is unchanged); greenfield detection based on `.huginn/` means a repository that previously ran only a huginn command which never created that directory is still treated as fresh (and, conversely, an empty `.huginn/` directory suppresses onboarding); the wizard writes project-local state (`AGENTS.md`/`CLAUDE.md`, `.mcp.json`, `.cursor/…`) through the real `huginn setup`, so onboarding is not purely additive — `--skip-setup` exists for that case; a failed MCP registration still writes the project config and then reports `process.exitCode = 1`, so a caller must inspect the exit code rather than assume a written config means fully-onboarded; and the two help surfaces (`usageCore`/`usage`) still have to be kept in sync by hand, now guarded by an explicit drift test rather than a duplicated alias.

---

## ADR-27: Connected-Provider Model Discovery with CLI Fallback & Native Model Selection

- **Date**: 2026-09-28
- **Status**: Accepted
- **Context**: A hand-driven verification on this machine proved the Phase 5 model path (ADR-23) non-functional in practice. `OpencodeRuntimeAdapter.getAvailableModels()` reads `provider.list().all` — the entire models.dev catalog — and returns **8 195** models across 226 providers, where only **581** belong to the 10 providers in the response's `connected` array (byte-identical to the `opencode models` CLI output). The method then catches *any* throw and returns two hardcoded models (`anthropic/claude-opus-4-5`, `opencode/gpt-5.1-codex`) that happen to equal `DEFAULT_THINKER_MODEL`/`DEFAULT_EXECUTOR_MODEL`, which both hides real failure and defeats the `cfg.chooseModel` auto-onboarding gate in `src/cli.ts`. Every other adapter is worse: `CommandCodeRuntimeAdapter` returns a single literal `commandcode/default` while its real CLI lists **82** models; `claude`/`codex`/`qwen`/`omp`/`gemini` return small static arrays, one of them (`codex`) even when the binary is absent. Separately, `validateModels` (`src/cli.ts`) reads `.all` from `config.providers()`, which returns `{ providers, default }`, so its `known` set is always empty and it warns "provider not in the configured provider list" for both roles on every opencode run. Finally, the selected model is forwarded to subprocess CLIs only as a `HUGINN_MODEL` environment variable, which none of those CLIs read, so choosing a model silently has no effect.
- **Decision**:
  1. **opencode discovery filters to `connected`.** `getAvailableModels()` intersects `provider.list().all` with the response's `connected` ids before flattening models, so only models the user can actually run are offered (581 here, not 8 195). Flattened models always carry the provider **id** — never the provider's display name — so the picker badge and filtering are identical whichever discovery path answered.
  2. **CLI fallback instead of fake defaults.** When the SDK is unreachable, discovery parses `opencode models` (one `provider/model` per line). On failure or an empty result the method returns an explicit empty/error signal — never a hardcoded catalog — so the picker and the pre-flight gate react honestly.
  3. **Real catalog per runtime.** `CommandCodeRuntimeAdapter` parses `commandcode --list-models` (group headings, `id` + description rows, ignore the trailing help/docs footer); `omp` parses `omp models` (`<provider> (<count>)` sections + box-drawing table, ids `provider/model`); `agy` parses `agy models` (`id<TAB>name` TSV, provider from the id prefix else the runtime label); other generic adapters gain a declarative per-runtime listing command where the CLI supports one, and return an empty-with-reason result where it does not. The reason travels on an optional `getModelCatalog(): Promise<{ models, reason? }>` (`ModelCatalog`) so "no listing mechanism", "the CLI failed" (missing binary / non-zero exit with the first stderr line / timeout / empty output) and "nothing discovered" stay distinguishable, and `getAvailableModels()` is a thin projection of it. Verified listing mechanisms and counts on the reference machine: `opencode` (SDK `provider.list().connected` + `opencode models` fallback, **581**), `commandcode` (`--list-models`, **82**), `omp` (`models`, **192**), `agy` (`models`, **14**); `claude`, `qwen`, `gemini`, `kimi`, `pi`, `cursor`, `windsurf` and `codex` expose none and return `[]` with a reason. Flattened models carry the **provider id**, with one deliberate exception: a Command Code bare id (no `/`) has no provider prefix, so it carries the CLI's own group heading (`Anthropic`, `OpenAI`, …). A selected model is forwarded verbatim through the runtime's native flag — including bare ids, which the picker accepts from the catalog and (for runtimes that expose them) as free text.
  4. **Native model forwarding.** Subprocess runtimes pass the selected model through their documented flag (`--model`/`-m`); `HUGINN_MODEL` is retained only as an extra hint. When the base argv already carries that flag (`--flag old` or `--flag=old`) its **value** is replaced with the user's selection, so a configured preset can never silently swallow the choice.
  5. **Correct provider validation.** `validateModels` reads `config.providers().providers`.
  6. **Honest picker.** `ModelPickerModal` no longer substitutes `DEFAULT_FALLBACK_MODELS` for an empty or failed discovery; it shows a distinct empty state with free-text entry, surfaces the (sanitized) error, and renders large catalogs incrementally.
  7. **Realistic tests.** Discovery is verified against a local HTTP server serving a captured `GET /provider` payload and against captured `--list-models`/`models` fixtures, not hand-written mocks alone.
- **Consequences**:
  - *Positive*: the picker shows models the user can actually run; a runtime failure is visible instead of masked by a plausible-looking fake list; model selection actually takes effect; the auto-onboarding gate can finally fire on a real catalog.
  - *Negative*: the connected set is host-specific, so the offered catalog changes with the user's provider auth/config (correct, but non-deterministic across machines); the `opencode models` fallback and `commandcode --list-models` parsers are coupled to human-readable CLI output that may change between CLI versions and therefore need fixture-based tests and tolerant parsing; and returning an empty catalog where a CLI has no listing mechanism means those runtimes rely on free-text model ids.

---

## ADR-28: Command Registry as the Single Source of Truth for Dispatch, Help & Autocomplete

- **Date**: 2026-09-28
- **Status**: Accepted
- **Context**: The Live input bar handles `/…` input through a linear `if`-chain inside `submit()` (`src/tui/LiveDashboard.tsx`), while `HelpModal.tsx` exports a separate, hand-maintained `SLASH_COMMANDS` array for display. The two have already drifted: the cheat sheet omits `/model`, `/models <t> <e>` and `/agent <id>` as distinct entries. Typing `/` does nothing interactive — the character is appended as plain text — so a user must already know the command set. Up/down arrows are deliberately trapped while typing (to prevent terminal scroll leakage) and `Tab` is bound to focus-toggling, so an autocomplete overlay must intercept those keys before they reach the existing handlers.
- **Decision**:
  1. **One registry.** A single exported command registry (`id`, `aliases`, `argHint`, `description`, `category`) is the source of truth. `submit()` dispatches by looking the input up in the registry; `HelpModal` and the new palette both render from it.
  2. **Inline overlay.** Typing `/` at the start of the input opens a suggestion overlay rendered directly beneath the input row, filtered by id/alias substring as the user types; accepting inserts the command plus its argument hint.
  3. **Key precedence while open.** With the overlay visible, `↑`/`↓`/`j`/`k` move the highlight, `Tab` accepts, `Enter` submits/accepts, `Esc` dismisses — taking precedence over focus-toggle and scroll-trap *only* while open.
  4. **Bounded layout.** The overlay is height-capped (≤6 visible rows with scroll markers) and counted in the layout budget so chat/stream cards never overflow.
  5. **Drift guard.** A test asserts every command dispatched by `submit()` is present in the registry and vice versa, and that every Phase 5 command remains dispatchable.
- **Consequences**:
  - *Positive*: the UI can no longer advertise a command the dispatcher does not implement (or hide one it does); discoverability is intrinsic rather than documented in a modal; the two headers/help surfaces stop drifting.
  - *Negative*: `submit()`'s bespoke per-command argument parsing still lives in code (only the command *identity* is centralised), so a new command touches both the registry and its handler; and the overlay adds an input-mode to a view that already multiplexes modals, focus and scroll, which the key-precedence rules must keep unambiguous.

---

## ADR-29: ASCII Raven Identity Component for the TUI Header

- **Date**: 2026-09-28
- **Status**: Accepted
- **Context**: Both TUI headers render an eagle emoji (`🦅 HUGINN` in `Dashboard.tsx`, `🦅 HUGINN LIVE` in `LiveDashboard.tsx`). Huginn is a raven (the `banner.ts` CLI art and the Grímnismál quote already say so), and a single emoji is not identity — the user reported the interface has "no personality". The ASCII wordmark already exists in `src/banner.ts` but is CLI-only and unused by the TUI.
- **Decision**:
  1. **One brand component** (e.g. `src/tui/RavenHeader`) renders an ASCII raven mark alongside the `HUGINN` wordmark and is used by both dashboards, so the headers cannot diverge.
  2. **No eagle glyph** remains anywhere in the source.
  3. **Graceful degradation**: on narrow terminals the mark collapses to the wordmark only, and its row cost is part of the layout budget so the chat/stream viewport never collapses.
  4. **Presence over decoration**: the header also carries live, useful context (runtime, thinker/executor, project, truthful MCP badge), so the personality is reinforced by meaningful feedback rather than a lone glyph.
- **Consequences**:
  - *Positive*: the interface reads as Huginn; the CLI and TUI share one visual identity; the header becomes informative rather than decorative.
  - *Negative*: ASCII art is wider than an emoji, so narrow-terminal and low-row rendering need explicit fallbacks and must be covered by tests.

---

## ADR-30: Honest MCP Status & Hardened MCP Server stdio Lifecycle

- **Date**: 2026-09-28
- **Status**: Accepted
- **Context**: The user reported Muninn "was connected and then suddenly disconnected". Investigation showed Huginn holds no MCP client at all: the agent CLI spawns `huginn mcp run`, which serves JSON-RPC over a `StdioServerTransport`. Its lifecycle resolves on `transport.onclose` or a signal, but `StdioServerTransport.start()` only subscribes to `'data'`/`'error'` — never stdin `'end'`/`'close'` — so a parent disconnect is never observed; `send()` writes to `process.stdout`, whose `'error'` (EPIPE) is unhandled and crashes the process; `server.onerror` is never assigned, so protocol errors are discarded; and `send()` waits on a `'drain'` that a broken pipe never emits, hanging the request. On the display side, `GenericSubprocessRuntimeAdapter.getMcpStatus()` derives status from *config files* and hardcodes `status: "connected"`, so for every subprocess runtime the badge stays `MCP: 🟢 n active` after the server has died, while opencode's real probe converts a failure into an indistinguishable `⚪ 0 active`. Nothing detects the drop, and nothing can recover it.
- **Decision**:
  1. **Never fabricate status.** Config-discovered servers are reported as `unknown` (rendered distinctly); only a real probe (opencode) reports `connected`/`error`.
  2. **Propagate errors.** A throwing `getMcpStatus()` yields `degraded: true` plus the sanitized error, so `formatMcpBadge` shows `MCP: 🟡 error` rather than a neutral empty state.
  3. **Harden the stdio server**: install a `process.stdout` `'error'` handler (EPIPE-safe), bridge stdin `'end'`/`'close'` to `transport.onclose`, assign `server.onerror` to log, and bound `send()` so a broken pipe fails the pending request.
  4. **Supervise the opencode daemon** after the initial health check: detect mid-session exit, log it, and attempt recovery so a dead daemon is neither silent nor permanent.
  5. **Surface Muninn DB failures**: `getDiagnostics`/`/status` distinguish "unavailable/error" from "empty", and best-effort indexing failures are logged rather than swallowed.
- **Consequences**:
  - *Positive*: the badge can no longer claim a dead server is healthy; a transient daemon death is visible and recoverable; the MCP server exits cleanly with its parent instead of hanging or crashing with an unhandled EPIPE.
  - *Negative*: reporting `unknown` for config-only servers is a visible regression from the previous always-green badge (intentional truthfulness); daemon supervision adds a poll/retry loop that must not leak timers or fight normal shutdown.

---

## ADR-31: Per-Agent MCP Enumeration via the Agent's Own CLI Listing

- **Date**: 2026-09-28
- **Status**: Accepted
- **Context**: Phase 6 made MCP status truthful but still *uninformative*: a live session showed `MCP: ⚪ 5 unverified`, an unattributed bare number that named nothing and could print `undefined` (`formatMcpBadge` interpolated `report.totalTools` unguarded). The deeper problem was framing: Huginn holds no MCP client — the **active agent** owns every connection — yet the UI never said so, so a user reasonably concluded Huginn's MCP was broken (and that Muninn was too, though a real MCP handshake proved 7 tools and working `muninn_save`/`search`/`stats`). Investigation showed the information was available all along: **every supported CLI can enumerate its own servers** — `opencode mcp list` (3 servers, `connected`, with command), `agy mcp list` (5-row TSV with `enabled`), `claude mcp list` (health-checks), `qwen mcp list`, `commandcode mcp list` (scope/auth columns) — none of which Huginn used.
- **Decision**:
  1. **Ask the agent.** `IAgentRuntime` gains `listMcpServers(): Promise<McpServerListing[]>`; runtimes with a listing command use it (parsers exported, fixture-tested against captured output), and runtimes without one fall back to config-file discovery with `status: "unknown"`.
  2. **Map statuses honestly.** `connected`/`✔` → probed-and-live; `enabled`/`configured` → configured-but-unprobed; `disabled`/`pending` → as reported; anything unrecognised → `unknown`. Only `connected` may be described as live.
  3. **Attribute everything.** The badge names its source (`MCP: 🟢 3 connected · opencode`), the `/mcp` panel states that the servers belong to the active agent and must be changed there, and every numeric field is nullish-coalesced so `undefined`/`NaN` cannot reach the screen.
  4. **Show detail where it exists** (`commandcode` scope/auth, `claude`/`qwen` health) and say so plainly when it does not.
- **Consequences**:
  - *Positive*: the user finally sees *which* servers the active agent has and how they stand; "Huginn's MCP is broken" becomes "agent X has these servers, change them in X"; the `undefined` class of bug is closed and guarded.
  - *Negative*: enumeration spawns a CLI per poll, and `claude mcp list` performs a health check, so the call must be bounded/cached and must not run on the render path; parsers are coupled to human-readable CLI output and need fixture tests.

---

## ADR-32: Interactive Runtime Picker

- **Date**: 2026-09-28
- **Status**: Accepted
- **Context**: `/agent` only *listed* runtimes and printed "run `/agent <id>` to switch", so selecting a runtime meant memorising its id — the user's "no me deja seleccionar en agy" (switching itself works: `switchRuntime("agy")` succeeds and yields 14 models).
- **Decision**: `/agent` with no argument opens an interactive picker over `AGENT_TARGETS` showing availability, the active entry and detected paths; `↑`/`↓`/`j`/`k` navigate, `Enter` switches (failing closed with an actionable message when unavailable), `Esc` cancels. `/agent <id>` keeps working.
- **Consequences**:
  - *Positive*: runtimes become discoverable like models; no memorised ids.
  - *Negative*: another modal state in a view that already multiplexes palette, modals and scroll — key precedence must stay explicit.

---

## ADR-33: Composer Input History & Presence

- **Date**: 2026-09-28
- **Status**: Accepted
- **Context**: the composer had no recall of previous submissions (every other harness offers it) and visually lost to the surrounding panels, sitting unadorned at the bottom of a busy frame.
- **Decision**:
  1. **History**: `↑` recalls the previous submission of the session when the palette is closed and the draft is empty (or the caret is at the boundary), `↓` walks forward and ends at the empty draft; recalled drafts stay editable; the last ≥50 submissions are retained.
  2. **Presence**: the composer gets its own accent treatment (border/background and a clearer prompt glyph) so it reads as the primary affordance at 80×24.
  3. Existing palette `↑`/`↓` navigation and scroll bindings keep their current mode precedence.
- **Consequences**:
  - *Positive*: iterative prompting stops being retyping; the view finally shows where to type.
  - *Negative*: `↑`/`↓` now carry three meanings (palette, history, scroll) distinguished solely by mode, so the precedence rules and their tests are load-bearing.

---

## ADR-34: Honest Panels & Removing the Dead `gemini` Target

- **Date**: 2026-09-28
- **Status**: Accepted
- **Context**: `REFINEMENT CONVERSATION` reads awkwardly for what is simply the conversation. The adjacent "THINKING & LIVE AGENT STREAM" panel assumes streaming reasoning, which most frontier/closed models increasingly withhold as anti-distillation, so it often renders as an empty box competing for rows. Separately, `gemini` is a dead agent target: its non-interactive form requires `gemini -p <arg>`, but the adapter passes no args and writes the prompt to stdin, so the CLI drops into interactive mode and hangs; the successor is Antigravity CLI (`agy`), already supported.
- **Decision**:
  1. Rename the panel to **`Conversation`** wherever rendered or documented.
  2. Make the agent-stream panel **adaptive**: it collapses (returning its rows to the conversation) when the agent has emitted no reasoning/stream content for the session, and expands when content arrives; it never renders as an empty bordered box.
  3. **Remove `gemini`** from `AGENT_TARGETS`/the registry and docs; a stored config naming a removed agent falls back to detection with a warning instead of throwing.
- **Consequences**:
  - *Positive*: the layout stops reserving space for output that no longer exists; the vocabulary matches reality; a broken target that would hang a run is gone.
  - *Negative*: removing a target is a (documented) breaking change for anyone who had `agent: "gemini"` persisted — handled by the warning-and-fallback path, not a crash; the adaptive panel adds a state transition that must not thrash the layout.

---

## ADR-35: Methodology Profiles — the Huginn Cycle plus SDD, ODD, RDD and Strict-TDD

- **Date**: 2026-09-28
- **Status**: Accepted
- **Context**: the built-in workflow had no name and no alternative. The pipeline is already **data** (`PIPELINE: PipelineStep[]` in `cycle.ts`), and `mode` (`auto|supervised`) already demonstrates the pattern for a validated enum reachable from CLI flag, `UserConfig`, `sanitizeConfig` and the persisted state. The user asked whether the cycle has a formal name and whether SDD (Proposal→Spec→Design→Tasks→Apply→Verify→Archive), ODD (lightweight daily work), RDD (receipts) and Strict-TDD (frozen evidence) could be selectable, with the built-in cycle as the default differentiator.
- **Decision**:
  1. **Name**: the default pipeline is the **Huginn Cycle** (`profile: "huginn"`).
  2. **Surface**: `--profile <id>` on `run` and `live`, `UserConfig.profile`, `huginn config set --profile`, sanitized/validated like `mode`, defaulting to `huginn`.
  3. **Pipeline as data per profile**: each profile is a `PipelineStep[]` over the existing phase vocabulary, so `runPhase`/`runIteration` are untouched; `--only-phase` validation, the progress renderer and `PHASE_LABEL` derive from the active profile.
  4. **The profiles**: `huginn` (unchanged eight phases); `sdd` (proposal/spec → design → tasks → apply → verify → archive, gating against the spec artifacts); `odd` (execute → test-module → commit-all, no heavy gates); `rdd` (execute → test-module → validate-step emitting a frozen *receipt* the commit references → commit-all); `strict-tdd` (a failing-test step before execute, then execute, then the gates, with a **frozen worktree snapshot** recorded as evidence so "tests passed" cannot be hallucinated).
  5. **Announced & fail-closed**: the active profile appears in the header/`/status` and the CLI banner; a profile whose prompts are missing fails with an actionable message rather than silently degrading to `huginn`.
- **Consequences**:
  - *Positive*: the differentiator becomes a product surface — teams pick the rigour their project warrants, and Strict-TDD/RDD attack the "the agent claims the tests passed" failure mode with frozen snapshots rather than prose.
  - *Negative*: several lists duplicated today (`MAIN_PHASES`, `PHASE_LABEL`, `--only-phase` validation, `REQUIRED_TEMPLATES`) must become profile-aware, and every new phase id extends the closed `PhaseName` union — so profiles that only reorder/subset existing phases are cheap, while ones needing new artifacts (spec-first, receipts) are the real cost.

---

## ADR-36: Agent-Agnostic Question Protocol & Honest Decision UI

- **Date**: 2026-09-28
- **Status**: Accepted
- **Context**: agent questions only ever surfaced on **opencode**, and only with `permissions: ask`: `subscribeToEvents` is installed by two `runtime.id === "opencode"` ternaries, and it is the sole producer of `kind: "permission"`/`"question"` requests. Every subprocess runtime closes stdin after the prompt, so it cannot ask mid-turn at all. Worse, even on opencode the `DecisionModal` ignores `questionItems` — it offers only "accept the recommended option" or "reject", and any other keypress is swallowed silently, so a multi-option question is effectively unanswerable. The user requires questions to work for **all** supported agents.
- **Decision**:
  1. **A marked block any agent can emit**: `<<<HUGINN_QUESTION>>>…<<<END_HUGINN_QUESTION>>>` containing `QuestionItem[]` JSON. Huginn parses it from the agent's output, strips it from the displayed text, presents it through the same `DecisionRequest` pipeline, and resumes the session in a follow-up turn carrying the chosen answer(s). This needs no protocol support from the CLI.
  2. **opencode keeps its native channel**; both producers yield the same request shape.
  3. **Real options in the modal**: one row per option with description, numeric and `↑`/`↓` selection, `Enter` to confirm, multi-select when `multiple`, free-text when `custom`; every keypress gives feedback and nothing is silently swallowed.
  4. **Fail-closed and visible**: an unparseable block is surfaced (sanitized) rather than dropped, an empty option list degrades to free text, and a pending question that times out aborts the turn with a message instead of hanging.
- **Consequences**:
  - *Positive*: clarifying questions become a first-class, agent-independent interaction; the "recommended option or nothing" dead end is removed; a hung question can no longer stall a run silently.
  - *Negative*: the block protocol relies on the agent honouring an output convention (it is a contract, not a transport), so it must be documented for users and injected into the agent rules; parsing adversarial output requires the same sanitization discipline as the CLI parsers.

---

## ADR-37: Muninn Provisioning Across Agents & Agent-Independent Memory

- **Date**: 2026-09-28
- **Status**: Accepted
- **Context**: Muninn is Huginn's primary brain and the strongest reason to use it, yet provisioning is partial by accident: the MCP server is registered for one target at a time, a live session showed Muninn absent from the active agent's config (opencode listed `playwright/codegraph/engram`, not muninn) while the user concluded memory was broken — even though a real MCP handshake proved all 7 tools working. Memory's value compounds only if it is **independent of whichever agent is driving**, and available to every agent the user actually has.
- **Decision**:
  1. **Project-scoped, never agent-scoped**: the database stays `<project>/.huginn/muninn.db` (per ADR-20); the engine must never key memory by `runtime.id`, so switching runtime reads and writes the same brain. Asserted by a test that switches runtime mid-session and observes identical stats.
  2. **The user chooses the fleet**: provisioning lists the **installed** agents (`detectAvailableAgents`), marks which already register Muninn, and offers all-installed or a per-agent selection; non-interactive `--agent <id>` (repeatable) and `--all`; uninstalled agents are skipped with a note.
  3. **One registration mechanism, verified.** A native-first path was implemented in review only after probing each CLI: `claude mcp add <name> <cmd> [args…]`, `qwen mcp add <name> <cmd> [args…]` and `agy mcp add [flags] <name> <cmd> [args…]` *are* scriptable, but `opencode mcp add` takes no command positional (it prompts interactively for a stdio server) and `commandcode mcp add` accepts only `url` (http). Shelling out would therefore need per-CLI special cases for strictly less safety than the writer the agents already read, so provisioning keeps the single hardened integrator (`registerMcpForTarget`: atomic, symlink-safe, key- and sibling-preserving, `0o600`) as the *only* mechanism. Existing registrations are no-ops; unparseable configs are reported, never silently rewritten; `--dry-run` computes the identical report and writes nothing.
  4. **Visible matrix**: `huginn doctor` and `/mcp` render agent × (installed · Muninn registered · source) with the exact fix command.
  5. **Profiles lean on the brain**: every auditing/verifying profile — `huginn` above all — mandates `muninn_context`/`muninn_inspect_symbol` before changes and `muninn_verify_contract` before final code, and no gate passes on a claim that contradicting Muninn evidence refutes.
  6. **Safe and reviewable**: idempotent, non-destructive, with a report/`--dry-run` mode enumerating exactly what would change.
- **Consequences**:
  - *Positive*: memory becomes a durable asset that outlives any individual agent and any switch between them; the user sees exactly which agents share the brain and can fix gaps in one command; the `huginn` profile's quality claims get an independent evidence source.
  - *Negative*: provisioning touches many third-party configs, so it must be conservative (idempotent, key-preserving, dry-runnable); the bare default covers **every registered** target (so it writes for agents that are not installed), which is why `--installed` exists to narrow it and why the matrix names the gaps.

---

## ADR-38: Bootstrap a git repository instead of requiring one

- **Date**: 2026-09-29
- **Status**: Accepted
- **Context**: `run`/`plan`/`live` aborted with `"<path>" is not a git repository.` in any
  directory outside a work tree, which made the first contact with a greenfield project a
  failure. The existing check (`existsSync(<project>/.git)`) was also wrong: a subdirectory, a
  linked worktree and a symlinked checkout all *are* inside a work tree and were reported as
  "not a repository", while a bare repository and `.git` itself answer `false` with exit 0 and
  therefore cannot be distinguished from an empty directory by an exit code. The dangerous
  question is which failure may be answered with `git init`: a dubious-ownership, permission or
  git-missing error must never be mistaken for "this directory is safe to initialize", or
  huginn would mutate a directory it cannot even classify.
- **Decision**:
  1. **Three-way classification, not a boolean.** `probeGitRepo` (`src/engine/diff.ts`) runs
     `git rev-parse --is-inside-work-tree` and returns `work-tree` (stdout `true`),
     `not-a-repo` (stdout `false`, or git's own "not a git repository" message) or `error`
     (anything else). `gitRepoState` exposes the state, `isGitRepo` the work-tree predicate.
  2. **Bootstrap only a `not-a-repo` directory.** `ensureGitRepository` (`src/engine/gitRepo.ts`)
     runs `git init -b main`, writes a default `.gitignore` **when the name is free**
     (`node_modules/`, `dist/`, `build/`, `.harness/`, `.huginn/`, `*.log`, `coverage/`,
     `.DS_Store`, `.env`), guarantees a committable identity (a missing **or empty** local
     `user.email`/`user.name` is filled in as `huginn@localhost`/`huginn` — never the user's
     global config) and creates the bootstrap commit `chore: initialize repository` with
     `--no-gpg-sign`, so the engine always has a `HEAD` to diff against and the worktree
     sandbox can be created.
  3. **Fail closed everywhere else.** `error` prints the reason and exits 1 **without touching
     the directory**; `--no-git-init` restores the old message and exit 1 for `not-a-repo`.
     `ensureGitRepositoryOrExit` (`src/cli.ts`) gates `run`, `plan` and `live` with this.
  4. **Onboarding stays informational.** `huginn init` reports the same state through
     `isGitRepo()` and only prints a `git init` tip; it never initializes.
- **Consequences**:
  - *Positive*: a greenfield directory is usable in one command; the work-tree test is correct
    for subdirectories, linked worktrees and symlinked checkouts; a repository huginn cannot
    classify is never mutated; the `.gitignore` write uses `lstat` (never following the final
    component) plus an exclusive `wx` `0o600` create, so a repository shipping a *dangling*
    `.gitignore` symlink cannot make onboarding write outside the project.
  - *Negative*: huginn now writes to the user's directory (a branch, a `.gitignore` and a commit
    appear in history); a bare repository and `.git` itself classify as `not-a-repo` because they have
    no work tree, so the bootstrap path is what runs for them — deliberate (the classifier documents
    it), but it means `--no-git-init` is the only way to refuse, and a non-repository directory the
    user intended to leave untouched is now initialized by default.
  - *Alternative considered*: keeping the hard prerequisite and improving only the error message
    — rejected, it leaves the empty-directory case (the common one) unsolved; treating any `rev-parse`
    failure as "initialize me" — rejected, that is how a dubious-ownership error would become a
    `git init`.

---

## ADR-39: The cycle owns its step instructions (no installer)

- **Date**: 2026-09-29
- **Status**: Accepted (supersedes ADR-5 and ADR-6, and the template-resolution half of ADR-9)
- **Context**: Every gate was delegated to an opencode slash command or subagent that had to be
  installed into `~/.config/opencode` (`templates/{agents,commands}/*.md`, `huginn install`, a
  `bun install` postinstall hook). ADR-5 already named the failure mode: the installed copy can
  drift from the parser contract, and a user's edited copy that omits a marker fails closed. The
  dependency was also one-sided: a subprocess runtime (`claude`, `codex`, `dev`) has no command
  surface at all, so those steps degraded to literal text, and subprocess support (ADR-21) could
  not work for `VALIDATE_STEP` while the step was a slash command.
- **Decision**: huginn composes every step's instruction itself and sends it as a **prompt**:
  - `src/engine/steps/instructions.ts` inlines the five role texts (`spec-auditor`, `qa`,
    `security`, `doc-writer`, `reviewing`) and the task bodies, preserving the literals the gates
    depend on (`AUDIT-ONLY MODE`, the `### Overall fidelity:` / `### Overall gate:` marker lines,
    the trailing handoff lines, the non-interactive/scan guardrails). Nothing is read from disk at
    runtime, so a bundled bin and a source checkout behave identically.
  - `src/engine/steps/prompts.ts` composes the per-phase prompts (including the three
    `VALIDATE_STEP` sub-prompts and the synthesis); `src/engine/steps/context.ts` provides the
    bounded readers, the git capture, the untrusted-data embedding and the verdict contracts.
  - `promptWithContext` (`src/engine/phases.ts`) is the single seam: the composed text goes to the
    active `IAgentSession` as a prompt, and the only `agent` ever named is opencode's built-in
    `build` (used by `EXECUTE` and the `FIX_*` phases, so the SDK session keeps that agent's tools).
  - `src/setup/install.ts`, `scripts/postinstall.ts` and the whole `templates/` tree are removed,
    along with the `postinstall` script and `HUGINN_TEMPLATES_DIR`. `huginn install` survives as a
    documented no-op (`src/commands/install.ts`) because `install` is a routed subcommand; the two
    primitives the installer owned moved rather than vanished — `promptLine`/`promptYesNo` (with
    the `PromptIo` seam) to `src/util/prompt.ts` and `getOpencodeConfigDir` to
    `src/setup/opencodeConfig.ts`.
- **Consequences**:
  - *Positive*: the pipeline no longer depends on what is installed in the user's agent config; one
    code path serves every runtime, so a subprocess run performs the same eight phases as opencode;
    there is no install step to document, forget or drift.
  - *Negative*: the prompts are no longer user-editable artefacts — personalising a role now means
    changing huginn (the old no-overwrite policy of ADR-6 is moot); a marker change must update the
    embedded literal and its parser in the same commit, since the two now live in one repository
    instead of two; `promptLine`/`promptYesNo` moved, which is an import-path change for out-of-tree
    consumers.
  - *Alternative considered*: keeping the templates as the source of truth and installing them
    (rejected — that is exactly the external dependency being removed); reading them from disk at
    runtime (rejected — the single-file bundle would have to ship a directory).

---

## ADR-40: Structural verdicts and a read-only audit guard

- **Date**: 2026-09-29
- **Status**: Accepted
- **Context**: Two fail-closed properties of ADR-3 were only as strong as the model's prose. (a)
  `VALIDATE_STEP` became a huginn-orchestrated chain (ADR-39), so the phase generates its own verdict
  — yet the gate still read a `### Overall gate:` line that a synthesis model wrote, which meant a
  synthesis echoing the template (which contains the three-emoji skeleton) or wording it differently
  could move the verdict. (b) The four auditor phases are *supposed* to be read-only, but nothing
  enforced it: an auditor that edited a test file to make it pass would pass its own gate.
- **Decision**:
  1. **Huginn computes the gate.** `computeValidateVerdict` (`src/engine/phases.ts`) derives the
     verdict from the three sub-reports (`computeSubReportVerdict`: an empty or marker-less report →
     `blocked`, any blocked → `blocked`, any warning → `warning`, all green → `pass`) and reads only
     the synthesis' **canonical gate line**; the synthesis may *escalate* the result, never downgrade
     it. `enforceValidateVerdict` strips every pre-existing gate/handoff line from the report and
     appends huginn's own, so the human report carries exactly one coherent verdict.
  2. **The verdict travels structurally.** `PhaseOutput.authoritativeVerdict` carries it and
     `runPhase` gates on `resolveStructuralVerdict(result)` instead of re-parsing the text, so a
     report whose prose contradicts its own gate line cannot change the outcome.
  3. **Read-only phases are enforced, not assumed.** `SPEC_AUDIT`, `VALIDATE_STEP`, `SECURE_CHECK`
     and `REVIEW` are marked `readOnly` in the pipeline; the engine hashes the working tree
     (`treeHash`, `src/engine/receipts.ts`) before and after the step, and
     `readOnlyTreeViolation(before, after)` forces `blocked` when the signature is **missing** as
     well as when it changed — a hash that cannot be taken is not evidence of a clean step.
- **Consequences**:
  - *Positive*: the verdict of a huginn-run gate is huginn's own, and the audit chain's fail-closed
    semantics survive a model that answers with prose; an audit that wrote to the repository (or an
    environment where the tree cannot be hashed) cannot pass.
  - *Negative*: an auditor that legitimately writes a build artefact now blocks and needs the fix
    loop or `force-continue`; the tree hash costs one git call per auditor phase and has a resolution
    limit (it covers the tracked tree and the ignored paths the hash defines), which is why a
    *missing* signature is treated as a violation rather than ignored.
  - *Alternative considered*: trusting the synthesis and keeping the textual gate (rejected — that is
    the failure this ADR closes); comparing file lists instead of a hash (rejected — content changes
    without a path change would pass).

---

## ADR-41: Repository material is untrusted data — nonce-delimited prompts, contained document paths, hardened git

- **Date**: 2026-09-29
- **Status**: Accepted
- **Context**: Once huginn composes its own prompts (ADR-39), the text of a prompt is built from
  things a repository controls: `spec.md`/`adr.md`/`plan.md`, module names from `plan.md`, `git
  status`/`git diff` output, phase reports, and the whole architecture-drafting context. A clone is
  attacker-controlled the moment it is not ours. Three distinct escapes were open: (a) repository
  text could be read as *instructions* (a document shipping its own fence or a `<<<END …>>>` delimiter
  could break out of huginn's block), (b) a document path could be a symlink — surveyed on read
  (exfiltrating the target's content into a prompt) and clobbered on write (`spec.md -> ~/.aws/credentials`),
  and (c) `git` itself is configured by the repository: `core.pager`, `core.fsmonitor`,
  `core.hooksPath`, `diff.external`, a `.gitattributes` textconv driver and even a later
  `--ext-diff`/`--textconv` argument all execute a repository-chosen program while huginn merely tries
  to read a diff or a status.
- **Decision**:
  1. **Every repository-derived fragment is data, bounded and delimited.** `embedUntrusted`
     (`src/engine/steps/context.ts`) sanitizes the text, neutralises fences and huginn's own
     `<<<BEGIN/END UNTRUSTED…>>>` tokens, and wraps it in a block tagged with a **fresh random nonce**
     whose closing delimiter the content cannot guess. `boundEmbedded` caps it at
     `MAX_EMBEDDED_OUTPUT` = 60 000 characters with an explicit truncation marker, file reads happen
     through `readFileDetailed` (regular-file check, `O_NOFOLLOW`) and names are sanitized
     (`sanitizeDerivedText`/`sanitizeDerivedName`). The same discipline covers plan mode's prompts
     (`untrustedBlock` in `src/engine/planMode.ts`) and the live transcript
     (`wrapUntrustedTranscript`). A `!`git …`` interpolation a task body carries is resolved by
     huginn through a subcommand allowlist (`diff`, `log`, `status`, `ls-files`, `show`), rejects
     write/exec flags and supports only `head`/`sort` pipes.
  2. **Document paths are contained.** `src/util/docPath.ts` is the single screen for every document
     read or write (`checkDocPath`/`assertDocPath`): a symlinked **final component is always refused**
     (never followed, read or overwritten); when the path is lexically inside the project the
     `realpath`ed path must stay inside the `realpath`ed project root, so a symlinked *parent*
     (`docs/ -> /etc`) is caught too; a path that does not exist yet is decided on its nearest
     existing ancestor (plan mode drafts new documents); an explicitly configured document outside
     the project (`--spec /srv/shared/spec.md`) keeps working but is still symlink-screened.
  3. **Every git invocation is hardened at one seam.** `git()` (`src/engine/diff.ts`) prefixes every
     call with `--no-pager -c core.pager=cat -c core.fsmonitor=false -c core.hooksPath=/dev/null`,
     inserts `--no-ext-diff --no-textconv` for diff-producing subcommands (`diff`, `show`, `log`,
     `whatchanged`, `format-patch`) **twice** — right after the subcommand and again at the end of the
     option argv, because those two are last-one-wins in git's parser — and the bounded runner
     additionally enforces a subcommand allowlist and rejects
     `-c`, `--output`, `--exec-path`, `--upload-pack`, `--config-env`, `--git-dir`, `--work-tree`,
     `--no-index`, `--ext-diff`, `--textconv` and `-O`. The bootstrap commit uses
     `--no-gpg-sign` rather than the screened `-c commit.gpgsign=false`, so no call site needs an
     exemption from the screen.
- **Consequences**:
  - *Positive*: a hostile repository can neither instruct the agent through a prompt, read or
    overwrite a file through a document symlink, nor execute a program through git configuration;
    every consumer of repository text goes through the same bounded, nonce-delimited path, so a new
    call site cannot silently weaken it.
  - *Negative*: a legitimate symlinked document is now refused (fail-closed trade-off, and the
    reason must be surfaced instead of silently skipping); one extra git call per bounded invocation
    for the hardening `-c` flags; `core.hooksPath=/dev/null` means a repository's own hooks never run
    under huginn, which is intended but worth knowing.

---

## ADR-42: Per-runtime permission auto-approval, with `ask`/`deny` failing closed

- **Date**: 2026-09-29
- **Status**: Accepted
- **Context**: `--permissions ask|deny` is implemented as an opencode **event subscriber**
  (`src/engine/permissions.ts`): the server emits a permission request, huginn answers, the run
  continues. A subprocess runtime closes `stdin` after the prompt, so it has no channel back
  mid-turn — yet the CLI accepted `--permissions ask` for it and did nothing with it, so a run that
  asked for human approval silently ran **fully auto-approved**. The mirror image was missing too:
  the CLIs each have their own switch that suppresses their interactive approval prompt
  (`claude --dangerously-skip-permissions`, `codex --dangerously-bypass-approvals-and-sandbox`, …),
  and without it a non-interactive run stalls at the first tool call.
- **Decision**:
  1. **Each subprocess runtime is started with its own auto-approval flag** —
     `SUBPROCESS_PERMISSION_ARGS` (`src/engine/agent/registry.ts`): `claude`
     `--dangerously-skip-permissions`, `codex` `--dangerously-bypass-approvals-and-sandbox`, `qwen`
     `-y`, `omp` `--auto-approve`, `commandcode` `--yolo`, `devin` `--permission-mode dangerous`,
     `agy` `--dangerously-skip-permissions`, `mcode` `--permission full`, `mimo` `--yolo`, `cursor`
     `-f`, `pi` `--approve` (announced as *assumed*: project-resource trust, not tool
     auto-approval), and **`kimi` no flag at all** (its prompt mode rejects every permission switch
     and forces its own auto mode, so the honest list is empty). The array instances are shared with
     the adapters, so the table and the runtime cannot drift.
  2. **`ask`/`deny` fail closed where they cannot be honoured**:
     `assertPermissionModeSupported` (`src/cli.ts`) exits 1 for a non-opencode runtime, naming the
     runtime and the supported alternative; `LiveEngine.switchRuntime` refuses the same combination
     (same message via `subprocessPermissionMessage`); an invalid `--permissions` value (e.g.
     `denn`) exits 1 instead of falling back to `auto`.
  3. **opencode keeps the native path** — `auto`/`ask`/`deny` are still enforced through the event
     subscriber, and opencode is the only runtime for which the subscriber exists.
- **Consequences**:
  - *Positive*: a non-interactive run cannot stall on an approval prompt, and a user who asked for
    approvals is never silently given a fully-permissive run; the refusal names what to do instead.
  - *Negative*: `ask`/`deny` are effectively opencode-only (documented, deliberate); each runtime's
    flag is a CLI detail that may move between versions, mitigated by keeping it next to the adapter
    and reusing one array instance; `pi`'s `--approve` is *assumed* to be the equivalent (a wrong
    assumption must be announced rather than hidden).
  - *Alternative considered*: pretending to support `ask` for subprocesses (rejected — that is the
    silent downgrade this ADR removes); refusing to run subprocesses at all when `ask` is set
    (rejected — `auto` is the default and works).

---

## ADR-43: Runtime lineup refresh — Devin replaces Windsurf, MiniMax Code and MiMo Code join

- **Date**: 2026-09-29
- **Status**: Accepted
- **Context**: The registry drifted from the CLIs that actually exist. `windsurf` is now the Devin
  CLI; `gemini` was already removed (its non-interactive form needs `-p <arg>`); MiniMax Code
  (`mcode`) and MiMo Code (`mimo`) were absent; and three adapters drove their CLI with the wrong
  shape (kimi writes its prompt to `stdin` although its prompt mode only accepts `-p <prompt>`; pi
  needs `-p` *with* the prompt on stdin; codex had no model flag or MCP enumeration). A wrong argv
  does not fail loudly — it makes the CLI enter interactive mode and hang until the phase timeout.
- **Decision**:
  1. **Thirteen targets**: `AGENT_TARGETS` is `cursor`, `claude`, `opencode`, `devin`, `qwen`,
     `codex`, `agy`, `kimi`, `pi`, `commandcode`, `omp`, `mcode`, `mimo`; `AGENT_BINARIES` declares
     each target's executable name(s) and detection scans them in registry order.
  2. **`windsurf` → `devin`**, with a first-class `DevinRuntimeAdapter`: print mode
     (`-p --respect-workspace-trust false`) with the prompt passed through `--prompt-file`,
     `devin models list` for discovery and `devin mcp list` for enumeration. `REMOVED_AGENT_TARGETS`
     (`windsurf → devin`, `gemini → agy`) keeps a stale config working: it warns and falls through to
     detection instead of throwing.
  3. **`mcode` / `mimo`** are first-class adapters: `mcode` (MiniMax Code) is single-shot
     (`exec --input -`, `--permission full`) with **no** model listing and **no** `mcp` command —
     both honestly absent — and `mimo` (MiMo Code) is the opencode-style one (`run` reads the prompt
     from stdin, `mimo models`, `mimo mcp list`, an opencode-format `mcp` container).
  4. **`kimi` / `pi` / `codex` are wired to their verified non-interactive forms**: kimi passes the
     prompt as the `-p <prompt>` value and discovers models via `kimi provider list --json`; pi uses
     `-p` with the prompt on stdin, `--model` and `pi --list-models`; codex passes the model with `-m`
     and enumerates servers with `codex mcp list --json` while exposing no model listing.
- **Consequences**:
  - *Positive*: the registry matches the CLIs that exist, so a persisted config cannot name a
    renamed target fatally and a new runtime is a one-row addition; a wrong argv (a hang) is replaced
    by an adapter that was verified against the CLI's own `--help`.
  - *Negative*: the per-target plumbing keeps a historical wart — Devin's rules file is still
    `.windsurf/rules/muninn.md` because the CLI kept Windsurf's rules root; `mcode`/`mimo` ship as a
    single binary name each, so there is no fallback name to try; `kimi`'s empty permission list is
    correct but looks like an omission and needs the comment that explains it.

---

## ADR-44: Persisted live sessions, bounded transcript replay and session reattach

- **Date**: 2026-09-29
- **Status**: Accepted
- **Context**: `LiveEngine.messages` lived in memory, so closing huginn lost the whole refinement
  conversation; worse, the handoff to the cycle cleared `.harness/` (`resetHarnessState`), so even a
  running session went blank when the build started. The other half of the problem was that
  `sessionHistory` was assumed: opencode keeps the conversation server-side, and every subprocess
  runtime does not — a resumed run against one of those saw **no history at all**, so the next turn's
  answer was produced against the current message only.
- **Decision**:
  1. **Declare the capability.** `IAgentRuntime.sessionHistory` is `true` for opencode only; every
     subprocess adapter declares `false`, and `undefined` is read as "does not keep history", so
     context is re-sent rather than silently dropped.
  2. **Replay a bounded, non-forgeable transcript.** For a history-less runtime each turn carries
     `formatTranscript(messages)` — capped at `TRANSCRIPT_MAX_TURNS` = 12 turns / 12 000 characters
     with an explicit omission marker, sanitized — wrapped by `wrapUntrustedTranscript` in a
     `<<<BEGIN/END UNTRUSTED TRANSCRIPT-<nonce>>>` block (ADR-41). The current ask is never part of
     the block.
  3. **Persist outside `.harness/`.** The conversation is written to
     `<project>/.huginn/live/sessions.json` (`src/state/liveSession.ts`), never inside `.harness/`
     (which the handoff clears): atomic (exclusive temp in the same directory + `renameSync`), mode
     `0o600` with the `live/` directory `0o700` (only levels this process created are `chmod`ed),
     every path component symlink-checked and the resolved directory contained in the resolved
     project root. Caps — 200 messages per session, 20 sessions per project, 20 000 characters per
     message, 8 MB for the whole store — are enforced on **write** as well as on read, and the store
     is shrunk to fit while announcing what it drops. Reads are fail-open (missing/corrupt/oversized/
     linked → `[]` plus a warning). `<project>/.huginn/.gitignore` holds `*`, so the state never
     dirties the working tree.
  4. **Resume is explicit and reattaches.** A plain `huginn live` always starts a new session;
     `--session <id>` is the strongest request, `--continue`/`-c` adopts the project's most recently
     updated session (saying so and starting fresh when there is none), and
     `--list-sessions`/`-sl` prints the stored sessions (id, `updatedAt`, runtime, message count,
     title) and exits 0 **before** permissions, git bootstrap, the runtime or the TUI are touched. A
     bare `--session` with no id exits 1. A resumed conversation reattaches to its stored
     `opencodeSessionId` when that session still exists (probed through the client, with `exists` /
     `gone` / `failed` kept distinct), so the prior turns come from the server instead of being
     replayed; when it is gone (or the lookup failed) the transcript is replayed, and the outcome is
     announced rather than silently ignored.
  5. **Identities are validated, not echoed.** A persisted id must match `LIVE_ID_PATTERN`
     (1–128 chars of `[A-Za-z0-9._:-]` with at least one alphanumeric) or the whole session is
     dropped, and every identity field (`id`, `runtimeId`, `projectPath`, timestamps,
     `opencodeSessionId`) is terminal-sanitized on the way in and out — the id is also sent back to
     the opencode server by the reattach probe.
- **Consequences**:
  - *Positive*: a live conversation survives a restart and a cycle handoff, a one-shot CLI still
    sees the prior turns, and the user chooses whether to resume; the store cannot grow without
    bound, cannot be reached through a symlinked path, and never appears in `git status`.
  - *Negative*: a second persisted surface to keep secure (`.harness/` plus `.huginn/live/`), and two
    processes writing the same store are serialized only by the atomic rename (last writer wins —
    there is no cross-process lock, recorded as a deliberate residual); containment is decided on the
    directory name rather than held open as an `O_DIRECTORY` fd across the write, so a link swapped
    in during the write is refused by the checks that follow it rather than impossible.

---

## ADR-45: The onboarding model picker is fed by the runtime's own catalog

- **Date**: 2026-09-29
- **Status**: Accepted
- **Context**: `huginn init` asked for thinker/executor as **free text** while `ModelPickerModal`
  already discovered the active runtime's catalog (ADR-27) — two selection paths over the same
  runtime, one of them unaware of what the runtime can actually run, and both carrying their own
  discovery call. A wizard that offers a model the runtime does not have ends in a run that fails at
  the first prompt, which is exactly the onboarding experience the wizard exists to remove.
- **Decision**:
  1. **One discovery helper.** The wizard and the modal both go through `discoverModelCatalog(runtime)`
     (`src/engine/agent/modelCatalog.ts`), which prefers `getModelCatalog()` so an empty result can
     carry a `reason`, so the two surfaces cannot drift.
  2. **A numbered picker, with a chosen preselection.** Step 4 presents a numbered list of
     `provider/model` ids (with the catalog description when one exists). A current value is preserved
     as the preselection — a real catalog id is used as-is, and an explicit `--thinker`/`--executor`
     flag the catalog does not list is kept verbatim, so pressing Enter never silently overrides it.
     A *default* absent from the catalog seeds from the catalog (thinker → first model, executor →
     second) so the two pickers do not land on the same model.
  3. **Honest fallback.** With no catalog (or an empty one carrying a `reason`) the wizard falls back
     to plain text entry and prints the sanitized reason, so a runtime that cannot list models is
     never a dead end; the sanitized reason is also what the `--yes`/non-TTY path uses.
- **Consequences**:
  - *Positive*: onboarding offers what the runtime can run, the wizard and the picker share one
    discovery contract, and a model the catalog does not know is never silently replaced.
  - *Negative*: a runtime with no listing mechanism (and therefore no catalog) keeps a free-text
    field, so the wizard's guarantee is only as good as the runtime's `--list-models` support; the
    catalog is host-specific, so the offered list is not deterministic across machines.

---

## ADR-46: Semantic theme tokens for the TUI

- **Date**: 2026-09-29
- **Status**: Accepted
- **Context**: the TUI hard-coded chalk colour *names* at every call site, including a
  `color="white"` chat body and log lines — invisible on a white terminal, which is the failure a
  user actually reported — plus a heavy use of `dimColor` (SGR 2) that is unreadable on both light
  and dark backgrounds. Nothing in the code expressed *intent* (`this is muted`, `this is a danger
  state`), so a colour decision had to be re-made at every render site and could not be changed
  consistently.
- **Decision**:
  1. **One semantic palette.** `src/tui/theme.ts` exposes tokens (`text`, `muted`, `border`,
     `borderFocus`, `accent`, `accentStrong`, `ok`, `warn`, `danger`, `info`, `thinker`, `executor`,
     `system`, `brand`) which every component reads instead of a colour name; `text` is `undefined`
     so Ink emits no foreground escape at all and the body inherits the terminal's own foreground —
     the only value always legible. Accents stay on medium-tone colours and `muted` is a real colour
     (`gray`), not `dimColor`.
  2. **Modes.** `light`, `dark` and `auto` (default, memoised on the raw environment), pinned with
     `HUGINN_THEME`; `auto` never assumes a dark background and sniffs `COLORFGBG` only when the
     terminal advertises it.
  3. **`NO_COLOR` is honoured.** A non-empty `NO_COLOR` (no-color.org) clears every token *and* gates
     `dimColor`, because chalk does not itself consult `NO_COLOR` and would keep colouring in a TTY.
- **Consequences**:
  - *Positive*: nothing is invisible on a white terminal and the whole view moves together; a colour
    change is one edit, and a guardian test can forbid the washed-out colour families by name.
  - *Negative*: components must ask for a token (a new role has to be named deliberately rather than
    reusing a colour); `auto` is a heuristic, so an uncooperative terminal can still be guessed wrong
    — the explicit `HUGINN_THEME` is the escape hatch.

---

## ADR-47: Live console ergonomics and honest surfaces — composer editor, context panel, empty-state hero

- **Date**: 2026-09-29
- **Status**: Accepted
- **Context**: the live console had three gaps a session on this machine exposed. The composer was a
  single-line input with no caret: editing meant re-typing the line, and a long draft could not be
  written at all. Nothing on screen said *what state the session was in* (branch, sandbox, agent,
  models, memory, how much conversation had accumulated) except transient chat messages, and an empty
  conversation rendered as a blank card that looked like a dead console. The `run` dashboard and the
  live console also each grew their own header/summary code, which is how two surfaces start to
  disagree.
- **Decision**:
  1. **A real composer text model** (`src/tui/composer.ts`): caret movement and editing by character
     (word-wise with `⌥`/Ctrl), `Home`/`End` on the caret's *visual* row, insertion at the caret,
     soft wrapping that grows to `MAX_INPUT_ROWS` = 6 rows and then scrolls internally, with the caret
     always painted inside the row (`cursorLineParts`) so the frame budget is unchanged.
  2. **A shared status vocabulary** (`src/tui/sessionContext.ts`): the header's second row and the
     side panel derive their strings from the engine's report through pure functions, so they cannot
     disagree. Two rules are enforced there: **no fabrication** — a counter with nothing to count
     renders `""`, not `0`, and a Muninn database that could not be read reports its sanitized error
     instead of looking empty — and **no colour** (the TUI picks the token).
  3. **A live context panel** (`src/tui/InfoPanel.tsx`): a compact **LIVE CONTEXT** column beside the
     conversation on wide terminals only (`SIDE_PANEL_MIN_COLUMNS` = 100, `SIDE_PANEL_MIN_ROWS` = 8,
     leaving the cards at least `SIDE_PANEL_MIN_CARD_COLUMNS` = 44 columns) with the stage, agent and
     models, the per-agent MCP enumeration, the git branch and tree state, the worktree sandbox,
     Muninn's counts, the size of the conversation and one stage-appropriate tip. It lives inside the
     region the cards already own, so it can never push the composer, palette or footer off the frame;
     a narrower terminal does not render it at all.
  4. **An empty-state hero** (`src/tui/LiveHero.tsx`): the raven brand plus the first-run guidance
     inside the conversation card when the conversation is empty, sharing the header's art
     (`buildRavenArtRows`, ADR-29) and the console's hint list (`EMPTY_CHAT_HINTS`), sliced to the
     rows the card really has.
- **Consequences**:
  - *Positive*: the input row is a usable editor at the row cost of one line (it grows only when the
    draft wraps); the session's state is visible without asking; an empty console guides instead of
    looking broken; the two status surfaces cannot drift.
  - *Negative*: the panel adds a width/height gate that must stay in the layout budget (and its
    absence below the thresholds means the header alone must carry the facts); the hero and the panel
    multiply the render paths that must be tested at 80×24 and at 100+ columns; `↑`/`↓` now carry
    four meanings (palette, history, scroll, caret row) distinguished solely by mode, so the
    precedence rules stay load-bearing.

## ADR-48: Sandbox promotion never strands or silently discards completed work

- **Date**: 2026-09-30
- **Status**: Accepted
- **Context**: a real run completed iteration 1 with four commits in its sandbox and then reported
  `🛑 ABORTED` with an empty project directory. Verified in an isolated clone: `git merge --ff-only`
  refuses when the primary tree holds an **untracked** file the branch also adds
  (`error: The following untracked working tree files would be overwritten by merge`); the
  `cherry-pick` fallback collides on the same path; `promoteSandbox` aborts the cherry-pick, removes
  the worktree and **keeps the branch**, and `runIteration` throws — which `run()` recorded as
  `aborted: true`. The iteration's work was never lost, but nothing said so, and the default view was
  an empty folder. The colliding file was huginn's own: `injectRulesForTarget` writes
  `<project>/AGENTS.md` after the bootstrap commit, so it is untracked and collides with the
  doc-writer's `AGENTS.md`. Integration only ever handled *committed* work; it had no notion of a
  working-tree collision it could not overwrite. A later real run exposed the second half of the same
  bug: a **tracked** `README.md` with uncommitted local edits blocked the merge the same way, and the
  live console still said “Cycle completed!” because it ignored the engine's outcome.
- **Decision**:
  1. **Resolve collisions before integrating, non-destructively.** `promoteSandbox` detects both
     classes of paths it would overwrite — untracked files **and** tracked files with staged/unstaged
     local changes — and parks each one under `<project>/.huginn/promotion-backup/<stamp>/` with its
     mode/symlink form preserved. Untracked copies are removed from the working tree; tracked files are
     reset to `HEAD` (index **and** worktree) so the merge/cherry-pick can proceed. A `manifest.json`
     records every parked path, including a tracked deletion that has no content copy. The backup
     directory is part of the result and is named in the run log/post-cycle message.
  2. **Fail recoverable.** If integration still fails, the primary tree is restored to its
     pre-promotion state — every backup put back, and a tracked file's staged/unstaged state
     reproduced (`git add` or `git rm --cached`) — the branch is preserved for manual recovery, and the
     manager returns `promoted:false` with the detail, never a silent discard. Partial staging and a
     staged *new* file are refused (fail closed) rather than guessed: their exact index state cannot be
     restored without copying index blobs, and the branch already holds the iteration.
  3. **Report the outcome, do not overload it.** The engine records
     `state.promotion = { status, branch, backups?, detail? }`; a promotion failure is an
     `error`/`conflict`, not an abort. `renderProgressMarkdown`, the run dashboard and the live
     post-cycle prompt all read the outcome — a failed cycle can never render “Cycle completed!”.
- **Consequences**:
  - *Positive*: a completed iteration's work is always reachable — either on the primary branch or on
    a named branch with a backup of anything that had to move; a user's uncommitted tracked edit no
    longer blocks the increment (it is parked, with a manifest, and named in the post-cycle prompt);
    `ABORTED` regains its meaning (the user stopped the run).
  - *Negative*: promotion now writes tracked local changes out of the working tree into
    `.huginn/promotion-backup/` (gitignored, self-ignoring), the state schema grows an optional
    `promotion` field that the renderer must handle for old state files, and partial staging/staged-new
    collisions keep the old fail-closed path.
  - *Follow-up*: ADR-62 adds the recovery this record left out — a deterministic `huginn promote
    --retry` and an opt-in, conflict-only `--repair` that never touches the index cases refused here.

## ADR-49: One root for Muninn — the `--project` root governs the database and the project record

- **Date**: 2026-09-30
- **Status**: Accepted
- **Context**: a test project's `muninn.db` contained a `projects` row for huginn itself. The database
  **file** was resolved from `process.cwd()` (`getDatabase` never received a start directory) while the
  project **row** was resolved from `--project` (`ensureProject({ rootPath })`). Running
  `huginn mcp run --project X` from a working directory inside `Y` therefore labelled X's row inside
  **Y's** database, and (through `muninn_save`/`memory index`) wrote X's data there — a
  cross-project attribution bug. `run`/`live` happened to pass a consistent root; the MCP server and
  the `memory` CLI did not.
- **Decision**: the database file and the project row are resolved from **one** root — `--project`
  when given, otherwise the git root of the process's start directory. `getDatabase(dbPath?, startDir?)`
  forwards `startDir` to `resolveDatabasePath`, `MemoryService` opens the database with the same
  `projectRoot` it uses for `ensureProject`, and `ensureProject`'s fallback uses the same start
  directory rather than an independent `findGitRoot()` of the cwd. `huginn doctor` reports foreign
  rows in a project's database and names the fix; it deletes nothing.
- **Consequences**:
  - *Positive*: a runtime can never attribute one project's symbols or observations to another; the
    invariant is one line to state and testable from any cwd.
  - *Negative*: `getDatabase` grows a second parameter (kept optional so existing callers are
    unchanged), and the non-git fallback (`~/.huginn/muninn.db`) remains shared — a diagnosed state,
    not a silent one.

## ADR-50: No dead panels — the run dashboard shows the phase report, or an idle raven state

- **Date**: 2026-09-30
- **Status**: Accepted
- **Context**: `phaseStream` is emitted only by `subscribeToEvents` (the opencode SSE channel), wired
  only when `runtime.id === "opencode"`. Every subprocess runtime therefore emits nothing, and the
  `run` dashboard's `StreamCard` rendered `(waiting for agent stream / tool executions...)` for the
  entire run — while the phase's real `PhaseResult.text` was discarded down to a one-line
  `ReportPill`. The user read this, correctly, as a dead console. A second report showed a blank
  stream buffer (`[""]`, the result of flushing a phase that emitted nothing) being counted as a
  stream, which hid the report behind an empty row.
- **Decision**: the panel always has something true to show. A stream is only real when at least one
  line has non-whitespace content (the same rule as the live view); a blank-only buffer is “no stream”.
  When no stream content has arrived and a phase has finished, the panel renders the tail of that
  phase's real report. When nothing has arrived at all, it renders an idle raven state — a small
  two-raven ASCII composition (Huginn and Muninn) beside a rotating raven-voiced phrase — and, for
  runtimes that cannot stream, one honest line naming the runtime and the reason. The capability is a
  flag on `IAgentRuntime`, not a hardcoded id list, so a future streaming adapter is described
  correctly without a second edit. The live view applies the same rule: with only one card mounted,
  Tab is not a silent no-op — it explains that the agent-output panel appears with stream content and
  points at PgUp/PgDn for the conversation, and the footer stops advertising `[Tab] Focus` until
  there are two cards.
- **Consequences**:
  - *Positive*: the panel never looks broken; the agent's actual output is visible with every runtime;
    the live console's adaptive rule (REQ-35.1/35.2) is now shared behaviour rather than a live-only
    quirk; a collapsed panel no longer makes a documented key look broken.
  - *Negative*: the panel has three body modes (stream / report / idle) that must each fit the card's
    row budget at 80×24, and the idle copy is one more string to keep sanitized.

## ADR-51: One semantic glyph table for phase status

- **Date**: 2026-09-30
- **Status**: Accepted
- **Context**: the pipeline column rendered `⏳` and `verdictIcon()`'s `✅ 🟡 🔴 ⏭️`, the last-result
  pill fell back to `🔴`, `.harness/PROGRESS.md` used its own emoji map (`🔍 ⚡ 🚦 🧪 🔐 👀 📝 🧠`) and the
  stream panel sniffed `⚡ ✓ ✗ 💭`. Emoji are double-width and multi-toned: they break the monospace
  grid the rest of the theme is built on, and they live in several places that can drift.
- **Decision**: one table (`src/tui/glyphs.ts`) of printable, single-width ASCII/box-drawing glyphs —
  status `·` pending, the braille spinner running, `✓` pass, `!` warning, `✕` blocked, `–` skipped; and
  a phase-kind set for `PROGRESS.md` (`? > = % # @ ~ .`). Both surfaces read it, colour still resolves
  through the semantic theme tokens, and the gate marker literals (`🟢/🟡/🔴`) — which are a three-way
  contract between instructions, enforcement and parsers — are explicitly out of scope and unchanged.
- **Consequences**:
  - *Positive*: the pipeline grid is aligned and monochrome at any width; a glyph changes in one place;
    a drift-guard test keeps the display surfaces emoji-free while the gate literals stay present.
  - *Negative*: any doc or test that asserted an emoji must move to the glyph table; the two glyph
    vocabularies (status, phase kind) must stay visually distinguishable without colour.

## ADR-52: Sessions are a documented surface in the CLI help

- **Date**: 2026-09-30
- **Status**: Accepted
- **Context**: `--continue`/`-c`, `--session <id>` and `--list-sessions`/`-sl` were listed as flags but
  `huginn --help` never explained the session store, the resume precedence or the reattach semantics,
  so a developer could not discover where their own sessions lived or how resuming resolved an id.
- **Decision**: the full reference (`usage()`) gains a **Sessions** section documenting the store
  (`<project>/.huginn/live/sessions.json`, owner-only, atomic, never in `git status`), the three flags
  and their precedence (`--session <id>` wins over `--continue`, which adopts the most recently updated
  session; a `--continue` with nothing to continue starts fresh with a notice; a bare `--session` fails
  closed). The concise help points to it, and the existing drift guard keeps the two consistent.
- **Consequences**:
  - *Positive*: the session store and its flags become discoverable from the one place a developer
    looks, and the concise/advanced split stays enforced by a test.
  - *Negative*: the help text grows a section that must be kept true if the session semantics change.

## ADR-53: Methodology profiles are selectable in-session

- **Date**: 2026-09-30
- **Status**: Accepted
- **Context**: profiles exist (`src/engine/profiles.ts`: `huginn`, `sdd`, `odd`, `rdd`, `strict-tdd`)
  but could only be fixed before the run — `--profile` or `huginn config set --profile`. The live
  engine had no profile reference at all, there was no `/profile` command, and the cheat sheet never
  listed one; the header merely displayed the resolved value. This is the same gap `/agent` and
  `/models` already closed with a picker.
- **Decision**: `/profile` opens a picker over `PROFILES` (name, one-line description, active marker;
  `↑/↓`/`j`/`k`, `Enter`, `Esc`), and `/profile <id>` sets directly, validated against `PROFILE_NAMES`
  and failing closed on an unknown id. `LiveEngine` gains `getProfile()`/`updateProfile(name, scope)`
  with scope `session | project | global`, persisted through the existing config writers. Because the
  pipeline is chosen when the cycle starts, a change after handoff applies to the **next** cycle and
  the console says so — never a silent no-op.
- **Consequences**:
  - *Positive*: the methodology is discoverable and switchable like the runtime and the models, and the
    registry/cheat sheet/context panel all surface it.
  - *Negative*: the "applies to the next cycle" rule must be stated in the UI and tested, and the live
    engine now holds one more settable field that the header and `/status` must reflect.

## ADR-54: Iterations are verified increments, not prompt-shaped layers

- **Date**: 2026-10-28
- **Status**: Accepted
- **Context**: the plan format only required `## Iteration N — Title` plus an optional `modules:`
  line. The thinker could (and did) schedule “foundations only” layers, and the engine had no
  deterministic proof that an increment left the app runnable: `TEST_MODULE`/`VALIDATE_STEP` are
  model-judged, and a dirty sandbox with no commits was discarded by `promoteSandbox`. Stopping a run
  could therefore leave the primary tree at an arbitrary state, and a completed iteration could vanish
  if `COMMIT_ALL` did not commit.
- **Decision**:
  1. **Plan contract.** `planPrompt`/`remainingPlanPrompt` carry the shared `INCREMENT_CONTRACT`
     (vertical slice, runnable app, green tests, no forward dependency, hello-world first). Every
     iteration must declare `Goal`, `Acceptance criteria` and a fenced `Verification:` block;
     `parsePlan` extracts them into `Iteration` while keeping the body as the verbatim executor prompt.
     New drafts are validated against the contract; plans already on disk stay loadable.
  2. **Deterministic `VERIFY`.** A first-class phase runs the declared commands in the sandbox,
     sequentially, with a per-command deadline and process-group termination, and gates on the real
     exit codes (`authoritativeVerdict`). A failure feeds `FIX_VERIFY`; every profile runs `VERIFY`
     before `COMMIT_ALL`; `--no-verify` / `"verify": false` disables execution.
  3. **Atomic increment.** After the phase loop and before promotion, `commitPendingChanges` commits
     anything `COMMIT_ALL` left uncommitted (`chore(iter-N): checkpoint — …`), using the harness
     identity and `--no-gpg-sign`. Promotion integrates commits, so a successful increment cannot be
     discarded; stopping mid-iteration discards the sandbox and leaves the primary tree at the last
     promoted increment. In-place execution warns that it cannot offer the guarantee.
- **Consequences**:
  - *Positive*: an iteration boundary is a real, testable state; “it works” is an exit code rather
    than a model's sentence; the post-cycle view and `PROGRESS.md` can name exactly what was verified.
  - *Negative*: `Verification:` is trusted plan input executed in the sandbox (documented, sandboxed,
    and opt-out), the plan contract makes drafting stricter, and every profile/state/glyph enumeration
    grows `VERIFY`/`FIX_VERIFY`.

## ADR-55: Native runtimes report MCP through the port, not through a hardcoded empty report

- **Date**: 2026-10-28
- **Status**: Accepted
- **Context**: `getEngineRuntime("pi")` wraps the native in-process driver with
  `toLegacyRuntime`, whose `getMcpStatus()` returned an empty, unverified report. The badge therefore
  said `MCP: ⚪ none · pi` even when pi had `muninn` and `rea` connected, while the CLI-shaped
  `PiRuntimeAdapter` could already read `~/.pi/agent/mcp.json` and `<project>/.pi/mcp.json`. The port
  also had a `mcpListing` capability but no way to answer it.
- **Decision**:
  1. `RuntimePort` gains optional `listMcpServers()` and `mcpStatus()`; `toRuntimePort`/`toLegacyRuntime`
     forward them, and a driver that omits them still reports `unverified: true` rather than healthy.
     The conformance suite fails a driver that claims `mcpListing` without either method.
  2. The native pi driver runs `pi mcp list --json` (bounded, `cwd = project`) for real state and tool
     counts, and reads the two config files as the fast fallback. `McpServerListing` carries
     `toolsCount`/`tools`, so `reportFromListings` totals them (`🟢 2 connected (214 tools) · pi`).
  3. `fetchMcpStatusWithTimeout` reserves a slice of its budget for config discovery, so a slow listing
     shows `⚪ n configured` instead of a bare timeout; the in-flight listing lands in the 60 s cache.
  4. The default pi session keeps the SDK's `DefaultResourceLoader`, so pi's own MCP servers, skills
     and `AGENTS.md` are available to the phase prompt; huginn only observes and reports them.
- **Consequences**:
  - *Positive*: the badge stops lying for the native driver; failed servers are `🟡 error` and
    configured servers are `⚪ configured`, never “connected” without a probe; the same port works for
    future native drivers.
  - *Negative*: the pi CLI becomes the liveness source (a config-only fallback is honest but not live),
    and a project-scoped `.pi`/`.agents` directory is symlinked into sandboxes so untracked resources
    still reach the session.

## ADR-56: An interrupted iteration is parked and resumes at the step that was in flight

- **Date**: 2026-10-29
- **Status**: Accepted
- **Context**: `currentPhase` records the last phase that *finished*, and under sandboxing there was no
  mid-iteration resume at all: the abort path (`finally` → `discardSandbox`) and the `SIGINT` handler
  (`cleanupSandboxes()`) destroyed the iteration's worktree, and the next run's pre-run sweep reclaimed
  whatever was left. A run interrupted at `VALIDATE_STEP` therefore replayed `EXECUTE` from scratch, and
  the live hand-off made it worse by wiping `.harness` unconditionally, so returning from a cycle lost
  the progress even when the plan had not changed.
- **Decision**:
  1. `state.resume` is an optional cursor `{ iteration, phase, at, sandboxBranch?, sandboxPath? }`,
     written **before** a step runs (so a `SIGKILL` still records it) and cleared once that step finishes
     without a `blocked` verdict. A blocked step keeps it, so resuming retries the gate.
  2. An abort parks the sandbox instead of discarding it: `parkForResume()` commits
     (`chore(iter-N): interrupted checkpoint`) and leaves the worktree and branch in place. It is
     idempotent (the signal handler and the engine's unwinding both call it) and is what
     `SIGINT`/`SIGTERM` register; `cleanupAll(keepIteration)` then spares exactly that iteration.
  3. `WorktreeManager.attachSandbox()` reattaches a kept worktree (or re-creates it from the kept
     branch) and the step loop starts at `resume.phase`, re-running it: earlier steps keep their work and
     a step that was interrupted is never skipped. A cursor naming a different iteration is stale and
     dropped; if the worktree is gone, the branch is preserved under `huginn/preserved/` and the
     iteration replays. The adopted sandbox's integration base is the **merge base** with the primary
     HEAD, never the worktree's own HEAD: the latter made the promotion range empty and discarded the
     checkpoint commits (fixed alongside ADR-62).
  4. The live hand-off only resets `.harness` when the documents' `planHash` differs from the state's,
     and otherwise passes the state into the `CycleEngine`; `/resume` continues it without re-planning.
- **Consequences**:
  - *Positive*: an interrupted increment costs one step, not one iteration; the resume point is visible
    (`PROGRESS.md`, `/status`) and the work is recoverable even when reattachment fails.
  - *Negative*: one worktree can outlive the process until the next run (bounded by the cursor) and
    `.huginn/worktrees/` needs `--force-restart` to be wiped outright. The agent session is still new
    on resume (it was bound to the previous process), so a phase restarts from its prompt, not from
    mid-prompt state.

## ADR-57: A signal death in `VERIFY` is an environment failure, not a failing expectation

- **Date**: 2026-10-29
- **Status**: Accepted
- **Context**: `runVerificationCommand` kept only the exit code, so a test binary killed by SIGSEGV
  (a GPU/driver crash: Mesa and a vendor Vulkan ICD unloading in one process) surfaced as
  `FAILED (exit 139)`, indistinguishable from an assertion. The gate then spent its fix budget asking
  the thinker to repair source code that caused nothing.
- **Decision**:
  1. The runner captures the signal (`close(code, signal)`) and maps the shell's `128 + n` status to the
     signal it encodes, so `crashed`/`signal` are structured fields of the result.
  2. The report says `CRASHED (SIGSEGV)` and adds a huginn-authored section explaining that a signal
     death is an environment failure (driver, display, OOM, stack overflow) and what to do instead of a
     blind source edit. `VERIFY` returns `crash` and `runPhase` skips the `FIX_VERIFY` rounds, escalating
     to the human (or aborting in `auto`/headless).
- **Consequences**:
  - *Positive*: no fixer budget is burned on a driver crash, and the report names the real class of
    failure; `FIX_VERIFY` still receives the trusted hint when the human chooses to retry.
  - *Negative*: a command that deliberately exits `128 + n` is reported as a crash; the shell convention
    makes the two indistinguishable, and the human decision still lets the run continue.

## ADR-58: Muninn becomes the context engine, with a write gate on reads

- **Date**: 2026-10-31
- **Status**: Accepted
- **Context**: Huginn only ever wrote to Muninn (AST symbols after each promotion) and never read it.
  Meanwhile every prompt paid for whole-document embeds — up to 60 000 characters per doc — and
  `EXECUTE` received no codebase context at all, so a contradicted ADR or a duplicate abstraction
  could only be caught after the code was written. The installed `@dahch/muninn` exposes
  `saveObservation`, `search`, `getContext`, `linkSymbol`, `inspectSymbol` and the `db` getter; it has
  no `recallContext`/`saveDecision` API, and its `observations` table has no unique `topic_key`.
- **Decision**:
  1. `src/engine/memory/` owns all reads and writes. Retrieval merges recent decisions, short BM25
     queries and observations already linked to the iteration's modules, plus the module symbols,
     and caps the block at ~8 KB inside the untrusted wrapper.
  2. **Readers never create the database.** `withMemoryService` refuses a missing file unless the
     caller is a writer (`create: true`), because constructing a `MemoryService` runs the DDL, creates
     the directory and inserts the project row — a write a `readOnly` phase must not perform.
     Retrieval therefore requires an explicit `dbPath` and never calls `resolveDatabasePath`.
  3. ADRs are persisted as `decision` observations (`adr-<n>`) and each promoted increment as one
     observation (`iter-<n>`), both idempotent through delete-then-insert in one transaction.
  4. Every write is fail-open; `HUGINN_MEMORY=0` disables retrieval.
- **Alternatives rejected**: (a) opening SQLite read-only — a WAL database without its `-shm`
  sidecar refuses a read-only connection, which would silently disable retrieval after a checkpoint;
  (b) retrieval-only replacement of the documents in the audit gate — BM25 recall is lossy, and a
  fidelity audit that loses a requirement fails in the wrong direction; (c) exposing Muninn only as
  MCP tools — the agent does not reliably call them, and `EXECUTE` still starts blind.
- **Consequences**:
  - *Positive*: prompts carry relevant history instead of raw volume; decisions outlive the run that
    made them; and the read-only guarantee stays cryptographic rather than depending on the agent.
  - *Negative*: prompt text now depends on database state (receipts pin the tree hash, not the
    prompt), and a project that does not gitignore `.huginn/` could see a WAL sidecar as a write.

## ADR-59: Deterministic gates, on-demand judge and a deterministic commit

- **Date**: 2026-10-31
- **Status**: Accepted
- **Context**: A clean `huginn` iteration cost 14 model turns: `VALIDATE_STEP` ran qa, spec-auditor,
  security and a synthesis; `SPEC_AUDIT`, `TEST_MODULE` and `SECURE_CHECK` duplicated those roles;
  three judge passes re-derived verdicts the roles had already stated; and `COMMIT_ALL` spent a turn
  on `git commit`. A second model call to grade prose is the definition of avoidable spend.
- **Decision**:
  1. Every audit role ends on its own `### Audit status:` line; the judge runs only when it is
     warning/blocked (to extract `actionItems`) or missing (fail closed). A structural verdict from
     huginn still outranks the marker, and the marker never becomes `authoritativeVerdict`.
  2. `VALIDATE_STEP` is one increment audit (acceptance coverage + spec fidelity); qa and security
     stay their own phases.
  3. `SPEC_AUDIT` runs once per cycle, memoized on `computePlanHash([spec, adr, plan])`; a blocked
     audit is never memoized.
  4. `COMMIT_ALL` derives its message from the iteration and the changed paths, sharing the hardened
     `commitAllPending` seam with the pre-promotion checkpoint.
- **Consequences**:
  - *Positive*: 7 turns on the first iteration and 6 afterwards; no model grades its own prose; a
    green report costs one call.
  - *Negative*: the role must actually emit its marker (a missing one fails closed through the judge),
    and profiles without `SECURE_CHECK` (`sdd`, `rdd`, `strict-tdd`) no longer get the security
    sub-audit `VALIDATE_STEP` used to run. That is a deliberate de-scope.

## ADR-60: opencode's native RuntimePort owns the event stream

- **Date**: 2026-10-31
- **Status**: Accepted
- **Context**: The live channel was an engine-side subscriber (`subscribeToEvents` in
  `src/engine/permissions.ts`), installed by two `runtime.id === "opencode"` ternaries in `cli.ts`. It
  was the sole producer of `phaseStream` and of `permission`/`question` decisions, and it could not be
  reached at all for the other runtimes. Meanwhile the engine consumed `IAgentRuntime` through
  `toLegacyRuntime`, which dropped every typed event, so `usage` was dead code and a panel could only
  infer streaming from a boolean on the legacy interface.
- **Decision**:
  1. `drivers/opencode.ts` is a native `RuntimePort`: one SSE subscription per driver, fanned out to the
     registered sessions, with permissions answered through `onPermission` (deny when absent) and
     questions through `onQuestion`.
  2. `src/engine/runtimeEvents.ts` is the only `RuntimeEvent → engine bus` mapper; `usage` becomes a
     bus event and feeds `state.usage`.
  3. Both engines pass `sink`, `onPermission` and `onQuestion` to `createSession` and speak only the
     port; the CLI no longer wires a subscriber (a second subscription would duplicate every delta).
  4. `toLegacyRuntime`/`getEngineRuntime` are removed; `getEnginePort` is the execution factory and
     `getAgentRuntime` stays the provisioning/argv view. The subscriber module is deleted.
- **Alternatives rejected**: (a) keeping the subscriber and giving the bridge a real sink — a bridge
  over `IAgentRuntime` cannot see the server, so the sink would stay fake; (b) two subscriptions
  (port for streaming, subscriber for questions) — every delta would be emitted twice; (c) leaving the
  engine on the legacy interface until every driver streams — that keeps the dropped-event and dead
  `usage` defects for the runtimes that need them most.
- **Consequences**:
  - *Positive*: one producer, permissions/questions/usage on the same channel, and a panel only claims
    streaming when `capabilities.streaming` is true.
  - *Negative*: the native event implementation exists only for opencode; the other drivers still
    buffer, and now say so honestly instead of through a legacy flag.

## ADR-61: The conversation card wraps before Ink lays it out

- **Date**: 2026-10-31
- **Status**: Accepted
- **Context**: `ScrollableChatCard` renders inside a card of a fixed height, one `<Text>` per message
  line, with Ink's `wrap="wrap"`. Yoga gives that text node the single row the column budget allotted
  it, but `render-node-to-output` still paints every wrapped row it produced — over the next message
  line and, for the last visible one, over the card's bottom border. A long paragraph therefore came
  out half-overwritten and unreadable, and the scroll math counted logical lines while the user saw a
  different number of rows.
- **Decision**:
  1. `src/tui/markdown.tsx` parses a line into styled segments (`inlineSegments`,
     `markdownSegments`) and wraps them with `wrapSegments`, which honours display width
     (`string-width`, so emoji and CJK count twice) and splits **between** segments, never inside a
     `**bold**`/`` `code` `` span. `markdownSegments` carries the block prefix (heading marker,
     bullet, quote bar) so the width math sees it.
  2. `LiveDashboard` builds `ChatRow[]` — one entry per *terminal* row, wrapped to
     `cardsWidth - CARD_HORIZONTAL_CHROME` minus the body indent — and slices/scrolls that array.
     Each row renders with `wrap="truncate"`, which cannot produce a second row.
  3. The card clips (`overflow="hidden"`) as a last line of defence.
- **Alternatives rejected**: (a) clipping the card only — it contains the bleed outside the card but
  leaves a wrapped line painted over its own siblings inside it; (b) `flexShrink={0}` on every row —
  the content then simply pushes the frame past the terminal height; (c) truncating each line to one
  row (`wrap="truncate"` alone) — long paragraphs become unreadable instead of wrong; (d) measuring
  after render — Ink has no layout measurement before it paints, so the row budget would lag a frame.
- **Consequences**:
  - *Positive*: the frame is exactly as tall as the budget says, the scroll offset counts visible
    rows, and markdown styling survives a wrap (`test/tui/markdown.test.ts`,
    `test/tui/liveLayout.test.ts`).
  - *Negative*: a message line now costs an O(n) wrap per render of the card; the result is memoized on
    `(messages, card width)`, so a resize rewraps the whole transcript.

## ADR-62: A failed promotion is retried deterministically and repaired only on a conflict

- **Date**: 2026-10-31
- **Status**: Accepted
- **Context**: ADR-48 made a promotion failure recoverable — the branch survives, the primary tree is
  restored, and the outcome is recorded structurally — but the only exits were "return to Live mode"
  or "quit". The iteration's commits sat on a preserved branch with no command that could integrate
  them, so a user who had already cleared the colliding file had to reason about `git cherry-pick`
  themselves, and a genuine merge conflict ended the run. Meanwhile the engine already had a
  brain/hands split (`DIAGNOSE` read-only on the thinker, `APPLY_FIX` on the executor) and a
  deterministic `VERIFY` gate it could apply to the repaired tree.
- **Decision**:
  1. **Recovery is a sibling routine, not a phase.** `CycleEngine.retryPromotion()` and
     `repairPromotion()` reopen the preserved branch in the canonical worktree
     (`WorktreeManager.openSandboxFromBranch`) and never enter `STEP_BY_PHASE`, `MAIN_PHASES` or a
     profile; `REPAIR_PROMOTION` exists only as a `PhaseName` for reports/history.
  2. **The integration base is the merge base.** `attachSandbox` used the worktree's own HEAD as
     `baseCommit`, which is the branch tip: promoting an adopted sandbox computed an empty range and
     deleted the branch. Both adoption and recovery now derive the base from `integrationBase()`
     (merge base with the primary HEAD) or the persisted `state.iterationBaseCommit`.
  3. **`huginn promote --retry`** re-attempts the integration with no model turn: checkpoint, then the
     same `promoteSandbox` the iteration would have run. On success it indexes the symbols, records the
     iteration in Muninn, advances `currentIteration` and clears the resume cursor, so the next run
     continues after the recovered increment instead of replaying it.
  4. **`huginn promote --repair`** (and `[p]` in the live post-cycle prompt) is offered **only** for a
     `conflict`. It merges the primary HEAD into the preserved branch *without committing* inside the
     worktree, asks the thinker (read-only, `treeHash`-guarded) for a remediation plan, lets the
     executor resolve the conflicted files, commits the merge itself (refusing leftover conflict
     markers), runs the iteration's `Verification:` commands, and only then fast-forwards the primary
     branch. One attempt; any failure aborts the merge or resets the branch to the pre-merge tip and
     keeps the branch.
  5. **A `failed` promotion is never handed to a model.** It means huginn could not even attempt the
     integration — a partially staged file, a staged-new file, an unreadable branch, an unusable
     backup destination. Those are statements about the user's working tree, and a model editing
     around them could silently drop uncommitted work (ADR-48 §2). The answer is
     `commit`/`unstage`/`stash`, then the deterministic retry.
- **Alternatives rejected**: (a) skipping the promotion and advancing to the next iteration — it
  breaks the linear-commit invariant the receipt, `iterationBaseCommit` and the memory curation all
  assume, and would make iteration N+1 depend on an unmerged N; (b) repairing automatically as soon
  as a conflict is detected — it spends tokens without the user asking and mutates the primary tree on
  a guess; (c) letting the thinker edit — it breaks the brain/hands split (the architect is read-only
  by construction) and the `treeHash` guard would discard its own work; (d) rebasing the iteration
  commits — it rewrites the increment's history, which the receipt already pinned.
- **Consequences**:
  - *Positive*: a promotion failure has two real exits that keep the commits linear; the model is
    involved only where a model can help; `huginn promote` also removes the "unknown command falls
    into live mode" hazard, and both commands exit non-zero on failure.
  - *Negative*: one more engine entry point that has to keep the promotion bookkeeping in sync with
    `runIteration` (`settlePromotion` is the shared path), a live prompt whose options depend on what
    the record can actually offer (`DecisionRequest.choices`), and a recovery worktree that can be
    left behind by a crash (the next attempt fails closed and names it).


## ADR-63: The decision modal speaks the same single-width alphabet as the rest of the product

- **Date**: 2026-11-01
- **Status**: Accepted
- **Context**: ADR-51 moved the phase grid, the last-result pill and `PROGRESS.md` onto one
  single-width glyph table, but the one surface that demands the user's attention was left behind:
  `DecisionModal` composed its title from pictographs (`📋`, `❓`, a double-width warning sign) and the
  feedback voice still prefixed every failure with the same double-width warning sign. The result was
  a modal whose title measured two columns per mark in a frame laid out for one, and a conversation
  that spoke a different alphabet from the dashboard beside it. The gate/fidelity literals and the
  runtime's stream markers are contracts, not chrome, so they stay where they are.
- **Decision**:
  1. `src/tui/glyphs.ts` gains `DECISION_GLYPHS` — `approve` `+`, `question` `?`, `warn` `!`, `done`
     `*` — and `decisionGlyph(kind)` maps every `DecisionKind` onto it. The table lives next to
     `STATUS_GLYPHS` because both answer the same question: which single-column mark names this
     state? Every entry is ASCII as well as one column wide, because a non-ASCII single-width mark
     (`✓`, `·`, `–`) still mints a new code point for no gain, and the guardian test enforces both
     properties. The marks are non-letters on purpose: the modal's own hints use `[a]`/`[d]`, so an
     `A`/`D` title would read like another key to press.
  2. `DecisionModal` composes its title through the pure `decisionTitle(req)` in
     `src/tui/decision.ts`, so every title kind is testable without mounting Ink and can never
     drift back to an emoji. The formatter is an exhaustive `switch` with an `assertNever`
     fallback: a new `DecisionKind` fails to compile until it gets its own title, and `permission`
     and `spec-deviation` no longer borrow the gate wording.
  3. `feedback.ts` becomes `✓` / `!` / `…` (`FEEDBACK_OK` / `FEEDBACK_WARN` / `FEEDBACK_BUSY`). This
     is a TUI-only change: the feedback channel is the console's voice, not the engine's.
  4. A render test mounts the modal for every title kind and fails on any
     `\p{Extended_Pictographic}` code point or when `stringWidth(line) !== line.length`; the glyph
     guardian also asserts the decision table's entries are ASCII and one column wide.
  5. Out of scope, deliberately: `### Overall gate: 🟢/🟡/🔴`, `### Overall fidelity: …`, the
     producer markers (`⚡ ✓ ✗ 💭`) **and every engine/CLI warning output**. The gate's warning
     handoff line, `HANDOFF_LINE_RE`, `VALIDATE_STEP_HANDOFF`, the role texts, both verdict parsers
     and their fail-closed warning fallback stay exactly as they were:
     they are a three-way contract (instructions ↔ enforcement ↔ parsers), not display chrome, and
     rewriting them would silently change gate semantics.
- **Alternatives rejected**: (a) keeping the modal's pictographs and widening its frame — the grid
  breaks again at the first narrow terminal, and the reserved row budget cannot know a glyph's
  width; (b) drawing the title from the phase-kind table — a decision is not a phase, and borrowing
  a phase mark for a decision would overload one mark with two meanings; (c) changing only
  `FEEDBACK_WARN` and leaving the modal — that is the drift this record exists to close; (d)
  reusing `>` for "approve" or `✓` for "done" — both are already spoken for (`>` is `EXECUTE`’s
  phase mark, `✓` is the STATUS/feedback pass mark), so the decision table uses its own discrete
  non-letter marks instead.
- **Consequences**:
  - *Positive*: the modal, the conversation and the dashboard share one measured alphabet; every
    title kind is unit-testable; the warning feedback mark is the same `!` the status column already
    uses; the engine gate contract is provably untouched.
  - *Negative*: the decision alphabet spends `+`/`*` where a pictograph would be more
    self-explanatory, and a future decision kind must be added to both `decisionGlyph` and the
    exhaustive `decisionTitle` switch or it fails to compile/guard.


## ADR-64: The decision modal buys only the rows it can pay for

- **Date**: 2026-11-01
- **Status**: Accepted
- **Context**: Both dashboards reserved a constant for the decision modal (`DECISION_HEIGHT = 7` in
  the run dashboard, `6` in live) while the modal's body grew with the request: a question can carry
  several message lines, up to eight described options per item, follow-up questions and their
  options, plus the `+ N more question(s)` note. The constant was therefore either too large (wasting
  rows on a small prompt) or too small: on a 24-row terminal a tall question under-reserved the modal
  by eight rows, so the box painted over the frame and pushed the footer off-screen. The modal could
  not simply be left to Ink either — Ink lays out `Text`/`Box` subtrees whose emitted height the
  parent never learns, which is how the conversation card had already painted over its own border
  (ADR-61). A surface that asks for the user's attention must never be the reason the composer
  disappears.
- **Decision**:
  1. The modal's body and key footer are modelled as **one entry per terminal row**:
     `decisionBodyRows(req)` and `decisionKeyRows(req)` return `ReactNode[]`, so a newline is a row
     the budget knows about and a body can be sliced without fighting Yoga. The question's first
     item renders its own rows; the rest stay visible as muted rows plus the `+ N` note.
  2. One pure planner, `planDecisionModal(bodyCount, keyCount, maxRows, scroll)`, turns the counted
     rows into an exact layout: it pays the double border, the title and the key footer **before**
     any body row, buys the `… +N · ↑/↓` indicator only when it still leaves a body row, then
     windows the body. `decisionModalHeight(req?, maxRows?)` exposes the result; with no request it
     returns `DECISION_MIN_ROWS` (5), the floor both dashboards reserve. Below two rows the modal
     draws nothing rather than claim a framed box it cannot open.
  3. Each dashboard computes a `decisionMaxRows` budget from what its own fixed chrome leaves (header,
     composer/footer, log tail, open palette, card floor) and passes it in; no dashboard carries a
     height literal any more. `VIEWPORT_RESERVED_ROWS` uses the structural floor so the header never
     spends rows the modal would need.
  4. `↑`/`↓` scroll a windowed body (offset reset on `req.id`), and `LiveDashboard` consumes those
     keys before `resolveDecisionKey` so a scroll never resolves a decision or is echoed as "press a
     number". The first question remains answerable by digit while the body is scrolled.
- **Alternatives rejected**: (a) raising the constant to the tallest possible request — it still
  fails on an 18-row terminal, and a request is unbounded in follow-ups; (b) letting the modal clip
  its own body — clipped options become unanswerable; (c) letting Ink lay the body out and measuring
  the result — the emitted height is not available before the frame is painted, and a second layout
  pass would still be wrong on the first frame; (d) always opening a fullscreen modal — it hides the
  conversation the question is about and is a worse answer on a tall terminal.
- **Consequences**:
  - *Positive*: a decision can never push the composer or footer off-screen; the modal spends exactly
    the rows it paints (`test/tui/decisionModal.test.ts` compares the planner with Ink's frame); a
    tall request stays usable behind a scroll instead of losing options; both dashboards share one
    planner instead of two literals.
  - *Negative*: a windowed body hides rows until the user scrolls (mitigated by the `… +N` indicator
    and the preserved first-question key handling), and `decisionBodyRows`/`decisionKeyRows` must be
    revisited whenever the modal gains a new kind of row. `decisionKeyRows` falls back to the gate
    keys for an unknown kind (unlike the exhaustive `decisionTitle` switch), so a new `DecisionKind`
    compiles even if its body or footer rows were never counted — the guard test is what catches it.

## ADR-65: Cards declare a chrome hierarchy instead of repeating border arithmetic

- **Date**: 2026-11-01
- **Status**: Accepted
- **Context**: Every framed TUI surface used to repeat the same arithmetic in two places: the
  component drew a border and a title, and the dashboard that laid it out guessed the row and column
  cost ("two border rows, two padding columns", "the log card's three rows"). The copies drifted.
  The log tail was the clearest failure: `LogsCard` still drew a full box and its callers carried a
  literal row cost for it, so every entry spent two extra border rows while the conversation, the
  stream, the pipeline and the side panel all competed with the same outline. A budget one row short
  pushes the composer off the frame (ADR-64), so this is a layout-correctness problem, not only a
  visual one.
- **Decision**:
  1. `src/tui/Card.tsx` owns `CARD_CHROME` and the pure `cardChrome(tone)`: `primary` (`round`, two
     border rows, one title row, four columns), `secondary` (`single`, the same cost) and `tertiary`
     (no border, one title row, two columns for the `│ ` rule). `rows` folds in the title row; a
     titleless card reserves `borderRows` instead.
  2. `Card` draws only chrome — the declared border, one clipped title row and `overflow="hidden"`.
     It does not scroll, measure children or choose a height: the caller already computed the
     height and paid for the chrome through `cardChrome`.
  3. The hierarchy is applied as a promise: the conversation is `primary`, the stream, `InfoPanel`,
     `PipelineCard` and `StreamCard` are `secondary`, and the log tail is `tertiary`. An unfocused
     `primary` keeps its accent token, a focused card always uses `borderFocus`, an unfocused
     `secondary` steps back to the quiet border, and `tertiary` has no box.
  4. Both dashboards import the log tail's cost from the table, so `LogsCard` costs
     `visibleLogs.length + 1` instead of `+ 3`. The tail itself spends two fewer rows; existing
     five-row expectations intentionally become three.
- **Alternatives rejected**: (a) keep each component's constants and only align their values — the
  copies drift again on the next change, which is exactly how this happened; (b) use one border style
  everywhere — it removes the hierarchy the screen needs and still leaves the title/padding cost
  duplicated; (c) let `Card` own the height and scroll its children — it would fight Ink's layout and
  duplicate the row planners that already exist; (d) fold the decision modal, composer, palette and
  header into the same table now — the modal is a different weight (double border, windowed body)
  and needs an `alert`/`double` tone, so those surfaces keep their own labelled constants for this
  change.
- **Consequences**:
  - *Positive*: one table answers "what does this surface cost in rows and columns?"; the log tail
    spends two fewer rows and no longer pretends to be a box; the visual hierarchy is explicit
    (conversation → stream/panel → logs) and focus/colour follow it; the table, painted heights, log
    cost, surface mapping and emitted border colours are guarded by `test/tui/card.test.ts` and
    `test/tui/cardColors.test.ts`.
  - *Negative*: `rows` includes the title row, so a titleless `secondary` must use `borderRows` or it
    over-reserves one row; the decision modal, composer, palette and header still carry their own
    border constants; and not every scroll-budget adjustment has been migrated to the table — a few
    `- 3` literals remain, and they must be derived from `cardChrome` before the "one source" claim
    can be made for the whole TUI.

## ADR-66: The decision modal's policy is a pure module, its React surface a separate one

- **Date**: 2026-11-01
- **Status**: Accepted
- **Context**: ADR-64 gave the decision modal an exact row planner, and both grew up inside
  `src/tui/Dashboard.tsx`. That made the run-cycle page the owner of a policy the live console also
  needs: `LiveDashboard` imported `DecisionModal`, `decisionKeyRows` and `decisionModalHeight` from
  `./Dashboard`, so the whole run page and its engine graph came along for a title string and a row
  count, and a test that only wanted to measure heights had to mount a page to get them.
- **Decision**:
  1. `src/tui/decision.ts` owns the modal's policy and nothing React-specific: `decisionTitle(req)`,
     `decisionBodyRowSpecs(req)`/`decisionKeyRowSpecs(req)` (one plain entry per terminal row),
     `planDecisionModal(...)`, `decisionModalHeight(...)` and `DECISION_MIN_ROWS`.
  2. `src/tui/DecisionModal.tsx` owns the React surface: it maps those specs to Ink nodes
     (`decisionBodyRows`/`decisionKeyRows`) and owns the body scroll state and its reset on
     `req.id`. It imports no dashboard.
  3. Both dashboards import the modal from `./DecisionModal` and the planner from `./decision`, so no
     page module imports another page module for the modal.
- **Alternatives rejected**: (a) keep the modal in `Dashboard.tsx` and export it — that is the coupling
  this removes, and it keeps the run page's engine imports on the live page's load path; (b) move the
  planner into `DecisionModal.tsx` — a pure height test would then still have to import Ink and React;
  (c) extract one shared `modals.tsx` for every modal — the other modals share no policy, and a single
  barrel would re-couple what this split separates.
- **Consequences**:
  - *Positive*: the policy is importable and testable without mounting a page; the row specs are the
    single source both the renderer and the reservation count, so the two cannot drift; neither
    dashboard depends on the other's page module for the modal.
  - *Negative*: the modal now spans two files, so a new row kind must be added to the spec builder
    **and** the renderer — `test/tui/decisionModal.test.ts` compares the plan with the painted frame,
    which is what catches a renderer that forgot a spec.

## ADR-67: Layout keys belong to a focused card, and the idle log tail gives its rows back

- **Date**: 2026-11-01
- **Status**: Accepted
- **Context**: The live console kept a fixed conversation/stream split and always drew the log tail.
  On a 30-row terminal the tail and the stream took rows the conversation needed, and the only way to
  change the balance was to resize the terminal. Keyboard space was already contested: `↑`/`↓` mean
  "scroll the focused card" or "recall a submission", so any new layout key had to resolve by focus
  rather than by inspecting the draft (AC-34.3 is the bug that taught this).
- **Decision**:
  1. `z` maximizes the focused card — the pure `liveCardHeights` gives it every available row and the
     other card is not rendered — and `z` again restores the remembered split ratio.
     `Ctrl+↑`/`Ctrl+↓` move that ratio in `SPLIT_RATIO_STEP` (0.08) steps through the pure
     `adjustSplitRatio`/`clampSplitRatio`, clamped to `[SPLIT_RATIO_MIN 0.30, SPLIT_RATIO_MAX 0.80]`
     around `DEFAULT_SPLIT_RATIO` (0.58).
  2. All of them are card-only. From the composer, `z` and `L` are ordinary draft text and the chord
     never reaches the terminal; the guard is the focus state (`FocusTarget`), never the draft's
     emptiness. `nextFocus` walks only visible surfaces, so maximizing a card cannot leave focus on
     the card the layout hid.
  3. The log tail is ephemeral: `LOG_AUTO_COLLAPSE_MS` (60 s) without a new event collapses it, a new
     log reopens it, an `error` still present in the visible tail keeps it open (a stale error that
     has scrolled out does not), and `L` pins it, disabling the timer. Releasing the pin starts a
     fresh minute instead of collapsing the same instant. The collapsed tail is advertised in the
     footer as `[L] logs · N (card focus)`, where `N` counts every hidden entry.
- **Alternatives rejected**: (a) dedicated layout commands (`/layout`) — they cost a submission and
  cannot be repeated while reading; (b) layout keys that also work from the composer — `z` and `L`
  would stop being typeable letters; (c) a permanent split — it is exactly what starves the
  conversation on a short terminal; (d) collapsing the tail silently — a log that vanished without a
  count is indistinguishable from a log that never arrived.
- **Consequences**:
  - *Positive*: one terminal size now serves several reading modes without resizing; the conversation
    owns the rows back when nothing is being logged; a hidden tail announces itself; the layout maths
    stays pure and is asserted on 100×30 frames.
  - *Negative*: the maximized state is view-only and is released when the stream content disappears
    (so a card maximized for one phase cannot reappear maximized after the next turn starts), and the
    idle timer adds a `setTimeout` to the dashboard's render graph — its edges are pinned by
    `test/tui/liveLayout.test.ts`, including "an error that scrolled out does not disable the timer".

## ADR-68: Transcript navigation, search and copy are pure policy behind a focus-aware dispatcher

- **Date**: 2026-11-01
- **Status**: Accepted
- **Context**: The live conversation is a wrapped terminal transcript inside an alternate screen:
  the terminal's own scrollback and text selection are unavailable, a single message may paint
  dozens of rows, and the row offsets move whenever the card is resized. Reading back a long answer,
  finding where the agent said something, or copying its last message therefore had no keyboard
  path at all. The keys that would carry those actions are already contested — `↑`/`↓` scroll the
  focused card or recall the composer's history, `Tab` moves focus, `Esc` is the two-step abort, and
  `j`/`k` filter the command palette — so the new surfaces had to be resolved by focus the same way
  ADR-67 resolved the layout keys, and the search/copy policy had to be testable without mounting
  the dashboard.
- **Decision**:
  1. **`g`/`G` jump the focused transcript.** From the conversation or the stream, `g` scrolls to the
     first row and `G` to the last; from the composer they are ordinary letters. They are matched as
     bare input (`!key.ctrl && !key.meta`), so `Ctrl+G` remains a chord instead of a jump.
  2. **`Ctrl+F` opens search from any focus, including a busy turn.** The search branch sits before
     the command palette and every focus/editing branch, so a query can never be typed into the
     draft. The composer swaps its prompt for `find ❯ ` and paints its border with `THEME.warn`;
     the draft is saved in `draftBeforeSearch` and restored by `Esc` or `Ctrl+F`. Search consumes
     every key it sees and cancels an armed two-step `Esc`, so `Esc` → `Ctrl+F` → `Esc` → `Esc`
     warns again instead of aborting.
  3. **Matches are messages, not painted rows.** `src/tui/search.ts` owns the pure `findMatches`
     (case-insensitive, trims the query, an empty or whitespace-only query matches nothing) and
     `matchLabel` (`n/m`, clamped). The dashboard maps a match to its first painted row through
     `messageStartRow`, which is derived from the same wrapped rows the card renders, so a hit
     survives a resize. `↑`/`↓` wrap through the hits, Backspace rewinds the selection to the first
     hit, Enter jumps to the selected message and closes (no hits closes without moving), and the
     card title/footer print `match n/m` only when there are hits.
  4. **Copy is best-effort OSC 52 from the caller's stream.** `src/tui/clipboard.ts` sanitizes the
     payload through `sanitizeTerminalText`, rejects a raw payload above `CLIPBOARD_MAX_BYTES`
     (100 000 UTF-8 bytes) before spending work on it, re-checks the sanitized size, and returns the
     sequence to be written by `copyToTerminal(text, out)` — the caller passes Ink's stdout, never a
     global `process.stdout`. From the conversation, `y` copies the newest assistant message; the
     agent stream has nothing to copy, and the composer keeps `y` as draft text. The notice names
     OSC 52 and its terminal caveat, or says the payload was too large; it never claims the system
     clipboard changed.
  5. **One dispatcher, two guards.** The keys live in `LiveDashboard`'s single `useInput` handler,
     and the policy lives in the two pure modules; `test/tui/transcriptNavigation.test.ts` and
     `test/tui/transcriptSearchColors.test.ts` drive the real keys, and `src/tui/search.test.ts` +
     `src/tui/clipboard.test.ts` cover the helpers. `test/tui/helpModal.test.ts` keeps the `/help`
     cheat sheet and the README shortcut table naming the same keys and behaviour.
- **Alternatives rejected**: (a) search by wrapped row — the anchor moves on every resize and the
  same query would point at a different place; (b) store the query in the draft — then `Esc` could
  not restore the exact draft the user was writing; (c) open search in a modal — it would compete
  with the decision modal for the frame and hide the transcript it is meant to search; (d) bind the
  actions to `Ctrl+G`/`Ctrl+Y` only — neither is discoverable, and both collide with readline habits;
  (e) add a native clipboard dependency — a TUI cannot guarantee one, and OSC 52 is the channel every
  terminal already understands (or is free to ignore).
- **Consequences**:
  - *Positive*: the transcript is navigable, searchable and copyable entirely by keyboard; search
    anchors to messages rather than row arithmetic; the OSC 52 sequence is sanitized and bounded
    before it reaches the terminal; the policy is importable and tested without mounting a page; and
    the conflict with the two-step abort is handled explicitly rather than by luck.
  - *Negative*: the composer now has three modes (draft, palette, search) whose precedence must stay
    in the dispatcher's order — a new key handler added above the search branch could steal a query
    character; `y` is swallowed on the stream rather than advertised as a no-op; and OSC 52 support
    varies by terminal (tmux needs `set-clipboard on`), so the copy is honestly reported as
    best-effort instead of guaranteed.

## ADR-69: The raven carries the run's state, and the frame pays only for what is on screen

- **Date**: 2026-11-01
- **Status**: Accepted
- **Context**: The raven header was one fixed drawing. It identified the product but said nothing
  about the work, and on a short terminal it disappeared completely: `VIEWPORT_RESERVED_ROWS` charged
  the header for the tallest command palette *whether or not the palette was open*, so an 80×24 frame
  could not afford five rows of art and fell straight back to plain `HUGINN` text — the one terminal
  size where the brand is most useful paid the highest price. The remaining run state lived in prose:
  the conversation's accent border named the theme rather than the stage, and the run dashboard's
  `PIPELINE PHASES` card was a flat list with no "you are here" beyond the spinner and no indication
  of which increment was running. Any of these could be fixed by adding a row; the frame had no rows
  to add.
- **Decision**:
  1. **Mood is a beak glyph, not a second drawing.** `RAVEN_MOODS` and `ravenMark(mood)`
     (`src/brand.ts`) expose `idle` (`o`), `thinking` (`O`) and `sleeping` (`-`). Every variant is
     byte-for-byte the idle mark except that one cell, so the same three rows, the same leading
     spaces and the same width survive a mood change and no caller re-measures anything.
     `RavenHeader`/`buildRavenArtRows` and `LiveHero`/`heroPlan` take an optional `mood`; the live
     console draws `thinking` while a turn is in flight and `idle` otherwise. The one-row compact
     brand is fixed at the idle head, so a narrow frame cannot claim a mood it has no room to draw.
  2. **A fourth, one-row rung.** `COMPACT_BRAND` (`<(o  HUGINN`) and `COMPACT_BRAND_WIDTH` sit between
     the wordmark and the plain-text fallback in both `ravenHeaderPlan` and `heroPlan`. The five-row
     art still needs `reservedRows + border + art + context` rows; the compact rung needs only
     `border + 1 + context`, which is why an 80×24 frame keeps a bird instead of a word. The hero
     uses the same rung and, when the art would starve the guidance, steps down to it rather than to
     plain text: a first-run screen keeps both its brand and its advice.
  3. **Reserve only what is on screen.** `LiveDashboard` exports `VIEWPORT_RESERVED_ROWS_CLOSED`
     (card floors, composer, footer) and `VIEWPORT_RESERVED_ROWS_OPEN` (the closed figure plus
     `MAX_SUGGESTION_ROWS` and the palette's border), and adds
     `MODAL_COMPACT_RESERVE_ROWS = RAVEN_ART_ROWS - 1` while a full-screen modal (help, skills,
     model/MCP/agent/profile picker) is open. The header plan is re-derived from the active figure, so
     opening the palette may shrink the header and closing it gives the art back.
  4. **Colour names the work, not the theme.** While a turn is in flight the conversation card's
     `primary` accent is the active stage's token (`STAGE_LABEL`: `accent` refine, `warn` draft,
     `thinker` approve, `executor` execute) via `Card`'s `accentToken`; at idle it returns to
     `accent`. The stage label already exists, so this adds no vocabulary.
  5. **The pipeline is a rail that names the increment.** `PipelineCard` prints `iter n/m` in its
     title row through `Card`'s `titleRight` and hangs every phase off one connector: `├─` for each
     node, `└─` for the last, and `   └─` for a `FIX_*` round beneath the phase it repairs. The status
     glyph stays before the connector, so the current node keeps its spinner and a finished one keeps
     its verdict mark. The connector is drawn inside the row the phase already occupied, so the card's
     height is unchanged and the increment never costs a body row.
- **Alternatives rejected**: (a) animate the raven across frames — that needs rows and columns to
  change, which is exactly the budget this change is trying to recover, and a timer in the header's
  render graph; a mood is one cell and no new layout; (b) ship each mood as an independent art
  constant — three drawings drift, one grid does not; (c) keep reserving the palette permanently so
  the header never moves — that is the defect: the header paid eight rows for a surface nobody had
  opened; (d) drop the art below a threshold instead of adding a rung — the smaller the terminal, the
  more the identity is worth, and one row is affordable almost everywhere; (e) print the increment as
  an extra body row or a progress bar in the pipeline body — the title row is already paid for and
  the body is the scarce surface; (f) mint stage-specific colour tokens — the profile's existing
  tokens already name refine/draft/approve/execute.
- **Consequences**:
  - *Positive*: an 80×24 live console now draws the full mark (13 reserved + 2 border + 5 art +
    2 context = 22 of 24 rows) with the palette closed, drops to plain text only while the palette is
    open at that height, and reaches the compact row at 28 rows; the header returns to its full plan
    the moment the palette closes. The conversation's loudest chrome now says which stage is running,
    and the pipeline says which increment it belongs to without spending a row. Moods, the compact
    rung and the reservation split are all pure and guarded by `src/brand.test.ts`,
    `test/tui/ravenHeader.test.ts`, `test/tui/glyphs.test.ts`, `test/tui/liveLayout.test.ts`,
    `test/tui/liveStageAccent.test.ts` and `test/tui/dashboard.test.ts`.
  - *Negative*: the header's height now changes while the user types `/` (the plan is re-derived when
    the palette opens or closes), so a caller that cached the header plan must read it from the hook
    rather than snapshot it; the compact brand cannot express a mood, so the raven is idle-looking
    whenever only one row fits; `MODAL_COMPACT_RESERVE_ROWS` is an `RAVEN_ART_ROWS - 1` offset and must
    be revisited if the art ever grows a row; and the run page now passes
    `iteration`/`totalIterations` into `PipelineCard`, so its state must keep those two fields current
    (they already do for the progress bar).

## ADR-70: Markdown is rendered as a block, at the width of the card that draws it

- **Date**: 2026-11-01
- **Status**: Accepted
- **Context**: The markdown renderer was line-shaped: `markdownSegments` parsed one line at a time,
  `MarkdownLine` asked Ink to wrap it, and every rule-like line drew a **fixed literal** (40 columns
  for `---`, 39 for a code-fence header with a short language tag and 47 with a long one). A table
  could not be aligned at all — each row reached the card as raw `| … |` pipes, because column widths
  need the whole contiguous block and the renderer only ever saw one line. Links kept their markdown
  (`[label](url)`). The two literals also
  violated the card's own contract: a rule narrower than the body floated short of the border, and a
  rule wider than the body was handed to Ink, which paints the extra columns as a second row inside a
  fixed-height card (the class of defect ADR-61 rules out). `StreamCard`'s report path made the table
  problem worse by slicing the raw buffer (`reportLines.slice(-bodyBudget)`) before any formatting,
  so a clipped report could start in the middle of a table.
- **Decision**:
  1. **Width is a parameter, not a constant.** `markdownSegments(text, color, width)` draws the
     horizontal rule and the code-fence header at exactly that width; an undefined/non-finite width
     falls back to `DEFAULT_MARKDOWN_WIDTH` (80) and every width is clamped to at least one column, so
     the function can neither emit `repeat(0)` nor throw. `MarkdownLine` gains a `width` prop and
     `MarkdownBlock` passes it down, while both dashboards supply that width from the frame they
     already laid out (`Dashboard`'s stream column, `cardChrome(...).columns`).
  2. **Links name their target.** `inlineSegments` matches `[label](url)` before the emphasis tokens
     and emits the label underlined plus a dim ` ‹url›`. A malformed link stays literal text, the
     underline travels as a segment flag (so `wrapSegments` preserves it), and a heading's bold maps
     over it rather than dropping it.
  3. **Tables are one pure block function.** Because column widths depend on every row, `tableBlock`
     takes the whole contiguous block (raw strings or pre-split cells) and returns one styled row per
     input row: natural widths per column, dim `" │ "` separators, a bold header, the separator line
     drawn as `─`, `…` truncation inside a cell, and a final clip to the width. `isTableHeader`
     requires the following `|---|` row, and `tableBlockEnd` stops at the first blank/non-pipe line,
     so prose that merely contains a pipe is not mistaken for a table. Truncation is deliberate: a
     wrapped row would spend two terminal rows and break the one-row-per-line budget.
  4. **A block renderer is the only caller that can align.** `MarkdownBlock` walks a report or stream
     buffer, formats each contiguous table block whole, hands every other line to `MarkdownLine`, and
     clips by **rendered rows** (`maxRows` keeps the last N), which is what lets `StreamCard` show the
     tail of a report without cutting a table header off first. The live conversation formats its
     tables while building `ChatRow[]`, where the contiguous rows are still in hand.
- **Alternatives rejected**: (a) let `wrapSegments` wrap table rows — the separators would no longer
  line up and every table row could cost two rows; (b) pad every column to a fixed width — the table
  would overflow a narrow card or waste half a wide one; (c) build the table in Ink components and
  measure after layout — Ink has no pre-paint measurement, and the row budget must be known before the
  frame is composed (ADR-61's constraint); (d) render only the header row in the "table" style — the
  table would still reach the user as raw pipes; (e) style inline markup inside table cells by
  naively truncating the rendered string — truncation would cut ANSI/segment boundaries, so the
  limitation is recorded as a todo instead of half-implemented.
- **Consequences**:
  - *Positive*: a markdown table in a phase report or a chat message renders as aligned, dim-separated
    rows with a bold header; a `---` is one row of the card's exact body width at any terminal size;
    a link shows its label and its URL instead of its source. The width contract is testable at the
    pure level (`markdownSegments`, `tableBlock`) and at the frame level (the dashboard and live chat
    tests render the real components and assert the painted rows stay inside the card).
  - *Negative*: `tableBlock` is O(rows × columns) per render of a table (acceptable: reports are
    bounded, and the live chat memoizes its wrapped rows on the message list and the card width), and
    cells are plain text — a bold or linked value inside a table cell still shows its markup until
    width-aware truncation across styled runs is designed (`test/tui/markdownTable.test.ts` keeps
    that as a `todo`). Widening a table therefore truncates rather than reflows, and a caller that
    forgets to pass `width` gets the documented 80-column fallback, which is exactly the old defect at
    a different number.

## ADR-71: The six console modals share one presentational frame, and the footer names the focused surface

- **Date**: 2026-11-01
- **Status**: Accepted
- **Context**: Each of the six console modals (`HelpModal`, `SkillsModal`, `AgentPickerModal`,
  `ProfilePickerModal`, `ModelPickerModal`, `McpInspectorModal`) repeated its own `borderStyle`,
  padding and footer arithmetic, and each implemented its own key grammar. The copies had already
  diverged: the MCP inspector moved panes on both `Tab` and `Enter`, while the selectors used
  `Enter` to confirm and the browsers used it for their own action; `q` closed some modals and did
  nothing in others. The decision surface also owned a private double border just outside the new
  `CARD_CHROME` hierarchy. The live console's footer was a single fixed sentence: while a card owned
  the keyboard it still advertised History and Send, and the surface-specific keys were truncated
  first. The run dashboard had its own copy of the same chain. Two frames and two footers guarantee
  drift, and a row a modal or footer spends without being paid for is a row the fixed-height Ink
  frame never gets back.
- **Decision**:
  1. **One presentational frame.** `src/tui/Modal.tsx` is the only console modal frame. `tone="alert"`
     draws a `double` border with `THEME.warn`; every other tone is a `round` box with
     `THEME.accent`, overridable through `borderColor`. The frame owns one clipped bold title row, an
     optional muted subtitle row and the `hint` key footer (one muted clipped row for the console
     modals, a `ReactNode` for the decision surface's own row specs), fixes `paddingX={1}`,
     `flexShrink={0}` and `overflow="hidden"`, and leaves `height`, `width`, `minHeight`, `paddingY`
     and the children to the caller. It never calls `useInput`: input belongs to the surface that
     knows what a key means.
  2. **One key grammar, exported as a literal.** `MODAL_KEY_CONTRACT`
     (`close: "Esc"`, `quickClose: ["HelpModal", "SkillsModal"]`,
     `confirm: ["AgentPickerModal", "ProfilePickerModal", "ModelPickerModal"]`, `move: "↑/↓"`,
     `vimMove: "k/j"`) is the single statement of the grammar. `Esc` closes every console modal;
     `q` closes only the two read-only browsers; `Enter` confirms only in the three selectors and
     never closes a modal (`SkillsModal` keeps `Enter` for its own execute action, which is not a
     generic confirm); `Tab` switches panes only in `SkillsModal`/`McpInspectorModal`; `p`/`g`
     persist only in `ProfilePickerModal`; `k`/`j` move only where they already did. The decision
     surface shares the frame and its `alert` tone but keeps its own answer keys and windowing.
  3. **The footer is pure policy.** `footerHints(input)` in `src/tui/footer.ts` returns
     `{ left, right }`: the left cell carries the keys of the **focused** surface (`composer`,
     `chat`, `stream` or the run dashboard), the right cell keeps token usage and the stage badge,
     and the palette/search/busy/maximized/hidden-log states replace the left cell where they own
     the keyboard. It is pure (no React, no Ink), so both dashboards and the tests call the same
     policy; `src/tui/footerHints.ts` is a compatibility re-export, not a second implementation.
  4. **The width is the terminal's.** With `columns`, the right cell is clamped first through
     `headerValue` (the stage badge must survive), one separator column is spent only when the right
     cell is non-empty, and the left cell receives the remainder. A negative or fractional hit count
     and a fractional width are floored rather than sliced.
- **Alternatives rejected**: (a) keep each modal's frame and only align the footers — the border,
  padding and title-row arithmetic is exactly what drifted; (b) put `useInput` inside `Modal` — the
  frame would have to know every modal's key semantics and the decision surface's answer keys would
  leak into the selectors; (c) leave the decision surface on its private double border — it would be
  a second border implementation the chrome hierarchy cannot account for; (d) keep the live footer's
  fixed sentence and simply abbreviate it — a footer that advertises keys the focused surface does
  not accept is worse than a shorter list, and the run dashboard's copy would still drift; (e) make
  `footerHints` read React state — that would make it untestable without Ink and couple the footer to
  both pages.
- **Consequences**:
  - *Positive*: six modals plus the decision surface now spend the same frame and the same row
    contract; the keyboard grammar is one exported literal and one guard test instead of six
    independent `if` chains; the footer shows what the focused surface actually accepts, cannot
    exceed the terminal width, and keeps the stage badge even when the card keys are clipped. The
    shared frame also removes the last private double-border implementation, so `CARD_CHROME` stays
    the only card-cost table while the `alert` tone owns the one alarm surface.
  - *Negative*: `Modal` fixes horizontal chrome, so a future modal that needs different padding or a
    second footer row must extend the frame rather than reach for `Box`; the footer's strings live
    in a pure module and must be changed there (both dashboards and the tests read the same source);
    and `SkillsModal`'s `Enter` is an intentional exception to the selectors' confirm rule, so the
    grammar is uniform by surface role, not by key alone. `test/tui/modalContract.test.ts` and
    `src/tui/footer.test.ts` are what keep the literals, the README/DESIGN paragraphs and the
    handlers from drifting apart.


## ADR-72: Console chrome paints one measured alphabet, and a clamped value announces its cut

- **Date**: 2026-11-01
- **Status**: Accepted
- **Context**: The console still painted two kinds of text it had not measured. The MCP badge
  reached both headers and the side panel exactly as `formatMcpBadge` produced it, complete with
  `🟢`/`🟡`/`⚪`; those pictographs are double-width, so the row the layout reserved for one column
  was painted as two and shifted every following cell. Separately, `headerValue` clamped a dynamic
  header value with `String.slice` — a **code-unit** cut that could split a surrogate pair or slice
  a double-width glyph in half, and that gave no cue at all that the text continued. The side panel
  made both problems visible: at its 34-column width (`SIDE_PANEL_WIDTH`) the value column was 21
  columns, narrower than real values such as `⎇ upgrade/ui-ux · dirty` and large Muninn counts,
  so the panel cropped exactly the facts it was built to report. The engine's badge contract is not
  free to change: its pictographs are asserted by `test/engine/agent/mcpStatus.test.ts`, and the gate
  markers are a three-way contract with huginn's parsers.
- **Decision**:
  1. **Map at the TUI boundary.** `mcpBadgeText(badge)` (`src/tui/sessionContext.ts`) strips every
     `\p{Extended_Pictographic}` and variation selector, collapses the whitespace that leaves,
     re-inserts the `MCP: ` label with one mark from `MCP_STATUS_GLYPHS` (`healthy` →
     `STATUS_GLYPHS.pass` `✓`, `degraded` → `STATUS_GLYPHS.warning` `!`, `unknown` →
     `STATUS_GLYPHS.pending` `·`) and keeps the engine's wording after it. `formatMcpBadge` still
     produces the pictographed report for the engine and its own tests; only the TUI maps it. A
     badge that carried only a mark still names itself, and a badge sent without the label is
     repaired rather than dropped.
  2. **Clamp in display columns and say so.** `headerValue(value, maxWidth)` measures with
     `stringWidth`, returns a fitting value intact, and otherwise keeps the head and spends the
     last column on `TRUNCATION_ELLIPSIS` (`…`). A value that must be cut in one column is the mark
     alone; a zero, negative, sub-one fractional or `NaN` budget is `""`; `Infinity` keeps the value
     whole. A double-width glyph is never split, so the result can never paint wider than its budget.
     The footer inherits the same contract, so both of its cells announce a cut.
  3. **Pay for the values.** `SIDE_PANEL_WIDTH` grows from 34 to 36 columns, giving a 23-column
     value column (`36 − 4 chrome − 9 label`), and `memoryStat` formats both Muninn counters through
     the existing `formatCount` (`840`, `1.4k`, `12k`) instead of printing raw integers. The width
     is paid from the same 100-column threshold that already reserved a 44-column conversation, so
     nothing is starved: `36 + 1 gap + 44 = 81 ≤ 100 − 2` inset.
- **Alternatives rejected**: (a) change `formatMcpBadge` to emit ASCII — its pictographs are the
  engine contract the CLI and its tests read, and changing them would move a presentation decision
  into the engine; (b) use a three-column `...` mark — it costs two extra columns in every clamped
  header and footer cell for no extra meaning; (c) keep the silent crop — a reader cannot tell a
  complete value from a truncated one, which is the bug; (d) map the badge only in the headers and
  leave the panel — the panel would keep the grid break and the divergence; (e) widen the panel
  without checking the conversation floor — a 36-column panel beside a sliver is worse than no
  panel; (f) shrink the 9-column label column — labels would no longer line up and value starts
  would wander between rows.
- **Consequences**:
  - *Positive*: every console surface now paints a single-column, measured alphabet, so the
    monospace grid holds and the frame's column arithmetic is true again; a truncated value is
    visibly truncated, and the MCP badge reads the same (`MCP: ✓ …`) in the run header, the live
    header and the side panel.
  - *Negative*: the TUI carries a second presentation of the badge that must track the engine's
    three statuses (guarded by `test/tui/sessionContext.test.ts` and the frame-wide scans in
    `test/tui/ravenHeader.test.ts`); a clamped value loses one of its columns to `…`; the panel now
    claims two more columns whenever it is visible, so a future narrower threshold must re-check
    the three-way width sum; and `headerValue`'s degenerate branches (NaN, `Infinity`, one column)
    are behaviour that must stay covered, because callers depend on them rather than on a throw.

## ADR-73: One home per fact — header identity, panel environment, footer keys

- **Date**: 2026-11-01
- **Status**: Accepted
- **Supersedes (in part)**: ADR-47 (the panel's `stage` row and the header's status summaries),
  ADR-71 (the footer's stage badge) and ADR-72 (the MCP badge's home in the live header). Those
  records stay as written; this one moves the facts they placed.
- **Context**: The live console painted the same facts on three surfaces. The header's row 1 carried
  the MCP badge (up to 40 columns) and the runtime name before it laid out the project path, so the
  path was the first value clamped; its row 2 repeated the git branch and its dirtiness, the
  worktree sandbox and the conversation counter that the side panel already reported. The panel in
  turn repeated the live stage, which the header badge also named, and the footer appended
  `stage: <LABEL>` to the usage figure — a fourth copy of the same state. On a 100-column frame this
  was not only redundant: the duplication spent the columns the project path needed, and the tests
  asserted the duplication ("the branch … in the header too", "counts the conversation in the header
  and the panel", `stage: REFINE` in the footer), so the console could not lose it by accident but
  also could not get better.
- **Decision**:
  1. **The header is identity and ephemeral state.** Row 1 is `[<spinner> <STAGE>]` plus the project
     path; row 2 is the two active models and nothing else. MCP, the runtime name, git, the sandbox
     and the context counter leave the header. `LIVE_HEADER_CONTEXT_ROWS` stays `2`, so the header's
     height (and therefore `VIEWPORT_RESERVED_ROWS_CLOSED`/`_OPEN`, the card heights and the decision
     modal's budget) does not move; the row-1 path simply inherits the columns the badge and the
     runtime used to claim.
  2. **The panel is the environment.** Its `stage` row is gone, together with the `PanelData` fields
     that only it consumed (`stageLabel`, `stageToken`, `busy`, `spinner`). It keeps `agent`, the
     attributed MCP badge, `git`, `sandbox`, `muninn`, `ctx` and the bottom-anchored `TIP`.
     `gitStat(git, maxWidth?)` now pays for the `clean`/`dirty` suffix first and clamps only the
     branch, because the panel is the one home of that state: a long branch is `…`-marked, the state
     always survives. Without `maxWidth` the historic `GIT_BRANCH_COLUMNS` cap is unchanged.
  3. **The footer is the keys.** `FooterHintInput` loses `stage`; the right cell carries `usage`
     (the run dashboard still adds its decision notice there) and the left cell carries the focused
     surface's keys. `sessionStat` — the header-only join of git, sandbox and context — had no other
     caller and is deleted with its test rather than left as dead code.
  4. **The tests state the new rule.** The two `test/tui/liveLayout.test.ts` assertions that fixed
     the old duplication are rewritten, not deleted or relaxed: one asserts a single `⎇` occurrence
     in the panel and none on the header's models row; the other asserts the conversation counter
     appears exactly once, in the panel. The footer assertions in the TUI suites assert the header's
     `[<spinner> <STAGE>]` badge and the absence of `stage:`. A 100×30 regression test mounts a long
     project path and checks it is painted whole, which the old badge/runtime layout could not do.
- **Alternatives rejected**: (a) keep the duplication and only widen the path — the goal is one home
  per fact, and two sources of the same state can disagree; (b) keep the MCP badge and runtime in the
  header for convenience — that is exactly what spends the path's columns; (c) shorten the panel's
  9-column label column so a longer branch fits — labels would stop lining up and value starts would
  wander; (d) widen the panel to fit an arbitrary branch — it is already sized for the longest real
  value (`⎇ upgrade/ui-ux · dirty`, 23 columns) and widening steals conversation columns for
  edge-case names, while reserving the state costs none; (e) keep `sessionStat` "for later" — dead
  code and a second implementation of wording the panel owns; (f) leave `git` in the header as a
  shortcut — it recreates the two-home problem this ADR removes.
- **Consequences**:
  - *Positive*: every fact has one home, so the surfaces cannot drift; row 1's project path gains
    the badge/runtime columns (verified at 100×30); the header's height and every layout constant
    derived from it stay put; the footer no longer truncates keys to pay for a badge that is not
    needed there; the working-tree state survives a long branch name.
  - *Negative*: the header alone no longer answers "which runtime/MCP?" — on a terminal too narrow
    for the panel (below `SIDE_PANEL_MIN_COLUMNS`) that environment detail is only in `/status`; the
    panel's `git` row now yields branch columns to its state suffix; and the removed `PanelData`
    fields are a breaking change for any embedder constructing the panel directly (in-repo callers
    and tests were updated in the same commit).


## ADR-74: The output panel wraps once, then scrolls by terminal rows

- **Date**: 2026-11-02
- **Status**: Accepted
- **Context**: The run dashboard's output panel handed each source line to Ink with
  `wrap="truncate"` and derived its scroll offset from `streamLines.length`, so a long report line
  was cut with `…` and the hidden part could not be reached by any key. The live stream had the same
  mismatch in a quieter form: its card wrapped lines, but its scroll count still used the unwrapped
  buffer. Two surfaces, two row models, one bug.
- **Decision**:
  1. `markdownBlockRows(lines, width, colorFor?)` is the pure formatter for a whole block and returns
     one `MdSegment[]` per terminal row. Contiguous tables are expanded through `tableBlock` (column
     widths need the whole block); every other line is `wrapSegments(markdownSegments(line, color,
     width), width)`, so a styled span is never cut mid-markup. `MarkdownBlock` is reimplemented on
     top of it and has no wrapping path of its own.
  2. Both dashboards `useMemo` those rows on the text and the body width only — never per spinner
     frame — and derive `maxScroll` from `rows.length - visibleRows`. They slice rows, not source
     lines, so the scroll indicator and the frame agree with what is painted.
  3. The stream buffer keeps the newest `MAX_STREAM_ROWS` (2 000) formatted rows; the cap is applied
     before `maxScroll`, so the end of a runaway phase is reachable and the scroll range never claims
     rows the buffer no longer holds.
  4. In the run dashboard `z` is a view toggle that hides `PIPELINE` and gives the output panel the
     full content width; a second press restores the split. `y` copies the original markdown (the
     report or the stream buffer, never the wrapped rows) through `copyToTerminal`, exactly one
     OSC 52 sequence per press.
- **Alternatives rejected**: (a) keep truncation and raise the line width — the text is still lost at
  any finite width; (b) let Ink wrap and count source lines — that is the original bug, and a text
  node claiming one row while painting several corrupts the card; (c) wrap inside `StreamCard` per
  frame — a 60 KB report would be reformatted on every tick; (d) give the run dashboard a separate
  scrolling implementation — the live and run panels would drift again; (e) copy the wrapped rows —
  the clipboard would receive layout artefacts instead of the report.
- **Consequences**:
  - *Positive*: a long report is readable end to end, the scroll indicator is honest on both
    surfaces, and `z`/`y` make the run panel usable without leaving the dashboard.
  - *Negative*: the scroll offset is measured in painted rows, so a terminal resize can change the
    row count under a saved offset (the clamp keeps the view in range); the 2 000-row cap drops the
    oldest rows of an exceptionally long stream; and every new output surface must use
    `markdownBlockRows` rather than introducing another wrapper.
## ADR-75: The sandbox is declared, not implied — and a write outside it is reported, not prevented

- **Date**: 2026-11-07
- **Status**: Accepted
- **Context**: `--sandbox` has always meant "this iteration's edits land in a worktree that gets
  integrated only when its gates pass". It was read — by the docs, and by the executor — as filesystem
  containment. It is not: every driver runs with the user's own file access, so a phase that runs the
  project's own installer can rewrite configuration anywhere. One run of this repository did exactly
  that, moving four agent configs under `$HOME` from `huginn mcp run` to `muninn mcp run`, and left no
  trace: with an in-process runtime there is no command log, and `.harness/` recorded nothing.
- **Decision**:
  1. **Declare the limit on the port.** `RuntimeCapabilities.filesystemIsolation` is `none`,
     `worktree` or `home-read-only`; every driver declares `worktree`, which is the true value. It is
     printed by `huginn runtime list` unconditionally, including when it is unflattering, and a
     sandboxed run warns once at start naming the runtime and the value. No surface may describe the
     sandbox as containment.
  2. **Watch the boundary instead of enforcing it.** `src/engine/homeGuard.ts` stamps the user-scoped
     MCP configuration of every provisioning target plus the portable configs and
     `~/.huginn/config.json` before the first phase, and diffs them in the `finally` of every phase, so
     an aborted or thrown phase is checked too. Each appeared/rewritten/deleted path is reported with
     the phase and the size transition, kept in `state.worldChanges`, and rendered by `PROGRESS.md`
     under *Writes outside the project*.
  3. **Advisory, never blocking.** The check never throws, never delays a phase and never fails a run.
     A stat failure is a warning. An admonition that halts a run is worse than the write it reports.
  4. **Project-scoped configs are excluded.** `.mcp.json`, `.cursor/mcp.json` and friends are supposed
     to change during a run and already appear in the iteration's own diff; warning about them would
     train the user to ignore the warning that matters.
- **Alternatives rejected**:
  - *Redirect `HOME` to a temporary directory per phase.* Breaks authentication: `pi` runs in-process
    and reads its credentials from `~/.pi`, and every CLI agent does the equivalent.
  - *`systemd-run -p ProtectHome=read-only -p ReadWritePaths=<worktree>`.* The right eventual answer
    for subprocess runtimes, and deliberately out of scope here: it can break caches and token refresh,
    it cannot cover an in-process agent at all, and it must be verified against real runs rather than
    unit tests. The capability value `home-read-only` exists so this can be adopted per driver without
    changing the contract.
  - *Fail the run when a watched path changes.* Makes a legitimate `setup` run impossible and turns a
    tripwire into a blocker.
- **Consequences**: "sandboxed" now has a precise, printed meaning; a run that touches the machine is
  visible afterwards in `PROGRESS.md` instead of only in a scrollback nobody kept; and the gap between
  the claim and the mechanism is documented where both the user and the next developer read it. The
  cost is one stat per watched path per phase, and a warning that will fire on any agent-config change
  a run legitimately causes — which is the point.

## ADR-76: Sandbox links are plumbing, and a poisoned branch is scrubbed deterministically

- **Date**: 2026-11-16
- **Status**: Accepted
- **Context**: `linkSharedDeps` symlinks `node_modules`, `.env`, `.pi` and `.agents` from the
  primary project into the iteration worktree — `.pi`/`.agents` because the in-process `pi` driver
  loads its project-scoped MCP servers and skills from them, and because a worktree created from
  `HEAD` does not carry untracked files. `commitAllPending` ran `git add -A`, so those links
  entered the increment's commit. In a real run `.pi -> <project>/.pi` was committed, and the next
  promotion aborted with *"updating the following directories would lose untracked files in them:
  .pi"*: git cannot create a file where the user's untracked `.pi/` directory sits. Neither
  recovery path could help. `[t]` retry re-runs the same deterministic integration, and `[p]`
  repair is built for a *content* conflict — the merge of an already-ancestor `HEAD` is a no-op, so
  the thinker had nothing to diagnose and the executor nothing to resolve. The increment stayed on a
  preserved branch, and the aborting checkout had already cost the user's `.pi/mcp.json`.
- **Decision**:
  1. **Never stage an injected link.** `commitAllPending` excludes the *untracked* injected links
     from its index update and reports `pending: false` when they were the only dirty entries;
     `pendingChanges` hides the same rows, so `COMMIT_ALL`, the pre-promotion checkpoint and the
     deterministic commit message agree that plumbing is not work. A path the project **tracks** is
     never excluded, whatever it is named — git can only answer "is this tracked?" per path, so the
     exclusion list is computed per repository, not from a static name list.
  2. **Park the whole directory on a file-vs-directory collision.** `untrackedCollisions` compared
     exact paths and missed a branch that turns an untracked directory into a file (or the reverse).
     It now matches on path prefixes, keeps only the top-most path, and `parkEntry` renames a
     directory into `.huginn/promotion-backup/<stamp>/` so every entry, mode and mtime survives;
     `restoreEntry` renames it back when the integration still conflicts. A directory that holds
     tracked files is refused instead of moved.
  3. **Scrub, deterministically, on recovery.** `scrubSandboxArtifacts` drops a link an older huginn
     already committed, archives it under `.huginn/promotion-backup/scrub-*`, commits only those
     paths (never the iteration's staged work), and reports the change as a `warn` log row and in
     `PromoteResult.scrubbed`. It runs when a preserved branch is reopened and at the top of
     `promoteSandbox`, so `huginn promote --retry` — not only the thinker+executor repair — can
     finish an iteration the previous version stranded. A path the primary `HEAD` tracks is never
     scrubbed.
- **Alternatives rejected**: (a) add `.pi` to each project's `.gitignore` — the link is created by
  huginn, so the fix belongs to huginn, and a project-specific ignore cannot cover `node_modules` or
  a future link; (b) teach `[p]` repair to resolve workspace collisions — it would spend thinker and
  executor turns on something a `git rm` decides, and it still cannot help the deterministic retry;
  (c) refuse to create a sandbox when a link's name is already untracked — that would disable the
  documented behaviour for every project that configures MCP, which is most of them; (d) rewrite the
  branch with `filter-branch` — a history rewrite for a path that is not source, when a single
  scrub commit states exactly what happened.
- **Consequences**:
  - *Positive*: an iteration's diff contains only the iteration's work; a promotion can no longer
    destroy an untracked directory; and a stranded increment is recoverable with no model turn.
  - *Negative*: a project that already *tracks* `.pi`/`.agents` keeps working only because the
    exclusion is untracked-only — that asymmetry must be preserved by any future change here — and the
    scrub adds one `chore(iter-N): drop sandbox artifacts` commit to a branch, which shows up in
    `git log` of a promoted iteration (by design: it is a real change).

## ADR-77: huginn owns the agent loop behind the RuntimePort, and the six hosted agents become guests

- **Date**: 2026-12-06
- **Status**: Accepted
- **Context**: `RuntimePort` (ADR-21) made huginn agent-agnostic, and the price of that
  abstraction is now visible in `RUNTIMES.md`. Six drivers, ~7,600 lines and ~6,500 lines of
  tests exist to translate six dialects of "what can I promise": `codex` has no abort, no
  streaming, no approvals and no catalog; `pi` exposes no permission API at all; `qwen`, `kimi`
  and `claude` are verified by contract, not against a provider; `opencode` is the only complete
  one and its v2 migration is still in progress. Every capability a driver cannot honour is
  either `false` on the port or fails closed, which is honest and useless in equal measure.
  Three things huginn can never do while the loop belongs to somebody else, and each is a
  documented gap rather than an oversight:
  1. **Containment.** ADR-75 states it plainly: `--sandbox` points the agent at a worktree, and
     "a write outside it is reported, not prevented" — with an in-process runtime there is not
     even a command log. `homeGuard` exists to report what it cannot stop.
  2. **Context.** Muninn is the context engine (ADR-58), but it reaches an agent as an MCP server
     that every provisioning target must be configured for, and a subprocess runtime gives huginn
     no client at all. Whether memory is consulted is the agent's decision.
  3. **Evidence.** The receipt can say which phases ran and which commits exist. It cannot say
     which files were read, which commands were executed, or which of the agent's attempts was
     refused, because nobody inside the loop was keeping that list.
- **Decision**: implement a **native runtime** (`RuntimeId: "native"`, `src/engine/agent/drivers/
  native.ts`) that owns the loop in process on `@strands-agents/sdk` 1.28.0, and register it on
  the *same* `RuntimePort` the guest drivers implement. The pipeline is untouched: ADR-1's
  `STEP_BY_PHASE`, ADR-3's fail-closed gates and ADR-59's deterministic `VERIFY`/`COMMIT_ALL`
  remain the only thing that decides whether an iteration passes. What changes is who executes a
  phase's instruction:
  1. **The policy is a gate, not an advisory.** `src/engine/policy.ts` decides every tool call
     before it runs: paths must resolve inside the workspace (lexically *and* through
     `realpathSync`, so a planted symlink is refused), a read-only phase refuses the write tools
     outright, and a command denylist refuses privilege escalation, recursive deletes outside the
     workspace, downloaded scripts piped into a shell, `git push`, the git commands that discard
     the iteration's work, and `chmod 777`. A write to `.git/hooks/`, `.git/config`, `.harness/` or
     `.huginn/state.json` is refused too: a hook is content the next `git` command executes, and the
     state file is what the engine reads back to decide a resume is safe. `.huginn/policy.json` can add rules and a per-phase
     call budget; a malformed file makes the runtime refuse to start rather than run with fewer
     rules than the user wrote.
  2. **The tool set is huginn's, and it is small.** `read_file`, `write_file`, `edit_file`,
     `list_dir`, `search_files`, `run_command`. `run_command` reuses the bounded, hardened runner
     `verify.ts` already uses (64 KiB capture, process-group kill on timeout, signal-vs-exit
     distinction), so a crash is never mistaken for a failing test. Every call — allowed, failed
     or denied — lands in a ledger.
  3. **Verdicts become fields.** The four gate phases pass a `zod` schema as
     `structuredOutputSchema`, which the SDK converts into a forced tool call and validates; a
     plain-text answer is retried rather than believed. `src/engine/verdict.ts` maps the answer
     onto the engine's existing `Verdict` vocabulary and downgrades a `pass` that carries
     findings to `warning`. The prose parsers stay for guest runtimes and as the fallback, so
     nothing gets more permissive.
  4. **Retrieval is a call, not an integration.** Before a model call the driver asks Muninn for
     a bounded block (4 KiB, wrapped as untrusted data per ADR-41) and prepends it; a failure
     returns no block and never fails a phase. The MCP server remains for the guests.
  5. **The receipt grows a third lane.** `IterationReceipt.version: 3` adds `tools: {
     workspaceRoot, rules, calls[], counts }`. The block is **absent**, not empty, when a runtime
     has no ledger, so "no calls" and "no ledger" stay distinguishable; `huginn report` prints it
     as "hecho — el agente lo ejecutó" with denials sorted first. When a ledger exists,
     `unprovenClaims` drops the "no receipt proves the agent stayed inside the worktree" line —
     that claim is true of a guest and false of a run whose every write went through the gate.
  6. **Permissions are real.** `--permissions ask` registers an `InterventionHandler` that asks
     the engine's decision broker before `write_file`/`edit_file`/`run_command`;
     `--permissions deny` refuses without asking; `onError: "deny"` makes an unanswered
     permission a refusal. Reads are never asked about, because a mode that taxes every `read_file`
     is a mode nobody leaves on.
- **Alternatives rejected**:
  - *Keep consuming agents only (status quo)* — it is defensible, and it is why the pricing is
    flat, but the three gaps above are structural rather than unfixed, and each new runtime adds
    ~1,250 lines of driver plus ~1,000 of tests to a maintenance surface that already carries six.
  - *Delete the guest drivers and keep only the native one* — it throws away the only way to run
    huginn on a flat-rate subscription (Claude Code, Codex), and it removes the reference
    implementation the native loop has to be measured against. The bank in
    `docs/DECISION-2026-11.md` is the judge, and it needs both sides to run.
  - *Turn the phases into tools the model calls ("huginn as an agent")* — the model would decide
    whether to audit, and ADR-3's fail-closed gate would become a suggestion. `SPEC_AUDIT` is the
    phase that proves the contract; a model that can skip it deletes the product.
  - *Build the loop from scratch without an SDK* — the loop is the cheap part; the tool schema
    derivation, structured-output retry machinery, intervention ordering and hook taxonomy are
    the expensive part, and `@strands-agents/sdk` is 1.x with a strict semver policy and an
    Apache-2.0 licence. Imported lazily, so a run that never selects `native` pays nothing.
- **Consequences**:
  - *Positive*: a write outside the worktree is now refused before it happens and recorded when
    it is refused; the receipt states what the agent did, not only what the engine checked; memory
    is a hook instead of a per-agent installation; verdicts are fields instead of 80 lines of
    regex with negation heuristics; and one loop replaces six dialects for the paths that matter,
    with the guests retained for subscription users.
  - *Negative*: the native runtime is **worse at coding than Claude Code or Codex today**, because
    the model-specific prompt and tool tuning those products carry is not reproduced here. That is
    a measurement question, not a belief: the 59-cell bank must be run with `--agent native`
    before it becomes the documented default, and until it wins the guests stay listed and
    supported. The second cost is billing: a native run pays per token, where a guest run often
    rides a flat subscription, which is why `--profile lite`, a cheap model per phase
    (`modelRouter`) and the vendor's prompt caching are part of the feature rather than advice.
  - *Neutral*: `native` is a runtime without a provisioning row. It is not in `AGENT_TARGETS`,
    `huginn setup` writes nothing for it, and `RuntimeSelection` (thirteen provisioning targets
    plus `native`) is the union a user may name in `--agent` or persist in `agent`.

## ADR-78: A runtime is selectable everywhere, and "provisionable" is not "runnable"

- **Date**: 2026-12-06
- **Status**: Accepted
- **Context**: ADR-77 added `native` as a runtime and taught the **engine** to run it, but not
  the surfaces around the engine. Every one of them asked `isAgentTarget(...)` — a predicate over
  the thirteen **provisioning** destinations, the places `huginn setup` writes an MCP entry — so
  the runtime huginn owns was invisible or refused in six places at once: `/agent native` in the
  live console answered "Unknown agent target"; the live picker built its rows from
  `AGENT_TARGETS`, so a machine with credentials and no agent CLI showed an empty modal; the
  wizard's `--agent native` was rejected and its choice list omitted it; `switchRuntime` cast an
  arbitrary string to `AgentTarget` and would have produced a port with no identity, because
  `runtimeIdForTarget("native")` is `undefined`; live mode never passed a model to
  `createSession`, which no guest noticed because each keeps its own model in its own config; and
  `huginn config set --agent native` validated against the target list. The bug was not one
  missing `if`: it was that the codebase had no name for "something that can execute a cycle".
- **Decision**: introduce the missing layer, and route every surface through it.
  1. **`src/engine/agent/selection.ts` is the one list.** `selectableRuntimes()` is
     `[native, ...AGENT_TARGETS]`; `isRuntimeSelection()` is the predicate the CLI, the console,
     the wizard and the engine call; `runtimeLabel()` is the one label lookup. A surface that
     enumerates or validates a runtime and does not use this module is now a defect by
     construction, not a judgement call.
  2. **Availability is probed, not assumed.** `probeSelectableRuntimes()` answers a row per
     selectable runtime: the PATH scan for targets, `probeNativeAvailability()` for `native` —
     which is available when the SDK loads **and** a provider has credentials, because there is no
     binary to find. A probe that throws yields an unavailable row **with its reason**; dropping a
     broken runtime is how "it doesn't support that" becomes a bug report.
  3. **The picker shows what the machine has, in probe order.** Rows come from the probe, `native`
     first, and the old fallback survives: when nothing is available, every selectable runtime is
     listed as unavailable, because an empty modal explains nothing. `native` is reachable with
     `j`/`k` like any other row.
  4. **A pre-ADR-77 probe answer is still accepted.** `normalizeChoices()` fills the label, the
     detail and the kind from a bare `{ id, available, path }`, so an embedder — and every test
     written before this layer existed — keeps working. The seam had no reason to break.
  5. **`switchRuntime` validates instead of casting.** An unknown id fails with a sentence naming
     the selectable runtimes; the active runtime is untouched. The legacy bridge passes `native`
     through instead of mapping it through the target table, and `InitReport.agent`,
     `init`'s scan, `pickAgent`, `AgentPickerModal` and the wizard's `--agent` all carry
     `RuntimeSelection`.
  6. **Live sessions name their model.** `sessionOptions()` now sends the executor, because a
     runtime that owns its loop cannot inherit one from a CLI's config. Guest drivers ignore the
     field; `native` required it, and the omission only surfaced when live tried to start on
     `native`.
  7. **`huginn setup` still means provisioning.** Its help now says so out loud: `native` reads
     Muninn through an in-process hook, so `setup` writes nothing for it and `homeGuard` watches no
     path for it — it has no MCP file to guard, and inventing one would report phantom changes.
- **Alternatives rejected**:
  - *Add `native` to `AGENT_TARGETS`* — it has no binary, no MCP paths and no rules file, so every
    provisioning row would be a lie, `huginn setup` would try to write three files that do not
    exist, and `detectAvailableAgents` would scan PATH for a binary nobody can install.
  - *Keep `isAgentTarget` and special-case `native` at each call site* — that is what produced the
    bug: six sites, six chances to forget, and no place where the rule is stated once.
  - *Show every runtime in the picker regardless of availability* — it made the user scroll past
    binaries that are not installed, which the previous picker had already been fixed to stop
    doing.
- **Consequences**:
  - *Positive*: `--agent native` works from `run`, `live`, `init`, `config set`, `/agent` and the
    picker; a machine with no agent CLI can still use huginn; `switchRuntime` cannot produce a port
    without a driver; and "what can execute" has one definition instead of thirteen comparisons.
  - *Negative*: the picker now lists a runtime that costs money per token next to runtimes that may
    ride a flat subscription, so the label says "Native (huginn owns the loop)" rather than hiding
    the difference; and `RuntimeSelection` is a second union a new caller must learn, which is the
    price of not overloading `AgentTarget` any further.
  - *Neutral*: `generic` remains a bridge and is still not selectable by name; `native` remains a
    runtime without a provisioning row, and `huginn setup` continues to enumerate exactly thirteen
    targets.

## ADR-79: Providers are data, and discovery is the default

- **Date**: 2026-12-06
- **Status**: Accepted
- **Context**: ADR-77 gave huginn its own agent loop, and left the provider table as a
  hardcoded list of seven presets plus a `HUGINN_NATIVE_PROVIDERS` environment variable. Three
  consequences followed, and each one was a wall between a user and their own endpoint: an
  OpenAI-compatible gateway could not be **persisted** (only exported, per shell, forever); the
  catalog listed the models this build happened to know by name rather than the ones the endpoint
  actually serves; and nothing captured the model's **context window**, so the loop ran with the
  SDK's assumed value while the endpoint might serve four times that — or a quarter of it. The
  provider table was a guess about somebody else's deployment.
- **Decision**:
  1. **`providers` is a config key.** `.huginn/config.json` and `~/.huginn/config.json` accept
     `{ "providers": { "<id>": { "baseUrl", "format", "apiKeyEnv"|"apiKey", "label", "models",
     "discoverModels", "contextWindow", "contextWindowByModel" } } }`. Project wins a name
     collision with the user config, and a configured provider wins a collision with a built-in
     preset of the same id — the user's endpoint replaces the default rather than shadowing it.
  2. **OpenAI is the default format**, because it is the one wire format that every gateway, local
     server and reseller implements. `format` selects `openai`, `anthropic`, `google` or `bedrock`
     when it is not. An entry with no key is treated as a local/private server, not as a mistake.
  3. **Discovery is the default.** `GET {baseUrl}/models` with `Authorization: Bearer <key>` is
     asked for every provider that can answer — keyless, or with a key present — and its answer is
     the catalog. `discoverModels: false` turns it off for an endpoint with no such route, and a
     declared `models` list fills in what discovery did not mention. Nothing is listed for a
     provider that did not answer (ADR-78's rule, kept).
  4. **Context windows are captured, not assumed.** The endpoint's own field is read in every
     spelling a real gateway is known to send (`context_length`, `context_window`, `max_model_len`,
     `max_input_tokens`, `top_provider.context_length`, `meta.n_ctx_train`, `limits.contextWindow`).
     A model whose provider says nothing inherits the provider-wide `contextWindow`, then the
     per-model `contextWindowByModel`; with neither, it reports **no** window rather than a guess.
     The resolved number reaches the SDK model as `contextWindowLimit`, so the window the picker
     shows, the window `doctor` reports and the window the loop sizes its context against are one
     value.
  5. **A malformed entry is reported, never dropped.** `providerConfigProblems()` names the path
     (`providers["gw"].baseUrl is required`), `huginn doctor` prints the list as its own check, and
     a model reference to a provider that was never declared fails with the declaration shape in
     the message. A `providers` block that exists but cannot be parsed is worse than none: the user
     believes an endpoint is configured.
  6. **The environment escape hatches survive.** `HUGINN_NATIVE_PROVIDERS` + `<ID>_BASE_URL` still
     work for a setup that predates this decision, and the key-file fallback
     (`~/.pi/agent/auth.json`) is unchanged.
- **Alternatives rejected**:
  - *A config file per provider (a directory of them)* — one `providers` object is one read, one
    validation pass and one precedence rule; a directory adds discovery order and permissions
    questions for no gain at this size.
  - *Only environment variables, as before* — that is what made the gateway unpersistable: a user
    with three projects and two gateways had to export per shell, and `huginn doctor` could not
    see any of it.
  - *Trust a static model list and skip discovery* — the list is this build's memory of somebody
    else's deployment; it went stale the day it was written, and serving it as availability is the
    failure mode ADR-27 spent a revision removing.
  - *Guess a context window when the provider is silent* — the guess becomes a truncation or an
    overflow, and neither is visible from the outside; "the endpoint did not say" is a fact worth
    reporting.
- **Consequences**:
  - *Positive*: any OpenAI-compatible endpoint is one config entry away, with its real models and
    their real windows; the window is used, not just displayed; a typo is caught by `doctor`
    instead of by the first turn; and `native` stops being a runtime that only knows the providers
    huginn shipped with.
  - *Negative*: a catalog now costs one HTTP request per usable provider (bounded at 1.5 s, and
    skipped entirely for a provider with no key), which is why `discoverModels` exists; and the
    config carries a `providers` block that the wizard does not write yet — a hand edit is the
    documented path, with `doctor` as the check.
  - *Neutral*: an inlined `apiKey` is supported because a throwaway local gateway should not need
    an export line, but `apiKeyEnv` and the key file remain the recommended shapes and the docs say
    so.

## ADR-80: The cycle has three roles, and the pipeline is what the profile says
- **Date**: 2026-12-06
- **Status**: Accepted
- **Context**:
  Two strings (`thinker`, `executor`) described a pipeline in which almost nothing ran on the
  thinker: every phase — `SPEC_AUDIT`, `EXECUTE`, `TEST_MODULE`, `SECURE_CHECK`, `REVIEW`,
  `DOC_SYNC` and every `FIX_*` — asked the *executor*. The reviewer and the author were the same
  model, so a review could only ever agree with the change it was reviewing, and the one phase
  whose job is to disagree had no model of its own. The pipeline itself was a static array walked
  one step at a time, even where two steps were pure reads of the same increment. And "choose a
  model" meant a `provider/model` string: the runtime was a property of the run, never of a role.
- **Decision**:
  1. **Three roles, not two.** `thinker`, `executor` and `judge` are first-class. `judge` defaults
     to the executor when unset, so a repository that configures nothing keeps the pre-ADR
     behaviour (one runtime, `REVIEW` on the executor) rather than silently acquiring a second
     billed model. `REVIEW` and `SECURE_CHECK` declare `role: "judge"` and run on it; every
     writing phase stays on the executor.
  2. **The judge decides; the executor applies.** A non-pass audit produces a structured
     `correctionPlan` — one entry per correction with its action, files and proof — and that plan
     is what the `FIX_*` prompt carries. The architect diagnosis is *skipped* for a judge-owned
     gate: paying the thinker to re-diagnose a decision the judge just made is how a fix round
     becomes a rewrite. The gate still decides the verdict; the plan never overrides it.
  3. **The judge reads the work.** The judge turn collects the worktree diff, the changed files and
     the committed part of the increment from the repository itself, bounded and labelled
     untrusted, and is told that where the report and the diff disagree, the diff is the evidence.
     A review of a review is not a review.
  4. **A role is (agent, model, effort).** `agents: { judge: "claude" }` picks the runtime per
     role, with the same precedence as the models; unset means the run's own runtime, and the
     engine builds a port per role lazily and releases it with the run. `reasoning` carries the
     thinking effort per role, offered only where the catalog reports levels.
  5. **The profile owns the order; the orchestrator owns only adjacency.** `planStages` groups a
     run of adjacent read-only steps into one stage. The thinker then answers a *constrained*
     question — which of the declared-concurrent stages should actually overlap — and
     `applyOrchestration` can only narrow that set: an index outside the list, a serial stage or a
     duplicate is dropped, and a stage the orchestrator declines is *unwrapped* into its own steps.
     No answer can add, remove, reorder or skip a gate.
  6. **An unanswered orchestration is not a decision.** A reply that never names
     `parallelStages` falls back to the profile's own policy instead of disabling concurrency for
     the whole run, and the turn is skipped entirely when the graph leaves fewer than two legal
     choices (unless `--orchestrate` asks anyway).
  7. **The provider wizard validates against the loader.** Adding an endpoint to the native runtime
     is an interactive form (`/provider`, `huginn config provider`) whose last step runs
     `providerConfigProblems` — the validator the runtime itself applies at start-up — so the
     wizard cannot drift from what the loader accepts.
  8. **The question protocol applies to the stream, not only to the reply.** A streaming runtime
     now routes its deltas through a redactor that holds back anything that could still become a
     marker, drops a complete block, and releases a held tail at the end of the turn. And the
     backend's own question channel asks one modal per question instead of answering every
     question with its first option.
- **Alternatives rejected**:
  - *A third model string, no agent* — the requirement is the pair: "review this with a different
    agent" is exactly what a repository with a local judge model wants, and a model string cannot
    express it.
  - *The orchestrator proposes a whole pipeline* — an LLM asked for "a plan" edits the pipeline:
    it reorders gates, drops a step, or invents one. Asking it which of N legal switches to flip
    is a question it can answer without touching the graph.
  - *Parallelize anything that looks independent* — the only honest marker is the `readOnly` flag
    whose violation is enforced at runtime; anything else is a guess about which two phases will
    not race on one worktree.
  - *Let the judge diagnose again on a retry* — the judge already produced the plan; the retry
    carries the previous attempt's persisted report, so the second round sees what was done.
- **Consequences**:
  - *Positive*: the reviewer is a different model from the author by construction; a fix follows
    decisions instead of prose; the two audits overlap when the graph allows it, with a guarantee
    that no gate moved; and a project can put its judge on the runtime that has the best review
    model without moving everything else.
  - *Negative*: three roles can mean three runtimes alive at once (each with its daemon), which is
    why ports are per-role, lazily built and disposed with the run; and a `REVIEW` on a different
    agent than the other phases means its tool ledger and model id differ from the rest of the
    receipt, which the receipt already records per phase.
  - *Neutral*: the reasoning level is only offered where the catalog reports it, so a model that
    exposes no effort control simply has none — huginn does not guess a provider field name.

## ADR-81: The marker decides, and a block is diagnosed by the thinker
- **Date**: 2026-12-07
- **Status**: Accepted (amends ADR-80 points 2 and 3)
- **Context**:
  ADR-80 gave the cycle a judge role and, in point 2, made a non-pass audit produce a
  structured `correctionPlan` through a second model call, skipping the architect
  diagnosis for a judge-owned gate. Running that for a day exposed three problems that
  only appear in a real pipeline.

  First, the call asked the **same model** to re-classify the report it had just written:
  `REVIEW` and `SECURE_CHECK` already run on the judge role, so the "second opinion" was
  the author grading itself. Its only effect was `mergeAuditVerdict`, which takes the more
  severe of the two — a call that cannot improve a verdict, only worsen it.

  Second, it was a hang point. A `REVIEW` that returned `warning` paid a full extra turn
  and the run sat for six silent minutes with `01-REVIEW-5.md` already on disk and no
  history entry for that attempt. A warning does not block, so the run was waiting on a
  call that changed nothing.

  Third, the plan was the wrong artifact for the job. A review's findings say *what is
  wrong*; they never say *what to change and how to prove it*. The thinker reads the
  reason and writes that plan, and ADR-80 had switched it off for exactly the gates that
  most need it.
- **Decision**:
  1. **The report's marker is the verdict.** `gateDecision` pays the judge turn only when
     the marker is **missing** (nothing was stated, so failing closed blind is worse than
     asking) or when the gate belongs to the **executor** — `TEST_MODULE` — where the judge
     is genuinely a different model reading the author's work and may escalate. On the
     `judge`-owned gates the call is skipped.
  2. **A blocked gate is diagnosed by the thinker.** The `judged` skip in ADR-80 point 2 is
     removed: every blocked gate with a `fixPhase` goes through `runDiagnosis`, and the
     executor applies that plan. After the retry budget is spent, the run escalates to
     retry / force-continue / abort as before.
  3. **A warning continues, and its findings are kept.** A `warning` still never blocks and
     never triggers a fix — a run that fixed every minor finding would never terminate — but
     the findings it named are recorded on the history entry and rendered by `PROGRESS.md`
     as `deferred:`, so the run cannot pass over them invisibly.
  4. **A throw is not a verdict.** A phase that raises records an error with no verdict, and
     a repeated identical failure stops the retries instead of spending the whole budget in
     milliseconds.
  5. **`DOC_SYNC` writes documents.** The phase cannot be read-only (its job is editing) so it
     carries a narrower rule: the policy refuses a write outside `*.md`
     (`phase-writes-documents`), its prompt scopes it to the documents this increment
     invalidated and forbids building or testing, and it gets a **default** tool budget that a
     project can raise.
- **Consequences**:
  One fewer model turn per non-green audit, and the hang point behind the observed stall is
  gone. A `warning` costs nothing beyond the audit that produced it, at the price that a
  warning can no longer be escalated to `blocked` by a second reader on the judge-owned
  gates — the reviewer states its own verdict and that verdict stands. `TEST_MODULE` keeps
  its independent read, because there the second reader is a different model.
  The default tool budget for `DOC_SYNC` is a heuristic, not an invariant: it is ordinary
  policy with a fallback, and a project that needs more sets `maxToolCallsPerPhase`.
