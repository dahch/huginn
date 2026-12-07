# Changelog

## Unreleased

### Added

- **Three roles, and the pipeline is what the profile says (ADR-80).** `thinker`, `executor` and a new
  **`judge`** replace the two-string model pair. `REVIEW` and `SECURE_CHECK` now run on the judge — the
  author and the reviewer are no longer the same model — and a non-pass audit produces a **structured
  correction plan** (action, files, verification per item) that the `FIX_*` prompt carries, so the
  executor applies decisions instead of re-interpreting prose; the architect diagnosis is skipped for a
  judge-owned gate, and a failed correction goes back with the previous attempt's persisted report. The
  judge turn reads the **worktree diff, the changed files and the committed range** itself, and is told
  that where the report and the diff disagree, the diff is the evidence. Unset, the judge follows the
  executor, so nothing changes for a repository that configures no roles.
- **A role is (agent, model, effort), not just a model.** `agents: { "judge": "claude" }` picks the
  runtime per role (CLI `--judge-agent`, `config set --judge-agent`); the engine builds a port per role
  lazily and releases it with the run, so three roles on three runtimes is real. `reasoning` carries the
  thinking level per role, offered only where the catalog reports levels — the native runtime gained the
  capability (it now forwards the provider's own field and emits the `reasoning` stream event the port
  always had), and codex forwards its `modelReasoningEffort`.
- **The thinker orchestrates, and may only narrow the graph.** Adjacent read-only stages can run
  concurrently (SECURE_CHECK + REVIEW in the same worktree, drained as a whole so no gate is skipped),
  and the thinker answers one constrained question: which of the *declared* concurrent stages should
  overlap. `applyOrchestration` can only remove entries — a stage it declines is unwrapped into its own
  steps — so no answer adds, drops, reorders or skips a gate. An answer that never names the field falls
  back to the profile's policy instead of silently disabling concurrency, and the turn is skipped when
  fewer than two legal choices exist (`--orchestrate` asks anyway). The resume cursor grew `phases[]`, so
  a run killed mid-stage replays the stage instead of half of it.
- **The native runtime now honours the per-turn contract, and the contract is enforced.** The
  `native` driver read the session's model only, so `request.model`, `request.timeoutMs` and the
  per-turn thinking effort were silently dropped: `SECURE_CHECK`/`REVIEW` ran on the *executor's*
  model (ADR-80 flattened, the author reviewing its own work) while the live header named the judge
  it never used, and a stalled provider had no wall clock at all because `phaseTimeoutMs` and the
  live chat budget both stopped at the driver's door. The driver now resolves the turn's model (and
  effort) through a per-session cache keyed by `reference+effort`, swapping `Agent.model` so the
  conversation and the tool ledger survive the change, and enforces `timeoutMs` by racing the SDK
  stream against a deadline — the SDK's own `cancelSignal` is advisory and never interrupts a parked
  model stream, which is why aborting alone was not enough. `conformance.ts` gained the case that
  makes this class of bug impossible to reintroduce: a driver that ignores `request.model` or
  `request.timeoutMs` now fails the shared contract instead of shipping, proven by a negative check
  that fails the suite when the deadline is removed. `RuntimePromptRequest` states the rule in the
  type itself, with `agent` and `directory` named as the only documented exceptions.
- **The same per-turn defect in `opencode`, found by the new conformance case.** `opencode`
  claims `capabilities.reasoningEffort` and forwarded the model and the timeout, but dropped
  `request.reasoning` — so `--reasoning judge=high` was decorative there too, on both the v1 body
  and the v2 wire. It now travels with the turn, and a test asserts on the body the SDK client
  receives rather than on the intent of the call. The conformance suite grew a third seam
  (`makeEffortRecordingPort`): a driver that claims the capability and reads the level only at
  session creation now fails the shared contract, proven by a negative check.
- **Profiles that can and cannot overlap, stated once (ADR-80 follow-up).** Concurrency is a property
  of a profile's phase *set*, not its order: `planStages` groups only **adjacent** read-only runs, so
  N read-only phases form at most one stage however they are sequenced. The map is now explicit and
  frozen by `test/engine/profiles.test.ts`: `huginn` overlaps `SECURE_CHECK`+`REVIEW`, `quality`
  overlaps `VALIDATE_STEP`+`SECURE_CHECK`+`REVIEW`, and `sdd` now overlaps `VALIDATE_STEP`+`REVIEW`
  because it runs the suite before the fidelity audit (the order `quality` already shipped; same
  phases, same blocking gates, nothing moved across `EXECUTE`). `rdd`, `odd`, `lite` and
  `strict-tdd` declare a single read-only phase each and **never overlap, by design** — a deliberate
  decision, not a gap: a second auditor there would cost a model turn every iteration, which is what
  `odd`/`lite` exist to avoid. The test also proves the stronger claim: no permutation of any
  profile reaches two concurrent stages without putting a writer between two auditors, so "add
  parallelism" can never mean "reorder".
- **The live header states the effort and the judge.** The model row now paints all three roles with
  their thinking level (`thinker: … · high`) and a new `THEME.judge` token distinguishes the
  reviewer from the author; a judge that follows the executor collapses to `executor: m · judge`
  instead of spending the row on the same id twice, and the row still costs exactly one line at every
  width. The picker's effort also **reaches the engine** now — `updateModels(models, reasoning)`
  writes `cfg.reasoning`, which is what `CycleEngine` reads when it opens a phase's session —
  where before the level was saved to config and the running cycle never sent it.
- **The thinking-effort cursor moved again.** `↓`/`↑` and `Enter` on the effort step were no-ops:
  `useInput`'s handler is a `useEffectEvent`, so it kept the first render's closure — where the
  catalog was still loading — and read `levels.length === 0` while the render painted three levels
  from fresh state. No effort ever reached `onSelect`, so the step was silently decorative on every
  runtime that reports levels. The lookup is now a pure function of the state snapshot the handler
  already reads.
- **A provider wizard for the native runtime.** `/provider` in the console and `huginn config provider`
  walk id, base URL, format, auth, models, discovery and context window; each answer is validated where
  it is typed, and the last step runs `providerConfigProblems` — the validator the runtime applies at
  start-up — before writing the same entry a hand edit would.
- **The question protocol now covers the stream.** A streaming runtime routes its deltas through a
  redactor that holds back anything that could still become a `<<<HUGINN_QUESTION>>>` marker (including a
  marker split across deltas), drops a complete block and releases a held tail at end of turn, so the
  block no longer scrolls through the live stream while its modal opens. The backend's question channel
  also asks one modal per question instead of answering every question with its first option.
- **`--judge`, `--reasoning <role>=<level>`, `--orchestrate`/`--no-orchestrate`, `--thinker-agent`,
  `--executor-agent`, `--judge-agent`**, `config set --judge/--*-agent`, a `roles` line in
  `config show`, the judge in `stats`, and a `huginn doctor` check for the role table.


- **A runtime that owns its loop, for the three things a hosted agent cannot give you.** `--agent native`
  (ADR-77) executes the phase on huginn's own in-process loop over `@strands-agents/sdk` 1.28.0, behind the
  `RuntimePort` the six guest drivers already implement, with the pipeline untouched. What that buys:
  **containment** — `src/engine/policy.ts` decides every tool call before it runs, so a path outside the
  worktree (including one reached through a planted symlink) is refused rather than reported afterwards, and
  the read-only phases refuse the write tools outright; **context** — Muninn retrieval becomes a call huginn
  makes before a model turn instead of an MCP server every agent has to be configured for; and **evidence** —
  the receipt grows to `version: 3` with a `tools` block naming every call, its outcome, the phase and the
  rule that refused it, which `huginn report` prints as a third lane with denials first. The gate phases now
  answer in a `zod` schema the SDK enforces, so a verdict is a field instead of a paragraph parsed by regex
  (the prose parsers stay as the guest fallback). `--permissions ask` and `deny` are honoured through an
  intervention handler that asks the decision broker before a write or a command, and fails closed when the
  answer does not come. Verified end to end on a local Ollama model (a whole `lite` iteration, 9 tool calls,
  19,228/1,247 tokens, `bun test` green in VERIFY, deterministic commit) and against the same conformance
  suite as the other drivers (12/12 at the time; the shared contract has since grown to 15 cases, including
  the per-turn `model`/`timeoutMs`/effort ones). **Not the default**: the hosted agents still carry model-specific
  prompt and tool tuning this loop does not reproduce, so `native` stays opt-in until it wins the 59-cell
  bank; [RUNTIMES.md](RUNTIMES.md) states that limit next to the capability table.
- **`.huginn/policy.json`**, the user-facing half of that policy: extra command denylists and a per-phase
  tool budget. A malformed file stops the runtime with the parse error instead of running with fewer rules
  than were written.
- **Providers are configurable (ADR-79), and discovery is the default.** The native runtime had a hardcoded
  provider table: an OpenAI-compatible gateway could only be exported per shell, the catalog listed
  the models this build knew by name rather than the ones the endpoint serves, and nothing captured
  a model's context window. `providers` is now a config key (project and user, project wins) in the
  OpenAI wire format by default, with `apiKeyEnv`/`apiKey`, `models`, `discoverModels`,
  `contextWindow` and `contextWindowByModel`. For every provider that can answer, huginn asks
  `GET /models` with the configured key and takes the answer as the catalog, reading the context
  window from every field a real gateway sends (`context_length`, `max_model_len`,
  `top_provider.context_length`, …). The resolved window reaches the SDK model as
  `contextWindowLimit`, so the picker, `doctor` and the loop size the context to the same number
  instead of the SDK's assumption. A malformed entry is reported with its path by `huginn doctor`
  (new `providers` check) and in the error a run fails with, never silently dropped. Verified end
  to end: a config-declared `acme` provider served a model with `context_length: 131072`, received
  `Bearer sk-acme-test`, and completed a `lite` iteration through the real `CycleEngine`.
- **`native` is selectable everywhere a runtime is.** ADR-77 taught the engine to run huginn's own
  loop; the surfaces around it still validated against the thirteen **provisioning** targets, so
  `/agent native` answered "Unknown agent target", the live picker (whose rows came from
  `AGENT_TARGETS`) showed nothing on a machine with credentials and no agent CLI, `huginn init`
  rejected the flag, and `switchRuntime` would have built a port with no identity because
  `runtimeIdForTarget("native")` is `undefined`. A new `src/engine/agent/selection.ts` is the one
  list of runnable things (`selectableRuntimes`, `isRuntimeSelection`, `runtimeLabel`) with one
  availability probe that answers `native` from the SDK plus credentials and the targets from
  PATH; every surface now goes through it. Two bugs found on the way: live mode never passed a
  model to `createSession` (invisible on guests, which keep their own), and a pre-ADR-77 probe
  answer is still accepted so an embedder does not break. `huginn config set --agent native` →
  `huginn run` and `huginn live --continue` are verified end to end on a real model.
- **`commandcode` joins the native providers**, because a machine already signed in to an
  OpenAI-compatible gateway should not have to export its key again: the driver reads
  `~/.pi/agent/auth.json` after the environment variables, so
  `huginn run --agent native --executor commandcode/deepseek/deepseek-v4.1-flash` works on a box where
  `pi` is signed in. Verified end to end through the CLI: a `lite` iteration in 50.6 s with a
  `DeepSeek v4.1 flash` executor, 9 tool calls, `bun test` green in VERIFY, and a `VALIDATE_STEP`
  returning `blocked` in the schema with verified findings.
