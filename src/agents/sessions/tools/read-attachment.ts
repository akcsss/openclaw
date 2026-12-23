import { classifyAttachmentBytes } from "@openclaw/media-core/attachment-classify";

export function hasTextHeader(buffer: Buffer): boolean {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, 4096), {
      stream: true,
    });
    return !/(?![\t\r\n])\p{Cc}/u.test(text);
  } catch {
    return false;
  }
}

export function hasNonTextHeader(prefix: Buffer): boolean {
  return !hasTextHeader(prefix);
}

export async function classifyReadAttachment(buffer: Buffer) {
  const attachment = await classifyAttachmentBytes({ buffer });
  return attachment.class === "audio" && hasTextHeader(buffer) ? undefined : attachment;
}
