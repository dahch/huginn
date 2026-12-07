# Runtimes

What can execute the cycle, what each one actually does on this machine, and what
is deliberately **not** supported. This file is the contract; `huginn runtime
list --check` prints the same declarations, and `bun run scripts/probe-runtimes.ts
--prompt` reproduces the evidence below.

A **runtime** executes a cycle. A **provisioning target** is where `huginn setup`
writes the Muninn MCP entry and the rules block; the two lists are not the same,
and conflating them is how a target without a driver came to look supported.

## The rule

**One runtime is huginn's own.** `native` owns the loop in process (ADR-77), so its
tool policy, its context retrieval and its per-call receipt ledger are huginn's
code rather than a promise a vendor makes. Every other runtime is a **guest**: it
executes the cycle, and huginn records what it could learn about it.

Only agents with a **real SDK** are kept as guest runtimes. A CLI wrapped in a
subprocess is not a runtime: it cannot report events, cannot answer a
permission, cannot resume, and every capability is a guess. The `generic` bridge
still exists for the seven CLI-only targets and is **deprecated**: it runs, but it
promises nothing beyond "a prompt went in and text came out".

## Supported runtimes

| Runtime | SDK | Declared capabilities | Verified here |
|---|---|---|---|
| `native` | `@strands-agents/sdk` 1.28.0, in-process | in-process, streaming, interactive permissions, structured output, usage, per-turn model **and effort**, interrupt, catalog:static (populated by discovery) | **verified end to end on 2026-12-06 through the real CLI**, with `commandcode/deepseek/deepseek-v4.1-flash`: `huginn run --agent native --profile lite` solved an increment in 50.6 s — EXECUTE with 9 tool calls, `bun test` green in VERIFY, deterministic commit, receipt v3 (`usage` 22,255 in / 867 out, `tools.counts {ok: 9}`). A `VALIDATE_STEP` phase over the same model returned `blocked` in the schema with verified findings, after reading the source and running the module. The policy refused writes to `/tmp/…` a model chose (`path-outside-workspace`), and one gap in it was found *by* this run and fixed: the protected-path check matched the absolute prefix, so a project living under `.harness/` refused every write. Also run against Ollama (`ollama/lfm3:homelab`) and, since ADR-79, against a local OpenAI-compatible server that served `context_length: 131072` and received the configured bearer key. Conformance 15/15 (the shared contract, including the cases that prove `request.model`, `request.timeoutMs` and the per-turn effort are honoured — see "Per-turn options" below), 195 focused unit cases across policy, tools, fs, verdict, provider config, selection, receipt and driver. **Not verified**: Anthropic/OpenAI/Google/Bedrock credentials, and the model-quality bank — see "Not measured yet" |
| `pi` | `@earendil-works/pi-coding-agent` 1.5.2, in-process | history, interrupt, dynamic catalog, MCP listing | **one turn works with an explicit model** (`commandcode/deepseek/deepseek-v4.1-flash` → `pong`). The SDK does **not** enumerate the providers declared in `~/.pi/agent/models.json`, so the catalog is empty and availability carries a note instead of a refusal |
| `codex` | `@openai/codex-sdk` 0.169.0 | history, **permissions: gate** | **one turn works out of the box** (`pong` in 4.1 s). No abort, no streaming, no approvals, no catalog |
| `qwen` | `@qwen-code/sdk` 0.1.33 (bundles its CLI) | history, interrupt, interactive permissions | **driver verified by contract + conformance, provider not verified here.** The SDK loads, but a real turn returns `401 Invalid 'Authorization' header or token` on this machine: there are no Qwen credentials configured. That message now reaches the caller verbatim instead of collapsing into "qwen failed" |
| `kimi` | `@moonshot-ai/kimi-agent-sdk` 0.1.8 (wire protocol to the Kimi CLI) | history, interrupt, interactive permissions | **driver verified by contract + conformance, provider not verified here.** `isLoggedIn()` is part of the probe *and* of `startTurn`, so a machine without credentials says "not logged in; run kimi login" instead of hanging until the timeout |
| `claude` | `@anthropic-ai/claude-agent-sdk` 0.3.325 (optional, external) | history, interrupt, interactive permissions | **driver verified by contract tests, provider not verified here.** `test/engine/agent/claudeSdk.test.ts` and `claudeContract.test.ts` prove the turn construction, text/done mapping, error propagation, per-prompt model and timeout, abort, and the `canUseTool` translation — all through the injected adapter, with no account and no CLI. The real round-trip is unverified on this machine because the CLI answers "Not logged in"; one `--prompt` with a signed-in account settles it |
| `opencode` | `@opencode-ai/sdk` 1.19.5 + `opencode serve` | history, resume, streaming, interactive permissions, dynamic catalog, usage, MCP, interrupt | **v2 verified end to end** against v2.3.0: bootstrap, Basic auth, session creation, the asynchronous prompt (`POST /api/session/{id}/prompt`) resolved through the event stream, text deltas reaching the sink and a `done` event, with tokens and cost captured. Permissions on v2 are **not exercised yet** — the response path is the SDK's, and no real permission prompt was triggered |

