import { PROVIDER_CONTEXT_HANDOFF } from "@openclaw/ai/provider-types";
import type { ModelCatalogContextWindowOption } from "@openclaw/model-catalog-core/model-catalog-types";
import {
  standardStreamContext,
  type Context,
  type Api,
  type AssistantMessageEventStreamContract,
  type StandardContext,
  type Model,
  type SimpleStreamOptions,
} from "../../llm/types.js";
import type {
  OAuthProviderInterface,
  OAuthLoginCallbacks as ProviderOAuthLoginCallbacks,
} from "../../llm/utils/oauth/types.js";
import type { ProviderAuthMode } from "./model-registry-schema.js";

interface ProviderConfigBase {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: Api;
  streamSimple?: (
    model: Model,
    context: StandardContext,
    options?: SimpleStreamOptions,
  ) => AssistantMessageEventStreamContract;
  headers?: Record<string, string>;
  authHeader?: boolean;
}

export function adaptProviderStream(stream: NonNullable<ProviderConfigInput["streamSimple"]>) {
  return (model: Model, context: Context, options?: SimpleStreamOptions) => {
    const standard = standardStreamContext(context);
    const prepared =
      standard === context
        ? options
        : {
            [PROVIDER_CONTEXT_HANDOFF]: async () => context,
            ...options,
          };
    return stream(model, standard, prepared);
  };
}

interface ProviderModelConfig
  extends
    Pick<
      Model,
      | "id"
      | "name"
      | "reasoning"
      | "thinkingLevelMap"
      | "input"
      | "maxTokens"
      | "parameterCount"
      | "family"
      | "compat"
      | "catalogReasoningEfforts"
    >,
    Partial<Pick<Model, "api" | "baseUrl">> {
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  headers?: Record<string, string>;
  contextWindow: number;
}

export interface OAuthLoginCallbacks extends ProviderOAuthLoginCallbacks {}

export interface ProviderConfig extends ProviderConfigBase {
  models?: ProviderModelConfig[];
  oauth?: Pick<OAuthProviderInterface, "login" | "refreshToken" | "getApiKey" | "modifyModels"> & {
    name: string;
  };
}

export interface ProviderConfigInput extends ProviderConfigBase {
  auth?: ProviderAuthMode;
  oauth?: Omit<OAuthProviderInterface, "id">;
  models?: Array<
    ProviderModelConfig & {
      contextTokens?: number;
      contextWindows?: ModelCatalogContextWindowOption[];
      contextWindowDefault?: string;
      params?: Record<string, unknown>;
    }
  >;
}
