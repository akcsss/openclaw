import { runAgentLoop as runNativeLoop } from "../../packages/agent-core/src/agent-loop.js";
import type { AgentBoundary, AgentCallbacks } from "../../packages/agent-core/src/agent.js";
import { convertToLlm as convertNative } from "../../packages/agent-core/src/harness/messages.js";
import { buildSessionContext as buildNativeSessionContext } from "../../packages/agent-core/src/harness/session/session.js";
import type {
  AgentContext,
  AgentEvent,
  AgentLoopConfig,
  AgentMessage,
  DeferredToolCallContext,
  AfterToolCallContext,
  ShouldStopAfterTurnContext,
} from "../../packages/agent-core/src/types.js";
import { standardAgentTool } from "../agents/standard-agent-tool.js";
import {
  isStandardMessage,
  standardToolResult,
  standardStreamContext,
  type StandardMessage,
  type StandardToolResultMessage as Result,
  type ToolResultMessage,
} from "../llm/types.js";

type Message = AgentMessage<Result>;
type Event = AgentEvent<Result>;

function message(input: AgentMessage): Message {
  return input.role === "toolResult" ? standardToolResult(input) : input;
}
function messages(input: AgentMessage[]): Message[] {
  return input.every(
    (item): item is Message => item.role !== "toolResult" || isStandardMessage(item),
  )
    ? input
    : input.map(message);
}
function results(input: ToolResultMessage[]): Result[] {
  return input.every((item): item is Result => isStandardMessage(item))
    ? input
    : input.map(standardToolResult);
}
function hasToolContent(input: unknown): input is Pick<ToolResultMessage, "content" | "details"> {
  return (
    typeof input === "object" &&
    input !== null &&
    "content" in input &&
    Array.isArray(input.content)
  );
}
function event(input: AgentEvent): Event {
  switch (input.type) {
    case "agent_end":
      return { ...input, messages: messages(input.messages) };
    case "turn_end":
      return { ...input, toolResults: results(input.toolResults) };
    case "message_start":
    case "message_end":
      return Object.assign(input, { message: message(input.message) });
    case "tool_execution_update":
      if (hasToolContent(input.partialResult)) {
        input.partialResult = standardToolResult(input.partialResult);
      }
      return input;
    case "tool_execution_end":
      if (hasToolContent(input.result)) {
        input.result = standardToolResult(input.result);
      }
      return input;
    default:
      return input;
  }
}
function standardContext(input: AgentContext): AgentContext<Result> {
  return {
    ...input,
    messages: messages(input.messages),
    tools: input.tools?.map(standardAgentTool),
  };
}
function toolContext<T extends DeferredToolCallContext>(input: T) {
  return { ...input, context: standardContext(input.context) };
}
function outcome<T extends AfterToolCallContext>(input: T) {
  return { ...toolContext(input), result: standardToolResult(input.result) };
}
function turn(input: ShouldStopAfterTurnContext): ShouldStopAfterTurnContext<Result> {
  return {
    ...input,
    context: standardContext(input.context),
    newMessages: messages(input.newMessages),
    toolResults: results(input.toolResults),
  };
}
export function buildStandardSessionContext(...args: Parameters<typeof buildNativeSessionContext>) {
  const session = buildNativeSessionContext(...args);
  return { ...session, messages: messages(session.messages) };
}

function callbacks<T extends AgentCallbacks<Result>>(
  input: T,
): Omit<T, keyof AgentCallbacks<Result>> & AgentCallbacks<ToolResultMessage> {
  const {
    beforeToolCall,
    resolveDeferredTool,
    afterToolCall,
    afterToolOutcome,
    convertToLlm: convert,
    transformContext,
    prepareNextTurn,
    shouldStopAfterTurn,
    completesToolTurn,
    consumeQueuedMessageCancellation,
    ...rest
  } = input;
  const adapted: AgentCallbacks<ToolResultMessage> = {
    beforeToolCall:
      beforeToolCall &&
      ((ctx, signal) => {
        return beforeToolCall(toolContext(ctx), signal);
      }),
    resolveDeferredTool:
      resolveDeferredTool &&
      ((ctx, signal) => {
        return resolveDeferredTool(toolContext(ctx), signal);
      }),
    afterToolCall:
      afterToolCall &&
      ((ctx, signal) => {
        return afterToolCall(outcome(ctx), signal);
      }),
    afterToolOutcome:
      afterToolOutcome &&
      ((ctx, signal) => {
        return afterToolOutcome(outcome(ctx), signal);
      }),
    convertToLlm: (inputMessages) => convert(messages(inputMessages)),
    transformContext:
      transformContext &&
      ((inputMessages, signal) => transformContext(messages(inputMessages), signal)),
    prepareNextTurn:
      prepareNextTurn &&
      (async (ctx) => {
        const update = await prepareNextTurn(turn(ctx));
        if (!update) {
          return undefined;
        }
        const prepare = update.prepareContinuation;
        return {
          ...update,
          prepareContinuation: prepare && ((context) => prepare(standardContext(context))),
        };
      }),
    shouldStopAfterTurn:
      shouldStopAfterTurn &&
      ((ctx) => {
        return shouldStopAfterTurn(turn(ctx));
      }),
    completesToolTurn:
      completesToolTurn &&
      ((ctx) => {
        return completesToolTurn({ ...ctx, toolResults: results(ctx.toolResults) });
      }),
    consumeQueuedMessageCancellation:
      consumeQueuedMessageCancellation &&
      ((item) => consumeQueuedMessageCancellation(message(item))),
  };
  return { ...rest, ...adapted };
}

export const standardAgentBoundary: AgentBoundary<Result> = { callbacks, messages, message, event };

export function convertStandardAgentMessages(input: AgentMessage[]): StandardMessage[] {
  return standardStreamContext({ messages: convertNative(input) }).messages;
}

type NativeLoop = Parameters<typeof runNativeLoop>;

export async function runAgentLoop(
  prompts: Message[],
  context: AgentContext<Result>,
  config: AgentLoopConfig<Result>,
  emit: (event: Event) => void | Promise<void>,
  signal?: NativeLoop[4],
  streamFn?: NativeLoop[5],
  runtime?: NativeLoop[6],
): Promise<Message[]> {
  return messages(
    await runNativeLoop(
      prompts,
      context,
      callbacks(config),
      (input) => emit(event(input)),
      signal,
      streamFn,
      runtime,
    ),
  );
}
