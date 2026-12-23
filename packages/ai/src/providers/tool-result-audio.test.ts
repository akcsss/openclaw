import { GenerateContentResponse } from "@google/genai";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { convertMessages } from "../openai-completions-messages.js";
import { assistantMessage } from "../provider-transport-parity.test-support.js";
import {
  PROVIDER_CONTEXT_HANDOFF,
  PROVIDER_MODEL_INPUT,
  type AudioContent,
} from "../provider-types.js";
import { buildAnthropicRequest } from "../transports/anthropic-messages.js";
import { resolveOpenAICompletionsCompat } from "../transports/openai-completions-compat.js";
import { convertProviderResponsesMessages } from "../transports/openai-responses-replay-messages-internal.js";
import type { NativeContext, Model } from "../types.js";
import { buildGoogleInteractionsParams } from "./google-interactions-request.js";
import { projectGoogleMessages } from "./google-messages.js";
import { createGoogleGenerateContentStreams } from "./google-provider-stream.js";
import {
  captureGoogleAudioSlots,
  fitGoogleAudioHistory,
  GOOGLE_REQUEST_BYTES_EXCLUSIVE,
} from "./google-request-body.js";
import { buildGoogleGenerateContentParams } from "./google-shared.js";
import { makeProviderModel } from "./provider-model.test-support.js";
import { projectToolAudio, splitToolAudio } from "./tool-result-audio.js";
import { extractToolResultText } from "./tool-result-text.js";

const wav: AudioContent = { type: "audio", mimeType: "audio/wav", data: "UklGRgQAAABXQVZF" };
const mp3: AudioContent = { type: "audio", mimeType: "audio/mpeg", data: "SUQzBAAAAAAAFA==" };
const labels = ["Audio from tool result #1 (listen):", "Audio from tool result #2 (listen):"];
const wireWav = { type: "input_audio", input_audio: { format: "wav", data: wav.data } };
const wireMp3 = { type: "input_audio", input_audio: { format: "mp3", data: mp3.data } };
function context(model: Model): NativeContext {
  const calls = ["call_one", "call_two"].map((id) => ({
    type: "toolCall" as const,
    id,
    name: "listen",
    arguments: {},
  }));
  return {
    tools: [{ name: "listen", description: "listen", parameters: { type: "object" } }],
    messages: [
      assistantMessage(model, calls, { stopReason: "toolUse" }),
      ...calls.map(({ id }, i) => ({
        role: "toolResult" as const,
        toolCallId: id,
        toolName: "listen",
        isError: false,
        timestamp: i + 2,
        content: i === 0 ? [{ type: "text" as const, text: "first" }, wav] : [mp3],
      })),
    ],
  };
}

it("keeps Responses function outputs adjacent before labelled tool audio", () => {
  const model = makeProviderModel("openai-responses", "openai", "test");
  const input = convertProviderResponsesMessages(model, context(model), new Set(["openai"]), {
    providerInput: ["text", "audio"],
  });
  expect(input.slice(-3)).toEqual([
    { type: "function_call_output", call_id: "call_one", output: "first" },
    { type: "function_call_output", call_id: "call_two", output: "(see attached audio)" },
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: labels[0] },
        wireWav,
        { type: "input_text", text: labels[1] },
        wireMp3,
      ],
    },
  ]);
});

it("keeps Chat Completions tool replies adjacent and never sends undeclared audio", () => {
  const model = makeProviderModel("openai-completions", "openai", "test");
  const source = context(model);
  const compat = resolveOpenAICompletionsCompat(model);
  const omitted = convertMessages(model, source, compat);
  expect(omitted.at(-1)).toMatchObject({
    role: "tool",
    content: "(audio omitted: provider does not support audio input)",
  });
  expect(JSON.stringify(omitted)).not.toContain(wav.data);
  const input = convertMessages({ ...model, input: ["text", "audio"] }, source, compat);
  expect(input.slice(-3)).toMatchObject([
    { role: "tool", tool_call_id: "call_one", content: "first" },
    { role: "tool", tool_call_id: "call_two", content: "(see attached audio)" },
    {
      role: "user",
      content: [
        { type: "text", text: labels[0] },
        wireWav,
        { type: "text", text: labels[1] },
        wireMp3,
      ],
    },
  ]);
});

it.each([
  [false, wav, "provider does not support audio input"],
  [true, { ...wav, data: "" }, "expected WAV or MP3 audio"],
] as const)(
  "keeps structured tool output when audio is omitted: supported=%s",
  (supported, audio, reason) => {
    const model = makeProviderModel("openai-completions", "openai", "test");
    const source = context(model);
    const structured = { type: "json", value: 42 };
    const tool = source.messages[1];
    if (tool?.role !== "toolResult") {
      throw new Error("Missing tool result");
    }
    Object.assign(tool, { content: [structured, audio] });
    const input = convertMessages(
      supported ? { ...model, input: ["text", "audio"] } : model,
      source,
      resolveOpenAICompletionsCompat(model),
    );
    const result = input.find((message) => message.role === "tool");
    expect(result?.content).toContain(JSON.stringify(structured));
    expect(result?.content).toContain(reason);
  },
);