- **A runtime catalog that discovers local models.** `huginn runtime list --check` and the model picker now
  ask a local OpenAI-compatible server (`ollama`'s `/v1/models`, with a 1.5 s bound) what it actually serves,
  so the native runtime lists the models that exist instead of a hardcoded guess.

### Changed

- **The report's marker decides, and a block is diagnosed by the thinker (ADR-81).** The gate no longer
  pays a second model call to re-classify a verdict the report already stated: on `REVIEW` and
  `SECURE_CHECK` that call asked the judge model to grade its own report, and it was where a run sat
  six silent minutes with its report already on disk. It survives only where it adds information — a
  **missing** marker (fail closed), or a non-green marker on an **executor**-owned gate
  (`TEST_MODULE`), where the judge is a different model and may escalate the verdict. The architect
  diagnosis is no longer skipped for a judge-owned gate: a blocked gate is diagnosed by the thinker,
  whose plan the executor applies, and the retry budget still ends in retry / force-continue / abort.
- **A `warning` continues the run and keeps its findings.** A warning never blocks and never triggers
  a fix — a run that fixed every minor finding would not terminate — but the findings it named used to
  die in the report prose. They are recorded on the history entry and rendered by `PROGRESS.md` as
  `deferred: <finding>`, so a later phase or session can act on them.
- **`DOC_SYNC` writes documents and nothing else.** It cannot be a read-only phase (its job is
  editing), so it carries a narrower rule: the policy refuses a write outside `*.md`
  (`phase-writes-documents`), the prompt scopes it to the documents this increment invalidated and
  forbids building or testing, and a **default** budget of 80 tool calls keeps it from exploring
  without end — `maxToolCallsPerPhase` raises it, and exhausting it is reported instead of silently
  truncated.
- **The role prompts say the task, not the lecture.** `SECURE_CHECK` carried 7 185 characters of role
  text per turn, over half of it a Java/Spring playbook for a repository that is C++/CMake; the
  security, review and doc roles are rewritten around what to look for in *this* change plus the
  output contract — 9 152 characters (about 2 288 tokens) less per turn, with a budget test holding
  them there.

### Documentation

- **The repository gets a door, and a filter.** Engineering is not discovered through a README: it is
  discovered when someone recognises their own way of working in it. [HOW-I-WORK.md](HOW-I-WORK.md) is
  that text — first person, the practice the tool is an appendix to: the plan as the unit of work, the
  thinker/executor split, evidence over self-report, fail-closed gates including the read-only
  violation that no longer burns fix rounds, memory outside the conversation, resumability, the console
  as part of the evidence, and the self-audit that produced `lite`. It states the trade it is asking
  the reader to accept (42/42 against 36 on the bench, at five to six times the wall clock and forty to
  seventy times the added lines), names what the tool refuses to claim, and closes on who it is not
  for. The README links it from the first screen, in the intro and in the navigation line.
- **The README now says out loud who the tool is for.** New `## Is this you?`, before the quick start
  and after the cost paragraph: five assumptions a reader can check against their own practice (an MCP
  agent already in use, auditability valued over speed, willing to run plan → execute → audit, keeping
  specs and decision logs, checking what a green mark proved) and five disqualifiers (wanting faster
  autocomplete, believing the model is the bottleneck, needing a hosted service, wanting an industry
  standard, refusing to write a plan). The negative half is the filter, and it is paired with the price
  so nobody has to discover the trade after adopting it. `test/docs/media.test.ts` fails if either the
  door or the filter disappears, if the filter slips below the quick start, or if the writeup stops
  publishing its own cost.

## 3.0.0

> **The first stable release since `1.2.0`** (2026-08-19). The eight published candidates in between
> were the field test: since `3.0.0-rc.1` this series alone is **173 commits across 254 files**
> (`src` +38 319/−4 939), and since `3.0.0-rc.3` — the candidate the field reports came from —
> **16 commits and 56 files** (+3 026/−87). npm `latest` moves from `3.0.0-rc.3` to `3.0.0`.

`3.0.0-rc.1` closed on "the final 3.0.0 follows the first field reports; the runtime list is the
contract, not the implementation". The reports came in, the list held, and what they exposed was
**fixed rather than re-shaped**: the last stretch is one audit finding per commit, not one interface
change per commit. Seventy-six ADRs, 2 320 tests (490 `bun test` + 1 830 `vitest`), and a receipt for
every iteration the engine has run.

### What 3.0.0 is, and what each part buys

**Six runtimes behind one port, with capabilities that are declared instead of guessed.** `pi`,
`opencode`, `codex`, `claude`, `qwen` and `kimi` execute a cycle; the other seven targets stay
provisioning targets and `generic` is a deprecated bridge that promises nothing. Each driver states
what it can do — streaming, structured events, session resume, model catalog, approvals
(`interactive` / `gate` / `none`), usage, and `filesystemIsolation` — and a conformance suite fails a
driver that claims more than it delivers. *The value:* one install, whichever agent you already pay
for, no subagents or slash commands to install, and no silent degradation when an agent cannot do
something: `huginn runtime list --check` says so before a run spends a token.

**Evidence instead of self-report.** Every phase ends on a verdict that is *parsed* from a mandatory
marker, and a missing marker is `blocked`, never a pass. The tree is hashed before and after every
read-only phase, so an auditor that edits cannot pass. The iteration receipt (v2) pins the base
commit, the head commit, the verified tree hash and every verdict; it classifies phases into what the
engine *ran* (`VERIFY`, `COMMIT_ALL`, `REPAIR_PROMOTION` — real exit codes) and what a model
*judged*, records the measured usage (or `"unavailable"`, never omitting it), and lists the claims it
cannot make. `huginn report` and `huginn stats` read those back without an engine or a model.
*The value:* after the fact you can answer "did this increment pass, on which tree, and who decided?"
without trusting the transcript.

**Methodology as data, so a delta stops paying for a repo-wide cycle.** Seven profiles over one phase
vocabulary: `huginn` (nine phases), `sdd`, `odd`, `rdd`, `strict-tdd`, `quality` and `lite`. Switching
methodology changes what runs and in what order, never how a phase works, and the pipeline is
composed only from the profile's phases — no hidden `if`. The thinker that drafts `plan.md` must now
propose the lightest profile that keeps the run honest, and accepting the proposal is a real action in
`huginn plan` and in the live console's draft approval. *The value:* the cheapest loop that still
leaves a receipt (`lite`: execute → verify → commit) is one flag away, and the choice is made with the
whole scope in view instead of guessed from the task size.

**Gates that cannot be flattered.** The `SPEC_AUDIT` compares against what the plan says is *due* at
this iteration, so it no longer blocks on work that has not been scheduled yet; an explicitly
authorized best-effort capability is not a deviation; `VALIDATE_STEP` computes its own verdict and
rewrites the report so the conclusion that survives is huginn's; the judge turn runs only when a
marker is non-green; and the TypeScript execution contract short-circuits to `blocked`. A read-only
violation skips diagnosis and fix rounds entirely, because replaying the executor cannot un-write an
auditor. *The value:* a green gate means the work passed a check huginn performed, not that a model
sounded confident.

**Recovery instead of reruns.** Each iteration runs in its own git worktree; a failed promotion keeps
the branch and `huginn promote --retry` re-attempts the integration with no model turn, while
`--repair` diagnoses a real content conflict. The links huginn injects into the sandbox (`.pi`,
`.agents`, `node_modules`, `.env`) are plumbing and are never staged, file-versus-directory collisions
are parked instead of fatal, and a branch poisoned by an older huginn is scrubbed on retry. The saved
plan hash is re-baselined on promotion, so the next continuation does not mistake the cycle's own
`DOC_SYNC` commit for a hand edit. An interrupted run parks its sandbox and restarts the step it was
on. *The value:* a bad iteration costs one iteration, not an afternoon.

**A console that is an instrument, not a log viewer.** One measured chrome table
(`primary`/`secondary`/`tertiary`) so a card cannot guess its height, a decision modal that windows its
body inside the rows it can pay for, one wrapping formatter shared by conversation, stream and report
so scrolling counts terminal rows, and a visual contract that is a test: both surfaces at 80×24
through 160×50 with colour, under `NO_COLOR` and in the dark theme, plus all seven modals, refusing a
pictograph, one column too many or one row too few. *The value:* the dashboard tells you what is
running, what it cost and what it proved, at any terminal size, without lying by truncation.

**Memory that outlives the session.** Muninn (`@dahch/muninn` from npm, same
`.huginn/muninn.db` and `.huginn/memories.jsonl` paths) is registered as an MCP server for every
supported agent, with a session bootstrap, durable observations with supersession, a symbol graph, and
a handoff record a different agent can pick up. *The value:* the second session on a project starts
where the first stopped instead of re-reading the repository.


### Added

- **The `lite` profile: the cheapest loop that still leaves evidence.** `EXECUTE → VERIFY →
  COMMIT_ALL`, pinned by a receipt, offered by `--profile`, `/profile` and the picker, and
  deliberately *not* the CLI default. It exists because the 2026-11 bench measured the heavy gates as
  cost without measured benefit on small deltas: `VALIDATE_STEP` blocked 11 of 16 increments and added
  ~50 % of the lines and ~40 % of the time with no measured advantage, while `VERIFY` — the plan's own
  commands, gated on real exit codes — is where the cheap proof actually lived. Its one-line
  description says where it sits against `odd` (a quick commit), `rdd` (a gate) and `quality`
  (security/review/docs). `test/engine/profiles.test.ts` pins the phase list, the receipt and the
  reach of the picker.

- **An iteration receipt now answers what the increment cost.** A receipt could name the commits and
  the verdicts but not the price. The `pi` driver reads `AgentSession.getSessionStats()` after each
  turn and emits a `usage` delta; the engine accumulates the iteration's tokens separately from the
  run total, so `.huginn/receipts/iter-<n>.json` carries `usage: {inputTokens, outputTokens,
  costUsd}` for *that* increment and `.harness/PROGRESS.md` keeps the cumulative figure. When the
  active driver cannot report usage the receipt says `usage: "unavailable"` explicitly instead of
  omitting the field, because a missing key reads as "nothing spent".

- **The `quality` profile: the quality phases without the whole-spec audit.** `huginn` starts with a
  `SPEC_AUDIT` that compares the whole document against the repository, which is right when the
  repository has a spec and wrong for a delta change (one bug, one option) — there, the audit reads
  the delta as deviation and blocks before any code. `quality` keeps what the audit was never the
  point of: `EXECUTE → VERIFY → TEST_MODULE → VALIDATE_STEP → SECURE_CHECK → REVIEW → DOC_SYNC →
  COMMIT_ALL`, still pinned by a receipt. The plan prompt now knows it as the profile for a
  delta-scoped change that must still pass the secure/review/docs gates, and the picker and
  `/profile` accept it.

### Fixed

- **A read-only violation no longer spends fix rounds on a fix that cannot exist.** The second bench
  arm ran `quality` for the first time and `REVIEW` tripped its read-only guard (it wrote a probe file
  while checking `AbortSignal.any` support). Huginn then treated the violation like any other blocked
  gate: it ran `DIAGNOSE` and `FIX_REVIEW` twice and aborted after 16 minutes with the same violation
  and no fix. A read-only violation cannot be repaired by replaying the executor — the writer is the
  auditor itself — so the result now carries `readOnlyViolation`, the retry path skips diagnosis and
  fix rounds for it, logs why, and the iteration fails once with the reason. The test pins that no
  `FIX_*` phase runs while the phase is still recorded as `blocked`.

- **`--agent pi` resolves provider models again.** A bench arm failed every `EXECUTE` with "No API key
  found for the selected model". The driver built its `ModelRuntime` with `ModelRuntime.create({})`,
  which in 1.5.2 knows only the built-in providers; a provider declared in `~/.pi/agent/models.json`
  (the live case: `commandcode`) is registered by a pi extension, and only
  `createAgentSessionServices` loads that config and registers it. With an empty catalog
  `resolveCliModel` returned no model, so the session silently ran pi's *default* model — which had no
  stored key. The runtime is now created once through the service bootstrap (honouring `homeDir` for
  the agent directory) and shared by `createSession`, `setModel` and `listModels`; verified with a real
  in-process turn that resolves and answers.

- **A Qt Linguist `.ts` translation is no longer compiled as TypeScript.** `VALIDATE_STEP` runs a deterministic contract gate that compiled every `.ts`/`.tsx`/`.js` file in the iteration's modules. In a C++/Qt project the localization artifact *is* `src/i18n/<app>_es.ts` — an XML translation source (`<?xml …?><TS version="2.1">`) — so `tsc` read markup as JavaScript and reported one "Unterminated regular expression literal" per XML line: 13 208 diagnostics blocked the gate four times, `FIX_VALIDATE` spent three rounds trying to "repair" a file that must not change, and the run stopped at "Retry / force-continue / abort". `getIterationFiles` now sniffs the first bytes of a script and skips an XML payload (Qt `<TS>`, HTML/XML misnamed `.ts`); `.tsx`/`.jsx` are exempt from the sniff because JSX legitimately starts with `<`.
- **The iteration list (`i`) browses instead of pretending to scroll.** With fewer iterations than
  rows the window never moved, the arrows changed a focus nobody could see, and the footer still
  promised "Scroll" — a key that provably did nothing. The list now carries a cursor column of its
  own (`›`), separate from the `>` that marks the running iteration so the two facts cannot
  overwrite each other, and the subtitle names the focused iteration's **goal** from the plan (its
  title when the plan declares no goal). The hint reads `[↑/↓] Browse`, the stale "decision N of M"
  subtitle is now "iteration N of M", and a stored focus that outlives the plan is clamped instead of
  rendering an empty row. The list stays read-only: no reordering and no verdicts, because the plan
  is the plan.
