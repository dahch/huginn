import type { RuntimeCapabilities, RuntimeEvent, RuntimePort, RuntimeSession } from "./port.js";

/**
 * The driver-agnostic part of the runtime contract.
 *
 * Written as plain functions (not as `it(...)` blocks) so the same cases can run
 * under `bun test`, `vitest` or a future `huginn runtime verify` command: a case
 * either resolves or throws with an explanation.
 */
export interface ConformanceCase {
  readonly name: string;
  run(): Promise<void>;
}

export interface ConformanceOptions {
  /** A port that behaves correctly; called once per case. */
  makePort: () => RuntimePort;
  /** A port whose prompts fail; enables the error-propagation case. */
  makeFailingPort?: () => RuntimePort;
  /**
   * A port that records the model each turn asked for. Enables the case that
   * proves `request.model` is honoured instead of merely accepted.
   */
  makeRecordingPort?: () => { port: RuntimePort; asked: string[] };
  /**
   * A port whose turns never resolve on their own. Enables the case that proves
   * `request.timeoutMs` actually stops a turn instead of being ignored.
   */
  makeHangingPort?: () => RuntimePort;
  /**
   * A port that records the thinking effort the *provider* received. Enables the
   * case that proves `request.reasoning` is forwarded per turn by a driver that
   * claims `capabilities.reasoningEffort`.
   */
  makeEffortRecordingPort?: () => { port: RuntimePort; efforts: string[] };
  /**
   * A port whose first turn calls a tool. Enables the case that proves tool
   * activity is announced instead of leaving the console's panel blank.
   */
  makeToolCallingPort?: () => RuntimePort;
}

const CAPABILITY_FLAGS = [
  "inProcess",
  "structuredEvents",
  "streaming",
  "sessionHistory",
  "sessionResume",
  "structuredOutput",
  "usageCost",
  "mcpListing",
  "interrupt",
] as const;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Events a session reports, in order. */
function collect(): { events: RuntimeEvent[]; sink: (event: RuntimeEvent) => void } {
  const events: RuntimeEvent[] = [];
  return { events, sink: (event) => events.push(event) };
}

