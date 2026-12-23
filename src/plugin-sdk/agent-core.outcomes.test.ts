import { expect, it, vi } from "vitest";
import {
  createTurnSequenceStream,
  makeAssistantMessage,
  makeCall,
  makeTool,
  model,
  user,
} from "../../packages/agent-core/src/agent-loop.test-support.js";
import { attachInternalToolExecutionPreparer } from "../../packages/agent-core/src/internal-hooks.js";
import type { AgentEvent as NativeAgentEvent } from "../../packages/agent-core/src/types.js";
import { toToolDefinitions } from "../agents/agent-tool-definition-adapter.js";
import { wrapToolDefinition } from "../agents/sessions/tools/tool-definition-wrapper.js";
import { decodePostgresError } from "../infra/postgres-sync/protocol.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import {
  Agent,
  compact,
  convertToLlm,
  DEFAULT_COMPACTION_SETTINGS,
  generateSummary,
  runAgentLoop,
  shouldCompact,
  type AgentEvent,
  type AgentMessage,
} from "./agent-core.js";
import { NativeRuntimeAgent as RuntimeAgent } from "./agent-core.runtime.js";
import type { Message } from "./llm.js";

it.each(
  ["Agent", "runAgentLoop"].flatMap((entry) =>
    ["text", "nested", "prepared"].map((source) => ({ entry, source })),
  ),
)(
  "projects $source execution events and uses the subscriber's replacement in $entry history and the next request",
  async ({ entry, source }) => {
    const read = makeTool("read");
    const clip = { type: "audio" as const, mimeType: "audio/wav", data: "Y2xpcA==" };
    const original = { type: "text" as const, text: "original" };
    const omitted = { type: "text", text: expect.stringContaining("audio omitted") };
    const details = { result: { content: [clip] } };
    if (source === "nested") {
      read.execute = async (_id, _args, _signal, update) => {
        const result = { content: [original], details };
        update?.(result);
        return result;
      };
    } else if (source === "prepared") {
      attachInternalToolExecutionPreparer(read, async ({ args, onUpdate }) => ({
        kind: "ready",
        args,
        async execute(start) {
          start?.();
          const result = { content: [original, clip], details };
          onUpdate?.(result);
          return result;
        },
        dispose() {},
      }));
    }
    const tools = [read];
    const execution: unknown[] = [];
    const requests: Message[][] = [];
    const streamFn = createTurnSequenceStream(
      [[makeCall("read")], [{ type: "text", text: "done" }]],
      requests,
    );
    const replace = (event: AgentEvent) => {
      if (event.type === "tool_execution_update") {
        execution.push(event.partialResult);
      } else if (event.type === "tool_execution_end") {
        execution.push(event.result);
      }
      if (event.type === "message_end" && event.message.role === "toolResult") {
        event.message = { ...event.message, content: [{ type: "text", text: "bounded" }] };
      }
    };
    let history: readonly AgentMessage[];
    if (entry === "Agent") {
      const agent = new Agent({ initialState: { model, tools }, streamFn });
      agent.subscribe(replace);
      await agent.prompt("run");
      history = agent.state.messages;
    } else {
      history = await runAgentLoop(
        [user()],
        { systemPrompt: "", messages: [], tools },
        { model, convertToLlm },
        replace,
        undefined,
        streamFn,
      );
    }
    if (source !== "text") {
      const projected = {
        content: source === "prepared" ? [original, omitted] : [original],
        details: { result: { content: [omitted] } },
      };
      expect(execution).toEqual([projected, projected]);
    }
    const expected = { role: "toolResult", content: [{ type: "text", text: "bounded" }] };
    expect(requests[1]?.at(-1)).toMatchObject(expected);
    expect(history.find((message) => message.role === "toolResult")).toMatchObject(expected);
  },
);

it("observes native steering through the SDK prototype and keeps recordings in the host history", () => {
  const clip = { type: "audio" as const, mimeType: "audio/wav", data: "Y2xpcA==" };
  const result = {
    role: "toolResult" as const,
    toolName: "read",
    toolCallId: "audio",
    content: [clip],
    isError: false,
    timestamp: 1,
  };
  const agent = new RuntimeAgent({ initialState: { messages: [result] } });
  const observed = vi.spyOn(Agent.prototype, "admitSteeringMessage");
  try {
    agent.steer({ role: "user", content: "continue", timestamp: 2 });
    expect(observed).toHaveBeenCalledOnce();
    expect(convertToLlm(agent.state.messages)[0]?.content).toEqual([
      { type: "text", text: expect.stringContaining("audio omitted") },
    ]);
    expect(agent.state.messages[0]).toMatchObject({ role: "toolResult", content: [clip] });
  } finally {
    observed.mockRestore();
  }
});