- **`SPEC_AUDIT` no longer reports the iteration it runs before as a deviation.** The phase is
  first in the cycle — it runs *before* `EXECUTE` — but its prompt was headed "audit this iteration
  against the spec" and never told the auditor what was due. The role then did the only thing it
  could: it found the current iteration unimplemented and returned 🔴 MAJOR DEVIATION. Iteration 2
  paid a `FIX_SPEC` round for it ("No commits implement iteration 2", 14 omissions) and iteration 3
  paid another ("the entire iteration 3 has not been started", 4 omissions). The prompt now carries
  a due-scope block computed from the plan's own schedule: requirements named by iterations
  `1..N-1` are due, requirements named by iteration `N` or later are not due yet (re-cited context
  is subtracted, so a later section quoting an earlier requirement cannot move it), an omission may
  only reference a due requirement, and "the iteration has not been implemented" is named as the
  normal state at this point of the cycle. Additions and substitutions still apply to code that is
  already in the tree — that is where the one real finding in those reports came from (an
  iteration-2 startup path that contradicts a later persistence requirement). The same block also
  says that an explicitly authorized *best-effort* capability is not a deviation: a compositor that
  refuses a global shortcut, with the documented clipboard fallback in place, is conformant, and a
  status table that calls it Implemented is the finding — a substitution whose remedy is the document
  (status → Partial) and `🟡 MINOR DRIFT`, not a demand for a platform implementation the plan never
  authorized.
- **A finished iteration can no longer be stranded by the links huginn injects into its sandbox.**
  `linkSharedDeps` symlinks `.pi`/`.agents`/`node_modules`/`.env` from the primary project into
  the iteration worktree so the agent keeps its MCP servers and skills; `commitAllPending`
  (`git add -A`) then committed them. The live case: `.pi -> <project>/.pi` landed in the
  iteration's commit, and the next promotion aborted with *"updating the following directories
  would lose untracked files in them: .pi"* — `git` cannot create a file where the user has an
  untracked directory. Nobody could recover: `[t]` retry replays the same deterministic
  integration, and `[p]` repair finds no *content* conflict for a model to resolve, so the
  increment stayed on a preserved branch forever. Three defects, three fixes:
  - **The links are never staged.** `commitAllPending` excludes the *untracked* injected links from
    its index update and reports `pending: false` when they were the only dirty entries, so
    `COMMIT_ALL`, the checkpoint and `pendingChanges` all agree that plumbing is not work. A path
    the project *tracks* is never excluded, whatever it is named.
  - **File-vs-directory collisions are parked instead of fatal.** `untrackedCollisions` compared
    exact paths, so it missed a branch that turns an untracked directory into a file (or the
    reverse). It now matches on path prefixes and parks the directory whole (a rename, so every
    entry, mode and mtime survives), restoring it if the integration still conflicts. A directory
    that holds tracked files is refused rather than moved.
  - **`huginn run` no longer demands `--ignore-plan-changes` after every promoted increment.**
    The saved `planHash` was computed once, when the cycle started, and never re-baselined — but
    the iteration's own `DOC_SYNC` commits `spec.md`/`adr.md`/`plan.md`, so the very next
    continuation saw its own writes as a hand edit and refused to resume unless the flag was passed.
    `refreshPlanHash()` moves the baseline when an increment is promoted (in the run loop and in
    `settlePromotion`, so the deterministic `promote --retry` path is covered too). An edit made
    between two runs still mismatches, because the baseline only moves on promotion.
  - **Recovery self-heals a poisoned branch, with no model turn.** `scrubSandboxArtifacts` drops a
    link an older huginn already committed (archived under `.huginn/promotion-backup/scrub-*`,
    reported as a `warn` log row and in `PromoteResult.scrubbed`), so `promote --retry` — not just
    the thinker+executor repair — can finish an iteration the previous version stranded.

### Documentation

- **The README now opens on the differentiator, shows the product working, and gets a newcomer to a
  receipt in five minutes.** Three adoption gaps were closed at the top of the file:
  - **The claim is the first line.** `**The gate is huginn's, not the model's — every increment
    leaves a receipt you can check, or it does not ship.**` sits directly under the title, followed by
    four one-line properties (fail-closed gates, evidence, resumability, one cycle over six runtimes
    and thirteen targets) and the measured trade the wedge rests on: 42/42 against 36/42 on the bench,
    4/4 versus 0/4 latent requirements, at 5–6× wall-clock and 40–70× added lines, linked to
    [DECISION-2026-11](docs/DECISION-2026-11.md). The 3.0.0-rc.3 release banner moved below it into
    its own `## Status` section — version news is not the reason to care.
  - **A quick start that ends in evidence.** New `## Quick start (5 minutes)`: install, an agent CLI,
    `huginn init`, one idea for `huginn plan`, then `huginn run --profile lite` — with what each phase
    actually does (`EXECUTE` is the one model turn, `VERIFY` gates on real exit codes, `COMMIT_ALL` is
    deterministic) and `huginn report` to read the receipt back. It points at `live`, `quality`, `rdd`
    and `strict-tdd` for the cases the cheap loop does not cover.
  - **Two animated demos, produced from the product.** `docs/media/huginn.gif` (the nine-phase Huginn
    Cycle: every verdict, the commit, the receipt, then `huginn report` in its two lanes) and
    `docs/media/lite.gif` (the same iteration under `lite`), plus MP4s for video-first channels and the
    dashboard PNG as a preview. They are recordings, not drawings: `docs/media/capture.ts` mounts the
    real `Dashboard` on a captured stream and runs the real `CycleEngine` against a throwaway git
    repository with a scripted `RuntimePort`, so the gates, `bun test`, the worktree promotion, the
    deterministic commit and the receipt are the engine's own; `docs/media/render_media.py` replays the
    captured ANSI through a small terminal emulator and renders the frames. Both are documented in
    [docs/media/README.md](docs/media/README.md) with a "what is real and what is scripted" table, and
    `bun run media` regenerates them.
  - The `lite` profile was missing from the methodology-profile table, from the `--profile` flag
    reference and from the documented `profile` config values; all three now list it.
  - `test/docs/media.test.ts` guards the surface: the hero line's position, the bench numbers, both
    images existing on disk, every profile having a table row, and every command the quick start
    teaches still being listed by `huginn --help --all`.

### Upgrading

Nothing in a 1.2.0 install has to be rewritten, and two things must be re-decided:

- **The runtime list is the breaking change.** `--agent` used to accept thirteen adapters; the cycle
  now executes six runtimes (`pi`, `opencode`, `codex`, `claude`, `qwen`, `kimi`) and treats the other
  seven targets as provisioning-only. `--agent <target>` for one of those still starts through the
  deprecated `generic` bridge, but it declares nothing beyond interrupt — a stored config naming a
  retired adapter warns and falls back to PATH detection instead of failing, and `huginn runtime list`
  is the authoritative answer for a given machine. `gemini` is now `agy` and `windsurf` is now
  `devin`.
- **Step prompts are built in.** There are no subagents or slash commands to install any more;
  `huginn install` is a documented no-op so existing scripts keep exiting 0, and the `templates/`
  directory and `HUGINN_TEMPLATES_DIR` are gone. A global install and a source checkout behave
  identically.
- **Muninn is a package.** The memory engine is consumed as `@dahch/muninn` (npm) rather than a
  release asset, and the database (`.huginn/muninn.db`) and export (`.huginn/memories.jsonl`) paths
  are unchanged, so an existing memory file is read in place.
- **New surfaces, all opt-in:** `--profile` (7 methodologies, `huginn` still the default),
  `.huginn/receipts/iter-<n>.json` for profiles with evidence, `huginn report`, `huginn stats`,
  `huginn promote --retry|--repair`, `huginn runtime list`, and the live-first CLI (`huginn` with no
  subcommand opens the console; on a repository that never ran huginn it opens the init wizard).
  `config.json` gains `profile`, `commit`, `verify` and `agent`, and unknown keys are still preserved
  verbatim.
- **Requirements are unchanged and narrow:** Bun ≥ 1, git, and one agent runtime on `$PATH`.

