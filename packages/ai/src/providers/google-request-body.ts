import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { GOOGLE_VIDEO_SLOT_OMISSION } from "./google-video-slots.js";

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
  const parts = new Map<object, GoogleAudioSlot>();
  const groups = new Map<string, GoogleAudioSlot & { count: number }>();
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
          group.owner = undefined;
        }
      }
    }
  }
  return { parts, groups };
}

export function captureGoogleAudioSlots(
  request: GoogleGenerateContentRequest,
  historicalAudio: WeakSet<object>,
  toolAudio: WeakSet<object>,
) {
  const before = googleAudioParts(request, historicalAudio, toolAudio);
  return (replacement: GoogleGenerateContentRequest) => {
    if (!before.parts.size) {
      return;
    }
    const after = googleAudioParts(replacement);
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
  const tools: { turnIndex: number; part: Record<string, unknown>; bytes: number }[] = [];
  let hasCurrentAudio = false;
  const omission = "(audio omitted: recording history limit reached)";
  const replacementBytes = Buffer.byteLength(JSON.stringify({ text: omission }));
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
        tools.push({ turnIndex, part, bytes: Buffer.byteLength(JSON.stringify(part)) });
        continue;
      }
      if (!historicalAudio?.has(part)) {
        hasCurrentAudio = true;
        continue;
      }
      bytes -= Buffer.byteLength(JSON.stringify(part)) - replacementBytes;
      replaceGooglePartWithText(part, omission);
      if (bytes < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
        break;
      }
    }
    if (bytes < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
      break;
    }
  }
  const toolOmission =
    "(tool audio omitted: Google request size limit reached; request a shorter recording)";
  const toolReplacementBytes = Buffer.byteLength(JSON.stringify({ text: toolOmission }));
  for (const candidate of tools.toSorted(
    (a, b) => a.turnIndex - b.turnIndex || b.bytes - a.bytes,
  )) {
    if (bytes < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
      break;
    }
    if (candidate.bytes <= toolReplacementBytes) {
      continue;
    }
    bytes -= candidate.bytes - toolReplacementBytes;
    replaceGooglePartWithText(candidate.part, toolOmission);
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
