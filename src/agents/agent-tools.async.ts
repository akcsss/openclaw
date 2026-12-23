import type { SkillReadResources } from "../skills/runtime/skill-read-index.js";
import { assembleOpenClawCodingTools } from "./agent-tools.assembly.js";
import { captureLocalBrowserLoopbackConfig } from "./agent-tools.execution-policy.js";
import type {
  InternalCodingToolsOptions,
  PluginCodingToolsOptions,
} from "./agent-tools.options.js";
import { prepareCodingToolAssemblyAsync } from "./agent-tools.preparation.js";
import { prepareConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { prepareSessionToolListingClientCaps } from "./openclaw-tools.client-caps.js";
import type { prepareCoreToolPolicy } from "./prepared-tool-surface.js";
import { standardAgentTool } from "./standard-agent-tool.js";
import {
  withPreparedToolConstruction,
  type ToolConstructionPreparationOptions,
} from "./tool-construction-preparation.js";
import type { ToolPolicyFilterEvent } from "./tool-policy-pipeline.js";
import type { AnyAgentTool, StandardAnyAgentTool } from "./tools/common.js";

export async function createOpenClawCodingToolsInternalAsync(
  options?: InternalCodingToolsOptions,
  skillReadResources?: SkillReadResources,
  onPolicyFilter?: (event: ToolPolicyFilterEvent) => void,
  preparedSurface?: { tools: AnyAgentTool[]; policy: ReturnType<typeof prepareCoreToolPolicy> },
  preparation: ToolConstructionPreparationOptions = {},
): Promise<AnyAgentTool[]> {
  const assertLoopbackConfigCurrent = captureLocalBrowserLoopbackConfig(options?.config);
  return withPreparedToolConstruction(
    options?.config,
    {
      ...preparation,
      signal:
        options?.abortSignal && preparation.signal
          ? AbortSignal.any([options.abortSignal, preparation.signal])
          : (options?.abortSignal ?? preparation.signal),
    },
    async (shared) => {
      const conversationCapabilityProfile =
        options?.conversationCapabilityProfile ??
        (await prepareConversationCapabilityProfile({
          ...options,
          config: shared.config,
          agentId: options?.policyAgentId ?? options?.agentId,
          sandboxToolPolicy: options?.sandbox?.enabled ? options.sandbox.tools : undefined,
          pluginMetadataSnapshot: options?.preparedModelRuntime?.metadataSnapshot,
        }));
      const listingClientCaps = await prepareSessionToolListingClientCaps({
        ...options,
        config: shared.config,
      });
      const assembly = assembleOpenClawCodingTools(
        { ...options, config: shared.config, conversationCapabilityProfile, listingClientCaps },
        skillReadResources,
        onPolicyFilter,
        preparedSurface,
        assertLoopbackConfigCurrent,
      );
      return prepareCodingToolAssemblyAsync(assembly, shared);
    },
  );
}

export function createOpenClawCodingToolsAsync(
  options?: PluginCodingToolsOptions,
): Promise<StandardAnyAgentTool[]> {
  return createOpenClawCodingToolsInternalAsync({
    ...options,
    unverifiedExecutionPolicy: true,
    readDelegationConfig: undefined,
    sessionEventSteerEligible: undefined,
    sessionEventSteerNarrowed: undefined,
  }).then((tools) => tools.map(standardAgentTool));
}
