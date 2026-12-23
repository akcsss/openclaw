import type { AnyAgentTool as HarnessTool } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AnyAgentTool } from "openclaw/plugin-sdk/core";
import { Type } from "typebox";
import { expect, expectTypeOf, it } from "vitest";
import type {
  Agent,
  AgentOptions,
  AgentState,
  AgentTool,
  AgentToolResult,
  AgentToolUpdateCallback,
} from "./agent-core.js";

it("forwards SDK tool updates and execution results to standard result consumers", async () => {
  const parameters = Type.Object({ value: Type.String() });
  type Details = { value: string };
  const tool: AgentTool<typeof parameters, Details> = {
    name: "echo",
    label: "Echo",
    description: "Echo a value",
    parameters,
    async execute(_id, { value }, _signal, onUpdate) {
      onUpdate?.({ content: [], details: { value } });
      return { content: [{ type: "text", text: value }], details: { value } };
    },
  };
  const updates: AgentToolResult<Details>[] = [];
  const forward: AgentToolUpdateCallback<Details> = (update) => {
    updates.push(update);
  };
  const erased: AnyAgentTool<Details> = tool;
  const harness: HarnessTool<Details> = erased;
  const result: AgentToolResult<Details> = await harness.execute(
    "call",
    { value: "ok" },
    undefined,
    forward,
  );
  expect(updates).toEqual([{ content: [], details: result.details }]);
  expect(result.content).toEqual([{ type: "text", text: "ok" }]);
});

it("keeps SDK tools assignable across agent initialization and state", () => {
  expectTypeOf<Agent["state"]["tools"]>().toEqualTypeOf<AgentTool[]>();
  expectTypeOf<AgentState["tools"]>().toEqualTypeOf<AgentTool[]>();
  expectTypeOf<NonNullable<AgentOptions["initialState"]>["tools"]>().toEqualTypeOf<
    AgentTool[] | undefined
  >();
});
