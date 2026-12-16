'use strict';

const crypto = require('node:crypto');
const logger = require('../services/logger');
const { createOpenRouterClient } = require('./openrouterClient');
const { withGeminiRetry } = require('./retry');
const { trackUsageInvoke } = require('./usage');
const { getSharedProviderPoolRegistry, poolKeyForModel } = require('./providerPool');
const { isCreditExhaustedError, createCreditExhaustedError } = require('./creditLatch');

const Z_AI_PRIMARY_MODEL = 'z-ai/glm-5.3-flash';
const GEMMA_RASTER_MODEL = 'google/gemma-4-31b-it';
const GEMINI_FLASH_MODEL = 'google/gemini-3.1-flash-lite';
const GEMINI_SYNTHESIS_MODEL = GEMINI_FLASH_MODEL;
const MUSE_EMBER_REPAIR_MODEL = 'meta/muse-ember';
const STAGE2_OVERRIDE_TASKS = new Set([
    'InvestigateCase',
    'SynthesizeCase',
    'VerifyReport',
    'VerifyFindings',
    'FieldRepair',
    'FullRepair',
]);

const Z_AI_PROVIDER_PREF = Object.freeze({
    order: ['Novita', 'DeepInfra', 'Z.AI'],
    sort: 'throughput',
    allow_fallbacks: true,
    require_parameters: true,
    data_collection: 'deny',
    quantizations: ['bf16', 'fp16', 'fp8'],
});

const GEMMA_PROVIDER_PREF = Object.freeze({
    order: ['DeepInfra', 'Parasail', 'Together'],
    allow_fallbacks: true,
    require_parameters: true,
    data_collection: 'deny',
    quantizations: ['bf16', 'fp16', 'fp8'],
});

const GEMINI_PROVIDER_PREF = Object.freeze({
    order: ['Google AI Studio', 'Google Vertex'],
    allow_fallbacks: true,
    require_parameters: true,
    data_collection: 'deny',
});

const MUSE_EMBER_PROVIDER_PREF = Object.freeze({
    allow_fallbacks: true,
    require_parameters: true,
    data_collection: 'deny',
});

