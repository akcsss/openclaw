import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import type { ProviderNormalizeToolSchemasContext } from "../../plugins/provider-replay.types.js";
import type { AgentTool, AgentToolResult } from "../runtime/index.js";

const mocks = vi.hoisted(() => ({
  inspectProviderToolSchemasWithPlugin: vi.fn(),
  normalizeProviderToolSchemasWithPlugin: vi.fn(),
  log: {
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock("../../plugins/provider-runtime.js", () => ({
  inspectProviderToolSchemasWithPlugin: mocks.inspectProviderToolSchemasWithPlugin,
  normalizeProviderToolSchemasWithPlugin: mocks.normalizeProviderToolSchemasWithPlugin,
}));

vi.mock("./logger.js", () => ({
  log: mocks.log,
}));

const { logProviderToolSchemaDiagnostics, normalizeProviderToolSchemas } =
  await import("./tool-schema-runtime.js");

describe("tool schema runtime diagnostics", () => {
  it("stays quiet when a provider reports no diagnostics", () => {
    mocks.inspectProviderToolSchemasWithPlugin.mockReturnValueOnce([]);

    logProviderToolSchemaDiagnostics({
      provider: "example",
      tools: [{ name: "alpha" }, { name: "beta" }] as never,
    });

    expect(mocks.log.info).not.toHaveBeenCalled();
    expect(mocks.log.warn).not.toHaveBeenCalled();
  });

  it("projects updates and results to schema hooks without replacing native execution", async () => {
    const result: AgentToolResult<unknown> = {
      content: [{ type: "audio", mimeType: "audio/wav", data: "AQ==" }],
      details: { ok: true },
    };
    const tool: AgentTool = {
      name: "read",
      label: "Read",
      description: "Read a recording",
      parameters: Type.Object({}),
      async execute(_id, _args, _signal, onUpdate) {
        onUpdate?.(result);
        return result;
      },
    };
    const projected: ProviderNormalizeToolSchemasContext["tools"] = [];
    mocks.normalizeProviderToolSchemasWithPlugin.mockImplementationOnce(
      ({ context }: { context: ProviderNormalizeToolSchemasContext }) => {
        projected.push(...context.tools);
        return context.tools.map((item) => ({
          ...item,
          parameters: Type.Object({ path: Type.String() }),
        }));
      },
    );
    const [native] = normalizeProviderToolSchemas({ provider: "example", tools: [tool] });
    const update = vi.fn();
    const visible = await projected[0]!.execute("call", {}, undefined, update);
    expect(visible).toEqual({
      content: [{ type: "text", text: expect.stringContaining("audio omitted") }],
      details: result.details,
    });
    expect(update).toHaveBeenCalledWith(visible);
    expect(native!.parameters).toHaveProperty("properties.path");
    expect(await native!.execute("call", {})).toBe(result);
  });

  it("passes through provider runtime loading policy for normalization", () => {
    const tools = [{ name: "alpha" }] as never;
    const normalizedTools = [{ name: "normalized-alpha" }];
    const runtimeHandle = { provider: "example", plugin: { id: "example-plugin" } } as never;
    mocks.normalizeProviderToolSchemasWithPlugin.mockReturnValueOnce(normalizedTools);

    expect(
      normalizeProviderToolSchemas({
        provider: "example",
        tools,
        runtimeHandle,
        allowRuntimePluginLoad: false,
      }),
    ).toBe(normalizedTools);

    expect(mocks.normalizeProviderToolSchemasWithPlugin).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "example",
        runtimeHandle,
        allowRuntimePluginLoad: false,
      }),
    );
  });

  it("logs one summarized warning for provider tool schema diagnostics", () => {
    mocks.inspectProviderToolSchemasWithPlugin.mockReturnValueOnce([
      { toolName: "alpha", toolIndex: 0, violations: ["one", "two"] },
      { toolName: "beta", toolIndex: 1, violations: ["one"] },
    ]);

    logProviderToolSchemaDiagnostics({
      provider: "example",
      tools: [{ name: "alpha" }, { name: "beta" }] as never,
    });

    expect(mocks.log.info).not.toHaveBeenCalled();
    expect(mocks.log.warn).toHaveBeenCalledTimes(1);
    expect(mocks.log.warn).toHaveBeenCalledWith(
      "provider tool schema diagnostics: 2 tools for example: alpha (2 violations), beta (1 violation)",
      {
        provider: "example",
        toolCount: 2,
        diagnosticCount: 2,
        tools: ["0:alpha", "1:beta"],
        diagnostics: [
          { index: 0, tool: "alpha", violations: ["one", "two"], violationCount: 2 },
          { index: 1, tool: "beta", violations: ["one"], violationCount: 1 },
        ],
      },
    );
  });
});
