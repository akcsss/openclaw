import type {
  Api,
  Model,
  NativeContext,
  SimpleStreamOptions,
  StreamFunction,
  StreamOptions,
} from "@openclaw/llm-core";
import { standardStreamContext } from "@openclaw/llm-core/types";
import { PROVIDER_CONTEXT_HANDOFF, type ProviderStreamOptions } from "./provider-types.js";

type RegisteredStream<TOptions extends StreamOptions> = (
  model: Model,
  context: NativeContext,
  options?: TOptions,
) => ReturnType<StreamFunction>;
export type ApiStreamFunction = StreamFunction;

export type ApiStreamSimpleFunction = StreamFunction<Api, SimpleStreamOptions>;

export interface ApiProvider<
  TApi extends Api = Api,
  TOptions extends StreamOptions = StreamOptions,
> {
  api: TApi;
  stream: StreamFunction<TApi, TOptions>;
  streamSimple: StreamFunction<TApi, SimpleStreamOptions>;
}

export interface RegisteredApiProvider {
  api: Api;
  stream: RegisteredStream<StreamOptions>;
  streamSimple: RegisteredStream<SimpleStreamOptions>;
}

function wrapStream<TApi extends Api, TOptions extends StreamOptions>(
  api: TApi,
  stream: StreamFunction<TApi, TOptions>,
): RegisteredStream<ProviderStreamOptions> {
  return (model, context, options) => {
    if (model.api !== api) {
      throw new Error(`Mismatched api: ${model.api} expected ${api}`);
    }
    const standard = standardStreamContext(context);
    const prepared =
      standard === context || options?.[PROVIDER_CONTEXT_HANDOFF]
        ? options
        : { ...options, [PROVIDER_CONTEXT_HANDOFF]: async () => context };
    return stream(model as Model<TApi>, standard, prepared as TOptions);
  };
}

export function createApiRegistry() {
  const providers = new Map<string, { provider: RegisteredApiProvider; sourceId?: string }>();

  function registerApiProvider<TApi extends Api, TOptions extends StreamOptions>(
    provider: ApiProvider<TApi, TOptions>,
    sourceId?: string,
  ): void {
    providers.set(provider.api, {
      provider: {
        api: provider.api,
        stream: wrapStream(provider.api, provider.stream),
        streamSimple: wrapStream(provider.api, provider.streamSimple),
      },
      sourceId,
    });
  }

  function getApiProvider(api: Api): RegisteredApiProvider | undefined {
    return providers.get(api)?.provider;
  }

  function getApiProviders(): RegisteredApiProvider[] {
    return Array.from(providers.values(), (entry) => entry.provider);
  }

  function unregisterApiProviders(sourceId: string): void {
    for (const [api, entry] of providers.entries()) {
      if (entry.sourceId === sourceId) {
        providers.delete(api);
      }
    }
  }

  return {
    registerApiProvider,
    getApiProvider,
    getApiProviders,
    unregisterApiProviders,
    clearApiProviders: () => providers.clear(),
  };
}

export type ApiRegistry = ReturnType<typeof createApiRegistry>;