The release also re-grounds the pitch, which is a documentation break of its own: `README.md` now
opens on the differentiator (the gate is huginn's, and every increment leaves a receipt), publishes
what the cycle *costs* (42/42 against 36/42 on the bench, 4/4 against 0/4 latent requirements, at 5–6×
wall-clock and 40–70× added lines) and gets a newcomer to a receipt in five minutes, with two demos
recorded from the real engine (`docs/media/`). `docs/DECISION-2026-11.md` records the thesis and its
limits.

### Verification at tag time

- `bun run build`, `bun run typecheck`, `bun run typecheck:test`.
- `bun test src` — 490 tests, 34 files; `vitest run` — 1 830 tests, 98 files. No failures.
- `bun run media` regenerates both README demos from the committed scripts.
- The publish workflow refuses a tag whose version disagrees with `package.json`, builds and tests
  again, publishes with npm provenance over OIDC (Node 24) and turns this section into the GitHub
  release.

## 3.0.0-rc.3

> Twenty-one commits since `3.0.1-rc.2`, 66 files: `src` +2603/−92, `test` +1443/−16, docs
> +394/−43, and +205/−38 across scripts and workflows. The SDK rewrite stops being an aspiration:
> six runtimes with capabilities that are declared, conformance-checked and printed, two of them
> (qwen, kimi) new, approvals answered wherever the SDK has a channel, and a console that finally
> tells what the engine proved from what a model judged.

A release candidate is a claim list, so this one is organized around what changed *and* what was
verified. **Runtimes**: `RUNTIMES.md` is now the support contract, and `scripts/probe-runtimes.ts`
reproduces every claim with a real turn (`--prompt`) instead of asserting it. qwen and kimi join
through their SDKs; claude, qwen and kimi answer `--permissions ask|deny` through `canUseTool` or
`Turn.approve`; codex declares the weaker truth — a `gate` whose `approvalPolicy` is fixed when the
thread starts — and pi declares `none` because its SDK exposes no approval surface at all. opencode
v2 completes a real turn, authentication included. **Evidence**: every phase is classified by producer
and the receipt records the split, so `huginn report` and `huginn stats` can say what a run proved
without a human remembering which phases were opinions. **Methodology**: the thinker that drafts the
plan now proposes its own profile, and accepting that proposal is a real action in both `huginn plan`
and the live console — the over-engineering a small task used to pay for. **Console**: verbose became a
transcript, the arrows scroll a finished phase's report, `i` lists the plan's iterations on demand,
and the progress bar is weighted by phases so a one-iteration plan no longer starts at 100%.

### Added

- **The progress bar is phase-weighted.** A one-iteration plan showed 100% before the first phase
  ran, because the bar divided iterations by iterations. Now an iteration is worth `1/total` and
  only earns it phase by phase: each verdict moves the bar by `1/(iterations × phases)`, so a
  1/1 run starts at 0% and reads 100% only when the last phase has a verdict. The denominator comes
  from the active profile (`iterationPhases`), de-duplicated for `strict-tdd`'s repeated
  `TEST_MODULE`.

- **`i` shows the plan's iteration list in `huginn run`.** A read-only checklist of every iteration
  title, opened on the one that is running (`>` marks it) and closed by default, so it costs no rows
  until you ask: `i` opens and closes it, `Esc` closes it, `↑`/`↓` move the window, and the subtitle
  names how many titles are hidden above/below. It makes exactly one claim — which iteration is
  running — and never marks earlier ones as done. It renders through the shared modal frame and the
  console's measured-surface rules (one title row, one footer row, no pictographs). After a live
  handoff the titles are read from `plan.md` (the console swaps the dashboard in without them), and
  when there is no plan to read the key logs why instead of doing nothing.

- **Verbose is a transcript now, and the output panel actually scrolls.** `v` in `huginn run` used to
  widen the panel by seven percent and print `[VERBOSE]` — it changed nothing you could read. It now
  switches the panel from *the phase that is running* to *the whole run*: every phase's stream with a
  `──── PHASE · iter n/m · attempt k ────` separator, the report of any phase that streamed nothing,
  and a 400k-character cap so the buffer stays bounded. The panel keeps its width in both modes. The
  trace is recorded even while it is hidden — `v` used to build it only when already on, so turning it
  on mid-phase showed "transcript on" and nothing else — and toggling in either direction repaints
  immediately, so off shows the current phase (or its report) instead of leaving the transcript on
  screen until the next event.
- **The arrows scroll a phase report, not just a live stream.** `StreamCard`'s plain-report branch
  ignored the scroll offset and always drew the first rows, so with a runtime that buffers (every
  driver except `opencode`) a long report could not be read past its first screen. It now applies the
  same bottom-anchored window as the stream, and the panel title's `▲ +N` confirms where you are.

- **The plan proposes its own profile, so a small task stops paying for the full cycle.** The thinker
  that drafts `plan.md` now has to state `**Profile:** <id>` and `**Profile reason:**` — the
  lightest methodology that keeps the run honest. `parseProfileAdvice` reads it, the plan draft
  contract enforces it (after the iteration checks, so a broken increment still reports first), and
  `huginn plan` prints the proposal and asks. Accepting (`y`, or `--yes`) writes `profile` into
  `.huginn/config.json`; declining leaves your config untouched; an explicit `--profile` still wins;
  `CI` and a missing TTY never write, they print the proposal plus how to adopt it. In the live
  console the proposal rides in the draft-approval decision, and approving the draft (`[c]`) is the
  acceptance the CLI already had: the session adopts it and writes it to the project config, with a
  log line naming the previous profile — advice the user had to retype was how a plan that said `odd`
  ran the full cycle. When the proposal and the running profile disagree — an explicit `--profile`, or
  a plan drafted under `CI` where nobody was asked — `huginn run` prints a one-line note naming both
  and the flag that adopts the proposal; it never changes the run.

- **Codex declares what it can actually do about approvals, and pi says what it cannot.** The
  capability enum now distinguishes `gate` from `none` in `port.ts`: codex accepts an
  `approvalPolicy` when the thread starts (`auto`→`never`, `ask`→`on-request`,
  `deny`→`untrusted`) but exposes no callback, so it is a gate — a posture fixed up front — and
  `ask|deny` still fails closed at the CLI. pi's 1.5.2 surface (config, cli, bundle) has no
  approval API at all, which is recorded next to the capability instead of being left as an
  unexplained `none`. `huginn runtime list --check` prints the distinction.

- **Claude, Qwen and Kimi can answer `--permissions ask|deny`.** Each driver now declares
  `permissions: "interactive"` and forwards the SDK's own channel: `canUseTool` for claude and qwen,
  and `Turn.approve` for kimi's `ApprovalRequest`. The session's `PermissionHandler` receives the
  request, a `permission.request` event reaches the console, and the answer goes back as
  allow/deny. With no handler the old fail-closed path stays — kimi rejects and stops with
  "re-run with --permissions auto" instead of hanging — so the capability is claimed only where it
  can be delivered. Two contract tests per driver pin the translation and the capability
  implication.

- **Kimi Code is a runtime of its own.** `@moonshot-ai/kimi-agent-sdk` 0.1.8 (a wire protocol to the
  Kimi CLI) gets the same seam as Qwen and Claude: text/`done`, per-turn model and timeout,
  `interrupt()` mapped to `Turn.interrupt()`, and the CLI session closed with the driver's. Eight
  contract tests plus the conformance suite run without credentials. `isLoggedIn()` guards both the
  probe and `startTurn` — a machine without credentials says "not logged in; run kimi login" instead
  of hanging until the timeout, which is what a raw `--agent kimi` used to do. An `ApprovalRequest`
  fails the turn closed with "re-run with --permissions auto", because huginn has no approval channel
  on this runtime yet.

- **Qwen Code is a runtime of its own.** `@qwen-code/sdk` 0.1.33 (the CLI ships inside the
  package) gets the same treatment as the others: a native driver with an injected adapter, the same
  text/`done` contract, a model reference stripped of its provider prefix, and `abortController`
  wired to interrupt. Eight contract tests plus the full conformance suite run without credentials;
  a real turn on this machine answers `401 Invalid 'Authorization' header or token` because no Qwen
  account is configured, and that message now reaches the caller instead of collapsing into
  "qwen failed". `RuntimeId` grows to six, `huginn runtime list` shows it, and the generic bridge
  stops claiming it.

- **The Claude driver has a contract test, runnable without an account.**
  `test/engine/agent/claudeContract.test.ts` pins what the injected
  `ClaudeSdkAdapter` seam must do — build the turn with the session's
  directory/model/permissions, return the text, emit `text`/`done` exactly once,
  propagate a failed turn to the sink, apply the per-prompt model and timeout, and
  abort on interrupt. The SDK does report cost, but `usageCost` stays false and no
  usage event is emitted: the conformance contract allows only `text`/`done`/
  `error` when `structuredEvents` is false, and claiming otherwise was the first
  thing the suite caught. What a contract test cannot prove — the provider
  round-trip — stays marked *not verified* in RUNTIMES.md.

- **opencode v2 completes a real turn.** The bootstrap captures the password the
  server prints, sends HTTP Basic and points the SDK at `/api`; the prompt is
  asynchronous there (`POST /api/session/{id}/prompt` returns the user message and
  the answer arrives on the event stream), so `src/server/opencodeV2.ts` subscribes
  first, prompts second and resolves on `session.execution.succeeded`. Text deltas
  now reach the console sink, and tokens/cost are captured from the step event.
  Verified against v2.3.0: a real prompt returns its text and emits `text` then
  `done`. Permissions on v2 are not exercised yet.

- **A runtime support contract, and the four SDKs it is built on are current.** `RUNTIMES.md` now
  states per agent what can execute a cycle, what was actually verified on the reference machine and
  what is not supported by design — only `pi`, `codex`, `claude` and `opencode` qualify; every other
  target is provisioning-only and `generic` is a deprecated bridge that promises nothing. The four
  SDKs move to `pi-coding-agent` 1.5.2, `codex-sdk` 0.169.0, `claude-agent-sdk` 0.3.325 and
  `opencode-ai/sdk` 1.19.5. `scripts/probe-runtimes.ts [--prompt]` reproduces the evidence: codex
  answered a real turn, pi answered one with an explicit model, claude is wired but not logged in
  here, and opencode's installed v2 CLI is refused with a reason (below).
- **`huginn runtime list --check` stops conflating "cannot enumerate" with "cannot run".**
  `Availability` gains a `note`, separate from `reason`: pi's SDK does not read the providers in
  `~/.pi/agent/models.json`, so an empty catalog used to mark the runtime unavailable even though
  `--model provider/id` worked. It now reads `available (no model catalog…)` instead.
- **opencode v2 is refused instead of timing out.** The driver speaks the v1 HTTP API; a v2 binary
  serves `/api/*` and answers unknown paths with the web app's HTML, so the v1 health check could
  only fail after 60 s. The driver now reads `opencode --version` and refuses v2 with the exact
  reason. Two silent bugs behind it are fixed too: `--port 0` was passed straight through (the
  server bound an ephemeral port nobody learned), and the health check could not tell HTML from a
  JSON `{healthy}` body.

- **A result now says what it is, not only whether it passed.** `src/engine/evidence.ts` classifies
  every phase by its producer: the engine runs `VERIFY`, `COMMIT_ALL` and `REPAIR_PROMOTION` and
  gates on real exit codes, every other phase is a model turn. `TEST_MODULE` sits in the judgment
  lane on purpose — the agent runs the suite today, so the phase is a report *about* tests rather
  than a test run huginn performed. The pipeline rows append a one-column lane mark (`=` measured,
  `~` judged) without moving the rail or the row count, and the receipt records the split so a
  reader of the JSON does not have to know which phases are trustworthy.
- **Iteration receipts carry the lanes and the claims they cannot make (v2).** A receipt now writes
  `lanes: { deterministic, judgment }` and an `unproven` list — for example that the suite result is
  the agent's report, or that no receipt proves the agent stayed inside the worktree. v1 receipts
  remain readable; the reader classifies them from the phase names and says the split was derived
  rather than recorded.
- **`huginn report` reads one receipt in two lanes.** The command prints what the engine proved,
  what a model judged and what the receipt cannot claim, with the commits and tree hash it pinned;
  `--json` emits the collected object and `--iteration` reads an older increment. Read-only, like
  `stats`: no engine, no model, no writes.
- **`huginn stats` says what the recorded runs prove.** Every project already carries the evidence
  of its cycles — `.harness/state.json` and one receipt per iteration — and reading it meant grepping
  the harness directory. The command now summarizes iterations, per-phase verdicts and medians, fix
  rounds, promotion and token usage, and prints the collected object with `--json` for a script. It
  is a reader: no engine, no model, no writes, and a project that never ran here says so instead of
  showing an empty table. The output names where each count comes from, because `state.json` holds
  the *current* run while the receipts accumulate across runs — the difference between a baseline and
  a number that looks bigger than the project.
- **The README banner names the version this checkout is.** It announced `2.0.0-rc.5` while
  `package.json` (and npm) were three release candidates ahead, so a reader installed an older
  candidate on purpose. `test/commands/docsVersion.test.ts` now fails the build when the banner and
  the released changelog section drift from `package.json`.

## 3.0.1-rc.2

> Fourteen commits since `3.0.0-rc.2`, 54 files: `src` +1383/−183, `test` +919/−71 and docs
> +258/−28. A patch candidate that mostly hardens boundaries the cycle had been assuming: what the
> sandbox does *not* contain, which diff REVIEW is handed, and what a runtime actually is on this
> machine.

The sandbox now says what it is. Every runtime declares a `filesystemIsolation` capability (all five
answer `worktree`, the honest one: the agent is *pointed* at the iteration worktree and nothing stops
it writing under `$HOME`), `huginn runtime list` prints it and a sandboxed run warns once at start.
Because huginn cannot prevent a write outside the project, it watches for one: before the first phase
it stamps every provisioning target's user-scoped MCP config plus the portable configs, and after
every phase — in a `finally`, so an aborted phase is checked too — it names what appeared, changed or
vanished in the run log and in a *Writes outside the project* section of `.harness/PROGRESS.md`. The
check is advisory by design and never blocks. README, SPEC (REQ-78) and ADR-75 record the boundary
instead of leaving "sandboxed" to be read as filesystem containment.

Three bugs that made a gate lie or a prompt disappear are fixed. REVIEW was interpolating
`git diff main...HEAD`, empty exactly while an iteration's work is still uncommitted — the only state
REVIEW runs in — so it now gets the worktree diff (`git diff HEAD`), the untracked files no diff can
show, and the committed range since the iteration base. The `<<<HUGINN_QUESTION>>>` parser is matched
by position and tolerates the spaces, hyphens and casing models actually write, including a reply that
quotes the marker without opening the block. And the composer's `↑` history is seeded with what the
session already asked, so a prompt handed to `huginn live --prompt-file …`, a positional idea or a
resumed transcript is recallable.

The runtime is now a choice, not an accident of PATH order. Bare `/agent` lists only the runtimes
installed here, alphabetically, and `Enter` saves the selection for the project (`s` for the session,
`g` globally) — the write happens only after the switch succeeds — and
`huginn config set --agent <id>` exposes the same key. `huginn init` mounts the console's own runtime
and model selectors instead of printing numbered lists, keeping the numbered path only as the CI /
non-TTY fallback. All four pickers now share one windowed-list implementation
(`pickerWindow.ts` / `PickerList.tsx`), so the "which rows are visible" arithmetic and its end-of-list
off-by-one exist once.

### Added

- **Writes outside the project are watched and named.** The sandbox isolates where an iteration's
  edits land, not what the agent may touch, and one run proved it by rewriting four agent configs under
  `$HOME`. Huginn cannot prevent that, so it reports it: after every phase it stamps the user-scoped MCP
  configs of every provisioning target and the portable configs, and anything that appeared, changed or
  vanished is named in the run log and in a *Writes outside the project* section of
  `.harness/PROGRESS.md`. Advisory by design — a warning that halted a run would be worse than the
  write it reports. Project-scoped configs are excluded: they are supposed to change.
- **The injected Muninn rules ask for a write, not only for reads.** The block told an agent to
  lookup decisions, inspect symbols and verify the contract — all reads — so a session that settled a
  convention left nothing behind. `muninn_save` (with the `topicKey` advice) is now part of it, which
  is what makes the memory survive a different agent opening the project tomorrow.
- **Every runtime declares how much of the filesystem it contains.** `RuntimeCapabilities` gains
  `filesystemIsolation` (`none` / `worktree` / `home-read-only`). All five drivers declare `worktree`,
  which is the honest answer: the agent is pointed at the iteration worktree and nothing stops it
  writing elsewhere. `huginn runtime list` prints the value unconditionally and a sandboxed run warns
  once at start, so "sandboxed" is never read as a guarantee it does not make.
- **Runtime choice persists.** The `/agent` picker saves on `Enter` for the project, with `s` for this
  session only and `g` for every project, writing the `agent` key — and `huginn config set --agent <id>`
  exists for the same reason. Until now the only ways to pin a runtime were the `--agent` flag, the
  `HUGINN_AGENT` variable or hand-editing the JSON, so a fixed choice never survived a restart. The
  write happens only after the switch succeeded: a runtime whose availability probe just failed can
  never become the next launch's default.
- **The runtime picker lists what the machine actually has**, alphabetically, instead of all thirteen
  targets in registry order. The registry order is a historical list — reading it as a preference is why
  a box with `claude` and `pi` installed started on `claude` every time. PATH detection now sorts by id
  and takes the first *available* entry, a rule the user can see and override; a machine with nothing
  detected still gets the full alphabetical list marked `— not installed` rather than an empty modal.

### Changed

- **`huginn init` picks the runtime the way the console does.** The wizard printed a numbered list
  and read one keystroke per line, so choosing a runtime meant counting rows — while `/agent` had
  had a real selector for releases: availability probed, the active runtime marked, `↑`/`↓`/`k`/`j`
  and `Esc`. Init now mounts that same surface (`src/tui/pickAgent.tsx`), with one scope, because the
  wizard always writes `<project>/.huginn/config.json` — so `s`/`g` are not offered and the footer
  says `Enter project` instead of promising a write it would not perform. The numbered prompt stays as
  the fallback for CI, a non-TTY, a host that owns its own streams, and a picker that cannot mount.
- **`huginn init` picks models through the console too.** With a catalog of thousands, the old path
  printed every model as a numbered line and asked for two numbers. Init now mounts the
  thinker → executor selector against the catalog it already discovered (handed over as an adapter, so
  the runtime is never probed twice) and skips its save-scope step: the wizard decided where the config
  goes before the picker opened. Titles read `Step 1/2` and `Step 2/2` there, never `Step 3/3`.
- **One windowed list for every picker.** Four modals re-derived "which rows are visible" with their
  own clamp expression — two of them using different alignments under the same name — so the
  off-by-one at the end of a long list was a per-surface bug. `src/tui/pickerWindow.ts` owns the
  arithmetic now (`visibleWindow` with `end` or `center` alignment, `clampIndex`,
  `normalizeLimit`, `filterByQuery`, the `▲/▼` counts) and `src/tui/PickerList.tsx` draws the
  frame around it, shared by the runtime and profile pickers; the model catalog and the MCP tool list
  keep their own row layout and take the math. The contract in `Modal.tsx` now says what the
  selectors do — type to filter, no numbered choice — because that is what the numbered lists used
  to be.

### Fixed

- **REVIEW was handed two empty diffs.** The review task interpolated `git diff main...HEAD`, which is
  exactly nothing while an iteration's work is still uncommitted — the state REVIEW always runs in. The
  reviewer had no diff to read, improvised from whatever it opened, and in one run blocked four times
  over a defect that a fix had already resolved. The review now diffs the worktree (`git diff HEAD`),
  lists the untracked files that no diff can show, and the engine appends the committed range since the
  iteration base so a repair merge or a checkpoint commit is reviewed instead of being invisible.
- **The question protocol survives how models actually write it.** The markers are matched with spaces,
  hyphens or a different case (`<<<END HUGINN QUESTION>>>`), and the payload is looked for in the
  paragraph that ends at the closing marker *before* an opening marker is considered — so a reply that
  merely quotes `<<<HUGINN_QUESTION>>>` in its prose can no longer pull the JSON slice back into that
  sentence. A reply that ends on the closing marker without ever opening the block has its payload
  recovered from that paragraph; an unopened block whose paragraph is not a payload is still reported and
  the stray marker removed, so a stray token cannot swallow the agent's prose.
- **The composer's `↑` history starts with what the session already asked.** `submit()` was its only
  writer, so a prompt handed to `huginn live --prompt-file …` (or as a positional idea) was invisible to
  recall, and a resumed `--continue` session's own prompts were too — the only way to send that prompt
  again was to go and read the file. User turns of the transcript and the CLI idea now seed the list
  (slash commands excluded, consecutive duplicates collapsed).
- **The composer keeps the space after its prompt when the recall hint is visible.** Seeding the
  history made the `↑ history` hint permanently present, which squeezed the empty row until Ink
  truncated it — and the prompt's trailing space went with the truncation, painting `❯Message...`.
  The prompt is now its own non-shrinking cell and the separator belongs to the placeholder, so the
  row stays readable at any width (and the `find ❯ ` query row follows the same rule).

## 3.0.0-rc.2

> Renumbered from `2.0.0-rc.6` before publishing. `3.0.0-rc.1` is already on npm (published on 21
> October and tagged), so a 2.x candidate would sort *below* a release that already exists. The
> content is identical; only the number continues the line that is actually published.

Thirty-six commits since `2.0.0-rc.5`, 93 files: `src` +3635/−861, `test` +8644/−163 — more than
twice the source it covers — and docs +2376/−123 across six new decisions (`ADR-69`…`ADR-74`). The
cycle itself is untouched; this candidate is entirely about the surface you live in while it runs.

The console stopped being a log viewer and became an instrument. Its chrome is a declared cost
table (`primary`/`secondary`/`tertiary`), so a card can no longer guess its height; the decision
modal buys only the rows it can pay for and windows the rest; and the conversation, the stream and a
phase report share one wrapping formatter, so scrolling counts terminal rows and no text stays
unreachable behind a `…`. The live view gained the controls it was missing — maximise a card, move
the split, pin the logs, search the transcript, copy a message — a sectioned side panel that answers
"what am I actually running", and a raven whose beak now reflects the run (`o` idle, `O` thinking,
`-` sleeping) in colour, at no cost in rows.

The honesty went deeper than the pixels. A failed MCP server no longer erases the ones that answer:
`pi` merges its own configuration into the listing, so a broken `rea` reports `2 configured` (or
names the failure) instead of `none`. A clamped value announces its cut with `…` in display columns
and never splits a double-width glyph. And the visual pass became a test: `smokeMatrix` renders both
surfaces at 80×24 through 160×50 — with colour, under `NO_COLOR` and in the dark theme — refusing
a pictograph, one column too many or one row too few, plus all seven modal surfaces.

`test/` now compiles under the strict typechecker (`bun run typecheck:test`, wired into `test` and
`prepublishOnly`), so a type error in a test is a build failure instead of a surprise inside a gate.

### Added

- **The visual pass is now a test matrix.** `test/tui/smokeMatrix.test.ts` mounts the live console
  (`LiveApp` in refine) and the run dashboard (initial state) at 80×24, 100×30, 120×40 and 160×50,
  with colour on,  under `NO_COLOR=1` and with `HUGINN_THEME=dark`. Every painted frame is checked in display columns
  with `string-width`: no row exceeds `columns`, no frame exceeds `rows`, no row carries a
  double-width pictograph, and the `NO_COLOR` frames emit no colour SGR. Failures name
  the surface, the size and the offending row; the README's «Validación visual» section records the
  matrix and the single-file command. The matrix found no layout regression, so no production code
  changed for it. The inspector cannot pass vacuously: 13 tests exercise its failure branches
  (display width, extra rows, empty frame, pictograph, 256-/true-colour SGR) and prove `paint()`
  restores the terminal size even when rendering throws, and 3 `test/tui/inkRender.test.ts` cases pin
  the render seam (injected stdout, a plain `PassThrough` stdin, idempotent unmount).

- **Each live-session fact has one home.** The live header is now identity and ephemeral state: row 1
  is `[<spinner> <STAGE>]` plus the project path, row 2 is the two models, and the MCP badge, runtime
  name, git, sandbox and context counter left it for the side panel. The panel no longer repeats the
  stage, and the footer no longer appends `stage: <LABEL>`; it keeps the focused surface's keys and
  `usage`. `LIVE_HEADER_CONTEXT_ROWS` stays `2`, so the header height and every budget derived from
  it are unchanged, and the project path inherits the columns the badge/runtime spent (a 100×30 path
  is now painted whole). `gitStat(git, maxWidth?)` reserves the `clean`/`dirty` suffix before it
  clamps the branch, because the panel is the only surface that reports the working-tree state;
  `sessionStat` had no caller left and is gone with its test (REQ-77 / ADR-73).

- **Console chrome speaks one measured alphabet.** The MCP badge no longer reaches the console as
  the engine's double-width pictographs: `mcpBadgeText` (`src/tui/sessionContext.ts`) strips them and
  re-inserts one mark from `MCP_STATUS_GLYPHS` (`healthy` ✓, `degraded` !, `unknown` ·, all from
  `STATUS_GLYPHS`), so the run header and `InfoPanel` paint `MCP: ✓ 2 connected · pi` while
  `formatMcpBadge` and its engine test stay untouched. `headerValue` now clamps in display columns
  and spends the last one on `…`, so a truncated header, panel or footer value announces the cut
  instead of cropping silently (and a double-width glyph is never split). The side panel widens to
  36 columns, giving its value column 23 columns for the values it really reports, and `memoryStat`
  formats both Muninn counters through `formatCount` (`2.3k entities · 76 obs`). REQ-76 / ADR-72.

- **A decision alphabet that matches the rest of the TUI.** `src/tui/glyphs.ts` gains
  `DECISION_GLYPHS` (`approve` `+`, `question` `?`, `warn` `!`, `done` `*`) and `decisionGlyph(kind)`,
  and `DecisionModal` now composes its title with the pure exported `decisionTitle(req)` in
  `src/tui/decision.ts` instead of inline pictographs. The mapping is exhaustive, and `permission`
  and `spec-deviation` get their own titles rather than borrowing the gate wording. The decision
  modal, the feedback channel and the dashboard share one printable, single-column, ASCII alphabet
  (REQ-68 / ADR-63).
- **A drift guard for the decision surface.** `test/tui/decisionModal.test.ts` renders every title
  kind and fails on any `\p{Extended_Pictographic}` code point or a display width that disagrees
  with the string length; `test/tui/glyphs.test.ts` covers the new table, including its ASCII
  requirement.
- **The decision modal never outgrows the frame.** Its body and key footer are modelled one terminal
  row per entry (`decisionBodyRows`/`decisionKeyRows`) and a pure planner (`decisionModalHeight`)
  computes the exact height. Both dashboards pass the rows their own chrome leaves as `maxRows`, so
  a tall question windows its body behind a `… +N · ↑/↓` indicator (scrolled with `↑`/`↓`) instead
  of pushing the composer and footer off an 18- or 24-row terminal (REQ-69 / ADR-64).
- **Live console layout controls and a sectioned context panel.** From a focused card, `z`
  maximizes it and restores the remembered split, `Ctrl+↑`/`Ctrl+↓` move the conversation/stream
  split, and `L` pins or reopens the log tail. `L` is card-only, so typing it in the composer stays
  draft text. The idle log tail collapses after a minute, reopens on the next event, advertises every
  hidden entry in the footer, and only stays open for an error still present in its visible tail.
  `InfoPanel` groups its rows into `SESSION`, `REPO` and `MEMORY` sections (an empty section is
  omitted) and anchors the stage tip to the bottom of the column (REQ-71 / ADR-67).
- **Transcript navigation, in-conversation search and clipboard copy.** From the conversation or
  the agent stream, `g`/`G` jump to the start/end; `Ctrl+F` from any focus opens a `find ❯ `
  composer that searches the transcript by message, walks hits with `↑`/`↓` and jumps with Enter,
  while Esc or `Ctrl+F` restores the draft; `y` on the conversation copies the newest assistant
  message through a sanitized, 100 KB-capped OSC 52 sequence and reports the channel honestly.
  Search and clipboard policy live in the pure `src/tui/search.ts` / `src/tui/clipboard.ts`
  modules, and an armed Esc abort is cancelled by every key search consumes (REQ-72).
- **One chrome-cost table for the TUI's cards.** `src/tui/Card.tsx` exports `CARD_CHROME`,
  `cardChrome(tone)` and the `Card` primitive. `primary` is the round conversation box,
  `secondary` is the quieter single box used by the stream, pipeline and side panel, and
  `tertiary` is a borderless title-plus-`│ ` list for the logs. `LogsCard` costs
  `visibleLogs.length + 1` instead of `+ 3`, and both dashboards import that cost from
  `cardChrome("tertiary")` instead of a literal. The tail itself now spends two fewer rows (a
  five-entry tail costs six instead of eight). The table, the painted heights, the surface→tone
  mapping and the emitted border colours are guarded by `test/tui/card.test.ts` and
  `test/tui/cardColors.test.ts` (REQ-70 / ADR-65).

### Changed

- **The live console no longer duplicates state.** The header stopped rendering MCP, the runtime name,
  git, the sandbox and the context counter; `PanelData`/`panelLines` stopped rendering the `stage`
  row (and the four fields only it consumed); and `footerHints` stopped accepting a `stage`. The TUI
  tests that pinned the duplication were rewritten to the one-home rule — a single `⎇` in the panel
  and none on the header's models row, the conversation counter exactly once, no `stage:` in any
  footer — and `test/tui/liveLayout.test.ts` holds the 100×30 long-path regression (REQ-77 /
  ADR-73).

- **The TUI's framed surfaces now read as a hierarchy.** The conversation keeps the round accent
  box, the stream and pipeline step back to a quiet `single` border, and the log tail loses its box
  and its mid-line `│` in favour of a leading `│ ` rule. This also removes `StreamCard`'s
  verbose-only accent border; the `[VERBOSE]` marker still carries that state, and focus is still
  signalled by `borderFocus` and the card title (REQ-70 / ADR-65). Both dashboards now derive every
  card body and scroll budget from `cardChrome(...).rows`, so no `- 3` chrome literal remains.
- **The decision modal is split into focused modules.** The pure title, row specs, planner and
  height live in `src/tui/decision.ts`, and the React row builders and modal live in
  `src/tui/DecisionModal.tsx`; neither dashboard imports the other's page module. A capped budget
  below `DECISION_MIN_ROWS` now draws nothing, so the modal never shows a title without its key
  footer (REQ-69 / ADR-66).
- **Feedback speaks `!`:** `FEEDBACK_WARN` is `!` (alongside `✓` and `…`). This is TUI-only: the
  gate literals (`### Overall gate: 🟢/🟡/🔴`, `### Overall fidelity: …`), the producer markers
  (`⚡ ✓ ✗ 💭`) and every engine/CLI warning output (the `⚠️ REVIEW REQUESTED` handoff line, its
  parsers and the fail-closed judge fallback) are unchanged.

### Fixed

- **The MCP report no longer forgets configured servers when pi cannot probe them.** The native
  `pi` driver now merges `~/.pi/agent/mcp.json` and `<project>/.pi/mcp.json` into its own listing:
  the CLI's rows stay authoritative (a real `connected` or `error` is never overwritten), and every
  name it did not mention is appended as `unknown`/`unverified`. With `rea` failing and `muninn`
  healthy, the badge reads `MCP: ⚪ 2 configured · pi` instead of `none`, `/mcp` lists both, a
  failed listing row produces `🟡 error — <reason>` while keeping its healthy peer, and a healthy
  listing is unchanged (`🟢 n connected`). `totalTools` is never invented: config-only servers
  report `0`. Covered by the four scenarios in `test/engine/agent/piMcp.test.ts`.

- **Table cells keep their emphasis without losing the column grid.** `tableBlock` now parses each
  cell with `inlineSegments` and measures column widths on the visible text (`segmentsWidth`), so
  `**bold**` and `` `code` `` inside a report table paint styled, the header stays bold and the dim
  ` │ ` separators stay aligned. Truncation cuts the visible cell at width−1 and appends `…`, dropping
  the segments past the cut; a marked-up table occupies exactly the same terminal rows as its plain
  twin, so the `it.todo` in `test/tui/markdownTable.test.ts` is now a real expectation (REQ-H-06).

- **The output panel no longer hides text.** Both TUI output panels (the run dashboard's
  `StreamCard` and the live `ScrollableStreamCard`) now format through the new pure
  `markdownBlockRows(lines, width, colorFor?)`, which expands tables and wraps every line into
  terminal rows. Their scroll windows count those rows instead of source lines, the title shows
  `▲ +N` / `▼ bottom` when content is hidden, and the stream buffer is capped at 2 000 rows.
  In `huginn run`, `z` hides the pipeline and gives the panel the full width, and `y` copies the
  original report through OSC 52 (ADR-74).

- **Modal titles stop breaking the grid, and the smoke matrix covers them.** `src/tui/glyphs.ts`
  gains `MODAL_TITLE_GLYPHS` (`agent` `>`, `help` `?`, `inspector` `·`), and `AgentPickerModal`,
  `HelpModal` and `McpInspectorModal` compose their titles from it instead of embedding a
  double-width pictograph in the JSX. `test/tui/smokeMatrix.test.ts` now mounts all seven modal
  surfaces (`AgentPickerModal`, `HelpModal`, `McpInspectorModal`, `ModelPickerModal`,
  `ProfilePickerModal`, `SkillsModal`, `DecisionModal`) at 80×24, 100×30 and 120×40, checking
  display-column width, row count, no double-width pictograph and a title row that occupies
  exactly one line (REQ-76 / ADR-72).

## 2.0.0-rc.5

Thirty-nine commits since `2.0.0-rc.4`, 99 files: `src` +6362/−1518, `test` +1568/−358, docs
+927/−404 (`ADR.md`, `AGENTS.md`, `CHANGELOG.md`, `DESIGN.md`, `README.md`, `SPEC.md`). The cycle
moves onto one `RuntimePort` (native `opencode` driver included), the audit collapses to one
increment report with an on-demand judge, `VERIFY` becomes a deterministic gate followed by an
atomic checkpoint, and a failed promotion becomes recoverable (`huginn promote --retry|--repair`).
Muninn becomes the context engine (bounded retrieval, ADR backfill, one observation per promoted
increment), subprocesses stay memory-capped with a liveness-probed scope, and this candidate fixes
Command Code's project MCP path, integrates a repaired promotion with a real merge, and resolves
`ADR.md` in the decisions backfill.

### Added

- **A failed promotion is recoverable from the CLI and the live console.** `huginn promote --retry`
  re-attempts the integration of the preserved branch with **no model turn** (checkpoint, then the
  same `promoteSandbox` the iteration would have run); on success it indexes the symbols, records the
  iteration in Muninn, advances `currentIteration` and clears the resume cursor, so the next run
  continues after the recovered increment. `huginn promote --repair` (and `[p]` in the post-cycle
  prompt) is offered **only** for a content `conflict`: huginn merges the primary HEAD into the
  preserved branch without committing, the thinker diagnoses (read-only, `treeHash`-guarded), the
  executor resolves the conflicted files, huginn commits the merge (refusing leftover conflict
  markers) and runs the iteration's `Verification:` before fast-forwarding the primary branch. One
  attempt; any failure aborts the merge or resets the branch to its pre-merge tip and keeps it. A
  `failed` promotion (partially staged file, staged-new file, unreadable branch) is never handed to a
  model — it points at the deterministic `--retry` after the user clears the tree. The live
  post-cycle prompt advertises exactly the recovery the record can offer (`DecisionRequest.choices`)
  and loops instead of ending the session (ADR-62).
- **Brain vs. Hands fix rounds.** A blocked gate is no longer repaired by the thinker's tool loop.
  `DIAGNOSE` (`diagnoseFindingsPrompt`, thinker, **read-only**, no `agent: "build"`) root-causes the
  failure and emits a `Remediation Plan` persisted to `.harness/reports/II-FIX_*-N-diagnosis.md`;
  `APPLY_FIX` (`fixFindingsPrompt`, executor, `agent: "build"`) applies it. A tree mutation during
  the diagnosis is caught by the same `treeHash` guard the auditors use and discards the plan.
- **Escalating fix rounds.** Attempt 1 of a tactical gate (`FIX_VERIFY`/`FIX_TEST`) goes straight to
  the executor with the console output and the judge's structured `actionItems` (zero thinker
  tokens); an architectural gate (`FIX_SPEC`/`FIX_VALIDATE`/`FIX_SECURITY`/`FIX_REVIEW`) or any repeat
  failure runs `DIAGNOSE` first.
