import type { EmbeddedRunAttemptInternalParams } from "../embedded-agent-runner/run/internal-params.js";

export type AgentHarnessHostAttempt = Partial<EmbeddedRunAttemptInternalParams> &
  Pick<EmbeddedRunAttemptInternalParams, "admittedRunContext" | "runId">;

export type AgentHarnessHostCapabilityParams = {
  attempt: AgentHarnessHostAttempt;
  pluginId: string;
  inputAudio?: boolean;
  toolAudio?: boolean;
  requiredNodeCommands?: readonly string[];
  nativeModelPolicySupport?: "exact";
  nativeTools?: readonly string[];
  toolCalls?: "deny";
};