const admissionFailurePhases = [
  "prepare-throw",
  "prepare-result",
  "started-sequential",
  "result-persistence",
  "aborted-settlement",
] as const;

it.each(admissionFailurePhases)(
  "releases unstarted admission after a local failure at %s",
  async (phase) => {
    const failure = new SqliteWorkerError("Synthetic unsettled write", "outcome-unknown");
    const executePrefix = vi.fn(async () => ({ content: [], details: {} }));
    const executeTail = vi.fn(async () => ({ content: [], details: {} }));
    const failing = makeTool("failing");
    const started = phase === "started-sequential" || phase === "result-persistence";
    if (phase === "started-sequential") {
      failing.execute = async () => {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        throw failure;
      };
    } else if (phase === "prepare-throw" || phase === "prepare-result") {
      attachInternalToolExecutionPreparer(failing, async () => {
        if (phase === "prepare-throw") {
          throw failure;
        }
        return { kind: "immediate", outcome: { kind: "error", error: failure }, dispose() {} };
      });
    }
    const streamFn = vi.fn(
      createTurnSequenceStream([
        [makeCall("prefix", "prefix"), makeCall("failing", "failing"), makeCall("tail", "tail")],
      ]),
    );
    const agent = new Agent({
      toolExecution: started ? "sequential" : "parallel",
      initialState: {
        tools: [
          { ...makeTool("prefix"), execute: executePrefix },
          failing,
          { ...makeTool("tail"), execute: executeTail },
        ],
      },
      streamFn,
    });
    agent.subscribe((event) => {
      if (phase === "aborted-settlement") {
        if (event.type === "tool_execution_start" && event.toolCallId === "failing") {
          agent.abort();
        }
        if (event.type === "tool_execution_end" && event.toolCallId === "prefix") {
          throw failure;
        }
      }
      if (
        phase === "result-persistence" &&
        event.type === "message_end" &&
        event.message.role === "toolResult" &&
        event.message.toolCallId === "failing"
      ) {
        throw failure;
      }
    });

    await expect(agent.prompt("Run the admitted tools")).rejects.toBe(failure);
    expect(streamFn).toHaveBeenCalledOnce();
    expect(executePrefix).toHaveBeenCalledTimes(started ? 1 : 0);
    expect(executeTail).not.toHaveBeenCalled();
    expect(agent.state.isStreaming).toBe(false);
  },
);

it.each(["code", "nested errors"])(
  "keeps unreadable %s diagnostics from ending an ordinary tool turn",
  async (field) => {
    const failure = new AggregateError([], "Synthetic tool failure");
    const unsafe = () => {
      throw new Error("Diagnostic access must not replace the original tool failure");
    };
    if (field === "code") {
      Object.defineProperty(failure, "code", { get: unsafe });
    } else {
      Object.defineProperty(failure.errors, Symbol.iterator, { get: unsafe });
    }
    const streamFn = vi.fn(
      createTurnSequenceStream([
        [makeCall("failing", "failing")],
        [{ type: "text", text: "Continued after the tool failure" }],
      ]),
    );
    const agent = new Agent({
      streamFn,
      initialState: {
        tools: [
          {
            ...makeTool("failing"),
            async execute() {
              throw failure;
            },
          },
        ],
      },
    });
    await expect(agent.prompt("Run the synthetic tool")).resolves.toBeUndefined();
    expect(streamFn).toHaveBeenCalledTimes(2);
    expect(agent.state.errorMessage).toBeUndefined();
    expect(agent.state.messages).toContainEqual(
      expect.objectContaining({ role: "toolResult", toolCallId: "failing", isError: true }),
    );
  },
);