- **One clean session per phase.** `CycleEngine.withPhaseSession` opens and closes a fresh,
  directory-scoped session per pipeline step (and per `DIAGNOSE`/`APPLY_FIX` turn), so roles never
  share an accumulated tool loop and the prompt cache is not invalidated by an `executor`↔`thinker`
  switch. `IAgentSession.close()` is bridged to `RuntimeSession.close()`.
- **`VERIFY` runs right after `EXECUTE`** in the default profile, so a deterministic failure is caught
  before any LLM audit spends tokens, and the profile now freezes a `receipt` by default.
- **Muninn becomes the context engine.** `EXECUTE`, `SPEC_AUDIT` and `VALIDATE_STEP` receive a bounded
  (~8 KB) untrusted block with recent decisions, prior increments and the symbols under the iteration's
  modules (`retrieveIncrementContext`). Retrieval requires an explicit `dbPath` and refuses to open a
  missing database, so a read-only audit never triggers the DDL/`mkdir` a `MemoryService` performs.
  `plan`/`live` persist every ADR as a `decision` observation (`adr-<n>`, idempotent), each promoted
  increment leaves one `iter-<n>` observation, and `huginn memory decisions` backfills an existing
  `adr.md`. Every write is fail-open; `HUGINN_MEMORY=0` disables retrieval.
