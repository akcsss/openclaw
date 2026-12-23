import { runAgentLoop as runNativeLoop } from "../../packages/agent-core/src/agent-loop.js";
import type { AgentBoundary, AgentCallbacks } from "../../packages/agent-core/src/agent.js";
import { convertToLlm as convertNative } from "../../packages/agent-core/src/harness/messages.js";
import { buildSessionContext as buildNativeSessionContext } from "../../packages/agent-core/src/harness/session/session.js";
import type {
  AgentContext,
  AgentEvent,
  AgentLoopConfig,
  AgentMessage,
  StandardAgentTool,
  DeferredToolCallContext,
  AfterToolCallContext,
  ShouldStopAfterTurnContext,
} from "../../packages/agent-core/src/types.js";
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
function hasStandardMessage(input: { message: AgentMessage }): input is { message: Message } {
  return input.message.role !== "toolResult" || isStandardMessage(input.message);
}
function event(input: AgentEvent): Event {
  switch (input.type) {
    case "agent_end":
      return { ...input, messages: messages(input.messages) };
    case "turn_end":
      return { ...input, toolResults: results(input.toolResults) };
    case "message_start":
    case "message_end":
      return hasStandardMessage(input) ? input : { ...input, message: message(input.message) };
    default:
      return input;
  }
}
function toolContext<T extends DeferredToolCallContext>(input: T) {
  return { ...input, context: { ...input.context, messages: messages(input.context.messages) } };
}
function outcome<T extends AfterToolCallContext>(input: T) {
  return { ...toolContext(input), result: standardToolResult(input.result) };
}
function turn(input: ShouldStopAfterTurnContext): ShouldStopAfterTurnContext<Result> {
  return {
    ...input,
    context: { ...input.context, messages: messages(input.context.messages) },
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
      ((ctx) => {
        return prepareNextTurn(turn(ctx));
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
  context: Omit<AgentContext<Result>, "tools"> & { tools?: StandardAgentTool[] },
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
