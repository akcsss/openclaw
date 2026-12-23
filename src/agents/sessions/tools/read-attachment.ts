import { classifyAttachmentBytes } from "@openclaw/media-core/attachment-classify";
import { utf16BomEncoding } from "../../../infra/windows-encoding.js";

export function hasTextHeader(buffer: Buffer): boolean {
  try {
    const encoding = utf16BomEncoding(buffer) ?? "utf-8";
    const text = new TextDecoder(encoding, { fatal: true }).decode(buffer.subarray(0, 4096), {
      stream: true,
    });
    // eslint-disable-next-line no-control-regex -- A CSI escape can straddle the prefix boundary.
    return !/(?![\t\r\n]|\u001b(?:\[|$))\p{Cc}/u.test(text);
  } catch {
    return false;
  }
}

export async function classifyReadAttachment(buffer: Buffer) {
  const attachment = await classifyAttachmentBytes({ buffer });
  return attachment.class === "audio" && hasTextHeader(buffer) ? undefined : attachment;
}