- **Token and cost usage is real.** A driver that reports `usage` now feeds `state.usage`, the
  `PROGRESS.md` header and both dashboards' existing footer row; `formatUsage` refuses to render a
  fake `0 in / 0 out`, and a sub-cent cost reads `<$0.01`.
- **`SPEC_AUDIT` bounds the plan embed.** The auditor receives the iteration index plus the current
  increment (24 KB) instead of the whole document.

### Changed

- **The engines run on one `RuntimePort`.** `CycleEngine`, `LiveEngine`, the judge and every phase
  call `session.prompt(...)` on the port; a legacy `IAgentRuntime` is bridged once at construction.
  `opencode` now has a native driver that owns the SSE subscription, streams typed events, answers
  permissions through `onPermission` (deny when absent) and questions through `onQuestion`, and
  supports `resumeSession`/`probeSession`. The CLI no longer wires a second subscriber (which would
  duplicate every delta), `toLegacyRuntime`/`getEngineRuntime` are gone, and `getEnginePort` is the
  single "what executes" factory.
- **A clean iteration costs ~6 model turns instead of 14.** Each audit role now ends on its own
  `### Audit status:` line, and the judge pass (a second model call re-deriving what the role just
  stated) runs only when that line is warning/blocked or missing — so a green `TEST_MODULE`,
  `SECURE_CHECK` or `REVIEW` pays zero judge turns. `VALIDATE_STEP` is one increment audit
  (acceptance coverage + spec fidelity) instead of qa + spec-auditor + security + a synthesis turn;
  `SPEC_AUDIT` runs once per cycle, memoized on `computePlanHash([spec, adr, plan])`, with a
  greenfield skip and `--only-phase SPEC_AUDIT` forcing it. `COMMIT_ALL` is deterministic
  (`feat|fix|docs(<scope>): <subject>` from the iteration) with `--commit agent` as the opt-in; the
  default profile keeps `evidence: "receipt"`.

