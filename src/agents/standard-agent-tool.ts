import type { TSchema } from "typebox";
import type { AgentTool, StandardAgentTool } from "../../packages/agent-core/src/types.js";
import { copyAgentToolMetadata } from "./agent-tool-metadata.js";
import { isStandardExecution, standardToolExecution } from "./standard-tool-execution.js";

export function standardAgentTool<T extends TSchema, D>(
  tool: AgentTool<T, D>,
): StandardAgentTool<T, D> {
  if (isStandardExecution(tool)) {
    return tool;
  }
  const execute = tool.execute;
  return copyAgentToolMetadata(
    tool,
    { ...tool, execute: standardToolExecution<T, D>((...args) => execute.call(tool, ...args)) },
    standardAgentTool,
  );
}

export function createStandardToolProjection<
  T extends TSchema,
  D,
  S extends AgentTool<T, D> = StandardAgentTool<T, D>,
>(tools: readonly S[]) {
  const original = new Map<AgentTool<T, D>, S | StandardAgentTool<T, D>>(
    tools.map((tool) => [tool, tool]),
  );
  return (tool: AgentTool<T, D>): S | StandardAgentTool<T, D> => {
    const existing = original.get(tool);
    if (existing) {
      return existing;
    }
    const projected = standardAgentTool(tool);
    original.set(tool, projected);
    return projected;
  };
}
