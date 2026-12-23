import type {
  AssistantMessage,
  AssistantMessageEvent,
  ImageContent,
  NativeMessage as Message,
  Model,
  ModelThinkingLevel,
  PreparedSystemPrompt,
  SimpleStreamOptions,
  StreamFn as LlmStreamFn,
  TextContent,
  Tool,
  ToolResultMessage,
} from "@openclaw/llm-core";
import type { Static, TSchema } from "typebox";
import type { ToolInterruptions } from "./tool-interruption.js";
import type { ToolRepeatState, ToolRepeatVerdict } from "./tool-repeat-guard.js";

export type StreamFn = LlmStreamFn;

export type ToolExecutionMode = "sequential" | "parallel";

export type QueueMode = "all" | "one-at-a-time";

export type AgentToolCall = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;

export interface BeforeToolCallResult {
  block?: boolean;
  reason?: string;
}

export interface DeferredToolCallContext<R extends ToolResultMessage = ToolResultMessage> {
  assistantMessage: AssistantMessage;
  toolCall: AgentToolCall;
  context: AgentContext<R>;
}

export interface AfterToolCallResult<R extends ToolResultMessage = ToolResultMessage> {
  content?: R["content"];
  details?: unknown;
  isError?: boolean;
  terminate?: boolean;
}

export interface BeforeToolCallContext<
  R extends ToolResultMessage = ToolResultMessage,
> extends DeferredToolCallContext<R> {
  args: unknown;
}

export interface AfterToolCallContext<
  R extends ToolResultMessage = ToolResultMessage,
> extends BeforeToolCallContext<R> {
  result: AgentToolResult<unknown, R>;
  isError: boolean;
}

export type ToolPreExecutionErrorKind = "argument-validation" | "unknown-tool";

export interface AfterToolOutcomeContext<
  R extends ToolResultMessage = ToolResultMessage,
> extends AfterToolCallContext<R> {
  executionStarted: boolean;
  errorKind?: ToolPreExecutionErrorKind;
}

export interface ShouldStopAfterTurnContext<R extends ToolResultMessage = ToolResultMessage> {
  message: AssistantMessage;
  toolResults: R[];
  context: AgentContext<R>;
  newMessages: AgentMessage<R>[];
}

export type AgentLoopContinuationUpdate<R extends ToolResultMessage = ToolResultMessage> = Pick<
  AgentContext<R>,
  "systemPrompt" | "tools"
>;

export interface AgentLoopTurnUpdate<R extends ToolResultMessage = ToolResultMessage> {
  stop?: boolean;
  prepareContinuation?: (
    context: AgentContext<R>,
  ) => AgentLoopContinuationUpdate<R> | Promise<AgentLoopContinuationUpdate<R>>;
  context?: AgentContext<R>;
  model?: Model;
  thinkingLevel?: ThinkingLevel;
}

export interface PrepareNextTurnContext<
  R extends ToolResultMessage = ToolResultMessage,
> extends ShouldStopAfterTurnContext<R> {}

export interface AgentLoopConfig<
  R extends ToolResultMessage = ToolResultMessage,
> extends SimpleStreamOptions {
  repetitionGuard?: "standard" | "aggressive";
  /** @internal Call-scoped cancellation owned by the active Agent. */
  toolInterruptions?: ToolInterruptions;
  model: Model;
  thinkingLevel?: ThinkingLevel;

  convertToLlm: (
    messages: AgentMessage<R>[],
  ) => AgentLlmMessage<R>[] | Promise<AgentLlmMessage<R>[]>;

  transformContext?: (
    messages: AgentMessage<R>[],
    signal?: AbortSignal,
  ) => Promise<AgentMessage<R>[]>;

  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;

  shouldStopAfterTurn?: (context: ShouldStopAfterTurnContext<R>) => boolean | Promise<boolean>;

  prepareNextTurn?: (
    context: PrepareNextTurnContext<R>,
  ) => AgentLoopTurnUpdate<R> | undefined | Promise<AgentLoopTurnUpdate<R> | undefined>;

  getSteeringMessages?: () => Promise<AgentMessage<R>[]>;

  getFollowUpMessages?: () => Promise<AgentMessage<R>[]>;

  consumeQueuedMessageCancellation?: (message: AgentMessage<R>) => boolean;

  toolExecution?: ToolExecutionMode;

  beforeToolCall?: (
    context: BeforeToolCallContext<R>,
    signal?: AbortSignal,
  ) => Promise<BeforeToolCallResult | undefined>;

  /**
   * @internal OpenClaw-owned turn completion. Runs once after every tool call from one
   * assistant message has settled; returning true ends the turn even when not every
   * result asked to terminate. Not a plugin or session SDK hook.
   */
  completesToolTurn?: (context: {
    message: AssistantMessage;
    toolResults: R[];
    terminalToolCallIds: ReadonlySet<string>;
    inputScope: object;
  }) => boolean;

  toolRepeatGuard?: boolean;

  /** @internal Preserves the repeat streak across Agent.continue() retries. */
  toolRepeatState?: ToolRepeatState;

  /** @internal Host diagnostics for each repeat note or stop. */
  onToolRepeat?: (verdict: ToolRepeatVerdict) => void;

  resolveDeferredTool?: (
    context: DeferredToolCallContext<R>,
    signal?: AbortSignal,
  ) => Promise<LoopTool<R> | undefined> | LoopTool<R> | undefined;

  afterToolCall?: (
    context: AfterToolCallContext<R>,
    signal?: AbortSignal,
  ) => Promise<AfterToolCallResult<R> | undefined>;

  afterToolOutcome?: (
    context: AfterToolOutcomeContext<R>,
    signal?: AbortSignal,
  ) => Promise<AfterToolCallResult<R> | undefined>;
}

