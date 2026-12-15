import { afterEach, expect, it, vi } from "vitest";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { hasModelFallbackStop } from "../failover-error.js";
import { runWithModelFallback } from "../model-fallback-runner.js";
import { executePreparedCliRun } from "./execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./execute.test-support.js";

afterEach(() => {
  supervisorSpawnMock.mockReset();
});

const prefixedError = 'API Error: 429 {"type":"error","message":"Request failed"}';
const manual = { kind: "rate_limit_only" as const, models: ["anthropic/backup"] };

function failingCli(stdout: string, stderr: string, exitCode = 1) {
  const context = buildPreparedCliRunContext({
    model: "picked",
    backend: { output: "json", systemPromptFileArg: undefined },
  });
  context.backendResolved.bundleMcp = false;
  context.params.modelFallbackAvailability = manual;
  supervisorSpawnMock.mockResolvedValueOnce(
    createManagedRun({ ...createSuccessfulProcessExit(), exitCode, stdout, stderr }),
  );
  return context;
}

const execute = wrapPreparedCliRunWithTestAdmission(executePreparedCliRun);

it.each([
  ["stdout prefix", prefixedError, "", 1],
  ["empty result", '{"type":"result","is_error":true}', "429 Too Many Requests", 1],
  ["stderr prefix", "", prefixedError, 1],
  ["structured status", '{"type":"error","status":429,"message":"Request failed"}', "", 0],
] as const)("uses a manual backup for a CLI 429 from %s", async (_, stdout, stderr, exitCode) => {
  const context = failingCli(stdout, stderr, exitCode);
  const result = await runWithModelFallback({
    cfg: undefined,
    provider: "claude-cli",
    model: "picked",
    manifestPlugins: [],
    skipAuthProfileRuntime: true,
    modelFallbackAvailability: manual,
    run: async (_provider, model) =>
      model === "backup" ? { text: "Recovered" } : execute(context),
  });
  expect(result).toMatchObject({ model: "backup", attempts: [{ reason: "rate_limit" }] });
});

it("stops manual replay when JSON cannot report native tool calls", async () => {
  const context = failingCli("", "429 Too Many Requests");
  context.backendResolved.nativeToolMode = "always-on";
  const error = await execute(context).catch((err: unknown) => err);
  expect(error).toMatchObject({ reason: "rate_limit" });
  expect(hasModelFallbackStop(error)).toBe(true);
});

it("records a CLI terminal stop before backend error classification can replace it", async () => {
  const context = buildPreparedCliRunContext({
    provider: "claude-cli",
    runId: "terminal-classification",
    backend: {
      command: "agent-cli",
      args: [],
      output: "jsonl",
      input: "stdin",
      systemPromptFileArg: undefined,
    },
  });
  context.backendResolved.bundleMcp = false;
  const classifyErrorCode = vi.fn(() => {
    throw new Error("terminal stops must bypass backend error classification");
  });
  context.backendResolved.classifyErrorCode = classifyErrorCode;
  supervisorSpawnMock.mockResolvedValueOnce(
    createManagedRun({
      ...createSuccessfulProcessExit(),
      exitCode: 1,
      stdout:
        JSON.stringify({
          type: "result",
          subtype: "error_max_turns",
          session_id: "terminal-session",
          terminal_reason: "max_turns",
          errors: ["Reached maximum number of turns (1)"],
        }) + "\n",
    }),
  );

  await expect(
    wrapPreparedCliRunWithTestAdmission(executePreparedCliRun)(context),
  ).rejects.toMatchObject({ code: "cli_max_turns", reason: "unknown" });
  expect(classifyErrorCode).not.toHaveBeenCalled();
});
