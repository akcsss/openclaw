import { toolMediaNotice } from "@openclaw/llm-core/types";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { invalidAudioReason } from "../provider-transcript-transform.js";
import type { ModelInputContent, ProviderMessage } from "../provider-types.js";
import type { AudioContent, ToolResultMessage } from "../types.js";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.js";

export const MAX_ENCODED_TOOL_AUDIO_BYTES = 4 * Math.ceil((16 * 1024 * 1024) / 3);

function* toolAudioOrder(messages: ProviderMessage[], committed?: readonly number[]) {
  let start = 0;
  let count = 0;
  if (committed?.length) {
    let round = 0;
    for (const [i, message] of messages.entries()) {
      if (message?.role !== "toolResult" || ++count !== committed[round]) {
        continue;
      }
      for (let j = i; j >= start; j--) {
        yield j;
      }
      start = i + 1;
      if (++round === committed.length) {
        break;
      }
    }
  }
  for (let i = messages.length - 1; i >= start; i--) {
    yield i;
  }
}

export type ToolAudioReplay = { afterResponseId: string; bytes: number };

export function selectToolAudio(
  messages: ProviderMessage[],
  onRetained?: (messageIndex: number, blockIndex: number, audio: AudioContent) => void,
  committed?: readonly number[],
  replay?: ToolAudioReplay,
) {
  const replayEnd = replay
    ? messages.findLastIndex(
        (message) => message.role === "assistant" && message.responseId === replay.afterResponseId,
      )
    : -1;
  let remaining = MAX_ENCODED_TOOL_AUDIO_BYTES - (replay?.bytes ?? 0);
  const omitted = new Map<number, Set<number>>();
  for (const i of toolAudioOrder(messages, committed)) {
    const message = messages[i];
    if (message?.role !== "toolResult" || !Array.isArray(message.content)) {
      continue;
    }
    for (let j = message.content.length - 1; j >= 0; j--) {
      const block = message.content[j];
      if (block?.type !== "audio" || invalidAudioReason(block)) {
        continue;
      }
      const bytes = Buffer.byteLength(block.data);
      if (i > replayEnd && bytes <= remaining) {
        remaining -= bytes;
        onRetained?.(i, j, block);
      } else {
        const indices = omitted.get(i) ?? new Set<number>();
        indices.add(j);
        omitted.set(i, indices);
      }
    }
  }
  return omitted;
}

export function splitToolAudio(
  message: ToolResultMessage,
  target?: { index: number; attachments: ModelInputContent[]; omitted?: Set<number> },
) {
  if (
    !Array.isArray(message.content) ||
    !message.content.some((block) => block?.type === "audio")
  ) {
    return message;
  }
  const content: ToolResultMessage["content"] = [];
  let labelled = false;
  for (const [i, block] of message.content.entries()) {
    if (block?.type !== "audio") {
      content.push(block);
      continue;
    }
    const reason = target?.omitted?.has(i)
      ? "(tool audio omitted: recording history limit reached)"
      : target && invalidAudioReason(block);
    if (!target || reason) {
      content.push(toolMediaNotice(reason));
      continue;
    }
    if (!labelled) {
      const name = sanitizeSurrogates(truncateUtf16Safe(message.toolName ?? "", 64));
      target.attachments.push({
        type: "text",
        text: `Audio from tool result #${target.index}${name ? ` (${name})` : ""}:`,
      });
      labelled = true;
    }
    target.attachments.push(block);
  }
  if (!content.length) {
    content.push({ type: "text", text: "(see attached audio)" });
  }
  return { ...message, content };
}

export function projectToolAudio(
  messages: ProviderMessage[],
  supported: boolean | "request",
  projectedTurns?: WeakSet<object>,
  committed?: readonly number[],
  replay?: ToolAudioReplay,
): ProviderMessage[] {
  const omitted =
    supported === true ? selectToolAudio(messages, undefined, committed, replay) : undefined;
  let projected: ProviderMessage[] | undefined;
  let attachments: ModelInputContent[] = [];
  let index = 0;
  for (const [i, message] of messages.entries()) {
    if (message.role !== "toolResult") {
      projected?.push(message);
      index = 0;
      continue;
    }
    index++;
    const result = splitToolAudio(
      message,
      supported ? { index, attachments, omitted: omitted?.get(i) } : undefined,
    );
    if (result !== message) {
      projected ??= messages.slice(0, i);
    }
    projected?.push(result);
    if (attachments.length && messages[i + 1]?.role !== "toolResult") {
      const turn: ProviderMessage = {
        role: "user",
        content: attachments,
        timestamp: message.timestamp,
        synthetic: true,
      };
      projectedTurns?.add(turn);
      projected?.push(turn);
      attachments = [];
    }
  }
  return projected ?? messages;
}