### Fixed

- **`huginn memory decisions` found a repository's `ADR.md`.** The backfill defaulted to the
  lower-case `adr.md` only, so on this repository (and any project that follows the upper-case
  convention `run`/`live` already resolve) it reported "0 saved" against an existing document. The
  default now picks the file that exists (`adr.md`, then `ADR.md`), exactly like every other tracked
  document.
- **A repaired promotion no longer dies on an empty cherry-pick.** `repairPromotion` leaves a merge
  commit on the preserved branch. If the primary advanced while the repair was diagnosing or
  verifying, `git merge --ff-only` could not integrate the branch and the `git cherry-pick
  base..branch` fallback exited 1 with "the previous cherry-pick is now empty", so `--retry` could
  never recover it. `promoteSandbox` now detects a merge commit in the range (`git rev-list --merges
  base..branch`) and integrates with `git merge --no-ff` instead, restoring the primary tree with
  `git merge --abort` on a conflict; `repairPromotion` re-reads the primary HEAD after verification
  and merges the newly landed commits on top of the tree it already proved (bounded to three
  attempts), so the promoted tree is the verified tree.
- **A dead systemd user manager no longer fails every prompt.** `userScopeAvailable` only checked that
  `$XDG_RUNTIME_DIR/systemd/private` existed, so a socket left behind by a stopped manager still made
  huginn wrap every generic-runtime prompt and every `Verification:` command in `systemd-run --user
  --scope`, which then died with "Failed to connect to user scope bus" — the opposite of the promised
  degrade-to-plain-spawn. Availability now probes the manager with a bounded
  (`systemctl --user is-system-running`, 1.5 s, memoized per process) liveness check after the socket
  check; `HUGINN_MEMORY_MAX=off` still short-circuits before any probe.
- **Command Code found Muninn again.** `AGENT_REGISTRY.commandcode` wrote the project scope to
  `<project>/.commandcode/mcp.json`, but Command Code 1.88 loads the project `mcpServers` from the
  repository root `.mcp.json` (the user scope is `~/.commandcode/mcp.json`), so `cmd mcp list` never
  showed the server. The project path now reuses mcode's `.mcp.json`; the writer still merges into
  the existing `mcpServers` map, preserving other servers such as `codegraph` byte-for-byte, and
  `huginn doctor` detects the entry in the file the CLI actually reads.
- **An adopted sandbox promotes from its merge base, not from its own tip.** `attachSandbox` reported
  the worktree's HEAD as `baseCommit`, which is the branch tip; `promoteSandbox` computes the range
  `base..branch`, so adopting a sandbox (a resume after a checkpoint, or any recovery) produced an
  empty range and the "no commits" path deleted the worktree **and the branch**, losing the commits.
  Both adoption and the new recovery path now derive the base from `git merge-base HEAD <branch>`
  (falling back to the persisted `state.iterationBaseCommit`), pinned by
  `test/engine/worktree.test.ts`.
- **The live console's conversation no longer overlaps itself.** Every message line is wrapped to the
  card's own column budget before it is rendered (`wrapSegments` in `src/tui/markdown.tsx`, width-aware
  across styled segments so a `**bold**` or `` `code` `` span is never split mid-markup), so one
  logical line is exactly one terminal row. Before, Ink's own `wrap="wrap"` let a text node claim a
  single row while painting several, and the overflow drew over the following line and over the card's
  bottom border — long paragraphs came out half-overwritten and unreadable. Scroll offsets now count
  the rows the user actually sees, and the card clips as a last line of defence.
- **The run dashboard's phase list follows the active profile.** `PipelineCard` renders
  `phasesForProfile(cfg.profile)` instead of a hard-coded registry order, so the Huginn Cycle shows
  `VERIFY` where it really runs (right after `EXECUTE`, by design) instead of last, and a
  `odd`/`rdd`/`strict-tdd` run no longer lists phases it never executes.
- **Codex driver**: the thread is started with the session's `workingDirectory` (the sandbox, not
  huginn's cwd), a per-prompt model change recreates the thread instead of silently billing the old
  model, and `timeoutMs` aborts the turn.
- **Claude driver**: captures the CLI `session_id` and resumes it on later turns, strips the
  `anthropic/` prefix from the model id, uses a fresh `AbortController` with `timeoutMs` per turn, and
  passes `permissionMode: "bypassPermissions"` when `--permissions auto` is set.
- **pi driver**: honours `timeoutMs` by interrupting the in-process turn.
- **The audit gate reads only its own conclusion lines.** `computeValidateVerdict` requires both
  `### Overall fidelity:` and `### Audit status:` and consults the whole-body fidelity fallback only
  when the report talks about fidelity, so an audit-status line can no longer pass as a green fidelity
  verdict. The under-report screen matches the exact consolidation vocabulary (`### Overall gate:` and
  the three handoff phrases), never the bare ✅/⚠️/🔴 that every role template ships (REV-102).
- **The dashboards stop animating at 12 Hz while idle.** The spinner interval runs only while a
  turn/run is in flight, and the cycle dashboard's elapsed clock ticks once a second instead of
  every 80 ms.
- **Esc asks before aborting.** A single stray Esc used to end a paid-for live session; it now arms a
  two-step confirmation (any other key cancels), like `/quit`. The post-abort message no longer
  claims the sandbox was discarded: an interrupted iteration is parked for `/resume`.
- **Every subcommand owns its `--help`.** The global interception answered `huginn <cmd> --help`
  with the overview, leaving ten per-command help branches unreachable; `install` gained one.
- **`PLAN.md` is resolved case-insensitively** like `SPEC.md`/`ADR.md`.
- **`pendingChanges` lists files, not collapsed directories.** `git status --porcelain -uall` gives the
  deterministic commit a real scope for a brand-new folder.
- **`/draft` no longer truncates destructively**: the architect prompt reads the configured
  `specPath`/`adrPath`/`planPath` with a bounded read, a spec larger than the embedding bound is
  updated as a delta appended to the existing file, and ADR/plan prompts keep the document's
  structure index plus its recent tail instead of cutting the newest entries.
- **`SPEC.md`/`ADR.md` are resolved case-insensitively** when `--spec`/`--adr` are not passed.
- **Muninn MCP no longer pins `--project`** in user-global configs (`~/.claude.json`,
  `~/.codex/config.toml`, `~/.config/opencode/...`, the portable `~/.huginn/mcp.json`); only
  project-local files carry it.
- **Muninn indexing runs after a successful promotion**, not inside `COMMIT_ALL`, so a failed
  promotion cannot leave the durable symbol graph describing files that never reached the main tree.

### Documentation

- `AGENTS.md` §1–§4 and §6, `SPEC.md` (AC-40.2…AC-40.4, AC-57.1, the new `REQ-60`…`REQ-63` turn
  budget), `DESIGN.md` (§5 gate model, §5.1 turn table, runtime wiring) and the README describe the
  `DIAGNOSE` → `APPLY_FIX` flow, the per-phase sessions, the single-report `VALIDATE_STEP`, the
  on-demand judge, the `SPEC_AUDIT` cadence and the deterministic commit. `ADR.md` gains ADR-58
  (Muninn as the context engine) and ADR-59 (deterministic gates, on-demand judge); the README
  documents what the agent is told and `HUGINN_MEMORY`.

## 2.0.0-rc.4

Seventeen commits since `2.0.0-rc.3`, 40 files: `src` +1513/−176, `test` +178/−9,
docs +229/−29 (`ADR.md`, `AGENTS.md`, `DESIGN.md`, `README.md`, `SPEC.md`). Three engine
features land — memory-capped subprocesses, resumable interrupted iterations, and a
crash-aware `VERIFY` — alongside the live console's real focus model, a corrected account
of the step prompts in `AGENTS.md`, the fix that makes every clarifying question and every
option visible and answerable, the packaging fix that installs `@dahch/muninn` from npm,
and a scope wrapper that keeps signal deaths visible on every systemd version.

### Added

- **Memory-capped subprocesses.** Every agent prompt and every `Verification:` command now runs
  inside a transient `systemd-run --user --scope` with `MemoryMax` (default 70 % of RAM, clamped to
  2–12 GiB), `MemorySwapMax=4G` and `TasksMax=1024`, so a runaway build is killed inside its own
  cgroup instead of exhausting RAM and freezing the host. The cap is opt-out
  (`HUGINN_MEMORY_MAX=off`), tunable with `HUGINN_MEMORY_SWAP_MAX`/`HUGINN_TASKS_MAX`, and degrades
  to the previous plain spawn where no user systemd manager exists.
