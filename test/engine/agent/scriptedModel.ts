import {
  Message,
  Model,
  ModelContentBlockDeltaEvent,
  ModelContentBlockStartEvent,
  ModelContentBlockStopEvent,
  ModelMessageStartEvent,
  ModelMessageStopEvent,
  ModelMetadataEvent,
  type BaseModelConfig,
  type ModelStreamEvent,
  type StreamOptions,
} from "@strands-agents/sdk";

/**
 * A provider that replays a script, so the SDK's **real** agent loop can be driven
 * offline.
 *
 * Only the model is replaced; the loop, the tool registry, the intervention
 * pipeline and the structured-output machinery all run for real. That is what makes
 * a test of the native runtime meaningful without a network or a bill.
 */
export type ScriptedTurn =
  | { kind: "tool"; name: string; input: unknown }
  | { kind: "text"; text: string }
  /**
   * Prose **then** a tool call in one turn, which is what a real model emits when
   * it narrates before acting. A plain `text` turn ends the loop, so the only way
   * to script "said something, used a tool, said more" is this shape.
   */
  | { kind: "textAndTool"; text: string; name: string; input: unknown }
  | { kind: "structured"; value: unknown };

export class ScriptedModel extends Model<BaseModelConfig> {
  private index = 0;
  /** Every request the loop made, in order, so a test can assert on the prompt. */
  readonly seenMessages: Message[][] = [];
  constructor(
    private readonly turns: ScriptedTurn[],
    private readonly usage = { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
  ) {
    super();
  }
  private config: BaseModelConfig = { modelId: "scripted" };
  updateConfig(modelConfig: BaseModelConfig): void {
    this.config = { ...this.config, ...modelConfig };
  }
  getConfig(): BaseModelConfig {
    return this.config;
  }
  async *stream(messages: Message[], _options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    this.seenMessages.push(messages);
    // Past the script the model answers with text and stops asking for tools.
    // Repeating the last turn forever would keep the loop spinning — which is
    // exactly what a scripted provider must never do.
    const turn: ScriptedTurn = this.turns[this.index] ?? { kind: "text", text: "(scripted end)" };
    this.index += 1;
    yield new ModelMessageStartEvent({ type: "modelMessageStartEvent", role: "assistant" });
    yield new ModelMetadataEvent({ type: "modelMetadataEvent", usage: this.usage });
    if (turn.kind === "textAndTool") {
      // Prose first, then the tool call, in the same assistant turn — the shape a
      // real model produces when it narrates before acting.
      yield new ModelContentBlockStartEvent({ type: "modelContentBlockStartEvent" });
      yield new ModelContentBlockDeltaEvent({
        type: "modelContentBlockDeltaEvent",
        delta: { type: "textDelta", text: turn.text },
      });
      yield new ModelContentBlockStopEvent({ type: "modelContentBlockStopEvent" });
      yield new ModelContentBlockStartEvent({
        type: "modelContentBlockStartEvent",
        start: { type: "toolUseStart", name: turn.name, toolUseId: `tu-${this.index}` },
      });
      yield new ModelContentBlockDeltaEvent({
        type: "modelContentBlockDeltaEvent",
        delta: { type: "toolUseInputDelta", input: JSON.stringify(turn.input) },
      });
      yield new ModelContentBlockStopEvent({ type: "modelContentBlockStopEvent" });
      yield new ModelMessageStopEvent({ type: "modelMessageStopEvent", stopReason: "toolUse" });
      return;
    }
    if (turn.kind === "tool" || turn.kind === "structured") {
      const name = turn.kind === "tool" ? turn.name : "strands_structured_output";
      const input = turn.kind === "tool" ? turn.input : turn.value;
      yield new ModelContentBlockStartEvent({
        type: "modelContentBlockStartEvent",
        start: { type: "toolUseStart", name, toolUseId: `tu-${this.index}` },
      });
      yield new ModelContentBlockDeltaEvent({
        type: "modelContentBlockDeltaEvent",
        delta: { type: "toolUseInputDelta", input: JSON.stringify(input) },
      });
      yield new ModelContentBlockStopEvent({ type: "modelContentBlockStopEvent" });
      yield new ModelMessageStopEvent({ type: "modelMessageStopEvent", stopReason: "toolUse" });
      return;
    }
    yield new ModelContentBlockStartEvent({ type: "modelContentBlockStartEvent" });
    yield new ModelContentBlockDeltaEvent({
      type: "modelContentBlockDeltaEvent",
      delta: { type: "textDelta", text: turn.text },
    });
    yield new ModelContentBlockStopEvent({ type: "modelContentBlockStopEvent" });
    yield new ModelMessageStopEvent({ type: "modelMessageStopEvent", stopReason: "endTurn" });
  }
}
