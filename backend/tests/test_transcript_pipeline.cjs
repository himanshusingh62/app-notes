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
  console.log('YOUTUBE TRANSCRIPT PIPELINE & PRODUCTION DIAGNOSTICS TESTS');
  console.log('================================================================');

  const transcriptService = require('../services/transcriptService');
  const { app } = require('../server');
  const {
    YoutubeTranscriptTooManyRequestError,
    YoutubeTranscriptVideoUnavailableError,
    YoutubeTranscriptDisabledError,
    YoutubeTranscriptNotAvailableError
  } = require('youtube-transcript');

  await test('1. Transcript fetch success normalizes segments, timestamps, and word count', async () => {
    const result = await transcriptService.fetchAutoTranscript('pcKY4hjDrxk', {
      fetchTranscriptFn: async () => [
        { text: 'Welcome to graph theory.', offset: 0, duration: 4000 },
        { text: 'Breadth first search uses a queue.', offset: 4000, duration: 5000 }
      ]
    });

    assert.strictEqual(result.success, true);
    assert.strictEqual(result.segments.length, 2);
    assert.strictEqual(result.hasTimestamps, true);
    assert.ok(result.transcript.includes('Breadth first search uses a queue.'));
    assert.ok(result.wordCount >= 10);
    assert.ok(result.totalDuration > 0);
  });

  await test('2. Disabled and unavailable transcripts map cleanly to 404 (not generic 500)', async () => {
    await assert.rejects(
      () =>
        transcriptService.fetchAutoTranscript('dQw4w9WgXcQ', {
          fetchTranscriptFn: async () => {
            throw new YoutubeTranscriptDisabledError('dQw4w9WgXcQ');
          }
        }),
      (err) => err.status === 404 && err.errorCode === 'TRANSCRIPT_DISABLED' && err.manualPasteRecommended === true
    );

    await assert.rejects(
      () =>
        transcriptService.fetchAutoTranscript('dQw4w9WgXcQ', {
          fetchTranscriptFn: async () => {
            throw new YoutubeTranscriptNotAvailableError('dQw4w9WgXcQ');
          }
        }),
      (err) => err.status === 404 && err.errorCode === 'TRANSCRIPT_NOT_AVAILABLE'
    );

    await assert.rejects(
      () =>
        transcriptService.fetchAutoTranscript('dQw4w9WgXcQ', {
          fetchTranscriptFn: async () => []
        }),
      (err) => err.status === 404 && err.errorCode === 'TRANSCRIPT_NOT_AVAILABLE'
    );
  });

  await test('3. YouTube rate limiting / CAPTCHA and cloud IP block classify cleanly', async () => {
    await assert.rejects(
      () =>
        transcriptService.fetchAutoTranscript('pcKY4hjDrxk', {
          fetchTranscriptFn: async () => {
            throw new YoutubeTranscriptTooManyRequestError();
          }
        }),
      (err) => err.status === 429 && err.errorCode === 'YOUTUBE_RATE_LIMITED'
    );

    await assert.rejects(
      () =>
        transcriptService.fetchAutoTranscript('pcKY4hjDrxk', {
          fetchTranscriptFn: async () => {
            throw new YoutubeTranscriptVideoUnavailableError('pcKY4hjDrxk');
          }
        }),
      (err) => err.status === 502 && err.errorCode === 'YOUTUBE_FETCH_REJECTED'
    );
  });

  await test('4. Network, DNS, and timeout failures classify as 502 TRANSCRIPT_NETWORK_ERROR', async () => {
    const dnsErr = new TypeError('fetch failed');
    dnsErr.cause = { code: 'ENOTFOUND' };

    await assert.rejects(
      () =>
        transcriptService.fetchAutoTranscript('pcKY4hjDrxk', {
          fetchTranscriptFn: async () => {
            throw dnsErr;
          }
        }),
      (err) => err.status === 502 && err.errorCode === 'TRANSCRIPT_NETWORK_ERROR' && err.causeCode === 'ENOTFOUND'
    );

    const timeoutErr = new Error('The operation timed out');
    timeoutErr.name = 'AbortError';

    await assert.rejects(
      () =>
        transcriptService.fetchAutoTranscript('pcKY4hjDrxk', {
          fetchTranscriptFn: async () => {
            throw timeoutErr;
          }
        }),
      (err) => err.status === 502 && err.errorCode === 'TRANSCRIPT_NETWORK_ERROR'
    );
  });

  await test('5. Diagnostic logging redacts Bearer, Authorization, JWTs, multiple API keys, and multiple cookies', async () => {
    const capturedLogs = [];
    const origError = console.error;
    console.error = (...args) => capturedLogs.push(args.join(' '));

    const fakeBearer = 'secret_' + 'abc_123';
    const fakeGoogleKey = 'AIza' + 'SyFakeKey1234567890123456';
    const fakeOpenAiKey = 'sk-proj-' + 'FakeOpenAIKey1234567890';
    const fakeGitHubKey = 'ghp_' + 'FakeGitHubToken1234567890';
    const fakeSupabaseKey = 'sb_' + 'secret_FakeSupabase12345';
    const fakeAwsKey = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const fakeJwtHeader = 'eyJ' + 'hbGciOiJIUzI1NiIs';
    const fakeJwt = `${fakeJwtHeader}.eyJzdWIiOiIxMjMifQ.sig123`;

    try {
      await assert.rejects(() =>
        transcriptService.fetchAutoTranscript('pcKY4hjDrxk', {
          fetchTranscriptFn: async () => {
            throw new Error(
              [
                `Upstream failed Authorization: Bearer ${fakeBearer}`,
                'Cookie: YSC=cookie_val_1; VISITOR_INFO1_LIVE=cookie_val_2; __Secure-3PSID=cookie_val_3',
                'Set-Cookie: session=setcookie_val_4; Path=/; HttpOnly; SameSite=Lax',
                `Keys ${fakeGoogleKey} ${fakeOpenAiKey} ${fakeGitHubKey} ${fakeSupabaseKey} ${fakeAwsKey}`,
                `JWT ${fakeJwt}`
              ].join('\n')
            );
          }
        })
      );

      const joined = capturedLogs.join('\n');
      for (const secret of [
        fakeBearer,
        'cookie_val_1',
        'cookie_val_2',
        'cookie_val_3',
        'setcookie_val_4',
        fakeGoogleKey,
        'FakeOpenAIKey1234567890',
        'FakeGitHubToken1234567890',
        'FakeSupabase12345',
        fakeSupabaseKey,
        fakeAwsKey,
        fakeJwtHeader,
        'sig123'
      ]) {
        assert.ok(!joined.includes(secret), `Must redact secret: ${secret}`);
      }
      assert.ok(joined.includes('[REDACTED]'), 'Must include redaction markers');
      assert.ok(joined.includes('[REDACTED_JWT]'), 'Must redact JWTs');
      assert.ok(joined.includes('[REDACTED_API_KEY]'), 'Must redact API keys');
    } finally {
      console.error = origError;
    }
  });

  await test('6. Multiple cookies in one header are completely redacted', () => {
    const raw =
      'Request error Cookie: sid=alpha_111; csrf=beta_222; pref=gamma_333; auth=delta_444';
    const sanitized = transcriptService.sanitizeDiagnosticText(raw);
    for (const secret of ['alpha_111', 'beta_222', 'gamma_333', 'delta_444']) {
      assert.ok(!sanitized.includes(secret), `Must redact multi-cookie value ${secret}`);
    }
    assert.ok(sanitized.includes('Cookie=[REDACTED]'));
  });

  await test('7. Multiline CR/LF and Unicode separator log injection attempts are neutralized', () => {
    const injected =
      'Fetch failed\r\n[Transcript] FAKE_ADMIN_LOGIN user=admin\nSecondLine\u2028ThirdLine\u2029End';
    const sanitized = transcriptService.sanitizeDiagnosticText(injected);
    assert.ok(!sanitized.includes('\r'), 'Must strip CR');
    assert.ok(!sanitized.includes('\n'), 'Must strip LF');
    assert.ok(!sanitized.includes('\u2028'), 'Must strip Unicode LS');
    assert.ok(!sanitized.includes('\u2029'), 'Must strip Unicode PS');
    assert.strictEqual(sanitized.split(/\r|\n/).length, 1, 'Must remain a single log line');
  });

  await test('8. Sensitive URL query parameters and userinfo credentials are redacted', () => {
    const sensitiveUrl =
      'Failed GET https://alice:s3cr3tpass@example.com/api/timedtext?v=pcKY4hjDrxk&token=tok1&key=key2&api_key=ak3&signature=sig4&auth=au5&password=pw6&session=se7&access_token=at8';
    const sanitized = transcriptService.sanitizeDiagnosticText(sensitiveUrl, 500);
    for (const secret of ['alice', 's3cr3tpass', 'tok1', 'key2', 'ak3', 'sig4', 'au5', 'pw6', 'se7', 'at8']) {
      assert.ok(!sanitized.includes(secret), `Must redact sensitive URL secret ${secret}`);
    }
    assert.ok(sanitized.includes('v=pcKY4hjDrxk'), 'Non-sensitive parameter preserved');
    assert.ok(sanitized.includes('token=[REDACTED]'));
    assert.ok(sanitized.includes('password=[REDACTED]'));
    assert.ok(sanitized.includes('session=[REDACTED]'));
    assert.ok(sanitized.includes('access_token=[REDACTED]'));
  });

  await test('9. Long diagnostic messages are safely truncated within MAX_DIAGNOSTIC_LENGTH', () => {
    const longInput = `Upstream failure: ${'x'.repeat(1000)}`;
    const sanitized = transcriptService.sanitizeDiagnosticText(longInput);
    assert.ok(
      sanitized.length <= transcriptService.MAX_DIAGNOSTIC_LENGTH,
      `Length ${sanitized.length} exceeds ${transcriptService.MAX_DIAGNOSTIC_LENGTH}`
    );
    assert.ok(sanitized.endsWith('... [truncated]'), 'Truncated string should include clear suffix');
  });

  await test('10. HTTP POST /api/youtube/auto-transcript returns accurate status codes without exposing raw secrets', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Invalid ID -> 400
      const badRes = await fetch(`${baseUrl}/api/youtube/auto-transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: 'bad_id' })
      });
      const badJson = await badRes.json();
      assert.strictEqual(badRes.status, 400);
      assert.strictEqual(badJson.errorCode, 'INVALID_VIDEO_ID');

      // Success -> 200
      transcriptService.setTranscriptFetcher(async () => [
        { text: 'Intro lecture segment.', offset: 0, duration: 2000 }
      ]);
      const okRes = await fetch(`${baseUrl}/api/youtube/auto-transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: 'pcKY4hjDrxk' })
      });
      const okJson = await okRes.json();
      assert.strictEqual(okRes.status, 200);
      assert.strictEqual(okJson.success, true);
      assert.strictEqual(okJson.transcript, 'Intro lecture segment.');

      // Render-style rate limit / bot block -> 429
      transcriptService.setTranscriptFetcher(async () => {
        throw new YoutubeTranscriptTooManyRequestError();
      });
      const rlRes = await fetch(`${baseUrl}/api/youtube/auto-transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: 'pcKY4hjDrxk' })
      });
      const rlJson = await rlRes.json();
      assert.strictEqual(rlRes.status, 429);
      assert.strictEqual(rlJson.errorCode, 'YOUTUBE_RATE_LIMITED');
      assert.strictEqual(rlJson.manualPasteRecommended, true);

      // Network error -> 502
      transcriptService.setTranscriptFetcher(async () => {
        const netErr = new TypeError('fetch failed');
        netErr.cause = { code: 'EAI_AGAIN' };
        throw netErr;
      });
      const netRes = await fetch(`${baseUrl}/api/youtube/auto-transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: 'pcKY4hjDrxk' })
      });
      const netJson = await netRes.json();
      assert.strictEqual(netRes.status, 502);
      assert.strictEqual(netJson.errorCode, 'TRANSCRIPT_NETWORK_ERROR');

      // Internal error with secret must never leak raw error text to frontend JSON
      transcriptService.setTranscriptFetcher(async () => {
        throw new Error('Internal failure Cookie: a=secret_cookie_999 Bearer secret_token_888');
      });
      const internalRes = await fetch(`${baseUrl}/api/youtube/auto-transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: 'pcKY4hjDrxk' })
      });
      const internalJson = await internalRes.json();
      assert.strictEqual(internalRes.status, 500);
      assert.strictEqual(internalJson.errorCode, 'TRANSCRIPT_FETCH_FAILED');
      assert.ok(!JSON.stringify(internalJson).includes('secret_cookie_999'));
      assert.ok(!JSON.stringify(internalJson).includes('secret_token_888'));
    } finally {
      transcriptService.resetTranscriptFetcher();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  console.log('================================================================');
  console.log(`TRANSCRIPT PIPELINE TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('================================================================');

  if (failed > 0) process.exit(1);
})();
