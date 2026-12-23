import { resolveCompactionThreshold } from "@openclaw/ai/internal/shared";
import type {
  AgentOptions as CoreAgentOptions,
  AfterToolCallContext as CoreAfterToolCallContext,
  AfterToolCallResult as CoreAfterToolCallResult,
  AfterToolOutcomeContext as CoreAfterToolOutcomeContext,
  AgentMessage as CoreAgentMessage,
  AgentEvent as CoreAgentEvent,
  AgentState as CoreAgentState,
  StandardAgentTool,
  CompactionSettings,
} from "../../packages/agent-core/src/index.js";
import type { StandardToolResultMessage } from "../llm/types.js";
import { PluginCapabilityRemovedError } from "../plugins/removed-capability-error.js";
import { bindAgent } from "./agent-core.runtime.js";
import { standardAgentBoundary } from "./agent-core.standard.js";

export { openClawAgentCoreRuntime } from "./agent-core.runtime.js";
export type { StreamFn } from "../llm/types.js";
export type AgentMessage = CoreAgentMessage<StandardToolResultMessage>;
export type AgentEvent = CoreAgentEvent<StandardToolResultMessage>;
export type AfterToolCallResult = CoreAfterToolCallResult<StandardToolResultMessage>;
export type AfterToolCallContext = CoreAfterToolCallContext<StandardToolResultMessage>;
export type AfterToolOutcomeContext = CoreAfterToolOutcomeContext<StandardToolResultMessage>;
export type AgentState = CoreAgentState<StandardAgentTool, StandardToolResultMessage>;
export type AgentOptions = CoreAgentOptions<StandardAgentTool, StandardToolResultMessage>;
export const Agent = bindAgent<StandardAgentTool, StandardToolResultMessage>(standardAgentBoundary);
export type Agent = InstanceType<typeof Agent>;

export {
  runAgentLoop,
  convertStandardAgentMessages as convertToLlm,
  buildStandardSessionContext as buildSessionContext,
} from "./agent-core.standard.js";
export { streamProxy } from "../agents/runtime/proxy.js";
export type { ProxyAssistantMessageEvent, ProxyStreamOptions } from "../agents/runtime/proxy.js";

const COMPACTION_SUMMARY_REPLACEMENT =
  "OpenClaw compaction now writes one checkpoint with the session model. Compact a session through the Gateway `sessions.compact` method, or own compaction in a context engine plugin.";

export function compact(..._args: unknown[]): never {
  throw new PluginCapabilityRemovedError("agent-core compact()", COMPACTION_SUMMARY_REPLACEMENT);
}

export function generateSummary(..._args: unknown[]): never {
  throw new PluginCapabilityRemovedError(
    "agent-core generateSummary()",
    COMPACTION_SUMMARY_REPLACEMENT,
  );
}

export function shouldCompact(
  contextTokens: number,
  contextWindow: number,
  settings: CompactionSettings,
): boolean {
  if (!settings.enabled || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return false;
  }
  return (
    contextTokens >
    resolveCompactionThreshold({
      contextWindowTokens: contextWindow,
      reserveTokensFloor: settings.reserveTokens,
    })
  );
}

export {
  bashExecutionToText,
  calculateContextTokens,
  collectEntriesForBranchSummaryFromBranches,
  estimateContextTokens,
  estimateTokens,
  findCutPoint,
  findTurnStartIndex,
  generateBranchSummary,
  getLastAssistantUsage,
  prepareBranchEntries,
  prepareCompaction,
  serializeConversation,
  uuidv7,
  BRANCH_SUMMARY_PREFIX,
  BRANCH_SUMMARY_SUFFIX,
  COMPACTION_SUMMARY_PREFIX,
  COMPACTION_SUMMARY_SUFFIX,
  DEFAULT_COMPACTION_SETTINGS,
  IMAGE_BLOCK_TOKENS,
} from "../../packages/agent-core/src/index.js";
export type {
  AgentToolProgress,
  BashExecutionMessage,
  BranchPreparation,
  BranchSummaryDetails,
  BranchSummaryResult,
  CompactionDetails,
  CompactionPreparation,
  CompactionResult,
  CompactionSettings,
  ContextUsageEstimate,
  FileOperations,
  Result,
  SessionTreeEntry,
  ThinkingLevel,
  ToolExecutionMode,
} from "../../packages/agent-core/src/index.js";

export type {
  StandardAgentTool as AgentTool,
  StandardAgentToolResult as AgentToolResult,
  StandardAgentToolUpdateCallback as AgentToolUpdateCallback,
} from "../../packages/agent-core/src/types.js";