- **Resume the step that was interrupted.** An aborted iteration (Ctrl-C, `q`/`Esc`, an abort at a
  gate) no longer discards its sandbox: everything is committed into it and the worktree plus its
  branch stay on disk, with `state.resume` naming the step that was in flight. The next run reattaches
  that sandbox and restarts exactly that step — earlier steps keep their work, and the interrupted
  step is re-run rather than skipped past. The live hand-off (`live` → run) now only resets `.harness`
  when the plan on disk actually changed, so returning from a cycle keeps the progress. New `/resume`
  command and a `Resume Point` row in `/status` / `.harness/PROGRESS.md`.
- **Crash-aware `VERIFY`.** A verification command killed by a signal is reported as
  `CRASHED (SIGSEGV)` with a trusted "crash, not an assertion" note instead of `FAILED (exit 139)`,
  and the fix rounds are skipped: a driver/GPU crash is an environment failure, so huginn escalates to
  you (or aborts in `auto`/headless) instead of paying a thinker to "fix" the source.

### Fixed

- **Signal deaths survive the memory scope on every systemd version.** systemd 255 (the
  ubuntu-24.04 CI runner) reports a signalled payload of `systemd-run --scope` as exit `1`,
  so `VERIFY` saw an ordinary failure instead of a crash and would have paid the fix rounds.
  The scoped shell now runs the payload in a nested `sh -c` and exits with its `128+n`
  status; the wrapper carries no shell variables of its own, because older systemd expands
  `$…` in `ExecStart` differently and would erase them. It also sets `ulimit -c 0` (a scope
  rejects `LimitCORE=`), so a crashing fixture cannot leave a core dump for
  systemd-coredump and DrKonqi.
- **`@dahch/muninn` installs from npm.** The v0.1.0 tarball URL attached to the GitHub
  release started returning 404 (the asset moved), which broke `bun install --frozen-lockfile`
  in CI and the publish build. Now that the package ships on the registry, the dependency is
  `^0.1.0` and the lockfile resolves it from npm.
- **Every question and every option is visible and answerable.** The decision modal was a
  `flexShrink: 1` child under a hardcoded six-row reservation, so a question with several options was
  squashed by Yoga and the lower options were silently clipped. The modal now keeps its natural
  height (the conversation cards give up the space instead). A block carrying several questions is
  asked **one modal at a time** — with a `(2/3)` counter — and each answer is paired with its own
  question; previously only the first was shown behind a "+N more question(s)" line and the first
  answer was silently reused for every later question.
- **The audit-only QA step no longer rebuilds the workspace for coverage.** `ROLE_QA` and the
  `VALIDATE_STEP` qa task told the auditor to "run coverage report" while `auditOnlyGuardrails()`
  forbade coverage artifacts; the model resolved the contradiction by instrumenting and rebuilding
  the whole workspace (`cargo llvm-cov`) on top of the format/lint/build commands `VERIFY` runs
  later. The audit now reports the coverage the repository already publishes (or "not measured in
  audit mode"), runs one heavy command at a time, and is told never to build in `/tmp` — a
  RAM-backed `tmpfs` on Linux.
- **Live focus is real.** `Tab`/`Shift+Tab` cycle composer → conversation → agent stream (skipping a
  collapsed stream card) and the focused surface owns `↑`/`↓`/`PgUp`/`PgDn`; the arrow keys no longer
  jump to input history just because the draft is empty, so the conversation is scrollable while a
  history exists. `Tab` never appends a line to the chat, which used to build a wall of identical
  "panel is collapsed" notices.

## 2.0.0-rc.3

Thirteen commits since `2.0.0-rc.2`, 61 files: `src/engine` +1308/−92, `test` +538/−17,
`src/plan` +288/−1, `src/tui` +63/−19, docs +588/−1077 (`DESIGN.md` alone drops 1001 lines that now
live in [dahch/muninn](https://github.com/dahch/muninn)). Three features — the increment contract,
the deterministic `VERIFY` phase with atomic promotion, and native pi MCP — land on top of a TUI
correction pass (honest cycle outcome, reachable panels, a readable palette) and the packaging and
documentation fixes below.

### Added

- **Scrum-style increments.** Iterations are now planned, executed and persisted as vertical,
  testable slices. The plan prompts require `Goal`, `Acceptance criteria` and a fenced
  `Verification:` block; the parser feeds them to `EXECUTE`, `TEST_MODULE` and the QA audit, and a
  new deterministic `VERIFY` phase runs those commands in the sandbox and gates on their real exit
  codes (blocking + `FIX_VERIFY` on failure). Every profile runs it before `COMMIT_ALL`.
- **Atomic iteration checkpoint.** Before a sandbox is promoted, huginn commits anything
  `COMMIT_ALL` left uncommitted (`chore(iter-N): checkpoint — …`), so a successful increment can
  never be discarded silently. A dirty sandbox with zero commits is now a failed promotion that
  preserves the worktree, and stopping a run leaves the primary tree at the last promoted increment.
- **Tracked local changes are parked during promotion.** A tracked file with staged or unstaged
  modifications that the iteration also changes (the real `README.md` conflict) is backed up under
  `.huginn/promotion-backup/<stamp>/` with a `manifest.json`, reset to `HEAD`, and the iteration is
  promoted. A failed integration restores the content, mode and staged/unstaged index state. Partial
  staging and staged new files keep the fail-closed branch-preserving path.
- **Native pi MCP reporting.** The `RuntimePort` exposes `listMcpServers`/`mcpStatus`, the bridges
  forward them, and the pi driver lists `pi mcp list --json` (real state + tool counts) with
  `~/.pi/agent/mcp.json` and `<project>/.pi/mcp.json` as the config fallback. The badge no longer
  says `none` while pi has servers; it can report `🟢 2 connected (214 tools) · pi` or `⚪ 2 configured`.

### Changed

- `--no-verify` / `"verify": false` skips the plan's verification commands; plans without the
  increment sections still run (the phase passes with a note).
- The `MCP` badge distinguishes a failed server (`🟡 error`) from an unprobed one (`⚪ configured`)
  and reserves part of its poll budget for fast config discovery.
- The models are shown once, in the status header; the LIVE CONTEXT panel no longer repeats
  `thinker`/`executor` (two rows freed, and a test keeps them out).
- Re-tagging is safe now: the publish step skips when the version is already on npm, and the release
  job updates the existing page from the changelog instead of skipping it.

### Fixed

- **A failed cycle no longer says "Cycle completed!".** The live console now reads
  `CycleEngine.run()`'s outcome: an error/abort is reported as such, names the preserved sandbox
  branch, and does not emit a second `done (completed)` after the engine already failed. The
  post-cycle modal title is neutral (`CYCLE FINISHED`), so a promotion conflict cannot read as success.
- **The run dashboard's `AGENT OUTPUT` no longer hides the last phase report behind a blank stream
  row.** A buffer that only holds `""` is treated as "no stream" (matching the live view), so the
  report tail or the raven idle state is shown instead of an empty box.
- **Live Tab is no longer a silent no-op when the agent-output panel is collapsed.** The footer
  hides `[Tab] Focus` until there are two cards, and pressing Tab explains that the panel appears
  with stream content and that PgUp/PgDn scroll the conversation.
- **Muninn could not open its database in the published bundle.** `bun build` had baked the CI
  runner's absolute path (`/home/runner/…/better-sqlite3/build/Release/better_sqlite3.node`) into
  the native binding, so every installed copy reported Muninn as unavailable while a source checkout
  worked. `better-sqlite3` is now `--external` and a direct dependency, resolved at runtime.
- The dark palette's secondary text was ANSI `gray` (bright black, ~#7f7f7f) and nearly invisible on
  a dark terminal: `muted`/`system` are `#9aa5b1` and the border `#5b6572`.

### Docs

- `DESIGN.md` replaces the in-tree Muninn chapters (13-18) with pointers to the package's own
  design document, keeping only the wrapper surface and the two integration points; `ADR-54`
  (verified increments) and `ADR-55` (MCP through the port) are new, and `SPEC.md` gains `REQ-49`,
  `REQ-57`, `REQ-58` and `REQ-59`.
- The README now says what a gate actually guarantees — it is parsed, not read, and it can block —
  and how a receipt pins an iteration to its base commit, resulting commit and verified tree hash.

## 2.0.0-rc.2

**Renumbered from 3.0.0-rc.1.** No code changed in the renumbering. `1.2.0` is the last stable, the
`2.0.0-rc.1` line never shipped a final, and the SDK rewrite is one breaking change — so it lands on
`2.0.0` instead of skipping past a major that never existed. `3.0.0-rc.1` stays on npm as a
deprecated artifact until the account can unpublish it.

Two fixes since that prerelease:

- `huginn --version` answers instead of starting the live console.
- The model the engine asks for is the model that runs: `pi` switches per prompt with
  `session.setModel(model, { persist: false })`, `claude` passes it to each turn's query, and
  `codex` says it cannot (its SDK fixes the model per thread).

## 3.0.0-rc.1

The SDK rewrite. Huginn stops driving thirteen agent CLIs and starts executing the runtimes it can
actually control, saying out loud what each one can do.

### Breaking

- **Five runtimes instead of thirteen adapters.** The cycle executes `pi`, `opencode`, `codex`,
  `claude` or `generic`. The other eight targets (`agy`, `commandcode`, `devin`, `kimi`,
  `mcode`, `mimo`, `omp`, `qwen`) keep working through one configured `generic` driver and
  remain **provisioning targets** for `huginn setup`/`doctor` — but a stored config naming one of
  them now warns and falls back to auto-detection.
- **Muninn is a package.** The memory engine lives at
  [dahch/muninn](https://github.com/dahch/muninn) and is consumed as `@dahch/muninn`. The database
  and export paths are unchanged (`.huginn/muninn.db`, `.huginn/memories.jsonl`), and
  `huginn memory`/`check`/`mcp run` keep working as wrappers.
- **Model/MCP discovery is no longer wired for the eight generic targets**: their catalog is an
  explained empty list and the MCP panel falls back to config discovery. That is the honest answer,
  not a regression to fix.

### Added

- `RuntimePort` (`src/engine/agent/port.ts`) with explicit `RuntimeCapabilities`, typed events
  (`text`/`tool`/`permission`/`usage`/`error`/`done`), `interrupt()` and idempotent `close()`.
- A **conformance suite** every driver must pass; it fails any driver that claims more than it
  delivers.
- Native drivers: `pi` (in-process SDK, real session history, dynamic catalog), `codex` (persisted
  thread), `claude` (optional, external, never bundled — its SDK is not open source).
- `huginn runtime list [--check]`: which runtimes can execute the cycle, with their capabilities.
- `ci.yml`: typecheck, unit, integration and a build smoke on every push and pull request.

### Fixed

- Repository state is classified from exit codes and the filesystem, never from git's localised
  message: on a non-English locale every greenfield directory used to be refused.
- A git process killed by a signal is never reported as a clean empty success (the bug Bun exposed).
- `bun test` is scoped to `src/`, so the vitest-authored suites no longer run in bun's shared
  process and leak `process.exitCode` between files.

### Notes

- This is a release candidate. The final 3.0.0 follows the first field reports; the interfaces above
  are expected to hold, but the runtime list is the contract, not the implementation.
- Muninn is pinned to its `v0.1.0` release asset while npm publishing is unavailable; it switches
  to `^0.1.0` in 3.0.1 once the package is on the registry.
