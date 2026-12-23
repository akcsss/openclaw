import type { TSchema } from "typebox";
import type { AgentTool, StandardAgentTool } from "../../packages/agent-core/src/types.js";
import { standardToolResult } from "../llm/types.js";

const standardExecutions = new WeakSet<object>();

export function isStandardExecution<T extends TSchema, D>(
  tool: AgentTool<T, D>,
): tool is StandardAgentTool<T, D> {
  return standardExecutions.has(tool.execute);
}

export function standardToolExecution<T extends TSchema, D>(
  execute: AgentTool<T, D>["execute"],
): StandardAgentTool<T, D>["execute"] {
  const projected: StandardAgentTool<T, D>["execute"] = async (id, params, signal, onUpdate) =>
    standardToolResult(
      await execute(
        id,
        params,
        signal,
        onUpdate && ((update) => onUpdate(standardToolResult(update))),
      ),
    );
  standardExecutions.add(projected);
  return projected;
}