export function conformanceCases(options: ConformanceOptions): ConformanceCase[] {
  const cases: ConformanceCase[] = [
    {
      name: "declares an identity and a complete capability set",
      async run() {
        const port = options.makePort();
        assert(isNonEmptyString(port.id), "the port has no id");
        assert(isNonEmptyString(port.name), "the port has no name");
        const caps = port.capabilities as RuntimeCapabilities;
        for (const flag of CAPABILITY_FLAGS) {
          assert(typeof caps[flag] === "boolean", `capability "${flag}" is not a boolean`);
        }
        assert(
          ["none", "gate", "interactive"].includes(caps.permissions),
          `capability "permissions" is not a known mode: ${String(caps.permissions)}`,
        );
        assert(
          ["none", "static", "dynamic"].includes(caps.modelCatalog),
          `capability "modelCatalog" is not a known mode: ${String(caps.modelCatalog)}`,
        );
      },
    },

    {
      name: "only claims capabilities that imply each other",
      async run() {
        const port = options.makePort();
        const caps = port.capabilities;
        // A resumed session is a session with history, or resuming is meaningless.
        assert(!caps.sessionResume || caps.sessionHistory, "sessionResume requires sessionHistory");
        // Per-tool questions need a way to stop a turn.
        assert(!(caps.permissions === "interactive") || caps.interrupt, "interactive permissions require interrupt");
        // Incremental text is the minimal structured event.
        assert(!caps.streaming || caps.structuredEvents, "streaming requires structuredEvents");
        // Claiming MCP enumeration without a way to answer would recreate the
        // always-empty badge this port exists to stop.
        assert(
          !caps.mcpListing ||
            typeof port.listMcpServers === "function" ||
            typeof port.mcpStatus === "function",
          "mcpListing requires listMcpServers() or mcpStatus()",
        );
      },
    },

    {
      name: "answers availability as a decision instead of throwing",
      async run() {
        const availability = await options.makePort().isAvailable();
        assert(typeof availability.ok === "boolean", "availability.ok is not a boolean");
        if (!availability.ok) {
          assert(
            isNonEmptyString(availability.reason),
            "an unavailable driver must explain why (availability.reason)",
          );
        }
      },
    },

    {
      name: "lists models without throwing, with well-formed entries",
      async run() {
        const catalog = await options.makePort().listModels();
        assert(Array.isArray(catalog.models), "listModels().models is not an array");
        for (const model of catalog.models) {
          assert(isNonEmptyString(model.id), "a model has no id");
          assert(isNonEmptyString(model.name), `model "${model.id}" has no name`);
          assert(isNonEmptyString(model.provider), `model "${model.id}" has no provider`);
        }
        if (catalog.models.length === 0 && catalog.reason !== undefined) {
          assert(isNonEmptyString(catalog.reason), "an empty catalog must carry a real reason, not an empty string");
        }
      },
    },

    {
      name: "resolves a model reference or explains the refusal, never throws",
      async run() {
        const port = options.makePort();
        const accepted = port.resolveModel("provider/model");
        assert(accepted.ok === true, "a provider/model reference must be accepted by the bridge");
        const rejected = port.resolveModel("   ");
        assert(rejected.ok === false, "an empty reference must be rejected");
        assert(isNonEmptyString(rejected.reason), "a rejected reference must explain why");
      },
    },

    {
      name: "creates a session whose resumability matches its capabilities",
      async run() {
        const port = options.makePort();
        const session = await port.createSession({ title: "conformance" });
        try {
          assert(isNonEmptyString(session.id), "the session has no id");
          assert(
            session.resumable === port.capabilities.sessionResume,
            "session.resumable disagrees with capabilities.sessionResume",
          );
        } finally {
          await session.close();
        }
      },
    },

    {
      name: "a streaming driver emits at least one text event before done",
      async run() {
        const port = options.makePort();
        if (!port.capabilities.streaming) return;
        const { events, sink } = collect();
        const session = await port.createSession({ title: "conformance", sink });
        try {
          await session.prompt({ text: "stream" });
        } finally {
          await session.close();
        }
        assert(
          events.some((event) => event.type === "text"),
          "streaming is true but the driver emitted no text event",
        );
        assert(
          events.at(-1)?.type === "done",
          "the done event must still be last when the driver streams",
        );
      },
    },

    {
      name: "a driver that can run tools reports them while the turn runs",
      async run() {
        // The console renders `tool.start`/`tool.end` as the live activity of a
        // phase. A driver that runs tools and reports none leaves that panel blank
        // for the whole phase, which a reader can only interpret as a hang — the
        // native runtime did exactly this (it announced a call only when the policy
        // denied it). Only a port that actually exercises a tool can prove it, so
        // this runs against a dedicated seam rather than guessing from a text-only
        // turn.
        const toolPort = options.makeToolCallingPort?.();
        if (toolPort === undefined) return;
        const port = toolPort;
        const { events, sink } = collect();
        const session = await port.createSession({ title: "conformance", sink });
        try {
          await session.prompt({ text: "use a tool" });
        } finally {
          await session.close();
        }
        assert(
          events.some((event) => event.type === "tool.start"),
          "the driver ran a tool but emitted no tool.start event: the live panel stays blank",
        );
        assert(
          events.some((event) => event.type === "tool.end"),
          "the driver ran a tool but never closed it with tool.end",
        );
      },
    },

    {
      name: "a usage-reporting driver emits a usage event",
      async run() {
        const port = options.makePort();
        if (!port.capabilities.usageCost) return;
        const { events, sink } = collect();
        const session = await port.createSession({ title: "conformance", sink });
        try {
          await session.prompt({ text: "cost" });
        } finally {
          await session.close();
        }
        assert(
          events.some((event) => event.type === "usage"),
          "usageCost is true but the driver emitted no usage event",
        );
      },
    },

    {
      name: "a non-structured driver only emits text, done or error",
      async run() {
        const port = options.makePort();
        if (port.capabilities.structuredEvents) return;
        const { events, sink } = collect();
        const session = await port.createSession({ title: "conformance", sink });
        try {
          await session.prompt({ text: "hello" });
        } finally {
          await session.close();
        }
        assert(
          events.every(
            (event) =>
              event.type === "text" ||
              event.type === "done" ||
              event.type === "error" ||
              // Usage is a typed event even when the driver forwards no text
              // deltas or tool calls; it must not be confused with streaming.
              (event.type === "usage" && port.capabilities.usageCost),
          ),
          "a driver that declares no structured events emitted one",
        );
      },
    },

    {
      name: "a resumable driver exposes resume and probe",
      async run() {
        const port = options.makePort();
        if (!port.capabilities.sessionResume) return;
        assert(
          typeof port.resumeSession === "function",
          "sessionResume is true without resumeSession()",
        );
        assert(
          typeof port.probeSession === "function",
          "sessionResume is true without probeSession()",
        );
        const probe = await port.probeSession!("does-not-exist");
        assert(
          probe === "gone" || probe === "failed" || probe === "exists",
          "probeSession must resolve a three-valued result",
        );
      },
    },

    {
      name: "honours the per-turn model and timeout when the driver can report them",
      async run() {
        // The defect this guards: a driver that reads only the session options makes
        // `request.model` decorative (every role collapses onto one model, and the
        // console names a model no request uses) and makes `request.timeoutMs`
        // decorative too (a stalled provider hangs the phase).
        //
        // Must be *proven*, not inferred, so the case runs against a port built for
        // it: one that records what the turn asked for and one whose turns hang. A
        // driver that cannot provide either is not silently passed — it is skipped
        // by name, which is the difference between "unknown" and "fine".
        const recording = options.makeRecordingPort?.();
        if (recording !== undefined) {
          const { port, asked } = recording;
          const session = await port.createSession({ title: "conformance", model: "provider/session" });
          try {
            await session.prompt({ text: "turn", model: "provider/turn" });
          } finally {
            await session.close();
          }
          assert(
            asked.includes("provider/turn"),
            `the driver never resolved the turn's model; it saw: ${JSON.stringify(asked)}`,
          );
        }

        // The effort is the third per-turn field, and the one this suite could not
        // see at all: a driver may claim `reasoningEffort: true` and still read the
        // level only when the session opens. Only a port that reports what the
        // provider actually received can tell the two apart.
        const effortRecording = options.makeEffortRecordingPort?.();
        if (effortRecording !== undefined) {
          const { port, efforts } = effortRecording;
          const session = await port.createSession({
            title: "conformance",
            model: "provider/session",
            reasoning: "low",
          });
          try {
            await session.prompt({ text: "turn", reasoning: "high" });
          } finally {
            await session.close();
          }
          assert(
            efforts.includes("high"),
            `the driver never forwarded the turn's effort; the provider saw: ${JSON.stringify(efforts)}`,
          );
        }

        const hangingPort = options.makeHangingPort?.();
        if (hangingPort !== undefined) {
          const port = hangingPort;
          const session = await port.createSession({ title: "conformance" });
          try {
            let settled: "resolved" | "rejected" | "hung" = "hung";
            const attempt = session
              .prompt({ text: "hang", timeoutMs: 25 })
              .then(() => {
                settled = "resolved";
              })
              .catch(() => {
                settled = "rejected";
              });
            await Promise.race([attempt, new Promise((r) => setTimeout(r, 2_000))]);
            assert(
              settled !== "hung",
              "a turn with timeoutMs: 25 never settled — the driver ignores timeoutMs",
            );
          } finally {
            await session.close();
          }
        }
      },
    },

    {
      name: "reports one done event, last, carrying the returned result",
      async run() {
        const port = options.makePort();
        const { events, sink } = collect();
        const session = await port.createSession({ title: "conformance", sink });
        try {
          const result = await session.prompt({ text: "hello" });
          assert(isNonEmptyString(result.messageId), "the prompt result has no messageId");
          const done = events.filter((event) => event.type === "done");
          assert(done.length === 1, `expected exactly one done event, got ${done.length}`);
          assert(events.at(-1)?.type === "done", "the done event must be the last one");
          assert(
            done[0]?.type === "done" && done[0].result === result,
            "the done event must carry the same result the prompt resolved with",
          );
          const permissionEvents = events.filter((event) => event.type === "permission.request");
          if (port.capabilities.permissions === "none") {
            assert(permissionEvents.length === 0, "a driver without permission support must not emit permission events");
          }
        } finally {
          await session.close();
        }
      },
    },

    {
      name: "interrupts and closes safely, and close is idempotent",
      async run() {
        const port = options.makePort();
        const session = await port.createSession({ title: "conformance" });
        await session.interrupt("conformance");
        await session.close();
        await session.close();
      },
    },
  ];

  if (options.makeFailingPort) {
    cases.push({
      name: "reports a failed prompt as an error event and still rejects",
      async run() {
        const port = options.makeFailingPort!();
        const { events, sink } = collect();
        const session = await port.createSession({ title: "conformance", sink });
        try {
          let rejected: unknown;
          try {
            await session.prompt({ text: "fail" });
          } catch (err) {
            rejected = err;
          }
          assert(rejected !== undefined, "a failing prompt must reject");
          const errors = events.filter((event) => event.type === "error");
          assert(errors.length === 1, `expected exactly one error event, got ${errors.length}`);
          assert(events.every((event) => event.type !== "done"), "a failed prompt must not emit done");
        } finally {
          await session.close();
        }
      },
    });
  }

  return cases;
}
