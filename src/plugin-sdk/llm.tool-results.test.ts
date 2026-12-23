import { expectTypeOf, it } from "vitest";
import type { Agent, AgentOptions, StreamFn } from "./agent-core.js";
import type {
  ApiProvider,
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
