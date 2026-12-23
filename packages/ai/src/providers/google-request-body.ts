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

export function captureGoogleAudioSlots(
  request: GoogleGenerateContentRequest,
  historicalAudio: WeakSet<object>,
  toolAudio: WeakSet<object>,
) {
  const slots: {
    original: object;
    turnIndex: number;
    partIndex: number;
    data: string;
    mimeType: string;
    owner: WeakSet<object>;
  }[] = [];
  const turns = Array.isArray(request.contents) ? request.contents : [];
  for (const [turnIndex, turn] of turns.entries()) {
    if (!isRecord(turn) || turn.role !== "user" || !Array.isArray(turn.parts)) {
      continue;
    }
    for (const [partIndex, part] of turn.parts.entries()) {
      if (!isRecord(part) || !isRecord(part.inlineData)) {
        continue;
      }
      const { data, mimeType } = part.inlineData;
      if (typeof data !== "string" || typeof mimeType !== "string") {
        continue;
      }
      const owner = toolAudio.has(part) ? toolAudio : historicalAudio;
      if (owner.delete(part)) {
        slots.push({ original: part, turnIndex, partIndex, data, mimeType, owner });
      }
    }
  }
  return (replacement: GoogleGenerateContentRequest) => {
    if (!slots.length || !Array.isArray(replacement.contents)) {
      return;
    }
    const retained = new Set<unknown>();
    for (const turn of replacement.contents) {
      if (isRecord(turn) && turn.role === "user" && Array.isArray(turn.parts)) {
        for (const part of turn.parts) {
          retained.add(part);
        }
      }
    }
    for (const { original, turnIndex, partIndex, data, mimeType, owner } of slots) {
      const turn: unknown = replacement.contents[turnIndex];
      const part = retained.has(original)
        ? original
        : isRecord(turn) && turn.role === "user" && Array.isArray(turn.parts)
          ? turn.parts[partIndex]
          : undefined;
      if (
        isRecord(part) &&
        isRecord(part.inlineData) &&
        part.inlineData.mimeType === mimeType &&
        part.inlineData.data === data
      ) {
        owner.add(part);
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
