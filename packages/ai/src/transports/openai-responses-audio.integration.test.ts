import type { Context, Model, NativeContext } from "@openclaw/llm-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { assistantMessage } from "../provider-transport-parity.test-support.js";
import {
  PROVIDER_CONTEXT_HANDOFF,
  PROVIDER_MODEL_INPUT,
  PROVIDER_STATE_SCOPE,
  type AudioContent,
  type ProviderContext,
  type ProviderStreamOptions,
} from "../provider-types.js";
import {
  streamOpenAIResponses,
  streamSimpleOpenAIResponses,
} from "../providers/openai-responses.js";
import { claimConversationProviderState } from "../session-resources.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-responses-client.js";
import { PersistentResponsesTurn } from "./openai-responses-continuation.js";
import {
  createResponsesLoopbackServer,
  responsesLoopbackModel,
} from "./openai-responses-loopback.test-support.js";
import { prepareCompactedInput } from "./openai-responses-params-internal.js";
import {
  completedResponse,
  outputItem,
  wireCall,
  userMessage,
  wireMessage,
  wireUser,
} from "./openai-stream-cases.test-support.js";

const model: Model<"openai-responses"> = { ...responsesLoopbackModel, input: ["text", "image"] };
const wav: AudioContent = { type: "audio", data: "UklGRgQAAABXQVZF", mimeType: "audio/wav" };
const mp3: AudioContent = { type: "audio", data: "SUQzBAAAAAAAFA==", mimeType: "audio/mpeg" };
const text = (value: string) => ({ type: "text" as const, text: value });
const wireWav = { type: "input_audio", input_audio: { format: "wav", data: wav.data } };
const wireMp3 = { type: "input_audio", input_audio: { format: "mp3", data: mp3.data } };
const transport = createOpenAIResponsesTransportStreamFn();
const options = {
  apiKey: "synthetic-key",
  transport: "sse",
  [PROVIDER_MODEL_INPUT]: ["text", "image", "audio"],
} satisfies ProviderStreamOptions;

async function loopback() {
  const server = await createResponsesLoopbackServer((turn) => [
    completedResponse(`resp_${turn}`, [wireMessage(`msg_${turn}`, `answer ${turn}`)]),
  ]);
  onTestFinished(() => server.close());
  return server;
}

it.each([
  ["direct", streamOpenAIResponses],
  ["simple", streamSimpleOpenAIResponses],
  ["managed", transport],
] as const)("sends %s audio in original user block order over HTTP", async (_, stream) => {
  const server = await loopback();
  const context = { messages: [userMessage("canonical")] };
  const image = {
    type: "image" as const,
    mimeType: "image/gif",
    data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
  };
  const projected: ProviderContext = {
    messages: [{ ...userMessage(""), content: [text("before"), wav, image, mp3, text("after")] }],
  };
  const handoff = vi.fn(async () => projected);
  const result = await (
    await stream(model, context, { ...options, [PROVIDER_CONTEXT_HANDOFF]: handoff })
  ).result();
  expect(result.stopReason).toBe("stop");
  expect(handoff).toHaveBeenCalledOnce();
  expect(context.messages).toEqual([userMessage("canonical")]);
  expect(model.input).toEqual(["text", "image"]);
  expect(server.requests[0]?.input).toEqual([
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "before" },
        wireWav,
        { type: "input_image", detail: "auto", image_url: `data:image/gif;base64,${image.data}` },
        wireMp3,
        { type: "input_text", text: "after" },
      ],
    },
  ]);
});

it.each([
  ["direct", streamOpenAIResponses],
  ["managed", transport],
] as const)("keeps %s unsupported media out of requests", async (_, stream) => {
  const server = await loopback();
  const context = { messages: [userMessage("Audio omitted")] };
  const handoff = vi.fn(async () => ({
    messages: [{ ...userMessage(""), content: [{ ...wav, mimeType: "audio/ogg" }] }],
  }));
  const requestOptions = { ...options, [PROVIDER_CONTEXT_HANDOFF]: handoff };
  const fallback = await (
    await stream(model, context, { ...requestOptions, [PROVIDER_MODEL_INPUT]: model.input })
  ).result();
  expect(fallback.stopReason).toBe("stop");
  expect(handoff).not.toHaveBeenCalled();
  expect(server.requests[0]?.input).toEqual([wireUser("Audio omitted")]);
  const invalid = await (await stream(model, context, requestOptions)).result();
  expect(invalid.stopReason).toBe("stop");
  expect(server.requests[1]?.input).toEqual([
    wireUser("(audio omitted: expected WAV or MP3 audio)"),
  ]);
});