it("keeps structured fallback for history omissions unless the tool supplied text", () => {
  const tool = context(makeProviderModel("openai-completions", "openai", "test")).messages[1];
  if (tool?.role !== "toolResult") {
    throw new Error("Missing tool result");
  }
  const structured = { type: "json", value: 42 };
  Object.assign(tool, { content: [structured, wav] });
  const { content } = splitToolAudio(tool, { index: 1, attachments: [], omitted: new Set([1]) });
  expect(extractToolResultText(content)).toContain(JSON.stringify(structured));
  expect(extractToolResultText([{ type: "text", text: "summary" }, ...content])).toBe(
    "summary\n(tool audio omitted: recording history limit reached)",
  );
});

it("places Gemini tool audio after the grouped function responses", () => {
  const model = makeProviderModel("google-generative-ai", "google", "gemini-3");
  const { contents: input } = buildGoogleGenerateContentParams(model, context(model), {
    [PROVIDER_MODEL_INPUT]: ["text", "audio"],
  });
  expect(input.slice(-2)).toMatchObject([
    {
      role: "user",
      parts: [
        { functionResponse: { response: { output: "first" } } },
        { functionResponse: { response: { output: "(see attached audio)" } } },
      ],
    },
    {
      role: "user",
      parts: [
        { text: labels[0] },
        { inlineData: { mimeType: wav.mimeType, data: wav.data } },
        { text: labels[1] },
        { inlineData: { mimeType: mp3.mimeType, data: mp3.data } },
      ],
    },
  ]);
});

it("marks only earlier tool recordings as removable in managed Gemini requests", () => {
  const model = makeProviderModel("google-generative-ai", "google", "gemini-3");
  const historicalAudio = new WeakSet<object>();
  const contents = projectGoogleMessages({
    model: { ...model, input: ["text", "audio"] },
    replay: "managed",
    requiresToolCallSignature: false,
    historicalAudio,
    messages: [
      { role: "user", content: "first", timestamp: 1 },
      ...context(model).messages,
      { role: "user", content: "second", timestamp: 4 },
      ...context(model).messages,
    ],
  });
  const audio = contents.flatMap((turn) => turn.parts).filter((part) => part.inlineData);
  expect(audio.map((part) => historicalAudio.has(part))).toEqual([true, true, false, false]);
});

it("projects Google Interactions tool audio as a labelled user input", () => {
  const model = makeProviderModel("google-interactions", "google", "gemini-3");
  const { input } = buildGoogleInteractionsParams(model, context(model), {
    [PROVIDER_MODEL_INPUT]: ["text", "audio"],
  });
  expect(input.slice(-3)).toMatchObject([
    { type: "function_result", result: [{ type: "text", text: "first" }] },
    { type: "function_result", result: [{ type: "text", text: "(see attached audio)" }] },
    {
      type: "user_input",
      content: [
        { type: "text", text: labels[0] },
        { type: "audio", mime_type: "audio/wav", data: wav.data },
        { type: "text", text: labels[1] },
        { type: "audio", mime_type: "audio/mp3", data: mp3.data },
      ],
    },
  ]);
});

it("explicitly omits tool audio on managed Anthropic requests", async () => {
  const model = makeProviderModel("anthropic-messages", "anthropic", "test");
  const { params } = await buildAnthropicRequest(
    model,
    context(model),
    undefined,
    "transport",
    false,
    false,
  );
  const body = JSON.stringify(params.messages);
  expect(body).toContain("(audio omitted: provider does not support audio input)");
  expect(body).not.toContain(wav.data);
  expect(body).not.toContain(mp3.data);
});

it("bounds repeated tool recording bytes newest first without mutating replay or human clips", () => {
  const recording = { ...wav, data: "A".repeat(4 * 1024 * 1024) };
  const human = { role: "user" as const, timestamp: 0, content: [recording] };
  const messages = [
    human,
    ...Array.from({ length: 180 }, (_, i) => ({
      role: "toolResult" as const,
      toolName: "listen",
      toolCallId: String(i),
      isError: false,
      content: [recording],
      timestamp: i + 1,
    })),
  ];
  const projected = projectToolAudio(messages, true);
  expect(projected[0]).toBe(human);

  expect(projected[1]?.content[0]).toMatchObject({ text: expect.stringContaining("limit") });
  expect(projected.at(-2)?.content[0]).toMatchObject({ text: "(see attached audio)" });
  const turn = projected.at(-1);
  expect(
    turn?.role === "user" &&
      Array.isArray(turn.content) &&
      turn.content.filter((block) => block.type === "audio").length,
  ).toBe(5);
  expect(messages[1]?.content[0]).toBe(recording);
});

