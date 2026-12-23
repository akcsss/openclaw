import fs from "node:fs/promises";
import path from "node:path";
import { isToolResultError } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { runAgentHarnessToolInvocation } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { sanitizeInlineImageDataUrl } from "openclaw/plugin-sdk/inline-image-data-url-runtime";
import { asOptionalRecord, readStringField } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  resolveToolResultBudget,
  toolResultFitsBudget,
  type ToolResultBudget,
} from "openclaw/plugin-sdk/text-utility-runtime";
import { failedToolResult } from "./dynamic-tool-response-state.js";
import { invalidInlineImageText } from "./image-payload-sanitizer.js";
import type { CodexDynamicToolCallOutputContentItem } from "./protocol.js";

export type NativeToolResult = Parameters<
  NonNullable<Parameters<typeof runAgentHarnessToolInvocation>[0]["snapshotResult"]>
>[0];

export function resolveGatewayOnlySkillDirs(
  skills: readonly { name: string; source: string; filePath: string }[],
  remoteWorkspaceRoot: string | undefined,
): Map<string, string> {
  const root = `${remoteWorkspaceRoot?.replace(/\/+$/u, "")}/`;
  const remote = skills.filter(
    (skill) =>
      remoteWorkspaceRoot &&
      skill.source === "openclaw-library" &&
      !skill.filePath.startsWith(root),
  );
  return new Map(remote.map((skill) => [skill.name, path.dirname(skill.filePath)]));
}

export function createCodexToolResultPresentation(
  context:
    | {
        contextWindowTokens?: number;
        gatewayOnlySkillDirs?: ReadonlyMap<string, string>;
      }
    | undefined,
) {
  const contextWindowTokens = context?.contextWindowTokens;
  const budget = resolveToolResultBudget(contextWindowTokens) ?? {
    maxChars: DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
    maxContextChars: Infinity,
  };
  const presentSkillResult = async (toolName: string, result: NativeToolResult) =>
    enforceWholeSkillResult(
      toolName,
      await withoutGatewayOnlySkillLocation(toolName, result, context?.gatewayOnlySkillDirs),
      budget,
      result,
    );
  const resultBound = { contextWindowTokens, spill: false as const };
  return { presentSkillResult, resultBound };
}

async function withoutGatewayOnlySkillLocation(
  toolName: string,
  result: NativeToolResult,
  gatewayOnly: ReadonlyMap<string, string> | undefined,
): Promise<NativeToolResult> {
  const details = asOptionalRecord(result.details);
  if (!gatewayOnly?.size || !details || isToolResultError(result)) {
    return result;
  }
  const gatewayOnlyLocation = (entry: Record<string, unknown> | undefined) => {
    const location = readStringField(entry, "location");
    const dir = gatewayOnly.get(readStringField(entry, "name") ?? "");
    return location && dir && path.dirname(location) === dir ? location : undefined;
  };
  if (toolName === "skills_search" && Array.isArray(details.skills)) {
    const skills = details.skills.map((hit: unknown) => {
      const entry = asOptionalRecord(hit);
      return gatewayOnlyLocation(entry) ? { ...entry, location: undefined } : hit;
    });
    return { ...result, content: [{ type: "text", text: JSON.stringify({ ...details, skills }) }] };
  }
  const location = gatewayOnlyLocation(details);
  const header = `Skill location: ${location}\nResolve relative resource paths from the directory containing this SKILL.md.\n`;
  const [item] = result.content;
  if (
    toolName !== "skills_read" ||
    !location ||
    item?.type !== "text" ||
    !item.text.startsWith(header)
  ) {
    return result;
  }
  const rest = item.text.slice(header.length);
  const files = await fs.readdir(path.dirname(location)).catch(() => []);
  const text = files.some((file) => file !== "SKILL.md")
    ? `Its supporting files are stored on the Gateway and cannot be opened from this machine.\n${rest}`
    : rest.replace(/^\n/u, "");
  return { ...result, content: [{ type: "text", text }] };
}

function enforceWholeSkillResult(
  toolName: string,
  result: NativeToolResult,
  budget: ToolResultBudget,
  originalResult: NativeToolResult,
): NativeToolResult {
  if (toolName !== "skills_read" || isToolResultError(result)) {
    return result;
  }
  const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("");
  const details = asOptionalRecord(originalResult.details);
  const instructions = readStringField(details, "content");
  const [item] = originalResult.content;
  const incomplete =
    readStringField(details, "name") !== undefined &&
    readStringField(details, "location") !== undefined &&
    instructions !== undefined &&
    (item?.type !== "text" || !item.text.endsWith(instructions));
  return !incomplete && toolResultFitsBudget(text, budget)
    ? result
    : failedToolResult(
        `This Codex turn cannot deliver the whole skill within its ${budget.maxChars}-character weighted output budget. No instructions were returned; use a harness with a larger instruction budget.`,
      );
}

export function convertToolContents(
  content: NativeToolResult["content"],
): CodexDynamicToolCallOutputContentItem[] {
  return content.map(convertToolContent);
}

function convertToolContent(
  content: NativeToolResult["content"][number],
): CodexDynamicToolCallOutputContentItem {
  if (content.type === "text") {
    return { type: "inputText", text: content.text };
  }
  if (content.type === "audio") {
    return content.data?.trim() &&
      (content.mimeType === "audio/wav" ||
        content.mimeType === "audio/mpeg" ||
        content.mimeType === "audio/mp3")
      ? { type: "inputAudio", audioUrl: `data:${content.mimeType};base64,${content.data}` }
      : { type: "inputText", text: "[Audio omitted: expected WAV or MP3 audio.]" };
  }
  const imageUrl = sanitizeInlineImageDataUrl(`data:${content.mimeType};base64,${content.data}`);
  return imageUrl
    ? { type: "inputImage", imageUrl }
    : { type: "inputText", text: invalidInlineImageText("codex dynamic tool") };
}