### The opencode v2 migration

What the probe established against `opencode v2.3.0`, and what the driver must do:

| Need | v1 (current driver) | v2 (target) |
|---|---|---|
| base path | `/global/*`, `/session` | `/api/*` |
| auth | none | HTTP Basic, user `opencode`, password printed on stdout |
| health | `GET /global/health` → JSON | `GET /api/session` (there is no health route; unknown paths answer the web app's HTML with 200) |
| sessions | `POST /session`, `POST /session/{id}/message` | `client.session.create` / `session.prompt` from the generated v2 SDK |
| providers/catalog | `/config/providers` | `GET /api/provider` |
| events | `GET /event` (SSE) | the v2 SDK's event stream |
| permissions | `onPermission` over SSE | `/api/permission` |

The bootstrap and the prompt path are done. The SDK's generated *paths* are
relative to the API root, so pointing the client at `/api` fixed sessions and
events; the prompt needed real work, because v2's POST returns the user message
immediately and the answer arrives as `session.text.delta` →
`session.text.ended` → `session.execution.succeeded`. `src/server/opencodeV2.ts`
subscribes first, prompts second and resolves on the execution event; the driver
also maps those frames into the console sink, so streaming is real on v2.

Still open on this runtime: permissions and questions were not exercised against
v2 (the response helper still uses the SDK's path), and a v1 server keeps the
blocking prompt through the same code with no password.

### Per-turn options: what a driver must honour

`RuntimePromptRequest` carries four per-turn decisions, and a driver that declares
the matching capability must honour them **per turn**, not only when the session
opens:

| Field | What it decides | Who honours it |
|---|---|---|
| `model` | the role's model (ADR-80: `thinker`, `executor`, `judge`) | every driver — `native` caches one built model per `reference+effort` and swaps `Agent.model` |
| `timeoutMs` | the wall clock for one turn | every driver that can abort; `native` races the SDK stream against a deadline, because the SDK's own `cancelSignal` is advisory and never interrupts a model stream |
| `reasoning` | the thinking effort for this turn | `native`, `opencode` and `codex` (`capabilities.reasoningEffort: true`); `qwen`/`kimi`/`claude`/`pi` declare `false` and ignore it |
| `agent` | opencode's built-in `build` agent | `opencode` only; every other driver ignores it **by contract** |

`directory` is the one field fixed at session creation: a turn that moved the
workspace would escape the policy the session was opened with.

The shared conformance suite (`src/engine/agent/conformance.ts`) enforces this.
Its cases cannot be proven from a text-only turn, so they run against optional
seams (`makeRecordingPort`, `makeHangingPort`, `makeEffortRecordingPort`,
`makeToolCallingPort`) and a driver that fails to wire the matching one is skipped
by name rather than passed. A driver that ignores `model`, `timeoutMs` or a
claimed `reasoningEffort` fails the suite.

Two consequences of honouring the contract per turn are worth stating, because they are
about the *native* driver's own state and not about the port:

- **A turn starts a clean conversation.** The SDK's `Agent` accumulates `messages` across
  `stream()` calls, and the engine retries a phase inside one session. Since `native`
  declares `sessionHistory: false` — huginn is the journal, a phase is one self-contained
  prompt — the driver clears that history at the start of every turn. Without it a retry
  replayed the previous attempt's assistant turn and its tool results, which is how a
  `REVIEW` that failed on an empty tool result failed four times with the same `toolUseId`.
- **An abandoned turn retires the agent.** The SDK clears its invocation lock in the stream
  generator's `finally`, and a generator parked on a provider that never answers cannot reach
  it: the next turn then fails with *"Agent is already processing an invocation"*. Asking the
  stream to close does not resolve either, so the driver replaces the `Agent` for the next
  turn, reusing the cached model and the same toolset and ledger. `agent.cancel()` is called
  first, so a turn still mid-loop stops at the SDK's own checkpoints.

## The guest runtimes

Everything below applies to a runtime that is **not** `native`. The difference is
not cosmetic: a guest keeps its own conversation, its own tools and its own
permission surface, so `filesystemIsolation` is `worktree` (pointed, not
contained) and the receipt carries no tool ledger.

| Guest | What huginn can promise about it |
|---|---|
| `opencode`, `pi`, `claude`, `codex`, `qwen`, `kimi` | the SDK-backed drivers; see the table above |
| `generic` | deprecated CLI bridge for the seven CLI-only provisioning targets |

## Selecting the native runtime

`native` is selectable **everywhere** a runtime can be (ADR-78): `--agent native` on `run`, `live`,
`init` and `config set`; `/agent native` in the console; and the live picker, which lists it first.
A machine with credentials but no agent CLI can use huginn on that alone — which is the practical
difference between "a runtime exists" and "a runtime is supported".

```sh
huginn config set --agent native          # persist it for the project
huginn live --agent native                # or for one session
/agent native                             # or switch inside the running console
```

What `huginn setup` does **not** do for it: write an MCP entry. The native runtime reads Muninn
through an in-process hook, so there is no config file to provision and none for `homeGuard` to
watch.

## Using the native runtime

```sh
# credential for whatever provider you point it at
export ANTHROPIC_API_KEY=…        # or OPENAI_API_KEY / DEEPSEEK_API_KEY / GOOGLE_API_KEY
export OLLAMA_BASE_URL=http://127.0.0.1:11434/v1   # a local server needs no key

huginn runtime list --check       # `native` answers available when a provider is usable
huginn run --agent native --executor ollama/qwen3-coder --profile lite
```

### Configuring a provider

The native runtime ships no provider of its own, so the provider table is data. Built-in presets
cover `anthropic`, `openai`, `google`, `bedrock`, `deepseek`, `commandcode` and `ollama`; anything
else is one entry in `.huginn/config.json` (or `~/.huginn/config.json`), OpenAI wire format by
default:

```json
{
  "agent": "native",
  "thinker": "acme/acme-large",
  "executor": "acme/acme-large",
  "providers": {
    "acme": {
      "baseUrl": "https://gateway.internal/v1",
      "format": "openai",
      "apiKeyEnv": "ACME_KEY"
    }
  }
}
```

| Field | Meaning |
|---|---|
| `baseUrl` | required; `https` or `http`; no `/models` suffix |
| `format` | `openai` (default), `anthropic`, `google`, `bedrock` |
| `apiKeyEnv` | the variable that carries the key — the recommended shape |
| `apiKey` | inline key, for a throwaway local gateway; prefer `apiKeyEnv` |
| `label` | what `runtime list` and the picker show |
| `models` | ids to offer when discovery is off or did not list them |
| `discoverModels` | `false` disables `GET /models` for this provider |
| `contextWindow` | a window to assume for its models when it reports none |
| `contextWindowByModel` | per-model windows, overriding `contextWindow` |

**Discovery is the default.** For every provider that can answer (keyless, or with a key present)
huginn asks `GET {baseUrl}/models` with the configured key and takes its answer as the catalog,
including the context window in every spelling a gateway is known to send (`context_length`,
`max_model_len`, `max_input_tokens`, `top_provider.context_length`, …). The resolved window is
passed to the model, so the picker, `doctor` and the loop agree on it. A model whose provider says
nothing uses `contextWindowByModel[<id>]` when it is declared, else the provider-wide
`contextWindow`; with neither it reports **no** window rather than a guess.

`huginn doctor` validates the block and names the failing path (`providers["gw"].baseUrl is
required`); a provider that was never declared fails a run with the declaration shape in the
message.

`commandcode` also
reads a key `pi` already stored, so a signed-in machine needs no export:

```sh
huginn run --agent native --executor commandcode/deepseek/deepseek-v4.1-flash --profile lite
```

The environment-only escape hatch survives for a setup that predates the config key:

```sh
export HUGINN_NATIVE_PROVIDERS=mygateway
export MYGATEWAY_BASE_URL=https://gateway.internal/v1
export MYGATEWAY_API_KEY=…
huginn run --agent native --executor mygateway/some-model
```

### The policy the native runtime enforces

`.huginn/policy.json` (optional) adds rules; the built-in ones always apply:

```json
{
  "denyCommands": ["npm publish"],
  "denySubstrings": ["--to prod"],
  "maxToolCallsPerPhase": 40
}
```

| Rule | What it refuses |
|---|---|
| workspace containment | any read or write whose path escapes the worktree, including through a planted symlink |
| read-only phase | `write_file`/`edit_file` during `SPEC_AUDIT`, `VALIDATE_STEP`, `SECURE_CHECK`, `REVIEW` |
| protected paths | `.git/hooks/`, `.git/config`, `.harness/` and `.huginn/state.json` — huginn's own, never the phase's |
| command denylist | privilege escalation, recursive deletes outside the workspace, `curl … \| sh`, `git push`, `git reset --hard`/`clean -f`/`checkout -- .`, `chmod 777` |
| tool budget | more than `maxToolCallsPerPhase` calls in one phase |
| permissions | `--permissions ask` asks before a write or a command; `deny` refuses without asking |

A malformed policy file stops the runtime with the parse error instead of running
with fewer rules than were written.

The agent's whole surface is six tools — `read_file`, `write_file`, `edit_file`,
`list_dir`, `search_files`, `run_command` — and every one of them goes through that policy before
it touches anything. Reads and listings are bounded (256 KiB / 2 000 lines / 400 entries, build
directories are never walked); `run_command` reuses the same hardened runner as `VERIFY` (64 KiB
capture, process-group kill on timeout, signal-vs-exit distinction) with a 15-minute ceiling.

### What the receipt proves, and what it does not

A native run writes `version: 3`, which adds `tools: { workspaceRoot, rules,
calls[], counts }`. `huginn report` prints it as a third lane and sorts denials
first. The block is **absent** for a guest run — "no calls" and "no ledger" are
different facts and the receipt never conflates them.

Still not proven by any receipt: that the model's *reasoning* was sound, that a
command a guest ran was what it reported, or that a write through `run_command`
(e.g. `echo x > /tmp/y`) stayed inside the workspace. Containment covers the tool
layer, not the shell.

### Not measured yet

The native runtime has **not** been run through the 59-cell bank in
`docs/DECISION-2026-11.md`, and no paid provider has been exercised. Until it is,
`native` is available and documented but not the default: `opencode` remains the
fallback when nothing is configured, exactly as before ADR-77.

### What the columns mean

- **history**: the session survives across prompts.
- **resume**: a stored session can be reopened by id.
- **streaming** / **events**: incremental text/tool events reach the console.
- **permissions**: the driver can ask before a tool runs (`ask`/`deny`).
- **catalog**: the driver can list models. Empty catalogs always carry a reason.
- **usage**: token/cost totals reported by the runtime.
- **interrupt**: a running turn can be aborted.
- **MCP**: the driver can enumerate MCP servers.

A capability that is not declared is not assumed: no surface waits for events a
runtime cannot emit.

## SDKs that exist upstream but are **not** integrated

| Agent | SDK | Status |
|---|---|---|
| `antigravity` | Python only | **Excluded by decision** (see above) |
| `antigravity` | Python only | **Excluded by decision.** Its SDK has no TypeScript distribution, and a Python bridge would add a second runtime language for one agent. Not a provisioning target either |
| `cursor`, `agy`, `commandcode`, `devin`, `mcode`, `mimo`, `omp` | none published | Provisioning targets only. `commandcode` is reachable **through** `pi`/`opencode` models, not as a runtime of its own |

Adding one of these means a new driver in `src/engine/agent/drivers/`, a
conformance run, and an entry in this table. It is not a configuration change.

## What is not supported, by design

- **`ask`/`deny` where the SDK has no channel.** `pi`, `codex` and the deprecated
  `generic` bridge fail closed when asked for `ask`/`deny` rather than pretending
  the flag was honoured. Codex is a **gate**, not a channel: its SDK accepts an
  `approvalPolicy` when the thread starts but has no callback, so the posture is
  declared up front and a question asked later cannot be answered. `pi`'s 1.5.2
  surface exposes no approval API at all — that is a gap in the SDK, not a choice. `claude`, `qwen`, `kimi` and `opencode` do answer: a
  `permission.request` event reaches the console and the decision goes back through
  `canUseTool` (claude, qwen) or `Turn.approve` (kimi).
- **Resume outside `opencode`.** No other SDK exposes enough to reopen a stored
  session; `sessionHistory` is not the same thing as `sessionResume`.
- **A filesystem sandbox.** Every driver declares `worktree`: the agent is
  *pointed* at the iteration worktree and nothing stops it writing under `$HOME`.
  `src/engine/homeGuard.ts` only reports what changed.
- **Model catalogs for codex and claude.** Their SDKs expose none; pass an
  explicit model id. An empty catalog with a reason is the contract.
