import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { GOOGLE_VIDEO_SLOT_OMISSION } from "./google-video-slots.js";
import { MAX_ENCODED_TOOL_AUDIO_BYTES } from "./tool-result-audio.js";

type GoogleGenerateContentRequest = { contents?: unknown };

export const GOOGLE_REQUEST_BYTES_EXCLUSIVE = 20_000_000;

export function assertGoogleRequestSize(bytes: number): void {
  if (bytes >= GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
    throw new Error(
      `Google request body must be smaller than ${GOOGLE_REQUEST_BYTES_EXCLUSIVE} bytes`,
    );
  }
}

export function replaceGooglePartWithText(part: Record<string, unknown>, text: string): void {
  Object.keys(part).forEach((key) => Reflect.deleteProperty(part, key));
  part.text = text;
}

type GoogleAudioSlot = { data: string; mimeType: string; owner?: WeakSet<object> };

function googleAudioParts(
  request: GoogleGenerateContentRequest,
  historicalAudio?: WeakSet<object>,
  toolAudio?: WeakSet<object>,
) {
  const parts = new Map<Record<string, unknown>, GoogleAudioSlot>();
  const groups = new Map<string, GoogleAudioSlot & { count: number }>();
  let mixedOwners = false;
  const turns = Array.isArray(request.contents) ? request.contents : [];
  for (const turn of turns) {
    if (!isRecord(turn) || turn.role !== "user" || !Array.isArray(turn.parts)) {
      continue;
    }
    for (const part of turn.parts) {
      if (!isRecord(part) || !isRecord(part.inlineData)) {
        continue;
      }
      const { data, mimeType } = part.inlineData;
      if (
        typeof data !== "string" ||
        typeof mimeType !== "string" ||
        !mimeType.startsWith("audio/")
      ) {
        continue;
      }
      const owner = toolAudio?.delete(part)
        ? toolAudio
        : historicalAudio?.delete(part)
          ? historicalAudio
          : undefined;
      const slot = { data, mimeType, owner };
      parts.set(part, slot);
      const group = groups.get(data);
      if (!group) {
        groups.set(data, { ...slot, count: 1 });
      } else {
        group.count++;
        if (group.owner !== owner || group.mimeType !== mimeType) {
          mixedOwners = true;
          group.owner = undefined;
        }
      }
    }
  }
  return { parts, groups, mixedOwners };
}

const historyOmission = "(audio omitted: recording history limit reached)";
const toolOmission =
  "(tool audio omitted: Google request size limit reached; request a shorter recording)";

function boundGoogleToolAudio(
  request: GoogleGenerateContentRequest,
  history?: WeakSet<object>,
  tools?: WeakSet<object>,
): void {
  if (!tools) {
    return;
  }
  const candidates = [...googleAudioParts(request).parts].filter(([part]) => tools.has(part));
  let total = 0;
  for (const [part, { data }] of candidates) {
    if (history?.has(part)) {
      tools.delete(part);
    }
    total += Buffer.byteLength(data);
  }
  if (total <= MAX_ENCODED_TOOL_AUDIO_BYTES) {
    return;
  }
  const baseline = JSON.stringify(request, (_, value: unknown) => {
    if (isRecord(value)) {
      if (history?.has(value)) {
        return { text: historyOmission };
      }
      if (tools.has(value)) {
        return { text: toolOmission };
      }
    }
    return value;
  });
  let remaining = GOOGLE_REQUEST_BYTES_EXCLUSIVE - 1 - Buffer.byteLength(baseline);
  for (const [part, { data, mimeType }] of candidates.toReversed()) {
    const text = history?.has(part) ? historyOmission : toolOmission;
    const cost =
      Buffer.byteLength(data) +
      Buffer.byteLength(JSON.stringify({ inlineData: { mimeType, data: "" } })) -
      Buffer.byteLength(JSON.stringify({ text }));
    if (cost > remaining) {
      replaceGooglePartWithText(part, text);
    } else {
      remaining -= cost;
    }
  }
}

function captureGoogleContentsLayout(contents: unknown) {
  const dataIds = new Map<string, string>();
  const layout = (turns: unknown) =>
    JSON.stringify(turns, (key, value: unknown) => {
      if (key !== "data" || typeof value !== "string") {
        return value;
      }
      const id = dataIds.get(value) ?? String(dataIds.size);
      dataIds.set(value, id);
      return id;
    });
  const original = layout(contents);
  return (replacement: unknown) => layout(replacement) === original;
}

