'use strict';

const {
    createTaskRouter,
    Z_AI_PRIMARY_MODEL,
    GEMINI_FLASH_MODEL,
    GEMINI_SYNTHESIS_MODEL,
    GEMMA_RASTER_MODEL,
    MUSE_EMBER_REPAIR_MODEL,
    GEMINI_PROVIDER_PREF,
    MUSE_EMBER_PROVIDER_PREF,
} = require('../llm/taskRouter');
const { createProviderPoolRegistry } = require('../llm/providerPool');
const { createCreditExhaustedLatch } = require('../llm/creditLatch');
const { mapTaskToStage } = require('../llm/usage');

describe('TaskRouter', () => {
    test('resolves configuration across all pipeline Task types with provider preferences', () => {
        const router = createTaskRouter();
        expect(router.resolveTaskConfig('ExtractDoc')).toMatchObject({
            model: Z_AI_PRIMARY_MODEL,
            fallbackModel: MUSE_EMBER_REPAIR_MODEL,
            fallbackProvider: MUSE_EMBER_PROVIDER_PREF,
            poolKey: 'openrouter:z-ai',
            provider: expect.objectContaining({
                order: ['Novita', 'DeepInfra', 'Z.AI'],
                sort: 'throughput',
                quantizations: ['bf16', 'fp16', 'fp8'],
                require_parameters: true,
                data_collection: 'deny',
            }),
        });
        for (const taskType of ['ExtractTableChunk', 'ExtractProseChunk', 'ExtractAdminNotice']) {
            expect(router.resolveTaskConfig(taskType)).toMatchObject({
                model: Z_AI_PRIMARY_MODEL,
                fallbackModel: MUSE_EMBER_REPAIR_MODEL,
                fallbackProvider: MUSE_EMBER_PROVIDER_PREF,
            });
        }
        expect(router.resolveTaskConfig('TranscribePage').model).toBe(GEMMA_RASTER_MODEL);
        expect(router.resolveTaskConfig('VerifyExtraction').model).toBe(GEMMA_RASTER_MODEL);
        expect(router.resolveTaskConfig('ClassifyRelevance').model).toBe(GEMMA_RASTER_MODEL);
        expect(router.resolveTaskConfig('EvaluateAnswer').model).toBe(GEMMA_RASTER_MODEL);
        expect(router.resolveTaskConfig('SynthesizeCase')).toMatchObject({
            model: MUSE_EMBER_REPAIR_MODEL,
            fallbackModel: null,
            provider: MUSE_EMBER_PROVIDER_PREF,
        });
        expect(router.resolveTaskConfig('VerifyReport')).toMatchObject({
            model: MUSE_EMBER_REPAIR_MODEL,
            fallbackModel: GEMINI_FLASH_MODEL,
            maxTokens: 12288,
            fallbackMaxTokens: 8192,
            reasoning: { max_tokens: 2048, exclude: true },
            provider: MUSE_EMBER_PROVIDER_PREF,
            fallbackProvider: GEMINI_PROVIDER_PREF,
        });
        expect(router.resolveTaskConfig('VerifyFindings')).toMatchObject({
            model: MUSE_EMBER_REPAIR_MODEL,
            fallbackModel: GEMINI_FLASH_MODEL,
            maxTokens: 12288,
            fallbackMaxTokens: 8192,
            reasoning: { max_tokens: 2048, exclude: true },
            provider: MUSE_EMBER_PROVIDER_PREF,
            fallbackProvider: GEMINI_PROVIDER_PREF,
        });
        expect(router.resolveTaskConfig('FieldRepair')).toMatchObject({
            model: GEMINI_FLASH_MODEL,
            fallbackModel: MUSE_EMBER_REPAIR_MODEL,
            maxTokens: 4096,
            fallbackMaxTokens: 6144,
            fallbackReasoning: { max_tokens: 1024, exclude: true },
            provider: GEMINI_PROVIDER_PREF,
            fallbackProvider: MUSE_EMBER_PROVIDER_PREF,
        });
        expect(router.resolveTaskConfig('FullRepair')).toMatchObject({
            model: GEMINI_FLASH_MODEL,
            fallbackModel: MUSE_EMBER_REPAIR_MODEL,
            maxTokens: 8192,
            fallbackMaxTokens: 12288,
            fallbackReasoning: { max_tokens: 1536, exclude: true },
            provider: GEMINI_PROVIDER_PREF,
            fallbackProvider: MUSE_EMBER_PROVIDER_PREF,
        });
    });

    test('rotates failing provider into provider.ignore before retrying', async () => {
        const calls = [];
        const router = createTaskRouter({
            poolRegistry: createProviderPoolRegistry(),
            clientFactory: ({ model, provider }) => {
                calls.push({ model, provider });
                return {
                    invoke: async () => {
                        if (calls.length === 1) {
                            const err = new Error('OpenRouter request failed (503): overloaded');
                            err.status = 503;
                            err.actualProvider = 'Z.AI';
                            throw err;
                        }
                        return {
                            content: '{"ok":true}',
                            usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
                            response_metadata: { model, provider: 'Novita', finish_reason: 'stop' },
                        };
                    },
                };
            },
        });

        const res = await router.invokeTask('ExtractDoc', 'test doc', {
            retryOptions: { maxRetries: 1, onRetry: () => {} },
            allowModelFallback: false,
        });
        expect(res.content).toBe('{"ok":true}');
        expect(calls).toHaveLength(2);
        expect(calls[0].provider.order).toEqual(['Novita', 'DeepInfra', 'Z.AI']);
        expect(calls[1].provider.ignore).toEqual(['Z.AI']);
        expect(calls[1].provider.order).toEqual(['Novita', 'DeepInfra']);
    });

    test('trips z-ai circuit breaker after 5 consecutive failures and routes ExtractDoc to gemini-2.5-flash', async () => {
        const seenModels = [];
        const router = createTaskRouter({
            zAiCircuitThreshold: 5,
            clientFactory: ({ model }) => {
                seenModels.push(model);
                return {
                    invoke: async () => {
                        if (model === Z_AI_PRIMARY_MODEL) {
                            const err = new Error('Hard 400 schema failure');
                            err.status = 400;
                            throw err;
                        }
                        return {
                            content: '{"fallback":true}',
                            usage_metadata: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
                            response_metadata: { model, provider: 'Google AI Studio', finish_reason: 'stop' },
                        };
                    },
                };
            },
        });

        for (let i = 0; i < 5; i += 1) {
            const res = await router.invokeTask('ExtractDoc', `doc-${i}`);
            expect(res.content).toBe('{"fallback":true}');
        }

        expect(router.isZAiCircuitOpen()).toBe(true);
        const beforeCount = seenModels.filter((m) => m === Z_AI_PRIMARY_MODEL).length;

        const circuitRouted = await router.invokeTask('ExtractDoc', 'doc-after');
        expect(circuitRouted.content).toBe('{"fallback":true}');
        expect(seenModels.filter((m) => m === Z_AI_PRIMARY_MODEL).length).toBe(beforeCount);
        expect(seenModels[seenModels.length - 1]).toBe(MUSE_EMBER_REPAIR_MODEL);
    });

    test('trips HTTP 402 CreditExhaustedLatch with zero retries and zero model fallback', async () => {
        const latch = createCreditExhaustedLatch();
        let invocations = 0;
        const router = createTaskRouter({
            creditLatch: latch,
            clientFactory: () => ({
                invoke: async () => {
                    invocations += 1;
                    const err = new Error('Insufficient credits');
                    err.status = 402;
                    throw err;
                },
            }),
        });

        await expect(router.invokeTask('ExtractDoc', 'doc-1')).rejects.toThrow(/Insufficient credits/i);
        expect(invocations).toBe(1);
        expect(latch.isTripped()).toBe(true);

        await expect(router.invokeTask('SynthesizeCase', 'doc-2')).rejects.toThrow(/credits exhausted/i);
        expect(invocations).toBe(1);
    });

    test('registers InvestigateCase route, forwards tools/toolChoice, and maps to synthesis stage', async () => {
        const seen = [];
        const router = createTaskRouter({
            clientFactory: (opts) => {
                seen.push(opts);
                return {
                    invoke: async () => ({
                        content: 'done',
                        usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
                        response_metadata: { model: opts.model, provider: 'Google AI Studio', finish_reason: 'stop' },
                    }),
                };
            },
        });

        expect(router.resolveTaskConfig('InvestigateCase')).toMatchObject({
            model: MUSE_EMBER_REPAIR_MODEL,
            fallbackModel: null,
            provider: MUSE_EMBER_PROVIDER_PREF,
        });
        expect(mapTaskToStage('InvestigateCase')).toBe('synthesis');

        const tools = [{ type: 'function', function: { name: 'query_facts', parameters: { type: 'object' } } }];
        await router.invokeTask('InvestigateCase', [{ role: 'user', content: 'brief' }], {
            tools,
            toolChoice: 'none',
        });

        expect(seen).toHaveLength(1);
        expect(seen[0].tools).toEqual(tools);
        expect(seen[0].toolChoice).toBe('none');
    });

    describe('STAGE2_MODEL_OVERRIDE', () => {
        const originalOverride = process.env.STAGE2_MODEL_OVERRIDE;

        afterEach(() => {
            if (originalOverride === undefined) {
                delete process.env.STAGE2_MODEL_OVERRIDE;
            } else {
                process.env.STAGE2_MODEL_OVERRIDE = originalOverride;
            }
        });

        test('leaves defaults unchanged when STAGE2_MODEL_OVERRIDE is unset', () => {
            delete process.env.STAGE2_MODEL_OVERRIDE;
            const router = createTaskRouter();
            expect(router.resolveTaskConfig('InvestigateCase')).toMatchObject({
                model: MUSE_EMBER_REPAIR_MODEL,
                fallbackModel: null,
                provider: MUSE_EMBER_PROVIDER_PREF,
            });
            expect(router.resolveTaskConfig('ExtractDoc').model).toBe(Z_AI_PRIMARY_MODEL);
        });

        test('routes Stage 2 tasks to :free override without data_collection deny or Google provider order, leaving ExtractDoc untouched', () => {
            process.env.STAGE2_MODEL_OVERRIDE = 'meta/muse-ember-1.1:free';
            const router = createTaskRouter();

            for (const taskType of ['InvestigateCase', 'SynthesizeCase', 'VerifyReport', 'VerifyFindings', 'FieldRepair', 'FullRepair']) {
                const cfg = router.resolveTaskConfig(taskType);
                expect(cfg.model).toBe('meta/muse-ember-1.1:free');
                expect(cfg.fallbackModel).toBeNull();
                expect(cfg.provider).toEqual({ allow_fallbacks: true, require_parameters: true });
                expect(cfg.provider.data_collection).toBeUndefined();
                expect(cfg.provider.order).toBeUndefined();
            }

            expect(router.resolveTaskConfig('ExtractDoc').model).toBe(Z_AI_PRIMARY_MODEL);
            expect(router.resolveTaskConfig('TranscribePage').model).toBe(GEMMA_RASTER_MODEL);
        });

        test('falls back from gemini-3.1-flash-lite to meta/muse-ember with fallbackMaxTokens and fallbackReasoning when primary hits length cap with empty content', async () => {
            const seen = [];
            const router = createTaskRouter({
                poolRegistry: createProviderPoolRegistry(),
                clientFactory: ({ model, maxTokens, reasoning, provider }) => {
                    seen.push({ model, maxTokens, reasoning, provider });
                    return {
                        invoke: async () => {
                            if (model === GEMINI_FLASH_MODEL) {
                                return {
                                    content: '   ',
                                    response_metadata: { finish_reason: 'length' },
                                };
                            }
                            return {
                                content: '{"ok":true}',
                                response_metadata: { finish_reason: 'stop' },
                            };
                        },
                    };
                },
            });

            const res = await router.invokeTask('FullRepair', [{ role: 'user', content: 'repair' }]);
            expect(res.content).toBe('{"ok":true}');
            expect(seen).toHaveLength(2);
            expect(seen[0]).toMatchObject({
                model: GEMINI_FLASH_MODEL,
                maxTokens: 8192,
                reasoning: undefined,
            });
            expect(seen[1]).toMatchObject({
                model: MUSE_EMBER_REPAIR_MODEL,
                maxTokens: 12288,
                reasoning: { max_tokens: 1536, exclude: true },
            });
        });

        test('keeps data_collection deny for non-:free STAGE2_MODEL_OVERRIDE while dropping Google-only order', () => {
            process.env.STAGE2_MODEL_OVERRIDE = 'z-ai/glm-5.3-flashx-legal';
            const router = createTaskRouter();

            const cfg = router.resolveTaskConfig('InvestigateCase');
            expect(cfg.model).toBe('z-ai/glm-5.3-flashx-legal');
            expect(cfg.fallbackModel).toBeNull();
            expect(cfg.provider).toEqual({
                allow_fallbacks: true,
                require_parameters: true,
                data_collection: 'deny',
            });
        });
    });
});