const TASK_ROUTES = Object.freeze({
    TranscribePage: Object.freeze({
        model: GEMMA_RASTER_MODEL,
        fallbackModel: GEMINI_FLASH_MODEL,
        temperature: 0.1,
        maxTokens: 16384,
        provider: GEMMA_PROVIDER_PREF,
        fallbackProvider: GEMINI_PROVIDER_PREF,
    }),
    ExtractDoc: Object.freeze({
        model: Z_AI_PRIMARY_MODEL,
        fallbackModel: MUSE_EMBER_REPAIR_MODEL,
        temperature: 0,
        maxTokens: 16384,
        responseFormat: { type: 'json_object' },
        reasoning: { max_tokens: 1536, exclude: true },
        provider: Z_AI_PROVIDER_PREF,
        fallbackProvider: MUSE_EMBER_PROVIDER_PREF,
    }),
    ExtractTableChunk: Object.freeze({
        model: Z_AI_PRIMARY_MODEL,
        fallbackModel: MUSE_EMBER_REPAIR_MODEL,
        temperature: 0,
        maxTokens: 16384,
        responseFormat: { type: 'json_object' },
        reasoning: { max_tokens: 1536, exclude: true },
        provider: Z_AI_PROVIDER_PREF,
        fallbackProvider: MUSE_EMBER_PROVIDER_PREF,
    }),
    ExtractProseChunk: Object.freeze({
        model: Z_AI_PRIMARY_MODEL,
        fallbackModel: MUSE_EMBER_REPAIR_MODEL,
        temperature: 0,
        maxTokens: 8192,
        responseFormat: { type: 'json_object' },
        reasoning: { max_tokens: 1536, exclude: true },
        provider: Z_AI_PROVIDER_PREF,
        fallbackProvider: MUSE_EMBER_PROVIDER_PREF,
    }),
    ExtractAdminNotice: Object.freeze({
        model: Z_AI_PRIMARY_MODEL,
        fallbackModel: MUSE_EMBER_REPAIR_MODEL,
        temperature: 0,
        maxTokens: 2048,
        fallbackMaxTokens: 3584,
        fallbackReasoning: { max_tokens: 1536, exclude: true },
        responseFormat: { type: 'json_object' },
        reasoning: { max_tokens: 1536, exclude: true },
        provider: Z_AI_PROVIDER_PREF,
        fallbackProvider: MUSE_EMBER_PROVIDER_PREF,
    }),
    VerifyExtraction: Object.freeze({
        model: GEMMA_RASTER_MODEL,
        fallbackModel: GEMINI_FLASH_MODEL,
        temperature: 0,
        maxTokens: 2048,
        responseFormat: { type: 'json_object' },
        provider: GEMMA_PROVIDER_PREF,
        fallbackProvider: GEMINI_PROVIDER_PREF,
    }),
    VerifyFindings: Object.freeze({
        model: MUSE_EMBER_REPAIR_MODEL,
        fallbackModel: GEMINI_FLASH_MODEL,
        temperature: 0.1,
        maxTokens: 12288,
        fallbackMaxTokens: 8192,
        reasoning: { max_tokens: 2048, exclude: true },
        fallbackReasoning: null,
        responseFormat: { type: 'json_object' },
        provider: MUSE_EMBER_PROVIDER_PREF,
        fallbackProvider: GEMINI_PROVIDER_PREF,
    }),
    SynthesizeCase: Object.freeze({
        model: MUSE_EMBER_REPAIR_MODEL,
        fallbackModel: null,
        temperature: 0.2,
        maxTokens: 24576,
        reasoning: { max_tokens: 3072, exclude: true },
        responseFormat: { type: 'json_object' },
        provider: MUSE_EMBER_PROVIDER_PREF,
    }),
    InvestigateCase: Object.freeze({
        model: MUSE_EMBER_REPAIR_MODEL,
        fallbackModel: null,
        temperature: 0.2,
        maxTokens: 20480,
        reasoning: { max_tokens: 3072, exclude: true },
        provider: MUSE_EMBER_PROVIDER_PREF,
    }),
    VerifyReport: Object.freeze({
        model: MUSE_EMBER_REPAIR_MODEL,
        fallbackModel: GEMINI_FLASH_MODEL,
        temperature: 0.1,
        maxTokens: 12288,
        fallbackMaxTokens: 8192,
        reasoning: { max_tokens: 2048, exclude: true },
        fallbackReasoning: null,
        responseFormat: { type: 'json_object' },
        provider: MUSE_EMBER_PROVIDER_PREF,
        fallbackProvider: GEMINI_PROVIDER_PREF,
    }),
    ClassifyRelevance: Object.freeze({
        model: GEMMA_RASTER_MODEL,
        fallbackModel: GEMINI_FLASH_MODEL,
        temperature: 0,
        maxTokens: 1024,
        responseFormat: { type: 'json_object' },
        provider: GEMMA_PROVIDER_PREF,
        fallbackProvider: GEMINI_PROVIDER_PREF,
    }),
    EvaluateAnswer: Object.freeze({
        model: GEMMA_RASTER_MODEL,
        fallbackModel: GEMINI_FLASH_MODEL,
        temperature: 0,
        maxTokens: 4096,
        responseFormat: { type: 'json_object' },
        provider: GEMMA_PROVIDER_PREF,
        fallbackProvider: GEMINI_PROVIDER_PREF,
    }),
    FieldRepair: Object.freeze({
        model: GEMINI_FLASH_MODEL,
        fallbackModel: MUSE_EMBER_REPAIR_MODEL,
        temperature: 0,
        maxTokens: 4096,
        fallbackMaxTokens: 6144,
        fallbackReasoning: { max_tokens: 1024, exclude: true },
        responseFormat: { type: 'json_object' },
        provider: GEMINI_PROVIDER_PREF,
        fallbackProvider: MUSE_EMBER_PROVIDER_PREF,
    }),
    FullRepair: Object.freeze({
        model: GEMINI_FLASH_MODEL,
        fallbackModel: MUSE_EMBER_REPAIR_MODEL,
        temperature: 0,
        maxTokens: 8192,
        fallbackMaxTokens: 12288,
        fallbackReasoning: { max_tokens: 1536, exclude: true },
        responseFormat: { type: 'json_object' },
        provider: GEMINI_PROVIDER_PREF,
        fallbackProvider: MUSE_EMBER_PROVIDER_PREF,
    }),
});

function resolveRoute(taskType) {
    const route = TASK_ROUTES[taskType];
    if (!route) return null;
    const stage2Override = String(process.env.STAGE2_MODEL_OVERRIDE || '').trim();
    if (!stage2Override || !STAGE2_OVERRIDE_TASKS.has(taskType)) {
        return route;
    }
    const isFree = stage2Override.endsWith(':free');
    return {
        ...route,
        model: stage2Override,
        fallbackModel: null,
        provider: isFree
            ? { allow_fallbacks: true, require_parameters: true }
            : { allow_fallbacks: true, require_parameters: true, data_collection: 'deny' },
    };
}

function buildProviderPreferenceWithIgnore(baseProvider, ignoredProviders = []) {
    if (!baseProvider && ignoredProviders.length === 0) return undefined;
    const base = baseProvider ? { ...baseProvider } : {};
    const ignored = [...new Set([...(base.ignore || []), ...ignoredProviders].filter(Boolean))];
    if (Array.isArray(base.order)) {
        const remaining = base.order.filter((slug) => !ignored.includes(slug));
        if (remaining.length > 0) base.order = remaining;
    }
    if (ignored.length > 0) base.ignore = ignored;
    return base;
}