export function captureGoogleAudioSlots(
  request: GoogleGenerateContentRequest,
  historicalAudio: WeakSet<object>,
  toolAudio: WeakSet<object>,
) {
  boundGoogleToolAudio(request, historicalAudio, toolAudio);
  const before = googleAudioParts(request, historicalAudio, toolAudio);
  const unchanged = before.mixedOwners ? captureGoogleContentsLayout(request.contents) : undefined;
  return (replacement: GoogleGenerateContentRequest) => {
    if (!before.parts.size) {
      return;
    }
    const after = googleAudioParts(replacement);
    if (
      unchanged &&
      before.parts.size === after.parts.size &&
      [...after.parts.keys()].every((part) => !before.parts.has(part)) &&
      unchanged(replacement.contents)
    ) {
      const slots = before.parts.values();
      for (const part of after.parts.keys()) {
        slots.next().value?.owner?.add(part);
      }
      return;
    }
    for (const [part, { data, mimeType }] of after.parts) {
      const original = before.parts.get(part);
      if (original) {
        if (original.data === data && original.mimeType === mimeType) {
          original.owner?.add(part);
        }
        continue;
      }
      const group = before.groups.get(data);
      if (group?.mimeType === mimeType && group.count === after.groups.get(data)?.count) {
        group.owner?.add(part);
      }
    }
  };
}

export function serializeGoogleRequest(
  request: GoogleGenerateContentRequest,
  videoSlots: Record<string, unknown>[],
  historicalAudio?: WeakSet<object>,
  toolAudio?: WeakSet<object>,
): string {
  boundGoogleToolAudio(request, historicalAudio, toolAudio);
  let body = JSON.stringify(request);
  for (const slot of videoSlots.toReversed()) {
    if (Buffer.byteLength(body, "utf8") < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
      break;
    }
    replaceGooglePartWithText(slot, GOOGLE_VIDEO_SLOT_OMISSION);
    body = JSON.stringify(request);
  }
  const bytes = Buffer.byteLength(body);
  if (bytes < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
    return body;
  }
  return fitGoogleAudioHistory(request, bytes, historicalAudio, undefined, toolAudio);
}

export function fitGoogleAudioHistory(
  request: GoogleGenerateContentRequest,
  initialBytes: number,
  historicalAudio?: WeakSet<object>,
  originalContents?: unknown,
  toolAudio?: WeakSet<object>,
): string {
  if (originalContents !== request.contents && historicalAudio && Array.isArray(originalContents)) {
    captureGoogleAudioSlots(
      { contents: originalContents },
      historicalAudio,
      toolAudio ?? new WeakSet(),
    )(request);
  }
  let bytes = initialBytes;
  const turns = Array.isArray(request.contents) ? request.contents : [];
  const tools: { turnIndex: number; part: Record<string, unknown>; cost: number }[] = [];
  let toolBytes = 0;
  let hasCurrentAudio = false;

  const toolReplacementBytes = Buffer.byteLength(JSON.stringify({ text: toolOmission }));
  const replacementBytes = Buffer.byteLength(JSON.stringify({ text: historyOmission }));
  for (const [turnIndex, turn] of turns.entries()) {
    if (!isRecord(turn) || turn.role !== "user" || !Array.isArray(turn.parts)) {
      continue;
    }
    for (const part of turn.parts) {
      if (
        !isRecord(part) ||
        !isRecord(part.inlineData) ||
        typeof part.inlineData.mimeType !== "string" ||
        !part.inlineData.mimeType.startsWith("audio/")
      ) {
        continue;
      }
      if (toolAudio?.has(part)) {
        const cost = Buffer.byteLength(JSON.stringify(part)) - toolReplacementBytes;
        if (cost > 0) {
          tools.push({ turnIndex, part, cost });
          toolBytes += cost;
        }
        continue;
      }
      if (!historicalAudio?.has(part)) {
        hasCurrentAudio = true;
        continue;
      }
      bytes -= Buffer.byteLength(JSON.stringify(part)) - replacementBytes;
      replaceGooglePartWithText(part, historyOmission);
      if (bytes < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
        break;
      }
    }
    if (bytes < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
      break;
    }
  }

  bytes -= toolBytes;
  tools.sort((a, b) => a.turnIndex - b.turnIndex || b.cost - a.cost);
  for (const { part, cost } of tools.toReversed()) {
    if (bytes + cost < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
      bytes += cost;
    } else {
      replaceGooglePartWithText(part, toolOmission);
    }
  }
  if (bytes >= GOOGLE_REQUEST_BYTES_EXCLUSIVE && hasCurrentAudio) {
    throw new Error(
      "Google's request size limit includes encoded audio and chat history. Send fewer or shorter recordings, or start a new chat.",
    );
  }
  assertGoogleRequestSize(bytes);
  const body = JSON.stringify(request);
  assertGoogleRequestSize(Buffer.byteLength(body));
  return body;
}
