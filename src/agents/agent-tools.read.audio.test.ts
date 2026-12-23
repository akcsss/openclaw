import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import { FILE_TYPE_SNIFF_MAX_BYTES } from "@openclaw/media-core/mime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSandboxedReadTool } from "./agent-tools.read.js";
import { createCoreCodingTools } from "./core-coding-tools.js";
import { prepareCoreToolPolicy } from "./prepared-tool-surface.js";
import { createContainerWorkspaceSandboxFsBridge } from "./test-helpers/host-sandbox-fs-bridge.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "read-audio-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function wav(size = 128) {
  const data = Buffer.alloc(size);
  data.write("RIFF");
  data.writeUInt32LE(size - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24);
  data.writeUInt32LE(16000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(size - 44, 40);
  data[size - 1] = 42;
  return data;
}

function read(path: string, modelHasAudio?: boolean) {
  const tools = createCoreCodingTools({
    ...prepareCoreToolPolicy({ modelHasAudio }),
    codingRoot: root,
    containmentRoot: root,
    includeBaseCodingTools: true,
    shellTools: "disabled",
    execDefaults: {},
    processDefaults: {},
  });
  const tool = tools.find((candidate) => candidate.name === "read")!;
  expect(tool.description.includes("WAV/MP3")).toBe(modelHasAudio === true);
  return tool.execute("read", { path });
}

it.each(["audio/wav", "audio/mpeg"])(
  "attaches complete %s by bytes through read",
  async (mimeType) => {
    const frame = Buffer.alloc(417);
    frame.writeUInt32BE(0xfffb9000);
    const bytes =
      mimeType === "audio/wav"
        ? wav(FILE_TYPE_SNIFF_MAX_BYTES + 40)
        : Buffer.concat([frame, frame]);
    await writeFile(join(root, "clip.bin"), bytes);
    const result = await read("clip.bin", true);
    expect(result.content).toEqual([
      { type: "text", text: `Read audio file [${mimeType}]` },
      { type: "audio", mimeType, data: bytes.toString("base64") },
    ]);
  },
);

it.each([false, undefined])(
  "omits binary data without affirmative model support (%s)",
  async (support) => {
    await writeFile(join(root, "clip.wav"), wav());
    expect((await read("clip.wav", support)).content).toEqual([
      {
        type: "text",
        text: expect.stringContaining(
          "Choose a model and connection that accept audio, then read the file again.",
        ),
      },
    ]);
  },
);

it("omits oversized audio instead of attaching a prefix", async () => {
  const path = join(root, "clip.wav");
  await writeFile(path, wav());
  await truncate(path, MAX_AUDIO_BYTES + 1);
  expect((await read(path, true)).content).toEqual([
    { type: "text", text: expect.stringContaining("audio limit") },
  ]);
});

it("does not promote text by file extension", async () => {
  await writeFile(join(root, "clip.wav"), "not a recording");
  expect((await read("clip.wav", true)).content).toEqual([
    { type: "text", text: "not a recording" },
  ]);
});

it("bounds sandbox WAV reads and forwards audio capability", async () => {
  const bytes = wav();
  await writeFile(join(root, "clip.wav"), bytes);
  const bridge = createContainerWorkspaceSandboxFsBridge(root);
  const bounded = vi.fn(bridge.readFile.bind(bridge));
  bridge.readFileWithNonTextLimit = bounded;
  const tool = createSandboxedReadTool({ root: "/workspace", bridge, modelHasAudio: true });
  const result = await tool.execute("sandbox", { path: "/workspace/clip.wav" });
  expect(bounded).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ limitBytes: MAX_AUDIO_BYTES }),
  );
  expect(result.content[1]).toEqual({
    type: "audio",
    mimeType: "audio/wav",
    data: bytes.toString("base64"),
  });
});

it("omits unsupported audio instead of decoding it as text", async () => {
  await writeFile(join(root, "other.flac"), Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(96)]));
  expect((await read("other.flac", true)).content).toEqual([
    { type: "text", text: expect.stringContaining("Convert the file to WAV or MP3") },
  ]);
});

it.each(["clip.wav", "clip.bin"])("bounds oversized sandbox reads of %s", async (name) => {
  await writeFile(join(root, name), wav());
  const bridge = createContainerWorkspaceSandboxFsBridge(root);
  const bounded = vi
    .fn(bridge.readFile.bind(bridge))
    .mockRejectedValue(
      name === "clip.wav"
        ? new RangeError(`File exceeds ${MAX_AUDIO_BYTES} bytes`)
        : new FsSafeError("too-large", "Sandbox file exceeds the bounded read limit."),
    );
  const tool = createSandboxedReadTool({ root: "/workspace", bridge, modelHasAudio: true });
  bridge.readFileWithNonTextLimit = bounded;
  const result = await tool.execute("sandbox", { path: `/workspace/${name}` });
  expect(bounded).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ limitBytes: MAX_AUDIO_BYTES }),
  );
  expect(result.content).toEqual([
    { type: "text", text: expect.stringContaining("Read a shorter clip") },
  ]);
});

