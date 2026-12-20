import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  advanceAccumulatedStreamText,
  trimAccumulatedStreamPrefix,
} from "../../lib/chat/chat-types.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { resolveMessageRole } from "../../lib/chat/message-normalizer.ts";
import { prepareHistoryStream as prepareLiveHistoryStream } from "./chat-history-live-stream.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatLiveTools } from "./chat-live-tools.ts";
import { isChatRunStartupPhase, reconcileChatRunStartup } from "./chat-run-startup.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { knownStreamCausalInterval } from "./stream-causal-boundary.ts";
import { buildToolStreamIdentity, extractToolMessageRefs } from "./tool-stream-identity.ts";
import { bindTextBeforeRootTool } from "./tool-stream-preamble.ts";
import { acceptsToolStreamSession } from "./tool-stream-status.ts";

function matchesNativePreamble(saved: string[], text: string, keyed: boolean) {
  if (keyed) {
    return saved.at(-1) === text;
  }
  let remaining = text;
  for (const note of saved.toReversed()) {
    if (remaining === note) {
      return true;
    }
    if (!remaining.endsWith("\n\n" + note)) {
      return false;
    }
    remaining = remaining.slice(0, -note.length - 2);
  }
  return false;
}

export function reconcileNativeToolPreambles(
  state: ChatState,
  runId: string,
  starts?: ReadonlySet<string>,
) {
  const segments = state.chatStreamSegments;
  if (!segments.some((part) => part.runId === runId && part.toolCallId && !part.persisted)) {
    return;
  }
  const messages = state.chatMessages;
  const interval = knownStreamCausalInterval(messages, runId);
  const boundaries =
    starts ??
    new Set(
      segments.flatMap((part) =>
        part.runId === runId && part.toolCallId ? [part.toolCallId] : [],
      ),
    );
  const imported = new Map<string, string[]>();
  const preceding: string[] = [];
  let hasLocalNote = false;
  for (const [index, message] of messages.entries()) {
    const identity = readSessionMessageIdentity(message);
    if (
      identity?.role === "user" &&
      (!identity.runId || identity.runId === runId) &&
      resolveMessageRole(message) === "toolResult"
    ) {
      continue;
    }
    if (!interval && identity?.role === "user") {
      imported.clear();
    }
    if (
      asOptionalRecord(message)?.provider !== "claude-cli" ||
      !identity?.isImported ||
      identity.role !== "assistant" ||
      (identity.runId && identity.runId !== runId) ||
      (!identity.runId && interval && (index < interval.start || index >= interval.end))
    ) {
      preceding.length = 0;
      hasLocalNote = false;
      continue;
    }
    const text = extractText(message)?.trim();
    if (text) {
      preceding.push(text);
      hasLocalNote = true;
    }
    const [call] = extractToolMessageRefs(message);
    if (!call) {
      continue;
    }
    if (boundaries.has(call.id)) {
      if (hasLocalNote) {
        imported.set(call.id, preceding.splice(0));
      } else {
        preceding.length = 0;
      }
    }
    hasLocalNote = false;
  }
  if (!imported.size) {
    return;
  }
  let previous: string | null = null;
  let changed = false;
  const retained = segments.flatMap((part) => {
    const { toolCallId, itemId, text } = part;
    if (part.runId !== runId) {
      return [part];
    }
    const note = itemId ? text : trimAccumulatedStreamPrefix(text, previous);
    if (!itemId) {
      previous = advanceAccumulatedStreamText(previous, text);
    }
    const saved = toolCallId && imported.get(toolCallId);
    if (part.persisted || !toolCallId || !saved) {
      return [part];
    }
    if (!matchesNativePreamble(saved, note.trim(), Boolean(itemId))) {
      return [part];
    }
    imported.delete(toolCallId);
    changed = true;
    return itemId ? [] : [{ ...part, persisted: true as const }];
  });
  if (changed) {
    state.chatStreamSegments = retained;
  }
}

export async function prepareHistoryStream(
  run: NonNullable<ChatHistoryResult["inFlightRun"]>,
  messages: ChatHistoryResult["messages"],
) {
  const events = run.events?.filter((event) => event.runId === run.runId);
  const tools = events?.length ? await loadChatLiveTools() : undefined;
  return prepareLiveHistoryStream(
    run,
    messages,
    (state, runId, markObservedActivity, usesSnapshotText) => {
      const startup = run.events?.findLast(
        (event) => event.runId === runId && event.stream === "run_status",
      );
      const phase = startup?.data.phase;
      const replayFallback = events?.some(
        (event) => event.stream === "lifecycle" && event.data.phase === "fallback",
      );
      if (
        !replayFallback &&
        (phase === "waiting_for_model" || !markObservedActivity(Boolean(startup)))
      ) {
        if (startup && isChatRunStartupPhase(phase)) {
          reconcileChatRunStartup(state, {
            state: "status",
            runId,
            phase,
            ...(phase === "waiting_for_model"
              ? {
                  waitReason:
                    startup.data.reason === "slot" ? ("slot" as const) : ("response" as const),
                }
              : {}),
            seq: startup.seq,
          });
        }
      }
      if (state.chatRunId !== run.runId) {
        return;
      }
      let starts: Set<string> | undefined;
      for (const event of events ?? []) {
        tools?.handleAgentEvent(state, event, "history");
        const { stream, data } = event;
        if (
          stream === "tool" &&
          data.phase === "start" &&
          !data.parentToolCallId &&
          typeof data.toolCallId === "string" &&
          acceptsToolStreamSession(state, event)
        ) {
          (starts ??= new Set()).add(data.toolCallId);
          if (usesSnapshotText && typeof data.bufferEnd === "number") {
            const entry = state.toolStreamById.get(buildToolStreamIdentity(runId, data.toolCallId));
            if (entry && !entry.parentToolCallId) {
              bindTextBeforeRootTool(state, entry, data.bufferEnd);
            }
          }
        }
      }
      if (starts || !events) {
        reconcileNativeToolPreambles(state, run.runId, starts);
      }
    },
  );
}