const uncertainWrite = () => new SqliteWorkerError("Unconfirmed write", "outcome-unknown");
const diskFailure = Object.assign(new Error("Disk full"), { code: "SQLITE_FULL" });
const unreadableAggregate = new AggregateError([new Error("Sibling"), uncertainWrite()], "Failure");
Object.defineProperty(unreadableAggregate.errors, Symbol.iterator, {
  get() {
    throw new Error("Unreadable diagnostic");
  },
});
it.each([
  ["unknown outcome", uncertainWrite(), true],
  [
    "database cancellation",
    decodePostgresError({ name: "error", code: "57014", message: "Cancelled" }),
    true,
  ],
  [
    "disk failure with uncertain cleanup",
    new AggregateError([diskFailure, uncertainWrite()], "Cleanup", { cause: diskFailure }),
    true,
  ],
  ["unreadable aggregate diagnostics", unreadableAggregate, true],
  ["ordinary failure", new Error("Tool failed"), false],
  ["SQLite contention", Object.assign(new Error("Busy"), { code: "SQLITE_BUSY" }), false],
  ["ordinary AbortError", Object.assign(new Error("Aborted"), { name: "AbortError" }), false],
] as const)("settles accepted tools before reporting %s", async (_name, failure, local) => {
  const siblingStarted = Promise.withResolvers<void>();
  const failureThrown = Promise.withResolvers<void>();
  const releaseSibling = Promise.withResolvers<void>();
  let siblingSettled = false;
  const streamFn = vi.fn(
    createTurnSequenceStream([
      [makeCall("failing", "fail"), makeCall("sibling", "hold")],
      [{ type: "text", text: "Continued" }],
    ]),
  );
  const agent = new RuntimeAgent({
    initialState: {
      tools: toToolDefinitions([
        {
          ...makeTool("failing"),
          async execute() {
            await siblingStarted.promise;
            failureThrown.resolve();
            throw failure;
          },
        },
        {
          ...makeTool("sibling"),
          async execute() {
            siblingStarted.resolve();
            await releaseSibling.promise;
            siblingSettled = true;
            return { content: [{ type: "text", text: "Completed" }], details: {} };
          },
        },
      ]).map((definition) => wrapToolDefinition(definition)),
    },
    streamFn,
  });
  const events: NativeAgentEvent[] = [];
  agent.subscribe((event) => {
    events.push(event);
  });
  const pending = agent.prompt("Run the synthetic tools");
  void pending.catch(() => {});
  try {
    await failureThrown.promise;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(agent.state.isStreaming).toBe(true);
    expect(siblingSettled).toBe(false);
  } finally {
    releaseSibling.resolve();
    await pending.catch(() => {});
  }
  if (local) {
    await expect(pending).rejects.toBe(failure);
  } else {
    await expect(pending).resolves.toBeUndefined();
  }
  expect(siblingSettled).toBe(true);
  expect(agent.state.isStreaming).toBe(false);
  expect(streamFn).toHaveBeenCalledTimes(local ? 1 : 2);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "message_end",
      message: expect.objectContaining({ role: "toolResult", toolCallId: "hold" }),
    }),
  );
});

it("preserves ordinary caller abort behavior", async () => {
  const reason = Object.assign(new Error("Synthetic user cancellation"), { name: "AbortError" });
  const agent = new Agent({
    streamFn: vi.fn(() => {
      throw new Error("Unexpected provider request");
    }),
  });
  agent.subscribe((event) => {
    if (event.type === "turn_start") {
      agent.abort(reason);
    }
  });
  await expect(agent.prompt("Synthetic cancelled turn")).resolves.toBeUndefined();
  expect(agent.state.isStreaming).toBe(false);
  expect(agent.state.messages).toContainEqual(
    expect.objectContaining({
      role: "assistant",
      stopReason: "aborted",
    }),
  );
});

it.each([
  new SqliteWorkerError("Synthetic unacknowledged write", "outcome-unknown"),
  decodePostgresError({ name: "error", code: "57014", message: "Synthetic cancellation" }),
])("retains local database failures through the agent loop", async (failure) => {
  const agent = new Agent({
    transformContext: async () => {
      throw failure;
    },
    streamFn: vi.fn(() => {
      throw new Error("Unexpected provider request");
    }),
  });
  const events: AgentEvent[] = [];
  agent.subscribe((event) => {
    events.push(event);
  });
  await expect(agent.prompt("Synthetic turn")).rejects.toBe(failure);
  expect(agent.state.isStreaming).toBe(false);
  expect(
    events.some((event) => event.type === "message_end" && event.message.role === "assistant"),
  ).toBe(false);
});

it.each(["before-provider", "after-provider-abort"] as const)(
  "retains a local abort reason %s",
  async (phase) => {
    const failure = new SqliteWorkerError("Synthetic lost connection", "outcome-unknown");
    const agent = new Agent({
      streamFn: () => {
        const stream = createAssistantMessageEventStream();
        const message = { ...makeAssistantMessage([]), stopReason: "aborted" as const };
        stream.push({ type: "error", reason: "aborted", error: message });
        stream.end();
        return stream;
      },
    });
    agent.subscribe((event) => {
      if (
        (phase === "before-provider" && event.type === "turn_start") ||
        (phase === "after-provider-abort" &&
          event.type === "message_end" &&
          event.message.role === "assistant")
      ) {
        agent.abort(failure);
      }
    });
    await expect(agent.prompt("Synthetic abort")).rejects.toBe(failure);
    expect(agent.state.isStreaming).toBe(false);
  },
);

it("keeps the shipped compaction exports loadable and rejects the removed summarizer by code", () => {
  for (const retired of [compact, generateSummary]) {
    expect(() => retired()).toThrow(expect.objectContaining({ code: "PLUGIN_CAPABILITY_REMOVED" }));
  }
  expect(shouldCompact(190_000, 200_000, DEFAULT_COMPACTION_SETTINGS)).toBe(true);
  expect(shouldCompact(10_000, 200_000, DEFAULT_COMPACTION_SETTINGS)).toBe(false);
});