it("recognizes only wrapped sandbox size errors on bounded reads", async () => {
  await writeFile(join(root, "clip.wav"), wav());
  const bridge = createContainerWorkspaceSandboxFsBridge(root);
  const denied = new Error("Sandbox boundary checks failed", { cause: new Error("denied") });
  vi.spyOn(bridge, "readFile")
    .mockRejectedValueOnce(
      new Error("Sandbox boundary checks failed", {
        cause: new FsSafeError("too-large", "too large"),
      }),
    )
    .mockRejectedValueOnce(denied);
  const tool = createSandboxedReadTool({ root: "/workspace", bridge, modelHasAudio: true });
  const readClip = () => tool.execute("audio", { path: "/workspace/clip.wav" });
  expect((await readClip()).content[0]).toMatchObject({
    text: expect.stringContaining("Read a shorter clip"),
  });
  await expect(readClip()).rejects.toBe(denied);
});

async function createMountedBridge() {
  const { createSandboxFsBridge } = await import("./sandbox/fs-bridge.js");
  const { createSandboxTestContext } = await import("./sandbox/test-fixtures.js");
  const sandbox = createSandboxTestContext({
    overrides: { workspaceDir: root, agentWorkspaceDir: root },
  });
  return createSandboxFsBridge({
    sandbox: {
      ...sandbox,
      backend: {
        runShellCommand: async ({ args }) => ({
          code: 0,
          stdout: Buffer.from(`${args?.[0]}\n`),
          stderr: Buffer.alloc(0),
        }),
      },
    },
  });
}

function createReadFileOnlyBridge() {
  const bridge = createContainerWorkspaceSandboxFsBridge(root);
  const readFile = bridge.readFile.bind(bridge);
  bridge.readFile = async (params) => {
    const data = await readFile(params);
    if (params.maxBytes !== undefined && data.length > params.maxBytes) {
      throw new FsSafeError("too-large", "Sandbox file exceeds the bounded read limit.");
    }
    return data;
  };
  return bridge;
}

it.each(["mounted", "readFile-only"])("pages %s text, not oversized audio", async (kind) => {
  const bridge = kind === "mounted" ? await createMountedBridge() : createReadFileOnlyBridge();
  const tool = createSandboxedReadTool({ root: "/workspace", bridge, modelHasAudio: true });
  const file = join(root, "notes.bin");
  await writeFile(file, "\u001b[31mred\u001b[0m\nsecond line\n" + "x".repeat(MAX_AUDIO_BYTES));
  const readPage = () =>
    tool.execute("page", { path: "/workspace/notes.bin", offset: 2, limit: 1 });
  expect((await readPage()).content[0]).toMatchObject({
    text: expect.stringContaining("second line"),
  });
  const utf16 = Buffer.alloc(MAX_AUDIO_BYTES + 2, "x", "utf16le");
  utf16.write("\uFEFFfirst line\n雪😃 second line\n", "utf16le");
  for (const bytes of [utf16, Buffer.from(utf16).swap16()]) {
    await writeFile(file, bytes);
    expect((await readPage()).content[0]).toMatchObject({
      text: expect.stringContaining("雪😃 second line"),
    });
  }
  await writeFile(file, wav());
  await truncate(file, MAX_AUDIO_BYTES + 1);
  expect((await tool.execute("audio", { path: "/workspace/notes.bin" })).content).toEqual([
    { type: "text", text: expect.stringContaining("sandbox read limit. Read a shorter clip") },
  ]);
});

it("propagates unrelated sandbox range errors", async () => {
  await writeFile(join(root, "clip.wav"), wav());
  const bridge = createContainerWorkspaceSandboxFsBridge(root);
  vi.spyOn(bridge, "readFile").mockRejectedValue(new RangeError("invalid offset"));
  const tool = createSandboxedReadTool({ root: "/workspace", bridge, modelHasAudio: true });
  await expect(tool.execute("sandbox", { path: "/workspace/clip.wav" })).rejects.toThrow(
    "invalid offset",
  );
});

it.each([0xffff9000, 0xfffd9000])("does not attach non-MP3 MPEG audio (%i)", async (header) => {
  const frame = Buffer.alloc(1024);
  frame.writeUInt32BE(header);
  await writeFile(join(root, "clip.mp3"), frame);
  expect((await read("clip.mp3", true)).content).toEqual([
    { type: "text", text: expect.stringContaining("Convert the file to WAV or MP3") },
  ]);
});

