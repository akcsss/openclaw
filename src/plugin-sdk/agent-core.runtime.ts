import {
  AgentImplementation,
  nativeAgentBoundary,
  type AgentBoundary,
  type AgentOptions as CoreAgentOptions,
} from "../../packages/agent-core/src/agent.js";
import type { AgentCoreRuntimeDeps } from "../../packages/agent-core/src/runtime-deps.js";
import type { AgentTool } from "../../packages/agent-core/src/types.js";
import type {
  CompleteSimpleFn,
  StreamFn,
  ToolResultMessage,
} from "../../packages/llm-core/src/index.js";
import { isSqliteTranscriptMutationConflict } from "../config/sessions/session-mutation-conflict-error.js";
import { isLocalStorageOutcomeError } from "../infra/sqlite-error-diagnostics.js";
import { runPluginStreamConsumer } from "../plugins/plugin-instance-scope.js";
import { completeSimple, streamSimple } from "./llm.js";

export const openClawAgentCoreRuntime = {
  isLocalError: (error: unknown) => {
    if (isLocalStorageOutcomeError(error)) {
      return true;
    }
    try {
      return isSqliteTranscriptMutationConflict(error);
    } catch {
      return false;
    }
  },
  runStream: runPluginStreamConsumer,
  completeSimple: ((model, context, options) =>
    completeSimple(model, context, options)) satisfies CompleteSimpleFn,
  streamSimple: ((model, context, options) =>
    streamSimple(model, context, options)) satisfies StreamFn,
} satisfies AgentCoreRuntimeDeps;

class RuntimeAgent<
  TTool extends AgentTool,
  R extends ToolResultMessage,
> extends AgentImplementation<TTool, R> {
  constructor(boundary: AgentBoundary<R>, options: CoreAgentOptions<TTool, R> = {}) {
    super(boundary, { runtime: openClawAgentCoreRuntime, ...options });
  }
}

export function bindAgent<TTool extends AgentTool, R extends ToolResultMessage>(
  boundary: AgentBoundary<R>,
): {
  new (options?: CoreAgentOptions<TTool, R>): AgentImplementation<TTool, R>;
  readonly prototype: AgentImplementation<TTool, R>;
} {
  const Constructor = RuntimeAgent<TTool, R>;
  const bound = Constructor.bind(undefined, boundary);
  Object.defineProperty(bound, "prototype", { value: Constructor.prototype });
  return bound;
}

export const NativeRuntimeAgent = bindAgent<AgentTool, ToolResultMessage>(nativeAgentBoundary);
export type NativeRuntimeAgent = InstanceType<typeof NativeRuntimeAgent>;
