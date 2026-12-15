import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { BLOCKED_TOOL_CALL_ABORT_FLOOR_MS as WORK_GRACE_MS } from "../../logging/diagnostic-run-activity.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { hasModelFallbackStop } from "../failover-error.js";
import { waitUntilAborted } from "./execute-plugin.test-support.js";
import { executePreparedCliRun } from "./execute.js";
import {
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./execute.test-support.js";

const NO_OUTPUT_MS = 1_000;
const RUN_TIMEOUT_MS = 60_000;
const TOOL = {
  type: "assistant",
  message: {
    role: "assistant",
    content: [{ type: "tool_use", id: "tool", name: "Bash", input: { command: "sleep 2400" } }],
  },
};
const execute = wrapPreparedCliRunWithTestAdmission(executePreparedCliRun);

it.each(["429 Too Many Requests", "HTTP 500 Internal Server Error"])(
  "stops manual replay after native tool use followed by %s",
  async (message) => {
    vi.useRealTimers();
    const context = buildPreparedCliRunContext({
      model: "picked",
      config: { plugins: { enabled: false } },
      workspaceDir: process.cwd(),
      timeoutMs: RUN_TIMEOUT_MS,
      backend: { command: process.execPath, sessionMode: "none", systemPromptFileArg: undefined },
    });
    context.params.modelFallbackAvailability = {
      kind: "rate_limit_only",
      models: ["other/backup"],
    };
    context.backendResolved.bundleMcp = false;
    context.executionTarget = {
      kind: "plugin",
      async *execute() {
        yield TOOL;
        yield { type: "result", is_error: true, errors: [message] };
      },
    };
    const failure = await execute(context).catch((error: unknown) => error);
    expect(failure).toMatchObject({ message });
    expect(hasModelFallbackStop(failure)).toBe(true);
  },
);

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
});
afterEach(() => {
  supervisorSpawnMock.mockReset();
  vi.useRealTimers();
});

it.each([
  { mode: "no-output", startsTool: true, stopsFallback: true },
  { mode: "no-output", startsTool: false, stopsFallback: false },
  { mode: "overall", startsTool: true, stopsFallback: true },
] as const)(
  "$mode timeout, tool started: $startsTool -> fallback stopped: $stopsFallback",
  async ({ mode, startsTool, stopsFallback }) => {
    const noOutputMs = mode === "overall" ? 3_600_000 : NO_OUTPUT_MS;
    const started = createDeferred();
    const context = buildPreparedCliRunContext({
      runId: `timeout-${mode}-${startsTool}`,
      model: "fixture-model",
      config: { plugins: { enabled: false } },
      timeoutMs: mode === "overall" ? RUN_TIMEOUT_MS : 3_600_000,
      backend: {
        command: process.execPath,
        sessionMode: "none",
        reliability: {
          watchdog: {
            fresh: { minMs: noOutputMs, maxMs: noOutputMs },
          },
        },
      },
    });
    context.backendResolved.bundleMcp = false;
    context.executionTarget = {
      kind: "plugin",
      async *execute(execution) {
        if (startsTool) {
          yield TOOL;
        }
        started.resolve();
        await waitUntilAborted(execution);
      },
    };
    const run = execute(context).catch((error: unknown) => error);
    await started.promise;
    await vi.advanceTimersByTimeAsync(WORK_GRACE_MS + RUN_TIMEOUT_MS);
    const failure = await run;
    expect(failure).toMatchObject({ name: "FailoverError", cliTimeout: { mode } });
    expect(hasModelFallbackStop(failure)).toBe(stopsFallback);
  },
);