function hashPromptText(input) {
    const raw = typeof input === 'string'
        ? input
        : JSON.stringify(input || '');
    return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function serializePromptForTrace(input) {
    if (typeof input === 'string') return input;
    try {
        return JSON.stringify(input);
    } catch {
        return String(input);
    }
}

function createTaskRouter({
    poolRegistry = getSharedProviderPoolRegistry(),
    creditLatch = null,
    sqliteStore = null,
    runId = null,
    zAiCircuitThreshold = 5,
    clientFactory = createOpenRouterClient,
} = {}) {
    let consecutiveZAiFailures = 0;

    function isZAiCircuitOpen() {
        return consecutiveZAiFailures >= zAiCircuitThreshold;
    }

    function resolveTaskConfig(taskType, overrides = {}) {
        const route = resolveRoute(taskType);
        if (!route) {
            throw new Error(`Unknown LLM taskType: ${taskType}`);
        }
        let model = overrides.model || route.model;
        let provider = overrides.provider || route.provider;
        let maxTokens = overrides.maxTokens ?? route.maxTokens;
        let reasoning = overrides.reasoning !== undefined ? overrides.reasoning : route.reasoning;
        if (model === Z_AI_PRIMARY_MODEL && isZAiCircuitOpen() && route.fallbackModel) {
            model = route.fallbackModel;
            provider = route.fallbackProvider || GEMINI_PROVIDER_PREF;
            if (overrides.maxTokens === undefined && route.fallbackMaxTokens !== undefined) {
                maxTokens = route.fallbackMaxTokens;
            }
            if (overrides.reasoning === undefined) {
                if (route.fallbackReasoning !== undefined) {
                    reasoning = route.fallbackReasoning;
                } else if (model.startsWith('meta/')) {
                    reasoning = { max_tokens: 1536, exclude: true };
                }
            }
        }
        const plugins = overrides.plugins !== undefined ? overrides.plugins : route.plugins;
        const poolKey = overrides.poolKey || poolKeyForModel(model, plugins);
        return {
            taskType,
            model,
            fallbackModel: overrides.fallbackModel !== undefined ? overrides.fallbackModel : route.fallbackModel,
            fallbackProvider: route.fallbackProvider || GEMINI_PROVIDER_PREF,
            fallbackMaxTokens: overrides.fallbackMaxTokens ?? route.fallbackMaxTokens ?? null,
            fallbackReasoning: overrides.fallbackReasoning !== undefined ? overrides.fallbackReasoning : route.fallbackReasoning,
            temperature: overrides.temperature ?? route.temperature,
            maxTokens,
            responseFormat: overrides.responseFormat !== undefined ? overrides.responseFormat : route.responseFormat,
            reasoning,
            provider,
            plugins,
            tools: overrides.tools !== undefined ? overrides.tools : route.tools,
            toolChoice: overrides.toolChoice !== undefined
                ? overrides.toolChoice
                : (overrides.tool_choice !== undefined ? overrides.tool_choice : route.toolChoice),
            poolKey,
            stream: overrides.stream,
            idleTimeoutMs: overrides.idleTimeoutMs,
            totalTimeoutMs: overrides.totalTimeoutMs,
        };
    }

    function recordModelSuccess(modelId) {
        if (modelId === Z_AI_PRIMARY_MODEL) {
            consecutiveZAiFailures = 0;
        }
    }

    function recordModelFailure(modelId) {
        if (modelId === Z_AI_PRIMARY_MODEL) {
            consecutiveZAiFailures += 1;
            if (consecutiveZAiFailures === zAiCircuitThreshold) {
                logger.agent.warn(
                    `[TaskRouter] Tripped ${Z_AI_PRIMARY_MODEL} circuit breaker after ${consecutiveZAiFailures} consecutive failures; routing Stage A extraction to ${MUSE_EMBER_REPAIR_MODEL}.`,
                );
            }
        }
    }

    async function invokeSingleModel({
        config,
        model,
        provider,
        maxTokens = config.maxTokens,
        reasoning = config.reasoning,
        input,
        ignoredProviders,
        docHash,
        segmentId,
        promptHash,
        tracker,
        onUsage,
        signal,
        retryOptions,
    }) {
        const currentPoolKey = poolKeyForModel(model, config.plugins);
        const invokeOnce = async () => {
            if (creditLatch?.isTripped?.()) {
                throw createCreditExhaustedError();
            }
            const activeProvider = buildProviderPreferenceWithIgnore(provider, [...ignoredProviders]);
            const client = clientFactory({
                model,
                temperature: config.temperature,
                maxTokens,
                responseFormat: config.responseFormat,
                reasoning: reasoning ?? undefined,
                provider: activeProvider,
                plugins: config.plugins,
                tools: config.tools,
                toolChoice: config.toolChoice,
                stream: config.stream,
                idleTimeoutMs: config.idleTimeoutMs,
                totalTimeoutMs: config.totalTimeoutMs,
                traceStore: sqliteStore,
                runId,
                taskType: config.taskType,
                docHash,
                segmentId,
                promptHash: promptHash || hashPromptText(input),
                userPrompt: serializePromptForTrace(input),
            });

            try {
                const response = await trackUsageInvoke(client, input, {
                    signal,
                    tracker,
                    onUsage,
                });
                recordModelSuccess(model);
                return response;
            } catch (err) {
                if (isCreditExhaustedError(err)) {
                    creditLatch?.guard?.(err);
                    throw err;
                }
                const failedProvider = err?.actualProvider || err?.response_metadata?.provider || err?.response?.data?.provider;
                if (failedProvider) {
                    ignoredProviders.add(String(failedProvider));
                }
                throw err;
            }
        };

        return poolRegistry.schedule(
            currentPoolKey,
            () => withGeminiRetry(invokeOnce, { ...(retryOptions || {}), signal }),
            { signal },
        );
    }

    async function invokeTask(taskType, input, options = {}) {
        creditLatch?.assertNotTripped?.();
        const config = resolveTaskConfig(taskType, options);
        const ignoredProviders = new Set(options.ignoreProviders || []);
        const {
            docHash = null,
            segmentId = null,
            promptHash = null,
            tracker = null,
            onUsage = null,
            signal = null,
            retryOptions = null,
            allowModelFallback = true,
        } = options;

        try {
            const response = await invokeSingleModel({
                config,
                model: config.model,
                provider: config.provider,
                maxTokens: config.maxTokens,
                reasoning: config.reasoning,
                input,
                ignoredProviders,
                docHash,
                segmentId,
                promptHash,
                tracker,
                onUsage,
                signal,
                retryOptions,
            });
            const finishReason = response?.response_metadata?.finish_reason ?? null;
            const hasContent = typeof response?.content === 'string'
                ? response.content.trim().length > 0
                : Boolean(response?.content);
            const hasToolCalls = Array.isArray(response?.tool_calls) && response.tool_calls.length > 0;
            if (finishReason === 'length' && !hasContent && !hasToolCalls) {
                const emptyCapErr = new Error(`${taskType} primary ${config.model} hit length cap with empty content`);
                emptyCapErr.code = 'ERR_EMPTY_LENGTH_CAP';
                throw emptyCapErr;
            }
            return response;
        } catch (err) {
            if (signal?.aborted || isCreditExhaustedError(err)) {
                throw err;
            }
            recordModelFailure(config.model);

            if (allowModelFallback && config.fallbackModel && config.fallbackModel !== config.model) {
                logger.agent.warn(
                    `[TaskRouter] ${taskType} primary ${config.model} failed (${err.message}); falling back to ${config.fallbackModel}.`,
                );
                const fallbackMaxTokens = config.fallbackMaxTokens ?? config.maxTokens;
                const fallbackReasoning = config.fallbackReasoning !== undefined
                    ? config.fallbackReasoning
                    : (String(config.fallbackModel || '').startsWith('meta/')
                        ? (config.reasoning || { max_tokens: 1536, exclude: true })
                        : config.reasoning);
                return invokeSingleModel({
                    config,
                    model: config.fallbackModel,
                    provider: config.fallbackProvider,
                    maxTokens: fallbackMaxTokens,
                    reasoning: fallbackReasoning,
                    input,
                    ignoredProviders,
                    docHash,
                    segmentId,
                    promptHash,
                    tracker,
                    onUsage,
                    signal,
                    retryOptions,
                });
            }
            throw err;
        }
    }

    return {
        resolveTaskConfig,
        invokeTask,
        isZAiCircuitOpen,
        getConsecutiveZAiFailures: () => consecutiveZAiFailures,
        resetCircuitBreaker: () => {
            consecutiveZAiFailures = 0;
        },
        getPoolStats: () => poolRegistry.stats(),
    };
}

module.exports = {
    Z_AI_PRIMARY_MODEL,
    GEMMA_RASTER_MODEL,
    GEMINI_FLASH_MODEL,
    GEMINI_SYNTHESIS_MODEL,
    MUSE_EMBER_REPAIR_MODEL,
    Z_AI_PROVIDER_PREF,
    GEMMA_PROVIDER_PREF,
    GEMINI_PROVIDER_PREF,
    MUSE_EMBER_PROVIDER_PREF,
    TASK_ROUTES,
    STAGE2_OVERRIDE_TASKS,
    resolveRoute,
    buildProviderPreferenceWithIgnore,
    createTaskRouter,
};
