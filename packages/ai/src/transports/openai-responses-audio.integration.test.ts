import type { Context, Model, NativeContext } from "@openclaw/llm-core";
import { standardStreamContext } from "@openclaw/llm-core/types";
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
import { buildProviderReplayContext } from "./provider-replay-context.js";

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

it("admits only generated tool audio when rebuilding a compacted Persistent deadline", async () => {
  const server = await loopback();
  const sessionId = "compacted-audio";
  const persistentReasoning = new PersistentResponsesTurn();
  const call = { type: "toolCall" as const, id: "call_one", name: "read", arguments: {} };
  const first = {
    ...assistantMessage(model, [call], { stopReason: "toolUse", responseId: "one" }),
    openclawResponsesInputReplay: {
      timing: {
        ...buildProviderReplayContext(model, { sessionId }),
        items: [
          {
            index: 0,
            item: {
              type: "current_time_reminder",
              id: "ctr_one",
              current_time: "2026-12-07T14:01:00Z",
            },
          },
        ],
      },
    },
  };
  const native: NativeContext = {
    messages: [
      userMessage("summary"),
      first,
      {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        timestamp: 2,
        isError: false,
        content: [wav],
      },
      userMessage("resume"),
      assistantMessage(model, [text("Fixed.")], { responseId: "fixed" }),
      userMessage("another question"),
    ],
  };
  const send = async (handoff: ProviderContext) => {
    const request = {
      ...options,
      sessionId,
      persistentReasoning,
      [PROVIDER_CONTEXT_HANDOFF]: async () => handoff,
      onPayload: (payload: unknown) => structuredClone(payload),
    };
    const { context, ...replay } = persistentReasoning.restoreCompactedContext(
      model,
      standardStreamContext(native),
      sessionId,
      () => [],
      request,
    );
    expect(replay.missingDeadline).toBeDefined();
    const prepared = {
      ...request,
      missingCompactedDeadline: replay.missingDeadline,
      takeCompactedInput: replay.takeCompactedInput,
    };
    return (await transport(model, context, prepared)).result();
  };
  const extra = { ...userMessage(""), content: [text("Audio from tool result #1 (read):"), wav] };
  expect((await send({ messages: [...native.messages, extra] })).stopReason).toBe("error");
  expect(server.requests).toHaveLength(0);
  expect((await send(native)).stopReason).toBe("stop");
  expect(server.requests).toHaveLength(1);
  expect(server.requests[0]?.input).toEqual([
    wireUser("summary"),
    expect.objectContaining({ type: "function_call", call_id: call.id }),
    { type: "function_call_output", call_id: call.id, output: "(see attached audio)" },
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Audio from tool result #1 (read):" }, wireWav],
    },
    wireUser("resume"),
    expect.objectContaining({
      role: "assistant",
      content: [{ type: "output_text", text: "Fixed.", annotations: [] }],
    }),
    expect.objectContaining({ type: "configuration_update" }),
    wireUser("another question"),
  ]);
});

it.each([
  { stored: true, compact: false },
  { stored: true, compact: true },
  { stored: false, compact: true },
])(
  "budgets Persistent tool audio against submitted history (stored=$stored, compact=$compact)",
  async ({ stored, compact }) => {
    const server = await createResponsesLoopbackServer((turn) => {
      const item = turn < 4 ? wireCall(String(turn), "read") : wireMessage("msg_done", "done");
      return [
        outputItem("done", item, 0),
        completedResponse(`resp_${turn}`, [item], { store: stored }),
      ];
    });
    onTestFinished(() => server.close());
    const persistentReasoning = new PersistentResponsesTurn();
    const requestOptions = {
      ...options,
      persistentReasoning,
      onPayload: (payload: unknown) => Object.assign({}, payload, { store: stored }),
    };
    const context: NativeContext = { messages: [userMessage("Read all files.")] };
    const send = async () => (await transport(model, context, requestOptions)).result();
    const first = "A".repeat(12_000_000);
    const second = "B".repeat(12_000_000);
    for (const [i, data] of [first, second, wav.data].entries()) {
      const reply = await send();
      const call = reply.content.find((block) => block.type === "toolCall");
      if (!call) {
        throw new Error(reply.errorMessage ?? "Missing read call");
      }
      if (compact && i === 1) {
        persistentReasoning.recordCompaction([reply]);
        context.messages = [userMessage("summary")];
      }
      context.messages.push(reply, {
        role: "toolResult",
        toolCallId: call.id,
        toolName: "read",
        timestamp: i + 2,
        isError: false,
        content: [{ ...wav, data }],
      });
    }
    const result = await send();
    expect(result.errorMessage).toBeUndefined();
    expect(result.stopReason).toBe("stop");
    expect(server.requests.map((request) => request.previous_response_id)).toEqual(
      stored
        ? [undefined, "resp_1", "resp_2", "resp_3"]
        : [undefined, undefined, undefined, undefined],
    );
    const recordings = server.rawRequests.map((body) =>
      [first, second, wav.data].map((data) => body.split(data).length - 1),
    );
    expect(recordings).toEqual([
      [0, 0, 0],
      [1, 0, 0],
      [stored ? 0 : 1, stored && compact ? 1 : 0, 0],
      [stored ? 0 : 1, 0, 1],
    ]);
    if (!stored || !compact) {
      expect(server.requests[2]?.input).toContainEqual({
        type: "function_call_output",
        call_id: "call_2",
        output: "(tool audio omitted: recording history limit reached)",
      });
    }
  },
);
