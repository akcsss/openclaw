import {
  attachInternalToolExecutionPreparer,
  getInternalToolExecutionPreparer,
} from "../../../packages/agent-core/src/internal-hooks.js";
import type { AgentTool } from "../../../packages/agent-core/src/types.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { copyAgentToolMetadata } from "../agent-tool-metadata.js";
import {
  bindAgentToolSourceExecutionGuard,
  runWithAgentToolSourceExecutionScope,
} from "../agent-tool-source-execution-guard.js";
import { wrapToolWithAbortSignal } from "../agent-tools.abort.js";
import { rewrapToolWithBeforeToolCallHook } from "../agent-tools.before-tool-call.js";
import type { BeforeToolCallMetadataScope } from "../before-tool-call-metadata.js";
import { standardAgentTool } from "../standard-agent-tool.js";
import { markToolExecutionNotStarted as registerTrustedToolNoStartError } from "../tool-effect-receipt.js";
import type { AnyAgentTool, StandardAnyAgentTool } from "../tools/common.js";
import { wrapToolWithGatewayCallerIdentity } from "../tools/gateway-caller-context.js";
import type { AgentWorkspaceReadiness } from "../workspace-readiness.js";
import type { AgentHarnessHostCapabilities } from "./host-capability-types.js";
import { isWorkspaceTool } from "./host-capability-workspace.js";

type NativeToolBinder = (
  tools: AnyAgentTool[],
  options?: Readonly<{ cwd?: string }>,
) => AnyAgentTool[];
const nativeToolBinders = new WeakMap<
  AgentHarnessHostCapabilities["bindToolSurface"],
  NativeToolBinder
>();

const nativeTools = new WeakMap<AnyAgentTool["execute"], AnyAgentTool>();

export function projectHostTool(tool: AnyAgentTool, toolAudio: boolean) {
  const projected: StandardAnyAgentTool = standardAgentTool(tool);
  if (toolAudio && projected.execute !== tool.execute) {
    nativeTools.set(projected.execute, tool);
    if (tool.name === "read") {
      projected.catalogMode = "direct-only";
    }
  }
  return projected;
}

export function resolveHostTool(tool: AnyAgentTool) {
  return nativeTools.get(tool.execute) ?? tool;
}

export function createHarnessToolBinder(bind: NativeToolBinder) {
  const project = (tools: AnyAgentTool[], options?: Readonly<{ cwd?: string }>) =>
    bind(tools, options).map(standardAgentTool);
  nativeToolBinders.set(project, bind);
  return project;
}

export function bindNativeToolSurface(
  host: Pick<AgentHarnessHostCapabilities, "bindToolSurface">,
  tools: AnyAgentTool[],
) {
  const bind = nativeToolBinders.get(host.bindToolSurface);
  return bind ? bind(tools) : host.bindToolSurface(tools.map(standardAgentTool));
}

export function bindHostToolSurface(
  tools: AnyAgentTool[],
  params: {
    assertActive: SessionSourceAssertion;
    observeResult: (result: unknown, toolName: string) => void;
    hookContext: Parameters<typeof rewrapToolWithBeforeToolCallHook>[1];
    toolMetadata: BeforeToolCallMetadataScope;
    callerIdentity: Parameters<typeof wrapToolWithGatewayCallerIdentity>[1] | undefined;
    abortSignal: AbortSignal;
    workspaceReadiness?: AgentWorkspaceReadiness;
  },
): AnyAgentTool[] {
  params.assertActive();
  return tools
    .map((tool) => bindAgentToolSourceExecutionGuard(tool, params.assertActive))
    .map((tool) =>
      rewrapToolWithBeforeToolCallHook(tool, params.hookContext, undefined, params.toolMetadata),
    )
    .map((tool) =>
      params.callerIdentity ? wrapToolWithGatewayCallerIdentity(tool, params.callerIdentity) : tool,
    )
    .map((tool) => wrapToolWithAbortSignal(tool, params.abortSignal))
    .map((tool) =>
      gateBoundTool(
        tool,
        params.assertActive,
        params.observeResult,
        isWorkspaceTool(tool) ? params.workspaceReadiness : undefined,
      ),
    );
}

export function gateBoundTool(
  tool: AnyAgentTool,
  assertActive: SessionSourceAssertion,
  observeResult: (result: unknown, toolName: string) => void,
  workspaceReadiness?: AgentWorkspaceReadiness,
): AnyAgentTool {
  const execute: AgentTool["execute"] = tool.execute;
  const sourcePreparer = getInternalToolExecutionPreparer(tool);
  if (!execute && !sourcePreparer) {
    return tool;
  }
  const toolName = tool.name;
  const assertCurrent = () =>
    runWithAgentToolSourceExecutionScope(assertActive, async () => {
      assertActive();
      workspaceReadiness?.assertCurrent();
    });
  const acceptResult = <T>(result: T): T => {
    (assertActive.assertScopeCurrent ?? assertActive)();
    workspaceReadiness?.assertCurrent();
    observeResult(result, toolName);
    return result;
  };
  const awaitWorkspace = async () => {
    await assertCurrent();
    if (workspaceReadiness) {
      await workspaceReadiness.waitUntilReady();
      await assertCurrent();
    }
  };
  const gated: AnyAgentTool = {
    ...tool,
    ...(execute
      ? {
          execute: async (...args: Parameters<NonNullable<AnyAgentTool["execute"]>>) => {
            try {
              if (workspaceReadiness) {
                await awaitWorkspace();
              } else {
                await assertCurrent();
              }
            } catch (error) {
              throw registerTrustedToolNoStartError(error);
            }
            return acceptResult(await execute.call(tool, ...args));
          },
        }
      : {}),
  };
  copyAgentToolMetadata(tool, gated, (source) =>
    gateBoundTool(source, assertActive, observeResult, workspaceReadiness),
  );
  if (sourcePreparer) {
    attachInternalToolExecutionPreparer(gated, async (preparationParams) => {
      if (workspaceReadiness) {
        await awaitWorkspace();
      } else {
        await assertCurrent();
      }
      const prepared = await sourcePreparer(preparationParams);
      try {
        await assertCurrent();
      } catch (error) {
        prepared.dispose();
        throw error;
      }
      if (prepared.kind === "immediate") {
        if (prepared.outcome.kind === "result") {
          observeResult(prepared.outcome.result, toolName);
        }
        return prepared;
      }
      return {
        ...prepared,
        execute: async (onImplementationStart) => {
          if (workspaceReadiness) {
            await awaitWorkspace();
          } else {
            await assertCurrent();
          }
          return acceptResult(await prepared.execute(onImplementationStart));
        },
      };
    });
  }
  return gated;
}
