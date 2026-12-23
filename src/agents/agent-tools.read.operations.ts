import { FsSafeError } from "@openclaw/fs-safe/errors";
import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import { detectMime, mimeTypeFromFilePath } from "@openclaw/media-core/mime";
import {
  classifyMediaReferenceSource,
  normalizeMediaReferenceSource,
  resolveMediaReferenceSandboxPath,
} from "../media/media-reference.js";
import { resolveContainerPathCandidate } from "./path-policy.js";
import { resolveSandboxFileMutationQueueKey } from "./sandbox/file-mutation-identity.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";
import { hasTextHeader } from "./sessions/tools/read-attachment.js";
import { decodeReadTextBuffer } from "./sessions/tools/read-text-capture.js";

type SandboxFileOperationsParams = {
  abortSignal?: AbortSignal;
  root: string;
  bridge: SandboxFsBridge;
};

export function createSandboxReadOperations(params: SandboxFileOperationsParams) {
  return {
    resolveQueueKey: (absolutePath: string, signal?: AbortSignal) =>
      resolveSandboxFileQueueKey(params, absolutePath, signal),
    resolvePath: (filePath: string) => {
      const normalizedMediaSource = normalizeMediaReferenceSource(filePath);
      if (classifyMediaReferenceSource(normalizedMediaSource).isMediaStoreUrl) {
        return resolveMediaReferenceSandboxPath(normalizedMediaSource, "media/inbound").resolved;
      }
      return resolveContainerPathCandidate(filePath);
    },
    decodeText: ({ buffer, absolutePath }: { buffer: Buffer; absolutePath: string }) =>
      params.bridge.resolvePath({ filePath: absolutePath, cwd: params.root }).hostPath
        ? decodeReadTextBuffer({ buffer })
        : decodeReadTextBuffer({ buffer, platform: "linux" }),
    readFile: async (absolutePath: string, signal?: AbortSignal) => {
      const hint = mimeTypeFromFilePath(absolutePath);
      const bounded =
        hint?.startsWith("audio/") ||
        hint === "application/octet-stream" ||
        /\.bin$/i.test(absolutePath);
      try {
        const request = {
          filePath: absolutePath,
          cwd: params.root,
          signal: signal ?? params.abortSignal,
        };
        if (bounded && params.bridge.readFileWithNonTextLimit) {
          return await params.bridge.readFileWithNonTextLimit({
            ...request,
            limitBytes: MAX_AUDIO_BYTES,
          });
        }
        const data = await params.bridge.readFile(request);
        if (bounded && data.length > MAX_AUDIO_BYTES && !hasTextHeader(data)) {
          return "too-large" as const;
        }
        return data;
      } catch (error) {
        if (!bounded) {
          throw error;
        }
        if (
          (error instanceof RangeError &&
            error.message === `File exceeds ${MAX_AUDIO_BYTES} bytes`) ||
          (error instanceof FsSafeError && error.code === "too-large") ||
          (error instanceof Error &&
            error.cause instanceof FsSafeError &&
            error.cause.code === "too-large")
        ) {
          return "too-large" as const;
        }
        throw error;
      }
    },
    access: (absolutePath: string, signal?: AbortSignal) =>
      assertSandboxFileExists(params, absolutePath, signal),
    detectImageMimeType: async (absolutePath: string, buffer: Buffer) => {
      const mime = await detectMime({ buffer, filePath: absolutePath });
      return mime?.startsWith("image/") ? mime : undefined;
    },
  } as const;
}

export function createSandboxMutationOperations(params: SandboxFileOperationsParams) {
  return {
    resolveQueueKey: (absolutePath: string, signal?: AbortSignal) =>
      resolveSandboxFileQueueKey(params, absolutePath, signal),
    writeFile: async (absolutePath: string, content: string, signal?: AbortSignal) => {
      await params.bridge.writeFile({
        filePath: absolutePath,
        cwd: params.root,
        data: content,
        mkdir: true,
        signal: signal ?? params.abortSignal,
      });
    },
    readFile: (absolutePath: string, signal?: AbortSignal) =>
      params.bridge.readFile({
        filePath: absolutePath,
        cwd: params.root,
        signal: signal ?? params.abortSignal,
      }),
    statFile: (absolutePath: string, signal?: AbortSignal) =>
      params.bridge.stat({
        filePath: absolutePath,
        cwd: params.root,
        signal: signal ?? params.abortSignal,
      }),
    access: (absolutePath: string, signal?: AbortSignal) =>
      assertSandboxFileExists(params, absolutePath, signal),
  } as const;
}

async function resolveSandboxFileQueueKey(
  params: SandboxFileOperationsParams,
  absolutePath: string,
  signal?: AbortSignal,
) {
  return await resolveSandboxFileMutationQueueKey({
    bridge: params.bridge,
    root: params.root,
    filePath: absolutePath,
    cwd: params.root,
    signal,
  });
}

async function assertSandboxFileExists(
  params: SandboxFileOperationsParams,
  absolutePath: string,
  signal?: AbortSignal,
) {
  const stat = await params.bridge.stat({
    filePath: absolutePath,
    cwd: params.root,
    signal: signal ?? params.abortSignal,
  });
  if (!stat) {
    throw createFsAccessError("ENOENT", absolutePath);
  }
  if (stat.type === "directory") {
    throw createFsAccessError("EISDIR", absolutePath);
  }
}

export function createFsAccessError(code: string, filePath: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(`Sandbox FS error (${code}): ${filePath}`);
  error.code = code;
  return error;
}
