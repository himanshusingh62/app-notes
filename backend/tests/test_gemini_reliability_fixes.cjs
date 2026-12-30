/**
 * Gemini Reliability, Cooldown Map, AbortController Timeout & Diagnostics Regression Suite
 * Strictly mocked @google/genai client — zero live Gemini API calls, zero quota consumed.
 *
 * Covers:
 * 1. Cooldown Map & expiry reactivation (no permanent blacklisting)
 * 2. Missing / malformed retryDelay safe fallback handling
 * 3. Daily quota exhaustion vs temporary RPM 429 distinction + Google retryDelay respect
 * 4. HTTP 503 exponential backoff + jitter & quota-safe retry limits
 * 5. Permanent errors (404 / 403 / 400) never retried
 * 6. Real AbortController cancellation signal forwarded via config.abortSignal + httpOptions.timeout
 * 7. Controlled timeout retry (1 retry) -> succeeds or fails over cleanly
 * 8. Full modelDiagnostics recording (stage, requestedModel, actualModel, attempts, httpStatus, errorType, fallbackReason, cooldownUntil) without leaking secrets
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

// Mock @google/genai BEFORE requiring server.js so zero live Gemini API quota is consumed
const genaiResolved = require.resolve('@google/genai');
let mockHandler = async () => ({ text: 'ok' });
const capturedSdkCalls = [];

require.cache[genaiResolved] = {
  id: genaiResolved,
  filename: genaiResolved,
  loaded: true,
  exports: {
    GoogleGenAI: class MockGoogleGenAI {
      constructor() {
        this.models = {
          generateContent: async (params) => {
            capturedSdkCalls.push({
              model: params.model,
              hasAbortSignal: Boolean(params?.config?.abortSignal),
              abortSignal: params?.config?.abortSignal || null,
              httpTimeout: params?.config?.httpOptions?.timeout || null
            });
            return await mockHandler(params);
          }
        };
        this.interactions = {
          create: async () => {
            throw new Error('Interactions API must stay disabled');
          }
        };
      }
    }
  }
};

const chunkEngine = require(path.join(ROOT, 'backend/services/chunkEngine'));
const serverMod = require(path.join(ROOT, 'backend/server'));
const {
  PRIMARY_GEMINI_MODEL,
  BACKUP_GEMINI_MODELS,
  DEFAULT_GEMINI_CHUNK_TIMEOUT_MS,
  DEFAULT_GEMINI_SYNTHESIS_TIMEOUT_MS,
  modelCooldownMap,
  getModelCooldownState,
  setModelCooldown,
  clearAllModelCooldowns,
  callGeminiModelWithBackoff,
  executeWithFallbackHierarchy,
  dailyExhaustedModels
} = serverMod;

async function runTests() {
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    clearAllModelCooldowns();
    capturedSdkCalls.length = 0;
    try {
      await fn();
      console.log(`PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL: ${name} -> ${err.message}`);
      failed++;
    }
  }

  await test('1. Configured timeouts cover heavy academic generation and primary model stays gemini-3.8-flash', () => {
    assert.strictEqual(PRIMARY_GEMINI_MODEL, 'gemini-3.8-flash');
    assert.strictEqual(BACKUP_GEMINI_MODELS[0], 'gemini-3.5-flash');
    assert(DEFAULT_GEMINI_CHUNK_TIMEOUT_MS >= 90000, `Expected chunk timeout >= 90000ms, got ${DEFAULT_GEMINI_CHUNK_TIMEOUT_MS}`);
    assert(DEFAULT_GEMINI_SYNTHESIS_TIMEOUT_MS >= 110000, `Expected synthesis timeout >= 110000ms, got ${DEFAULT_GEMINI_SYNTHESIS_TIMEOUT_MS}`);
  });

  await test('2. Cooldown Map stores exhaustedUntilMs from retryDelay, blocks while active, and reactivates on expiry', () => {
    const t0 = 1_700_000_000_000;
    const entry = setModelCooldown('gemini-3.8-flash', {
      retryDelayMs: 120_000,
      type: 'DAILY_QUOTA_EXHAUSTED',
      reason: 'Daily quota exhausted',
      now: t0
    });

    assert.strictEqual(entry.exhaustedUntilMs, t0 + 120_000);
    assert.ok(getModelCooldownState('gemini-3.8-flash', t0 + 30_000), 'Model must remain cooled down before expiry');
    assert.strictEqual(getModelCooldownState('gemini-3.8-flash', t0 + 120_001), null, 'Model must automatically reactivate after cooldown expires');
    assert.strictEqual(dailyExhaustedModels.has('gemini-3.8-flash'), false, 'Backward-compat view should reflect expired cooldown');

    // Also test missing / malformed retryDelay falls back safely without throwing or returning NaN
    const malformedDelay = chunkEngine.parseRetryDelayMs('retryDelay: "not-a-duration"');
    assert.strictEqual(malformedDelay, null);
    const safeEntry = setModelCooldown('gemini-3.8-flash', {
      retryDelayMs: 'invalid',
      type: 'DAILY_QUOTA_EXHAUSTED',
      now: t0
    });
    assert(Number.isFinite(safeEntry.exhaustedUntilMs) && safeEntry.exhaustedUntilMs > t0, 'Missing/malformed retryDelay must produce safe default cooldown');
  });

  await test('3. classifyApiError distinguishes daily quota exhaustion from short temporary RPM limits and handles HMS retryDelay', () => {
    const dailyErr = chunkEngine.classifyApiError({
      status: 429,
      message: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"GenerateRequestsPerDayPerProjectPerModel-FreeTier exceeded retryDelay: 14289s"}}'
    });
    assert.strictEqual(dailyErr.type, 'DAILY_QUOTA_EXHAUSTED');
    assert.strictEqual(dailyErr.isDailyExhausted, true);
    assert.strictEqual(dailyErr.retryable, false);
    assert.strictEqual(dailyErr.suggestedWaitMs, 14289000);

    const hmsParsed = chunkEngine.parseRetryDelayMs('Please retry after 14h59m41s.');
    assert.strictEqual(hmsParsed, (14 * 3600 + 59 * 60 + 41) * 1000);

    const shortRpmErr = chunkEngine.classifyApiError({
      status: 429,
      message: 'Quota per minute exceeded. Please retry in 1.2s'
    });
    assert.strictEqual(shortRpmErr.type, 'RATE_LIMIT_429');
    assert.strictEqual(shortRpmErr.isDailyExhausted, false);
    assert.strictEqual(shortRpmErr.retryable, true);
    assert.strictEqual(shortRpmErr.suggestedWaitMs, 1200);

    const permErr = chunkEngine.classifyApiError({
      status: 403,
      message: 'PERMISSION_DENIED: API key not valid for project'
    });
    assert.strictEqual(permErr.type, 'PERMISSION_DENIED');
    assert.strictEqual(permErr.retryable, false);
  });

  await test('4. Daily quota exhaustion skips retries, places gemini-3.8-flash on cooldown, fails over to gemini-3.5-flash, and skips cooled model on next stage', async () => {
    let calls38 = 0;
    let calls35 = 0;
    mockHandler = async ({ model }) => {
      if (model === 'gemini-3.8-flash') {
        calls38++;
        throw {
          status: 429,
          message: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"GenerateRequestsPerDayPerProjectPerModel-FreeTier limit: 20, retryDelay: 300s"}}'
        };
      }
      if (model === 'gemini-3.5-flash') {
        calls35++;
        return { text: '# Study Notes\n\nGenerated cleanly via fallback.' };
      }
      throw new Error(`Unexpected model ${model}`);
    };

    const diagCollector = [];
    const stage1 = await executeWithFallbackHierarchy({
      stageName: 'Chunk 1/2',
      geminiPromptBuilder: () => 'Prompt 1',
      ollamaExecutor: async () => 'ollama',
      diagnosticsCollector: diagCollector
    });

    assert.strictEqual(stage1.model, 'gemini-3.5-flash');
    assert.strictEqual(calls38, 1, 'Daily quota exhausted model must not waste retries');
    assert.strictEqual(calls35, 1);
    assert.ok(getModelCooldownState('gemini-3.8-flash'), 'gemini-3.8-flash should be in active cooldown');

    // Stage 2: gemini-3.8-flash must be skipped completely without making any SDK call
    const stage2 = await executeWithFallbackHierarchy({
      stageName: 'Chunk 2/2',
      geminiPromptBuilder: () => 'Prompt 2',
      ollamaExecutor: async () => 'ollama',
      diagnosticsCollector: diagCollector
    });

    assert.strictEqual(stage2.model, 'gemini-3.5-flash');
    assert.strictEqual(calls38, 1, 'Cooled-down model must be skipped on subsequent request');
    assert.strictEqual(calls35, 2);
    assert.strictEqual(diagCollector.length, 2);
    assert.strictEqual(diagCollector[0].requestedModel, 'gemini-3.8-flash');
    assert.strictEqual(diagCollector[0].actualModel, 'gemini-3.5-flash');
    assert.strictEqual(diagCollector[0].errorType, 'DAILY_QUOTA_EXHAUSTED');
    assert.ok(diagCollector[1].cooldownUntil, 'Skipped cooldown diagnostic must record cooldownUntil');
  });

  await test('5. Temporary RPM 429 respects Google retryDelay once and succeeds cleanly on gemini-3.8-flash', async () => {
    let attempts = 0;
    const retries = [];
    mockHandler = async ({ model }) => {
      attempts++;
      if (attempts === 1) {
        throw { status: 429, message: 'RESOURCE_EXHAUSTED rate limit. retry in 0.12s' };
      }
      return { text: `Success on attempt ${attempts} with ${model}` };
    };

    const text = await callGeminiModelWithBackoff(
      'gemini-3.8-flash',
      'Test RPM prompt',
      (r) => retries.push(r),
      { maxRpmWaitMs: 5000 }
    );

    assert(text.includes('Success on attempt 2 with gemini-3.8-flash'));
    assert.strictEqual(retries.length, 1);
    assert.strictEqual(retries[0].delayMs, 120);
    assert.strictEqual(getModelCooldownState('gemini-3.8-flash'), null);
  });

  await test('6. HTTP 503 uses exponential backoff + jitter and succeeds without premature fallback', async () => {
    let attempts = 0;
    const delays = [];
    mockHandler = async ({ model }) => {
      attempts++;
      if (attempts <= 2) {
        throw { status: 503, message: 'UNAVAILABLE: experiencing high demand' };
      }
      return { text: `Recovered after 503s with ${model}` };
    };

    const text = await callGeminiModelWithBackoff(
      'gemini-3.8-flash',
      'Test 503 prompt',
      (r) => delays.push(r.delayMs),
      { base503DelayMs: 25, jitterMaxMs: 10, max503Retries: 2, maxTotalRetries: 2 }
    );

    assert(text.includes('Recovered after 503s'));
    assert.strictEqual(attempts, 3);
    assert.strictEqual(delays.length, 2);
    assert(delays[0] >= 25 && delays[0] <= 35, `Expected first jittered delay 25..35ms, got ${delays[0]}`);
    assert(delays[1] >= 50 && delays[1] <= 60, `Expected exponential second delay 50..60ms, got ${delays[1]}`);
  });

  await test('7. Real AbortController abortSignal fires on timeout, supports 1 controlled timeout retry, and falls back if retry also times out', async () => {
    const abortEvents = [];
    let attemptNum = 0;

    // Case A: First attempt hangs (aborts cleanly via AbortSignal), second controlled retry succeeds on gemini-3.8-flash!
    mockHandler = async ({ model, config }) => {
      attemptNum++;
      assert.ok(config?.abortSignal, 'config.abortSignal must be passed to @google/genai');
      if (attemptNum === 1) {
        return await new Promise((_, reject) => {
          config.abortSignal.addEventListener('abort', () => {
            abortEvents.push(model);
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      return { text: `Recovered after controlled timeout retry on ${model}` };
    };

    const resRecovered = await executeWithFallbackHierarchy({
      stageName: 'Timeout Recovery Test',
      geminiPromptBuilder: () => 'Prompt',
      ollamaExecutor: async () => 'ollama',
      backoffOptions: { timeoutMs: 40, timeoutRetryDelayMs: 5, maxTimeoutRetries: 1 }
    });

    assert.strictEqual(resRecovered.model, 'gemini-3.8-flash');
    assert.strictEqual(abortEvents.length, 1, 'Abandoned request must receive AbortSignal abort event');
    assert.strictEqual(resRecovered.diagnostics.attempts, 2, 'Should take 1 initial timed-out attempt + 1 controlled retry');

    // Case B: Persistent timeout on primary (2 attempts = 1 + 1 retry) fails over cleanly to backup gemini-3.5-flash
    let calls38 = 0;
    let calls35 = 0;
    mockHandler = async ({ model, config }) => {
      if (model === 'gemini-3.8-flash') {
        calls38++;
        return await new Promise(() => {}); // Hung call; Promise.race + AbortSignal cancels cleanly
      }
      calls35++;
      return { text: `Fallback succeeded with ${model}` };
    };

    const resFallback = await executeWithFallbackHierarchy({
      stageName: 'Timeout Fallback Test',
      geminiPromptBuilder: () => 'Prompt',
      ollamaExecutor: async () => 'ollama',
      backoffOptions: { timeoutMs: 35, timeoutRetryDelayMs: 5, maxTimeoutRetries: 1, maxTotalRetries: 2 }
    });

    assert.strictEqual(calls38, 2, 'Primary should perform exactly 1 attempt + 1 controlled timeout retry before failing over');
    assert.strictEqual(calls35, 1);
    assert.strictEqual(resFallback.model, 'gemini-3.5-flash');
    assert.strictEqual(resFallback.diagnostics.errorType, 'REQUEST_TIMEOUT');
    assert.strictEqual(resFallback.diagnostics.httpStatus, 504);
    assert.strictEqual(resFallback.diagnostics.finalHttpStatus, 200);
    assert.strictEqual(resFallback.diagnostics.attemptDetails[0].httpStatus, 504);
    assert.strictEqual(resFallback.diagnostics.attemptDetails[2].httpStatus, 200);
  });

  await test('8. Permanent 404/403 errors fail over immediately with 0 retries and redact sensitive strings in diagnostics', async () => {
    let calls38 = 0;
    mockHandler = async ({ model }) => {
      if (model === 'gemini-3.8-flash') {
        calls38++;
        throw { status: 403, message: 'PERMISSION_DENIED using key=AIzaSySecretMockValue1234567890abcd' };
      }
      return { text: `Succeeded with ${model}` };
    };

    const res = await executeWithFallbackHierarchy({
      stageName: 'Permanent Error Test',
      geminiPromptBuilder: () => 'Prompt',
      ollamaExecutor: async () => 'ollama'
    });

    assert.strictEqual(calls38, 1, 'Permanent 403 must never be retried on primary model');
    assert.strictEqual(res.model, 'gemini-3.5-flash');
    assert.strictEqual(res.diagnostics.errorType, 'PERMISSION_DENIED');
    assert(!JSON.stringify(res.diagnostics).includes('AIzaSy'), 'Diagnostics must never expose API key prefixes');
  });

  await test('9. HTTP status precedence prevents 429 with "503" in retryDelay or trace text and 404 with unrelated numbers from misclassifying', () => {
    const err429Delay503 = chunkEngine.classifyApiError({
      status: 429,
      message: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded. retryDelay: \\"15032s\\""}}'
    });
    assert.strictEqual(err429Delay503.type, 'DAILY_QUOTA_EXHAUSTED');
    assert.strictEqual(err429Delay503.httpStatus, 429);
    assert.strictEqual(err429Delay503.suggestedWaitMs, 15032000);

    const err429Trace503 = chunkEngine.classifyApiError({
      status: 429,
      message: 'RESOURCE_EXHAUSTED trace=req-503-999 retry in 5s'
    });
    assert.strictEqual(err429Trace503.type, 'RATE_LIMIT_429');
    assert.strictEqual(err429Trace503.httpStatus, 429);
    assert.strictEqual(err429Trace503.suggestedWaitMs, 5000);

    const err404WithNumbers = chunkEngine.classifyApiError({
      status: 404,
      message: 'Entity unavailable trace=50300 quotaRef=42912'
    });
    assert.strictEqual(err404WithNumbers.type, 'MODEL_UNSUPPORTED');
    assert.strictEqual(err404WithNumbers.httpStatus, 404);

    // Without HTTP status, "15032" must not falsely match \b503\b while standalone "503" still matches
    const errNoStatusNumNoise = chunkEngine.classifyApiError({
      message: 'Unexpected failure id=15032 code=14049'
    });
    assert.strictEqual(errNoStatusNumNoise.type, 'GENERAL_ERROR');

    const errNoStatusWord503 = chunkEngine.classifyApiError({
      message: 'Upstream returned 503 service unavailable'
    });
    assert.strictEqual(errNoStatusWord503.type, 'TEMPORARY_503');
  });

  await test('10. parseRetryDelayMs supports 2m30s and 30s and handles zero or invalid values safely', () => {
    assert.strictEqual(chunkEngine.parseRetryDelayMs('Please retry in 2m30s'), 150000);
    assert.strictEqual(chunkEngine.parseRetryDelayMs('2m30s'), 150000);
    assert.strictEqual(chunkEngine.parseRetryDelayMs('30s'), 30000);
    assert.strictEqual(chunkEngine.parseRetryDelayMs('retryDelay: "30s"'), 30000);
    assert.strictEqual(chunkEngine.parseRetryDelayMs('0s'), null);
    assert.strictEqual(chunkEngine.parseRetryDelayMs('0h0m0s'), null);
    assert.strictEqual(chunkEngine.parseRetryDelayMs('retryDelay: "0ms"'), null);
    assert.strictEqual(chunkEngine.parseRetryDelayMs('diagram 5s item'), null);
  });

  await test('11. Missing retryDelay uses GEMINI_DAILY_COOLDOWN_MS and active cooldown is never shortened by later failure', async () => {
    const prevEnv = process.env.GEMINI_DAILY_COOLDOWN_MS;
    process.env.GEMINI_DAILY_COOLDOWN_MS = '7200000'; // 2 hours
    try {
      mockHandler = async () => {
        throw {
          status: 429,
          message: 'RESOURCE_EXHAUSTED: GenerateRequestsPerDayPerProjectPerModel-FreeTier exceeded'
        };
      };

      const startMs = Date.now();
      let caught = null;
      try {
        await callGeminiModelWithBackoff('gemini-3.8-flash', 'No delay prompt');
      } catch (err) {
        caught = err;
      }
      assert.ok(caught && caught.cooldownUntil);
      const stateAfterDaily = getModelCooldownState('gemini-3.8-flash', startMs);
      assert(stateAfterDaily && stateAfterDaily.cooldownMs >= 7195000, `Expected ~7200000ms configurable cooldown, got ${stateAfterDaily?.cooldownMs}`);

      // Later shorter cooldown attempt on same active model must NEVER shorten existing exhaustedUntilMs
      const originalUntil = stateAfterDaily.exhaustedUntilMs;
      const updated = setModelCooldown('gemini-3.8-flash', {
        retryDelayMs: 60000,
        type: 'RATE_LIMIT_429',
        reason: 'Later short RPM failure',
        now: startMs + 1000
      });
      assert.strictEqual(updated.exhaustedUntilMs, originalUntil, 'Existing longer cooldown must be preserved');
      assert.strictEqual(updated.type, 'DAILY_QUOTA_EXHAUSTED', 'Existing daily quota type must not be downgraded');
    } finally {
      if (prevEnv === undefined) {
        delete process.env.GEMINI_DAILY_COOLDOWN_MS;
      } else {
        process.env.GEMINI_DAILY_COOLDOWN_MS = prevEnv;
      }
    }
  });

  await test('12. Diagnostics redact bare key= query params and include finalHttpStatus on Ollama fallback', async () => {
    mockHandler = async ({ model }) => {
      throw {
        status: 403,
        message: `PERMISSION_DENIED calling https://example.invalid/v1beta/models/${model}?key=mock_query_val_987&alt=sse and key=mock_bare_val_123`
      };
    };

    const resOllama = await executeWithFallbackHierarchy({
      stageName: 'Ollama Fallback Diagnostics Test',
      geminiPromptBuilder: () => 'Prompt',
      ollamaExecutor: async () => 'Ollama fallback output'
    });

    assert.strictEqual(resOllama.provider, 'Ollama');
    assert.strictEqual(resOllama.diagnostics.finalHttpStatus, 200);
    const serialized = JSON.stringify(resOllama.diagnostics);
    assert(!serialized.includes('mock_query_val_987'), 'Query key= parameter must be redacted');
    assert(!serialized.includes('mock_bare_val_123'), 'Bare key= parameter must be redacted');
    assert(serialized.includes('[REDACTED_KEY]') || serialized.includes('[REDACTED_CREDENTIAL]'));
  });

  console.log(`\nGEMINI RELIABILITY SUITE RESULTS: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

runTests();