it("rebuilds a prepared compacted request when the handoff supplies audio", async () => {
  const server = await loopback();
  const context = { messages: [userMessage("after compaction")] };
  const prepared = prepareCompactedInput(model, context, options, new Set());
  const requestOptions = {
    ...options,
    takeCompactedInput: prepared.take,
    missingCompactedDeadline: prepared.evidence,
    [PROVIDER_CONTEXT_HANDOFF]: async () => ({
      messages: [{ ...userMessage(""), content: [text("after compaction"), mp3] }],
    }),
  };
  const result = await (await transport(model, context, requestOptions)).result();
  expect(result.stopReason).toBe("stop");
  expect(prepared.input).toEqual([wireUser("after compaction")]);
  expect(server.requests[0]?.input).toEqual([
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "after compaction" }, wireMp3],
    },
  ]);
});

it("continues matching audio-only history and replays when its bytes change", async () => {
  const server = await loopback();
  const sessionId = "audio-history";
  const scope = claimConversationProviderState(sessionId);
  const first = userMessage("");
  const run = async (audio: AudioContent, ...tail: Context["messages"]) => {
    const requestOptions = {
      ...options,
      sessionId,
      [PROVIDER_STATE_SCOPE]: scope,
      [PROVIDER_CONTEXT_HANDOFF]: async () => ({
        messages: [{ ...first, content: [text(""), audio] }, ...tail],
      }),
      onPayload: (payload: unknown) => Object.assign({}, payload, { store: true }),
    } satisfies ProviderStreamOptions;
    return (await transport(model, { messages: [first, ...tail] }, requestOptions)).result();
  };
  const answer = await run(wav);
  const next = userMessage("continue", 2);
  const second = await run(wav, answer, next);
  const changed = { ...wav, data: "UklGRggAAABXQVZFAAAAAA==" };
  const third = await run(changed, answer, next, second, userMessage("again", 3));
  expect([answer.stopReason, second.stopReason, third.stopReason]).toEqual([
    "stop",
    "stop",
    "stop",
  ]);
  expect(server.requests[0]?.input).toEqual([
    { type: "message", role: "user", content: [wireWav] },
  ]);
  expect(server.requests[1]).toMatchObject({
    previous_response_id: "resp_1",
    input: [wireUser("continue")],
  });
  expect(server.requests[2]).not.toHaveProperty("previous_response_id");
  expect(server.requests[2]?.input).toContainEqual({
    type: "message",
    role: "user",
    content: [{ type: "input_audio", input_audio: { format: "wav", data: changed.data } }],
  });
});

it("sends managed tool audio once in a labelled user message after the function output", async () => {
  const server = await loopback();
  const call = { type: "toolCall" as const, id: "call_listen", name: "listen", arguments: {} };
  const context: NativeContext = {
    messages: [
      userMessage("listen"),
      assistantMessage(model, [call], { stopReason: "toolUse" }),
      {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        isError: false,
        timestamp: 2,
        content: [wav, { ...mp3, mimeType: "audio/ogg" }],
      },
    ],
  };
  const result = await (await transport(model, context, options)).result();
  expect(result.stopReason).toBe("stop");
  expect(server.requests[0]?.input).toEqual([
    expect.objectContaining({ role: "user", content: [{ type: "input_text", text: "listen" }] }),
    expect.objectContaining({ type: "function_call", call_id: call.id }),
    {
      type: "function_call_output",
      call_id: call.id,
      output: "(audio omitted: expected WAV or MP3 audio)",
    },
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Audio from tool result #1 (listen):" }, wireWav],
    },
  ]);
});

it("keeps accepted recording history on a persistent tool continuation at the audio limit", async () => {
  const server = await createResponsesLoopbackServer((turn) => {
    const item = turn < 3 ? wireCall(String(turn), "read") : wireMessage("msg_done", "done");
    return [
      outputItem("done", item, 0),
      completedResponse(`resp_${turn}`, [item], { store: true }),
    ];
  });
  onTestFinished(() => server.close());
  const persistentReasoning = new PersistentResponsesTurn();
  const requestOptions = {
    ...options,
    persistentReasoning,
    onPayload: (payload: unknown) => Object.assign({}, payload, { store: true }),
  };
  const context: NativeContext = { messages: [userMessage("Read both files.")] };
  const send = async () => (await transport(model, context, requestOptions)).result();
  for (const id of [1, 2]) {
    const reply = await send();
    const call = reply.content.find((block) => block.type === "toolCall");
    if (!call) {
      throw new Error(reply.errorMessage ?? "Missing read call");
    }
    context.messages.push(reply, {
      role: "toolResult",
      toolCallId: call.id,
      toolName: "read",
      timestamp: id + 1,
      isError: false,
      content: [{ ...wav, data: (id === 1 ? "A" : "B").repeat(12_000_000) }],
    });
  }
  const result = await send();
  expect(result.errorMessage).toBeUndefined();
  expect(result.stopReason).toBe("stop");
  expect(server.requests[1]?.previous_response_id).toBe("resp_1");
  expect(server.rawRequests[1]).toContain('"type":"input_audio"');
  expect(server.requests[2]).toMatchObject({
    previous_response_id: "resp_2",
    input: [
      {
        type: "function_call_output",
        call_id: "call_2",
        output: expect.stringContaining("recording history limit reached"),
      },
    ],
  });
});
