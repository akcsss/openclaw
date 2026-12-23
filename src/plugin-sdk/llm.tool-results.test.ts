import { expectTypeOf, it } from "vitest";
import type {
  Agent,
  AgentOptions,
  runAgentLoop,
  buildSessionContext,
  AgentEvent,
  AgentMessage,
  AgentTool,
  AgentToolResult,
  AfterToolCallContext,
  StreamFn,
} from "./agent-core.js";
import type {
  ApiProvider,
  transformMessages,
  AssistantMessageEventStreamContract,
  Context,
  ImageContent,
  Message,
  Model,
  SimpleStreamOptions,
  StreamFunction,
  StreamOptions,
  TextContent,
  ToolResultMessage,
} from "./llm.js";

it("keeps standard SDK contexts exhaustively readable as text and images for tool results", () => {
  type Block = TextContent | ImageContent;
  expectTypeOf<ToolResultMessage["content"]>().toEqualTypeOf<Block[]>();
  expectTypeOf<Extract<Message, { role: "toolResult" }>["content"]>().toEqualTypeOf<Block[]>();
  expectTypeOf<
    Extract<Context["messages"][number], { role: "toolResult" }>["content"]
  >().toEqualTypeOf<Block[]>();
});

it("accepts stream callbacks annotated with the SDK context", () => {
  type Stream = (
    model: Model,
    context: Context,
    options?: StreamOptions,
  ) => AssistantMessageEventStreamContract;
  type AgentStream = (
    model: Model,
    context: Context,
    options?: SimpleStreamOptions,
  ) => ReturnType<StreamFn>;
  expectTypeOf<Stream>().toExtend<StreamFunction>();
  expectTypeOf<Stream>().toExtend<ApiProvider["stream"]>();
  expectTypeOf<Stream>().toExtend<ApiProvider["streamSimple"]>();
  expectTypeOf<AgentStream>().toExtend<StreamFn>();
  expectTypeOf<AgentStream>().toExtend<AgentOptions["streamFn"]>();
  expectTypeOf<AgentStream>().toExtend<Agent["streamFn"]>();
});

it("composes SDK message transforms and agent callbacks with standard tool results", () => {
  type Result = Extract<AgentMessage, { role: "toolResult" }>;
  type Completed = Extract<AgentEvent, { type: "turn_end" }>;
  type Listener = Parameters<Agent["subscribe"]>[0];
  type After = NonNullable<AgentOptions["afterToolCall"]>;
  expectTypeOf<ReturnType<typeof transformMessages>>().toExtend<Context["messages"]>();
  expectTypeOf<ReturnType<typeof buildSessionContext>["messages"]>().toExtend<AgentMessage[]>();
  expectTypeOf<Awaited<ReturnType<typeof runAgentLoop>>>().toExtend<AgentMessage[]>();
  expectTypeOf<Parameters<Parameters<typeof runAgentLoop>[3]>[0]>().toExtend<AgentEvent>();
  expectTypeOf<Result>().toExtend<ToolResultMessage>();
  expectTypeOf<Completed["toolResults"]>().toExtend<ToolResultMessage[]>();
  expectTypeOf<AfterToolCallContext["result"]>().toExtend<AgentToolResult<unknown>>();
  expectTypeOf<Parameters<After>[0]["result"]>().toExtend<AgentToolResult<unknown>>();
  expectTypeOf<Parameters<Listener>[0]>().toExtend<AgentEvent>();
  expectTypeOf<Agent["state"]["messages"]>().toExtend<AgentMessage[]>();
  expectTypeOf<Awaited<ReturnType<Agent["convertToLlm"]>>>().toExtend<Message[]>();
});

it("keeps SDK tools assignable in tool callbacks, turn updates and continuations", () => {
  type Loop = Parameters<typeof runAgentLoop>[2];
  type Hook = "beforeToolCall" | "resolveDeferredTool" | "afterToolCall" | "afterToolOutcome";
  type Callback = NonNullable<
    | AgentOptions[Hook | "prepareNextTurnWithContext"]
    | Loop[Hook | "prepareNextTurn" | "shouldStopAfterTurn"]
  >;
  type Prepare = NonNullable<
    AgentOptions["prepareNextTurn" | "prepareNextTurnWithContext"] | Loop["prepareNextTurn"]
  >;
  type Turn = NonNullable<Awaited<ReturnType<Prepare>>>;
  type Continue = NonNullable<Turn["prepareContinuation"]>;
  type CallbackContext = Parameters<Callback>[0]["context"];
  expectTypeOf<CallbackContext["tools"]>().toExtend<AgentTool[] | undefined>();
  expectTypeOf<CallbackContext["messages"]>().toExtend<AgentMessage[]>();
  expectTypeOf<NonNullable<Turn["context"]>>().toExtend<CallbackContext>();
  expectTypeOf<Parameters<Continue>[0]>().toExtend<CallbackContext>();
  expectTypeOf<Awaited<ReturnType<Continue>>["tools"]>().toExtend<AgentTool[] | undefined>();
});
