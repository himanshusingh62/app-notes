const assert = require('assert');
const http = require('http');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`[PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`[FAIL] ${name}`);
    console.error(`       ${err.message}`);
    failed++;
  }
}

(async () => {
  console.log('================================================================');
  console.log('STREAMING AUTHENTICATION & SUPABASE SESSION REFRESH TESTS');
  console.log('================================================================');

  const authModule = require('../middleware/auth');
  const { app } = require('../server');
  const frontendBackend = require('../../frontend/src/services/backend.js');

  await test('1. Valid session sends Bearer token and completes SSE streaming authentication', async () => {
    const validToken = 'valid_jwt_token_001';
    const seenAuthHeaders = [];
    const origFetch = global.fetch;

    frontendBackend.setAuthClient({
      auth: {
        getSession: async () => ({
          data: {
            session: {
              access_token: validToken,
              expires_at: Math.floor(Date.now() / 1000) + 3600
            }
          },
          error: null
        }),
        refreshSession: async () => {
          throw new Error('refreshSession should not be called for a valid non-expired session');
        }
      }
    });

    global.fetch = async (url, opts) => {
      seenAuthHeaders.push(opts.headers?.Authorization);
      const ssePayload = [
        'event: connected\ndata: {"stage":"connected","progressPercentage":5}\n\n',
        'event: completed\ndata: {"notes":"# Study Notes","language":"english","provider":"Gemini"}\n\n'
      ].join('');
      const bytes = new TextEncoder().encode(ssePayload);
      let readDone = false;
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: async () => {
              if (!readDone) {
                readDone = true;
                return { done: false, value: bytes };
              }
              return { done: true, value: undefined };
            },
            releaseLock: () => {}
          })
        }
      };
    };

    try {
      const events = [];
      const result = await frontendBackend.generateYoutubeNotesStream(
        { transcript: 'Sample lecture transcript', videoId: 'pcKY4hjDrxk', language: 'english' },
        { onEvent: (type, data) => events.push({ type, data }) }
      );

      assert.strictEqual(seenAuthHeaders.length, 1);
      assert.strictEqual(seenAuthHeaders[0], `Bearer ${validToken}`);
      assert.strictEqual(result.notes, '# Study Notes');
      assert.strictEqual(events.length, 2);
      assert.strictEqual(events[0].type, 'connected');
      assert.strictEqual(events[1].type, 'completed');
    } finally {
      global.fetch = origFetch;
      frontendBackend.resetAuthClient();
    }
  });

  await test('2. Expired local session triggers proactive refresh before sending request', async () => {
    const expiredToken = 'expired_jwt_001';
    const refreshedToken = 'refreshed_jwt_002';
    const seenHeaders = [];
    let refreshCalls = 0;
    const origFetch = global.fetch;

    frontendBackend.setAuthClient({
      auth: {
        getSession: async () => ({
          data: {
            session: {
              access_token: expiredToken,
              expires_at: Math.floor(Date.now() / 1000) - 120
            }
          },
          error: null
        }),
        refreshSession: async () => {
          refreshCalls++;
          return {
            data: { session: { access_token: refreshedToken, expires_at: Math.floor(Date.now() / 1000) + 3600 } },
            error: null
          };
        }
      }
    });

    global.fetch = async (url, opts) => {
      seenHeaders.push(opts.headers);
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ success: true })
      };
    };

    try {
      const res = await frontendBackend.fetchWithAuth('http://localhost:5000/api/storage/health', {
        method: 'GET',
        headers: { authorization: 'Bearer stale_lowercase_header' }
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(refreshCalls, 1);
      assert.strictEqual(seenHeaders.length, 1);
      assert.strictEqual(seenHeaders[0].Authorization, `Bearer ${refreshedToken}`);
      assert.strictEqual(seenHeaders[0].authorization, undefined);
    } finally {
      global.fetch = origFetch;
      frontendBackend.resetAuthClient();
    }
  });

  await test('3. 401 response refreshes session once, sends refreshed token on retry, and deduplicates concurrent refreshes', async () => {
    const staleToken = 'stale_tok_100';
    const freshToken = 'fresh_tok_200';
    const sentTokens = [];
    let refreshCount = 0;
    const origFetch = global.fetch;

    frontendBackend.setAuthClient({
      auth: {
        getSession: async () => ({
          data: { session: { access_token: staleToken } },
          error: null
        }),
        refreshSession: async () => {
          refreshCount++;
          await new Promise((r) => setTimeout(r, 15));
          return {
            data: { session: { access_token: freshToken, expires_at: Math.floor(Date.now() / 1000) + 3600 } },
            error: null
          };
        }
      }
    });

    global.fetch = async (url, opts) => {
      sentTokens.push(opts.headers?.Authorization);
      if (opts.headers?.Authorization === `Bearer ${staleToken}`) {
        return {
          ok: false,
          status: 401,
          json: async () => ({ message: 'Invalid, expired, or revoked Supabase session token.' })
        };
      }
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => {
            let doneOnce = false;
            const bytes = new TextEncoder().encode(
              'event: completed\ndata: {"notes":"Refreshed stream success"}\n\n'
            );
            return {
              read: async () => {
                if (!doneOnce) {
                  doneOnce = true;
                  return { done: false, value: bytes };
                }
                return { done: true, value: undefined };
              },
              releaseLock: () => {}
            };
          }
        }
      };
    };

    try {
      const [streamRes, concurrentRes] = await Promise.all([
        frontendBackend.generateYoutubeNotesStream({ transcript: 'hello' }),
        frontendBackend.fetchWithAuth('http://localhost:5000/api/storage/health')
      ]);

      assert.strictEqual(streamRes.notes, 'Refreshed stream success');
      assert.strictEqual(concurrentRes.status, 200);
      assert.strictEqual(refreshCount, 1, 'Concurrent 401 refreshes must deduplicate to 1 refreshSession call');
      assert.ok(sentTokens.includes(`Bearer ${staleToken}`));
      assert.ok(sentTokens.includes(`Bearer ${freshToken}`));
    } finally {
      global.fetch = origFetch;
      frontendBackend.resetAuthClient();
    }
  });

  await test('4. Refresh failure surfaces 401 without looping or retrying stale token', async () => {
    const staleToken = 'stale_tok_300';
    let fetchCalls = 0;
    const origFetch = global.fetch;

    frontendBackend.setAuthClient({
      auth: {
        getSession: async () => ({
          data: { session: { access_token: staleToken } },
          error: null
        }),
        refreshSession: async () => ({
          data: { session: null },
          error: new Error('Invalid Refresh Token: Already Used')
        })
      }
    });

    global.fetch = async () => {
      fetchCalls++;
      return {
        ok: false,
        status: 401,
        json: async () => ({ message: 'Invalid, expired, or revoked Supabase session token.' })
      };
    };

    try {
      await assert.rejects(
        () => frontendBackend.generateYoutubeNotesStream({ transcript: 'hello' }),
        (err) => err.status === 401 && err.message.includes('Invalid, expired, or revoked')
      );
      assert.strictEqual(fetchCalls, 1, 'Must not retry with stale token when refresh fails');
    } finally {
      global.fetch = origFetch;
      frontendBackend.resetAuthClient();
    }
  });

  await test('5. Revoked/missing session rejects cleanly when both getSession and refreshSession have no token', async () => {
    let fetchCalls = 0;
    const origFetch = global.fetch;

    frontendBackend.setAuthClient({
      auth: {
        getSession: async () => ({ data: { session: null }, error: null }),
        refreshSession: async () => ({
          data: { session: null },
          error: new Error('Auth session missing!')
        })
      }
    });

    global.fetch = async (url, opts) => {
      fetchCalls++;
      assert.strictEqual(opts.headers?.Authorization, undefined);
      return {
        ok: false,
        status: 401,
        json: async () => ({ message: 'Authentication required. No Supabase bearer token provided.' })
      };
    };

    try {
      await assert.rejects(
        () => frontendBackend.generateYoutubeNotesStream({ transcript: 'hello' }),
        (err) => err.status === 401 && err.message.includes('No Supabase bearer token provided')
      );
      assert.strictEqual(fetchCalls, 1);
    } finally {
      global.fetch = origFetch;
      frontendBackend.resetAuthClient();
    }
  });

  await test('6. Backend requireAuth distinguishes invalid session (401) from server config/upstream failures (503) and sanitizes URLs', async () => {
    assert.strictEqual(
      authModule.sanitizeSupabaseUrl(' "https://your-project-ref.supabase.co/rest/v1/" '),
      'https://your-project-ref.supabase.co'
    );
    assert.strictEqual(
      authModule.sanitizeSupabaseUrl('https://your-project-ref.supabase.co/auth/v1/'),
      'https://your-project-ref.supabase.co'
    );
    assert.strictEqual(authModule.sanitizeSupabaseUrl(''), '');

    // Missing Supabase env configuration must fail clearly with 503 AUTH_MISCONFIGURED (no personal fallbacks)
    const origEnv = {
      SUPABASE_URL: process.env.SUPABASE_URL,
      VITE_SUPABASE_URL: process.env.VITE_SUPABASE_URL,
      SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
      SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
      VITE_SUPABASE_ANON_KEY: process.env.VITE_SUPABASE_ANON_KEY
    };
    try {
      delete process.env.SUPABASE_URL;
      delete process.env.VITE_SUPABASE_URL;
      delete process.env.SUPABASE_ANON_KEY;
      delete process.env.SUPABASE_PUBLISHABLE_KEY;
      delete process.env.VITE_SUPABASE_ANON_KEY;
      authModule.resetSupabaseClient();
      const emptyCfg = authModule.getAuthConfig();
      assert.strictEqual(emptyCfg.supabaseUrl, '');
      assert.strictEqual(emptyCfg.supabaseKey, '');
      assert.throws(
        () => authModule.getSupabaseClient(),
        (err) => err.code === 'AUTH_MISCONFIGURED' && err.status === 503
      );
    } finally {
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const origWarn = console.warn;
    const loggedWarnings = [];
    console.warn = (...args) => loggedWarnings.push(JSON.stringify(args));

    try {
      // A: Revoked user token -> 401
      authModule.setSupabaseClient({
        auth: {
          getUser: async () => ({
            data: { user: null },
            error: { name: 'AuthApiError', status: 403, code: 'bad_jwt', message: 'token is expired' }
          })
        }
      });
      const r401 = await fetch(`${baseUrl}/api/youtube/generate-notes-stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer super_secret_jwt_abc' },
        body: JSON.stringify({ transcript: 'hello' })
      });
      const j401 = await r401.json();
      assert.strictEqual(r401.status, 401);
      assert.strictEqual(j401.errorCode, 'INVALID_SESSION_TOKEN');
      assert.ok(j401.message.includes('Invalid, expired, or revoked Supabase session token.'));

      // B: Backend Supabase key misconfiguration ("Invalid API key") -> 503 (never misleads as expired user session)
      authModule.setSupabaseClient({
        auth: {
          getUser: async () => ({
            data: { user: null },
            error: { name: 'AuthApiError', status: 401, message: 'Invalid API key' }
          })
        }
      });
      const r503 = await fetch(`${baseUrl}/api/youtube/generate-notes-stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid_user_jwt_xyz' },
        body: JSON.stringify({ transcript: 'hello' })
      });
      const j503 = await r503.json();
      assert.strictEqual(r503.status, 503);
      assert.strictEqual(j503.errorCode, 'AUTH_MISCONFIGURED');

      // C: Valid user token passes requireAuth (returns 400 on missing transcript -> proved auth passed)
      authModule.setSupabaseClient({
        auth: {
          getUser: async (tok) => ({
            data: { user: tok === 'good_token_999' ? { id: 'usr_123', email: 'student@test.edu' } : null },
            error: tok === 'good_token_999' ? null : new Error('invalid')
          })
        }
      });
      const rPass = await fetch(`${baseUrl}/api/youtube/generate-notes-stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer good_token_999' },
        body: JSON.stringify({})
      });
      assert.strictEqual(rPass.status, 400);

      // Verify logs never leak user JWTs
      const logBlob = loggedWarnings.join('\n');
      assert.ok(!logBlob.includes('super_secret_jwt_abc'), 'Logs must never contain bearer JWT');
      assert.ok(!logBlob.includes('valid_user_jwt_xyz'), 'Logs must never contain bearer JWT');
    } finally {
      console.warn = origWarn;
      authModule.resetSupabaseClient();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  console.log('================================================================');
  console.log(`STREAM AUTH & SESSION REFRESH RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('================================================================');

  if (failed > 0) process.exit(1);
})();
