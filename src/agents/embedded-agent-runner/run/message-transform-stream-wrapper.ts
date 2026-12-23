import {
  PROVIDER_CONTEXT_HANDOFF,
  type ProviderContext,
  type ProviderStreamOptions,
} from "@openclaw/ai/provider-types";
import {
  isToolMediaNotice,
  standardStreamContext,
  type AudioContent,
  type NativeContext as Context,
} from "@openclaw/llm-core/types";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  readPersistedMediaFacts,
  readRuntimePromptMediaFacts,
} from "../../../media/media-facts.js";
import type { AgentMessage } from "../../runtime/index.js";

type MessageTransform = (
  messages: AgentMessage[],
  model: Parameters<StreamFn>[0],
) => AgentMessage[];
type ProviderContextMaterializer = (input: {
  context: Context;
  signal?: AbortSignal;
}) => Promise<ProviderContext>;

export function wrapStreamFnWithMessageTransform(
  streamFn: StreamFn,
  transform: MessageTransform,
  materializeProviderContext?: ProviderContextMaterializer,
): (
  model: Parameters<StreamFn>[0],
  context: Context,
  options?: ProviderStreamOptions,
) => ReturnType<StreamFn> {
  return (model, context, options) => {
    const messages = context.messages;
    const nextMessages = transform(messages, model);
    const nextContext =
      nextMessages !== messages
        ? {
            ...context,
            messages: nextMessages as typeof context.messages,
          }
        : context;
    const standard = standardStreamContext(nextContext);
    const incoming = options?.[PROVIDER_CONTEXT_HANDOFF];
    if (
      !materializeProviderContext &&
      standard === nextContext &&
      (!incoming || nextContext === context)
    ) {
      return streamFn(model, standard, options);
    }
    let providerContext: Promise<ProviderContext> | undefined;
    const materialize = async () => {
      let source = nextContext;
      if (incoming) {
        const original = await incoming();
        const recordings = new Map<object, AudioContent>();
        original.messages.forEach((message, index) => {
          const projected = messages[index];
          if (
            message.role !== "toolResult" ||
            projected?.role !== "toolResult" ||
            projected.toolCallId !== message.toolCallId ||
            !Array.isArray(message.content)
          ) {
            return;
          }
          message.content.forEach((block, position) => {
            const notice = projected.content[position];
            if (block?.type === "audio" && notice && isToolMediaNotice(notice)) {
              recordings.set(notice, block);
            }
          });
        });
        if (recordings.size) {
          source = {
            ...nextContext,
            messages: nextContext.messages.map((message) => {
              if (
                message.role !== "toolResult" ||
                !Array.isArray(message.content) ||
                !message.content.some((block) => recordings.has(block))
              ) {
                return message;
              }
              return {
                ...message,
                content: message.content.map((block) => recordings.get(block) ?? block),
              };
            }),
          };
        }
      }
      return materializeProviderContext
        ? materializeProviderContext({ context: source, signal: options?.signal })
        : source;
    };
    const handoff = async (): Promise<ProviderContext> => {
      options?.signal?.throwIfAborted();
      return (providerContext ??= materialize());
    };
    handoff.hasAudio = () =>
      standard !== nextContext ||
      (incoming !== undefined && incoming.hasAudio?.() !== false) ||
      nextContext.messages.some(
        (message) =>
          message.role === "user" &&
          (readRuntimePromptMediaFacts(message) ?? readPersistedMediaFacts(message))?.some(
            (fact) => fact.nativeAudio === true,
          ),
      );
    return streamFn(model, standard, {
      ...options,
      [PROVIDER_CONTEXT_HANDOFF]: handoff,
    } as ProviderStreamOptions & NonNullable<Parameters<StreamFn>[2]>);
  };
}