it("keeps large sandbox logs readable in pages", async () => {
  await writeFile(join(root, "events.log"), "first line\nsecond line\n");
  const bridge = createContainerWorkspaceSandboxFsBridge(root);
  const readFile = bridge.readFile.bind(bridge);
  bridge.readFile = async (params) => {
    if (params.maxBytes !== undefined && params.maxBytes < MAX_AUDIO_BYTES + 1) {
      throw new FsSafeError("too-large", "Sandbox file exceeds the bounded read limit.");
    }
    return readFile(params);
  };
  const tool = createSandboxedReadTool({ root: "/workspace", bridge, modelHasAudio: true });
  const result = await tool.execute("log", { path: "/workspace/events.log", limit: 1 });
  expect(result.content[0]).toMatchObject({
    type: "text",
    text: expect.stringContaining("first line"),
  });
});

it.each(["caffeine helps.", "fLaC is a codec.", "OggS is a page marker."])(
  "reads audio signature prose as text: %s",
  async (text) => {
    await writeFile(join(root, "notes"), text);
    expect((await read("notes", true)).content).toEqual([{ type: "text", text }]);
  },
);

it("omits binary CAF rather than reading it as prose", async () => {
  await writeFile(join(root, "clip"), Buffer.from("caff\x00\x01\x00\x00desc"));
  expect((await read("clip", true)).content).toEqual([
    { type: "text", text: expect.stringContaining("Convert the file to WAV or MP3") },
  ]);
});

it("reports missing model support for MP3 with an ID3 tag beyond the sniff window", async () => {
  const frame = Buffer.alloc(417);
  frame.writeUInt32BE(0xfffb9000);
  const tag = Buffer.alloc(10 + 2 ** 20);
  tag.set([73, 68, 51, 4, 0, 0, 0, 64, 0, 0]);
  expect(tag.length).toBeGreaterThan(FILE_TYPE_SNIFF_MAX_BYTES);
  await writeFile(join(root, "large-tag.mp3"), Buffer.concat([tag, frame, frame]));
  expect((await read("large-tag.mp3", false)).content).toEqual([
    { type: "text", text: expect.stringContaining("does not support audio input") },
  ]);
  expect((await read("large-tag.mp3", true)).content[1]).toMatchObject({
    type: "audio",
    mimeType: "audio/mpeg",
  });
});

it.each([true, false])("reads ID3 prose as text with audio support %s", async (support) => {
  const text = "ID3 tags describe a recording.";
  await writeFile(join(root, "notes"), text);
  expect((await read("notes", support)).content).toEqual([{ type: "text", text }]);
});

it("pages ID3 prose beyond the local sniff window", async () => {
  await writeFile(join(root, "notes"), "ID3 tags describe a recording.\n".repeat(40000));
  expect((await read("notes", true)).content[0]).toMatchObject({
    type: "text",
    text: expect.stringContaining("ID3 tags describe a recording."),
  });
});

it("attaches MP3 frames following an ID3 tag", async () => {
  const frame = Buffer.alloc(417);
  frame.writeUInt32BE(0xfffb9000);
  const bytes = Buffer.concat([Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 0, 0]), frame, frame]);
  await writeFile(join(root, "tagged.mp3"), bytes);
  expect((await read("tagged.mp3", true)).content[1]).toEqual({
    type: "audio",
    mimeType: "audio/mpeg",
    data: bytes.toString("base64"),
  });
});

it.each(["README", "source.ts", "events.jsonl", "text.unlisted"])(
  "pages large sandbox text without a known MIME type: %s",
  async (name) => {
    await writeFile(join(root, name), "first line\nsecond line\n");
    const bridge = createContainerWorkspaceSandboxFsBridge(root);
    const readFile = bridge.readFile.bind(bridge);
    bridge.readFile = async (params) => {
      if (params.maxBytes !== undefined && params.maxBytes < MAX_AUDIO_BYTES + 1) {
        throw new FsSafeError("too-large", "Sandbox file exceeds the bounded read limit.");
      }
      return readFile(params);
    };
    const tool = createSandboxedReadTool({ root: "/workspace", bridge, modelHasAudio: true });
    const result = await tool.execute("page", { path: `/workspace/${name}`, offset: 2, limit: 1 });
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("second line"),
    });
  },
);

it("does not attach a truncated ID3 tag without MPEG frames", async () => {
  await writeFile(join(root, "tag.mp3"), Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 1, 0, 0]));
  expect((await read("tag.mp3", true)).content).toEqual([
    { type: "text", text: expect.stringContaining("Convert the file to WAV or MP3") },
  ]);
});

it.each([
  ["empty.wav", wav(46).subarray(0, 44)],
  ["partial.wav", wav(45)],
  ["partial.mp3", Buffer.from([0xff, 0xfb, 0x90, 0])],
  ["missing-padding.mp3", Buffer.concat([Buffer.from([0xff, 0xfb, 0x92, 0]), Buffer.alloc(413)])],
] as const)("omits recordings without a complete sample or frame: %s", async (name, data) => {
  await writeFile(join(root, name), data);
  expect((await read(name, true)).content).toEqual([
    { type: "text", text: expect.stringContaining("Audio omitted") },
  ]);
});
