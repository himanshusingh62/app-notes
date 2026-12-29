'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_CLOUDFLARE_URL,
  DEFAULT_RENDER_HEALTH_URL,
  normalizeSupabaseBaseUrl,
  sanitizeDetail,
  runHealthChecks
} = require('../scripts/dailyHealthCheck');

function makeResponse(status, body = '') {
  return {
    status,
    async text() {
      return body;
    }
  };
}

async function runTests() {
  console.log('\n=== Daily Health Monitoring Automation Test Suite ===\n');
  let passed = 0;

  const fakeSupabaseHost = 'demo-project.supabase.co';
  const fakeSupabaseUrl = `https://${fakeSupabaseHost}/rest/v1/`;
  const fakeSupabaseKey = 'sb_' + 'publishable_demoKey1234567890';
  const fakeJwt = 'eyJ' + 'hbGciOiJIUzI1NiJ9.' + 'eyJzdWIiOiIxMjMifQ.' + 'c2lnbmF0dXJl';

  // 1. All 5 services healthy + GITHUB_STEP_SUMMARY output + read-only DB check
  {
    const summaryFile = path.join(os.tmpdir(), `app-notes-health-summary-${Date.now()}.md`);
    const recordedCalls = [];

    const mockFetch = async (url, opts) => {
      recordedCalls.push({ url, method: opts.method, headers: opts.headers });
      if (url === DEFAULT_CLOUDFLARE_URL) {
        return makeResponse(200, '<!doctype html><html><title>App Notes</title></html>');
      }
      if (url === DEFAULT_RENDER_HEALTH_URL) {
        return makeResponse(200, JSON.stringify({ success: true, message: 'App Notes API is healthy!' }));
      }
      if (url === `https://${fakeSupabaseHost}/auth/v1/health`) {
        assert.strictEqual(opts.headers.apikey, fakeSupabaseKey);
        return makeResponse(200, JSON.stringify({ version: 'v2.200.0', name: 'GoTrue' }));
      }
      if (url === `https://${fakeSupabaseHost}/storage/v1/health`) {
        assert.strictEqual(opts.headers.apikey, fakeSupabaseKey);
        return makeResponse(200, JSON.stringify({ healthy: true }));
      }
      if (url === `https://${fakeSupabaseHost}/rest/v1/notes?select=id&limit=0`) {
        assert.strictEqual(opts.method, 'HEAD');
        assert.strictEqual(opts.headers.apikey, fakeSupabaseKey);
        assert.strictEqual(opts.headers.Prefer, 'count=none');
        return makeResponse(200, '');
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const { report, markdown } = await runHealthChecks({
      env: {
        SUPABASE_URL: fakeSupabaseUrl,
        SUPABASE_ANON_KEY: fakeSupabaseKey
      },
      fetchFn: mockFetch,
      dnsLookupFn: async () => ({ address: '203.0.113.10', family: 4 }),
      sleepFn: async () => {},
      retryDelayMs: 0,
      summaryPath: summaryFile,
      logger: { log() {} }
    });

    assert.strictEqual(report.allHealthy, true);
    assert.strictEqual(report.healthyCount, 5);
    assert.strictEqual(report.totalCount, 5);
    assert.strictEqual(recordedCalls.length, 5);
    assert.strictEqual(fs.existsSync(summaryFile), true);

    const writtenSummary = fs.readFileSync(summaryFile, 'utf8');
    fs.unlinkSync(summaryFile);

    assert.strictEqual(writtenSummary, markdown);
    assert.ok(markdown.includes('PASS — All Services Healthy'));
    assert.ok(!markdown.includes(fakeSupabaseHost), 'Supabase hostname must never appear in summary');
    assert.ok(!markdown.includes(fakeSupabaseKey), 'Supabase anon key must never appear in summary');
    assert.ok(!markdown.includes('203.0.113.10'), 'Resolved IP must not leak into summary');

    console.log('  [PASS] 1. All 5 services pass with read-only checks, zero secret leakage, and valid GITHUB_STEP_SUMMARY');
    passed++;
  }

  // 2. Transient Render 503 failure retries twice and succeeds on attempt 3
  {
    let renderAttempts = 0;
    const mockFetch = async (url) => {
      if (url === DEFAULT_CLOUDFLARE_URL) return makeResponse(200, '<!doctype html><html></html>');
      if (url === DEFAULT_RENDER_HEALTH_URL) {
        renderAttempts++;
        if (renderAttempts < 3) {
          return makeResponse(503, 'Service Waking Up');
        }
        return makeResponse(200, JSON.stringify({ success: true, message: 'OK' }));
      }
      if (url.endsWith('/auth/v1/health')) return makeResponse(200, JSON.stringify({ name: 'GoTrue' }));
      if (url.endsWith('/storage/v1/health')) return makeResponse(200, JSON.stringify({ healthy: true }));
      return makeResponse(200, '');
    };

    const { report } = await runHealthChecks({
      env: { SUPABASE_URL: `https://${fakeSupabaseHost}`, SUPABASE_ANON_KEY: fakeSupabaseKey },
      fetchFn: mockFetch,
      dnsLookupFn: async () => ({ address: '203.0.113.10', family: 4 }),
      sleepFn: async () => {},
      retryDelayMs: 0,
      summaryPath: '',
      logger: { log() {} }
    });

    const renderRes = report.results.find((r) => r.id === 'render_backend');
    assert.strictEqual(report.allHealthy, true);
    assert.strictEqual(renderAttempts, 3);
    assert.strictEqual(renderRes.attempts, 3);
    assert.strictEqual(renderRes.httpStatus, 200);
    console.log('  [PASS] 2. Transient HTTP 503 retries twice and recovers on attempt 3/3');
    passed++;
  }

  // 3. Persistent HTTP 502 exhausts 2 retries (3 total attempts) and fails report
  {
    let cfAttempts = 0;
    const mockFetch = async (url) => {
      if (url === DEFAULT_CLOUDFLARE_URL) {
        cfAttempts++;
        return makeResponse(502, 'Bad Gateway');
      }
      if (url === DEFAULT_RENDER_HEALTH_URL) return makeResponse(200, JSON.stringify({ success: true }));
      if (url.endsWith('/auth/v1/health')) return makeResponse(200, JSON.stringify({ name: 'GoTrue' }));
      if (url.endsWith('/storage/v1/health')) return makeResponse(200, JSON.stringify({ healthy: true }));
      return makeResponse(200, '');
    };

    const { report, markdown } = await runHealthChecks({
      env: { SUPABASE_URL: `https://${fakeSupabaseHost}`, SUPABASE_ANON_KEY: fakeSupabaseKey },
      fetchFn: mockFetch,
      dnsLookupFn: async () => ({ address: '203.0.113.10', family: 4 }),
      sleepFn: async () => {},
      retryDelayMs: 0,
      summaryPath: '',
      logger: { log() {} }
    });

    const cfRes = report.results.find((r) => r.id === 'cloudflare_pages');
    assert.strictEqual(report.allHealthy, false);
    assert.strictEqual(report.healthyCount, 4);
    assert.strictEqual(cfAttempts, 3);
    assert.strictEqual(cfRes.healthy, false);
    assert.strictEqual(cfRes.httpStatus, 502);
    assert.strictEqual(cfRes.attempts, 3);
    assert.ok(markdown.includes('FAIL — Service Degradation Detected'));
    console.log('  [PASS] 3. Persistent HTTP 502 retries twice (3/3 attempts) and fails health report');
    passed++;
  }

  // 4. DNS error (ENOTFOUND) retries twice and records DNS failure details without exposing host secrets
  {
    let authDnsAttempts = 0;
    const { report } = await runHealthChecks({
      env: { SUPABASE_URL: `https://${fakeSupabaseHost}`, SUPABASE_ANON_KEY: fakeSupabaseKey },
      fetchFn: async (url) => {
        if (url === DEFAULT_CLOUDFLARE_URL) return makeResponse(200, '<html></html>');
        if (url === DEFAULT_RENDER_HEALTH_URL) return makeResponse(200, JSON.stringify({ success: true }));
        throw new Error('Should not call fetch after DNS failure');
      },
      dnsLookupFn: async (hostname) => {
        if (hostname === fakeSupabaseHost) {
          authDnsAttempts++;
          const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
          err.code = 'ENOTFOUND';
          throw err;
        }
        return { address: '203.0.113.10', family: 4 };
      },
      sleepFn: async () => {},
      retryDelayMs: 0,
      summaryPath: '',
      logger: { log() {} }
    });

    // 3 Supabase services x 3 attempts = 9 DNS lookups
    assert.strictEqual(authDnsAttempts, 9);
    const authRes = report.results.find((r) => r.id === 'supabase_auth');
    assert.strictEqual(authRes.healthy, false);
    assert.strictEqual(authRes.dnsErrorCode, 'ENOTFOUND');
    assert.strictEqual(authRes.attempts, 3);
    assert.ok(authRes.detail.includes('ENOTFOUND'));
    assert.ok(!authRes.detail.includes(fakeSupabaseHost));
    console.log('  [PASS] 4. DNS ENOTFOUND retries twice, records DNS error code, and avoids leaking Supabase hostname');
    passed++;
  }

  // 5. Hung request triggers timeout abort, retries twice, and records timedOut=true
  {
    let renderCalls = 0;
    const { report } = await runHealthChecks({
      env: {
        SUPABASE_URL: `https://${fakeSupabaseHost}`,
        SUPABASE_ANON_KEY: fakeSupabaseKey,
        HEALTHCHECK_RENDER_TIMEOUT_MS: '35'
      },
      fetchFn: async (url, opts) => {
        if (url === DEFAULT_CLOUDFLARE_URL) return makeResponse(200, '<html></html>');
        if (url === DEFAULT_RENDER_HEALTH_URL) {
          renderCalls++;
          return new Promise((_, reject) => {
            opts.signal.addEventListener('abort', () => {
              reject(opts.signal.reason || new Error('Aborted'));
            });
          });
        }
        if (url.endsWith('/auth/v1/health')) return makeResponse(200, JSON.stringify({ name: 'GoTrue' }));
        if (url.endsWith('/storage/v1/health')) return makeResponse(200, JSON.stringify({ healthy: true }));
        return makeResponse(200, '');
      },
      dnsLookupFn: async () => ({ address: '203.0.113.10', family: 4 }),
      sleepFn: async () => {},
      retryDelayMs: 0,
      summaryPath: '',
      logger: { log() {} }
    });

    const renderRes = report.results.find((r) => r.id === 'render_backend');
    assert.strictEqual(renderCalls, 3);
    assert.strictEqual(renderRes.healthy, false);
    assert.strictEqual(renderRes.timedOut, true);
    assert.strictEqual(renderRes.timeoutMs, 35);
    assert.ok(renderRes.detail.includes('timed out'));
    console.log('  [PASS] 5. Hung endpoint aborts cleanly on timeout, retries twice, and records timeout details');
    passed++;
  }

  // 6. Missing Supabase secrets mark Supabase checks unhealthy cleanly without throwing
  {
    const { report } = await runHealthChecks({
      env: {},
      fetchFn: async (url) => {
        if (url === DEFAULT_CLOUDFLARE_URL) return makeResponse(200, '<html></html>');
        if (url === DEFAULT_RENDER_HEALTH_URL) return makeResponse(200, JSON.stringify({ success: true }));
        throw new Error(`Should not fetch ${url}`);
      },
      dnsLookupFn: async () => ({ address: '203.0.113.10', family: 4 }),
      sleepFn: async () => {},
      retryDelayMs: 0,
      summaryPath: '',
      logger: { log() {} }
    });

    assert.strictEqual(report.allHealthy, false);
    assert.strictEqual(report.healthyCount, 2);
    const authRes = report.results.find((r) => r.id === 'supabase_auth');
    assert.ok(authRes.detail.includes('SUPABASE_URL'));
    console.log('  [PASS] 6. Missing GitHub Secrets fail clearly with CONFIG guidance without crashing');
    passed++;
  }

  // 7. Sanitization helper + URL normalization strip secrets, emails, JWTs, and /rest/v1 suffixes
  {
    assert.strictEqual(
      normalizeSupabaseBaseUrl(`'https://${fakeSupabaseHost}/rest/v1/'`),
      `https://${fakeSupabaseHost}`
    );

    const dirty = `Request to https://${fakeSupabaseHost}/rest/v1/notes?apikey=${fakeSupabaseKey} failed for student@example.com with Bearer ${fakeJwt}\r\nNextLine`;
    const clean = sanitizeDetail(dirty, {
      supabaseUrl: `https://${fakeSupabaseHost}`,
      supabaseHost: fakeSupabaseHost,
      supabaseKey: fakeSupabaseKey
    });

    assert.ok(!clean.includes(fakeSupabaseHost));
    assert.ok(!clean.includes(fakeSupabaseKey));
    assert.ok(!clean.includes(fakeJwt));
    assert.ok(!clean.includes('student@example.com'));
    assert.ok(!clean.includes('\n') && !clean.includes('\r'));
    console.log('  [PASS] 7. sanitizeDetail and normalizeSupabaseBaseUrl strip host, keys, JWTs, emails, and newlines');
    passed++;
  }

  // 8. GitHub Actions workflow YAML structure validation
  {
    const workflowPath = path.join(__dirname, '..', '..', '.github', 'workflows', 'daily-health-check.yml');
    const yml = fs.readFileSync(workflowPath, 'utf8');
    assert.ok(yml.includes("cron: '30 15 * * *'"), 'Workflow must run daily at 15:30 UTC (9:00 PM IST)');
    assert.ok(yml.includes('workflow_dispatch:'), 'Workflow must support manual workflow_dispatch');
    assert.ok(yml.includes('secrets.SUPABASE_URL'), 'Workflow must pass SUPABASE_URL via GitHub Secrets');
    assert.ok(yml.includes('secrets.SUPABASE_ANON_KEY'), 'Workflow must pass SUPABASE_ANON_KEY via GitHub Secrets');
    assert.ok(yml.includes('node backend/scripts/dailyHealthCheck.js'), 'Workflow must execute dailyHealthCheck.js');
    assert.ok(!yml.includes('service_role'), 'Workflow must never reference service_role');
    console.log('  [PASS] 8. .github/workflows/daily-health-check.yml matches schedule, dispatch, permissions, and secrets');
    passed++;
  }

  console.log(`\nDAILY HEALTH CHECK RESULTS: ${passed} passed, 0 failed\n`);
}

runTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