it("trims shifted Google history but not audio changed in place by a hook", () => {
  const audio = (data: string) => ({ inlineData: { mimeType: wav.mimeType, data } });
  const changed = audio(wav.data);
  const history = audio("A".repeat(256));
  const historicalAudio = new WeakSet<object>([changed, history]);
  const parts: unknown[] = [changed, history];
  const request = { contents: [{ role: "user", parts }] };
  const restore = captureGoogleAudioSlots(request, historicalAudio, new WeakSet());
  changed.inlineData.data = "B".repeat(256);
  parts.unshift({ text: "inserted" });
  restore(request);
  fitGoogleAudioHistory(request, GOOGLE_REQUEST_BYTES_EXCLUSIVE, historicalAudio);
  expect(parts).toEqual([
    { text: "inserted" },
    audio("B".repeat(256)),
    { text: "(audio omitted: recording history limit reached)" },
  ]);
});

it.each([false, true])(
  "keeps shifted current Google audio when it matches removed history (clone=%s)",
  (clone) => {
    const audio = (value: string) => ({
      inlineData: { mimeType: wav.mimeType, data: value.repeat(256) },
    });
    const history = audio("A");
    const current = audio("A");
    const tools = [audio("B"), audio("B")];
    const historicalAudio = new WeakSet<object>([history]);
    const toolAudio = new WeakSet<object>(tools);
    const request = {
      contents: [history, current, ...tools].map((part) => ({ role: "user", parts: [part] })),
    };
    const restore = captureGoogleAudioSlots(request, historicalAudio, toolAudio);
    const next = clone ? structuredClone(request) : request;
    next.contents.shift();
    restore(next);
    fitGoogleAudioHistory(
      next,
      GOOGLE_REQUEST_BYTES_EXCLUSIVE,
      historicalAudio,
      undefined,
      toolAudio,
    );
    expect(next.contents.flatMap((turn) => turn.parts)).toEqual([
      audio("A"),
      { text: expect.stringContaining("tool audio omitted") },
      audio("B"),
    ]);
  },
);

it("fits the direct Gemini SDK request after a cloning hook while preserving current human audio", async () => {
  const model = makeProviderModel("google-generative-ai", "google", "gemini-3");
  const input = context(model);
  const tool = input.messages[1];
  if (tool?.role !== "toolResult") {
    throw new Error("Missing tool result");
  }
  tool.content = [{ ...wav, data: "A".repeat(19_990_000) }];
  let wire = "";
  const { stream } = createGoogleGenerateContentStreams("google-generative-ai", () => ({
    models: {
      generateContentStream(request) {
        wire = JSON.stringify(request);
        return (async function* () {
          yield new GenerateContentResponse();
        })();
      },
    },
  }));
  await stream(
    model,
    { messages: [] },
    {
      [PROVIDER_CONTEXT_HANDOFF]: async () => input,
      [PROVIDER_MODEL_INPUT]: ["text", "audio"],
      onPayload: (payload) => {
        const copy = structuredClone(payload);
        if (!isRecord(copy) || !Array.isArray(copy.contents)) {
          throw new Error("Missing Google request");
        }
        copy.contents.push({
          role: "user",
          parts: [
            { text: "x".repeat(10_000) },
            { inlineData: { mimeType: wav.mimeType, data: wav.data } },
          ],
        });
        return copy;
      },
    },
  ).result();
  expect(wire.length).toBeGreaterThan(0);
  expect(Buffer.byteLength(wire)).toBeLessThan(20_000_000);
  expect(wire).toContain(wav.data);
  expect(wire).toContain(mp3.data);
  expect(wire).toContain("tool audio omitted");
});

it("gets direct Gemini tool recordings from the provider handoff, not the legacy stream context", async () => {
  const model = makeProviderModel("google-generative-ai", "google", "gemini-3");
  let wire = "";
  const { stream } = createGoogleGenerateContentStreams("google-generative-ai", () => ({
    models: {
      generateContentStream(request) {
        wire = JSON.stringify(request);
        return (async function* () {
          yield new GenerateContentResponse();
        })();
      },
    },
  }));
  await stream(
    model,
    { messages: [] },
    {
      [PROVIDER_MODEL_INPUT]: ["text", "audio"],
      [PROVIDER_CONTEXT_HANDOFF]: async () => context(model),
    },
  ).result();
  expect(wire).toContain(wav.data);
  expect(wire).toContain(mp3.data);
});
