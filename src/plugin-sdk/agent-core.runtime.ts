import {
  Agent as CoreAgent,
  type AgentOptions as CoreAgentOptions,
} from "../../packages/agent-core/src/agent.js";
import type { AgentCoreRuntimeDeps } from "../../packages/agent-core/src/runtime-deps.js";
import type { AgentTool } from "../../packages/agent-core/src/types.js";
import type { CompleteSimpleFn, StreamFn } from "../../packages/llm-core/src/index.js";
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

export class Agent<TTool extends AgentTool = AgentTool> extends CoreAgent<TTool> {
  constructor(options: CoreAgentOptions<NoInfer<TTool>> = {}) {
    super({ runtime: openClawAgentCoreRuntime, ...options });
  }
}
