import { transformMessages as transformNativeMessages } from "@openclaw/ai/internal/shared";
import { standardStreamContext, type StandardMessage, type Api, type Model } from "../llm/types.js";

export type { ApiProvider } from "@openclaw/ai";
export { PROVIDER_MODEL_INPUT, resolveProviderContext } from "@openclaw/ai/provider-types";
export { resolveOpenAIRequestReasoning } from "../../packages/ai/src/providers/openai-request-reasoning.js";
export {
  resolveOpenAIModelReasoningEfforts,
  resolveOpenAIReasoningEffortMapping,
} from "../../packages/ai/src/providers/openai-reasoning-effort.js";
export { resolveOpenAIReasoningEffortMap } from "../../packages/ai/src/transports/openai-reasoning-compat.js";
export type {
  AudioContent,
  ProviderContext,
  ProviderModel,
  ProviderStreamFunction,
  ProviderStreamOptions as ProviderCallStreamOptions,
  VideoContent,
} from "@openclaw/ai/provider-types";
export {
  calculateCost,
  clampThinkingLevel,
  createToolArgumentPreviewSchedule,
  getApiProvider,
  getApiProviders,
  getEnvApiKey,
  parseStreamingJson,
  sanitizeSurrogates,
} from "@openclaw/ai/internal/runtime";
export {
  adjustMaxTokensForThinking,
  buildBaseOptions,
  clampReasoning,
} from "@openclaw/ai/internal/shared";

type TransformOptions<TApi extends Api> =
  Parameters<typeof transformNativeMessages<TApi>> extends [unknown, unknown, ...infer Options]
    ? Options
    : never;

export function transformMessages<TApi extends Api>(
  messages: StandardMessage[],
  model: Model<TApi>,
  ...options: TransformOptions<TApi>
): StandardMessage[] {
  return standardStreamContext({ messages: transformNativeMessages(messages, model, ...options) })
    .messages;
}
export { complete, completeSimple, stream, streamSimple } from "../llm/stream.js";
export {
  hasRuntimeContextMarker,
  isRuntimeContextMessage,
  runtimeContextContentToText,
} from "../llm/types.js";
export type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStreamContract,
  CacheRetention,
  ImageContent,
  Model,
  ModelRequestHeaders,
  ModelThinkingLevel,
  ProviderResponse,
  ProviderStreamOptions,
  RuntimeContextMessage,
  SimpleStreamOptions,
  StopReason,
  StreamFunction,
  StreamOptions,
  TextContent,
  ThinkingBudgets,
  ThinkingContent,
  ThinkingLevel,
  Tool,
  ToolCall,
  Usage,
  UserMessage,
} from "../llm/types.js";
export {
  AssistantMessageEventStream,
  createAssistantMessageEventStream,
} from "../../packages/llm-core/src/utils/event-stream.js";
export { createHttpProxyAgentsForTarget } from "../llm/utils/node-http-proxy.js";
export { validateToolArguments, validateToolCall } from "../../packages/llm-core/src/validation.js";

export type {
  StandardContext as Context,
  StandardMessage as Message,
  StandardToolResultMessage as ToolResultMessage,
} from "../llm/types.js";