export type ThinkingLevel = ModelThinkingLevel;

export interface BashExecutionMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode: number | undefined;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
  timestamp: number;
  excludeFromContext?: boolean;
}

export interface CustomMessage<T = unknown> {
  role: "custom";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  display: boolean;
  excludeFromContext?: boolean;
  details?: T;
  timestamp: number;
}

export interface BranchSummaryMessage {
  role: "branchSummary";
  summary: string;
  fromId: string;
  timestamp: number;
}

export interface CompactionSummaryMessage {
  role: "compactionSummary";
  summary: string;
  tokensBefore: number;
  timestamp: number | string;
  tokensAfter?: number;
  firstKeptEntryId?: string;
  details?: unknown;
}

export interface CustomAgentMessages {
  bashExecution: BashExecutionMessage;
  custom: CustomMessage;
  branchSummary: BranchSummaryMessage;
  compactionSummary: CompactionSummaryMessage;
}

export type AgentLlmMessage<R extends ToolResultMessage> = Exclude<Message, ToolResultMessage> | R;

export type AgentMessage<TResult extends ToolResultMessage = ToolResultMessage> =
  | AgentLlmMessage<TResult>
  | CustomAgentMessages[keyof CustomAgentMessages];

export interface AgentState<
  TTool extends AgentTool = AgentTool,
  R extends ToolResultMessage = ToolResultMessage,
> {
  systemPrompt: string;
  model: Model;
  thinkingLevel: ThinkingLevel;
  set tools(tools: TTool[]);
  get tools(): TTool[];
  set messages(messages: AgentMessage<R>[]);
  get messages(): AgentMessage<R>[];
  readonly isStreaming: boolean;
  readonly streamingMessage?: AgentMessage<R>;
  readonly pendingToolCalls: ReadonlySet<string>;
  readonly errorMessage?: string;
}

export interface AgentToolProgress {
  text: string;
  visibility: "channel";
  privacy: "public";
  id?: string;
}

export interface AgentToolResult<T, R extends ToolResultMessage = ToolResultMessage> {
  content: R["content"];
  details: T;
  progress?: AgentToolProgress;
  terminate?: boolean;
}

export interface StandardAgentToolResult<T> extends Omit<AgentToolResult<T>, "content"> {
  content: (TextContent | ImageContent)[];
}

type ToolUpdateCallback<TResult> = (partialResult: TResult) => void;

export type AgentToolUpdateCallback<T = unknown> = ToolUpdateCallback<AgentToolResult<T>>;
export type StandardAgentToolUpdateCallback<T = unknown> = ToolUpdateCallback<
  StandardAgentToolResult<T>
>;

export type ToolResultContentSource = "network";

interface AgentToolContract<TParameters extends TSchema, TResult> extends Tool<TParameters> {
  label: string;
  outputSchema?: TSchema;
  hideFromChannelProgress?: boolean;
  resultContentSource?: ToolResultContentSource;
  prepareArguments?: (args: unknown) => Static<TParameters>;
  execute: (
    toolCallId: string,
    params: Static<TParameters>,
    signal?: AbortSignal,
    onUpdate?: ToolUpdateCallback<TResult>,
  ) => Promise<TResult>;
  executionMode?: ToolExecutionMode;
  interruptible?: true | ((args: unknown) => boolean);
  repeatable?: ToolRepeatable;
}

type LoopTool<R extends ToolResultMessage> = AgentToolContract<
  TSchema,
  AgentToolResult<unknown, R>
>;

export type AgentTool<
  TParameters extends TSchema = TSchema,
  TDetails = unknown,
> = AgentToolContract<TParameters, AgentToolResult<TDetails>>;

export type StandardAgentTool<
  TParameters extends TSchema = TSchema,
  TDetails = unknown,
> = AgentToolContract<TParameters, StandardAgentToolResult<TDetails>>;

export type ToolRepeatableTarget = true | { readonly actions: readonly string[] };

export type ToolRepeatable =
  | ToolRepeatableTarget
  | {
      readonly dispatch: {
        readonly targets: Readonly<Record<string, ToolRepeatableTarget>>;
        readonly aliases: Readonly<Record<string, string>>;
      };
    };

export interface AgentContext<R extends ToolResultMessage = ToolResultMessage> {
  systemPrompt: string;
  preparedSystemPrompt?: PreparedSystemPrompt;
  messages: AgentMessage<R>[];
  tools?: LoopTool<R>[];
}

export type AgentEvent<TResult extends ToolResultMessage = ToolResultMessage> =
  | { type: "agent_start" }
  | { type: "agent_end"; messages: AgentMessage<TResult>[] }
  | { type: "turn_start" }
  | { type: "turn_end"; message: AssistantMessage; toolResults: TResult[] }
  | { type: "message_start"; message: AgentMessage<TResult> }
  | {
      type: "message_update";
      message: AssistantMessage;
      assistantMessageEvent: AssistantMessageEvent;
    }
  | { type: "message_end"; message: AgentMessage<TResult> }
  | {
      type: "tool_execution_start";
      toolCallId: string;
      toolName: string;
      args: unknown;
      hideFromChannelProgress?: boolean;
    }
  | {
      type: "tool_execution_update";
      toolCallId: string;
      toolName: string;
      args: unknown;
      partialResult: unknown;
      hideFromChannelProgress?: boolean;
    }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      assistantTurnId?: string;
      toolName: string;
      result: unknown;
      isError: boolean;
      executionStarted?: boolean;
      errorKind?: ToolPreExecutionErrorKind;
      hideFromChannelProgress?: boolean;
    };
