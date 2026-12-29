'use strict';

const dns = require('node:dns').promises;
const fs = require('node:fs');
const { URL } = require('node:url');

const DEFAULT_CLOUDFLARE_URL = 'https://app-notes-3qa.pages.dev';
const DEFAULT_RENDER_HEALTH_URL = 'https://app-notes-62yz.onrender.com/api/health';

const MAX_RETRIES = 2; // 1 initial attempt + 2 retries = 3 total attempts
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_RENDER_TIMEOUT_MS = 30000; // Accommodates Render free-tier cold starts
const DEFAULT_RETRY_DELAY_MS = 2000;

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const TRANSIENT_NET_CODES = new Set([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET'
]);

function cleanEnvValue(val) {
  if (typeof val !== 'string') return '';
  return val.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
}

function normalizeSupabaseBaseUrl(rawUrl) {
  const cleaned = cleanEnvValue(rawUrl);
  if (!cleaned) return '';
  return cleaned
    .replace(/\/rest\/v1(?:\/.*)?$/i, '')
    .replace(/\/auth\/v1(?:\/.*)?$/i, '')
    .replace(/\/storage\/v1(?:\/.*)?$/i, '')
    .replace(/\/+$/, '');
}

function sanitizeDetail(input, secrets = {}) {
  let text = String(input || '')
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .trim();

  if (!text) return '';

  const secretValues = [
    secrets.supabaseUrl,
    secrets.supabaseHost,
    secrets.supabaseKey
  ].filter((v) => typeof v === 'string' && v.length >= 4);

  for (const val of secretValues) {
    const label = val === secrets.supabaseKey
      ? '[REDACTED_KEY]'
      : val === secrets.supabaseUrl
        ? '[REDACTED_SUPABASE_URL]'
        : '[REDACTED_SUPABASE_HOST]';
    text = text.split(val).join(label);
  }

  text = text
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, '[REDACTED_JWT]')
    .replace(/\bsb_(?:publishable|secret)_[A-Za-z0-9_-]+/g, '[REDACTED_SUPABASE_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/([?&](?:apikey|token|key|api_key|access_token|auth|signature)=)[^&\s]+/gi, '$1[REDACTED]');

  if (text.length > 260) {
    text = `${text.slice(0, 257)}...`;
  }
  return text;
}

function extractErrorCode(err) {
  if (!err) return '';
  if (typeof err.code === 'string' && err.code) return err.code;
  if (err.cause && typeof err.cause.code === 'string' && err.cause.code) return err.cause.code;
  if (typeof err.name === 'string' && err.name !== 'Error') return err.name;
  return '';
}

function isAbortTimeoutError(err) {
  if (!err) return false;
  const code = extractErrorCode(err);
  const msg = String(err.message || '').toLowerCase();
  return (
    err.name === 'AbortError' ||
    err.name === 'TimeoutError' ||
    code === 'ABORT_ERR' ||
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    msg.includes('timed out') ||
    msg.includes('aborted')
  );
}

function isTransientFailure({ error, httpStatus }) {
  if (typeof httpStatus === 'number' && httpStatus > 0) {
    return TRANSIENT_HTTP_STATUSES.has(httpStatus);
  }
  if (error) {
    if (error.nonRetryable === true) return false;
    if (isAbortTimeoutError(error)) return true;
    const code = extractErrorCode(error);
    if (code && TRANSIENT_NET_CODES.has(code)) return true;
    // Fetch network TypeError (e.g., "fetch failed") should be retried transiently
    if (error.name === 'TypeError' || String(error.message || '').toLowerCase().includes('fetch failed')) {
      return true;
    }
  }
  return false;
}

async function defaultSleep(ms) {
  if (!ms || ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function probeDns(hostname, dnsLookupFn, isSensitiveHost) {
  const start = Date.now();
  try {
    const result = await dnsLookupFn(hostname);
    const dnsMs = Date.now() - start;
    const family = result && result.family ? `IPv${result.family}` : 'resolved';
    return {
      ok: true,
      dnsMs,
      errorCode: null,
      label: isSensitiveHost ? `OK (${dnsMs} ms)` : `OK (${family}, ${dnsMs} ms)`
    };
  } catch (err) {
    const dnsMs = Date.now() - start;
    const code = extractErrorCode(err) || 'DNS_ERROR';
    return {
      ok: false,
      dnsMs,
      errorCode: code,
      label: `FAIL (${code}, ${dnsMs} ms)`
    };
  }
}

async function fetchWithTimeout(fetchFn, url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const abortErr = new Error(`Request timed out after ${timeoutMs} ms`);
    abortErr.name = 'TimeoutError';
    abortErr.code = 'ETIMEDOUT';
    controller.abort(abortErr);
  }, timeoutMs);

  try {
    return await fetchFn(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted && controller.signal.reason instanceof Error && !isAbortTimeoutError(err)) {
      throw controller.signal.reason;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function runSingleServiceCheck(check, deps) {
  const { fetchFn, dnsLookupFn, sleepFn, maxRetries, retryDelayMs, secrets } = deps;

  if (check.misconfiguredReason) {
    return {
      id: check.id,
      name: check.name,
      targetLabel: check.targetLabel,
      healthy: false,
      httpStatus: null,
      latencyMs: 0,
      attempts: 0,
      maxAttempts: 1,
      dnsLabel: 'Skipped',
      dnsErrorCode: null,
      timedOut: false,
      timeoutMs: check.timeoutMs,
      detail: check.misconfiguredReason
    };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(check.url);
  } catch {
    return {
      id: check.id,
      name: check.name,
      targetLabel: check.targetLabel,
      healthy: false,
      httpStatus: null,
      latencyMs: 0,
      attempts: 0,
      maxAttempts: 1,
      dnsLabel: 'Invalid URL',
      dnsErrorCode: 'ERR_INVALID_URL',
      timedOut: false,
      timeoutMs: check.timeoutMs,
      detail: 'Invalid service URL configuration.'
    };
  }

  const maxAttempts = 1 + maxRetries;
  let lastResult = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const dnsInfo = await probeDns(parsedUrl.hostname, dnsLookupFn, check.sensitiveHost);
    const reqStart = Date.now();

    if (!dnsInfo.ok) {
      lastResult = {
        id: check.id,
        name: check.name,
        targetLabel: check.targetLabel,
        healthy: false,
        httpStatus: null,
        latencyMs: Date.now() - reqStart,
        attempts: attempt,
        maxAttempts,
        dnsLabel: dnsInfo.label,
        dnsErrorCode: dnsInfo.errorCode,
        timedOut: dnsInfo.errorCode === 'ETIMEDOUT',
        timeoutMs: check.timeoutMs,
        detail: `DNS lookup failed (${dnsInfo.errorCode})`
      };

      if (attempt < maxAttempts && TRANSIENT_NET_CODES.has(dnsInfo.errorCode)) {
        await sleepFn(retryDelayMs * attempt);
        continue;
      }
      break;
    }

    try {
      const response = await fetchWithTimeout(
        fetchFn,
        check.url,
        {
          method: check.method || 'GET',
          headers: check.headers || {},
          redirect: 'follow'
        },
        check.timeoutMs
      );
      const latencyMs = Date.now() - reqStart;
      const bodyText = check.method === 'HEAD' ? '' : await response.text();
      const validation = check.validateResponse(response, bodyText);

      if (validation.ok) {
        return {
          id: check.id,
          name: check.name,
          targetLabel: check.targetLabel,
          healthy: true,
          httpStatus: response.status,
          latencyMs,
          attempts: attempt,
          maxAttempts,
          dnsLabel: dnsInfo.label,
          dnsErrorCode: null,
          timedOut: false,
          timeoutMs: check.timeoutMs,
          detail: validation.detail || 'OK'
        };
      }

      lastResult = {
        id: check.id,
        name: check.name,
        targetLabel: check.targetLabel,
        healthy: false,
        httpStatus: response.status,
        latencyMs,
        attempts: attempt,
        maxAttempts,
        dnsLabel: dnsInfo.label,
        dnsErrorCode: null,
        timedOut: false,
        timeoutMs: check.timeoutMs,
        detail: sanitizeDetail(validation.detail || `Unexpected HTTP ${response.status}`, secrets)
      };

      const shouldRetry = attempt < maxAttempts && isTransientFailure({ httpStatus: response.status });
      if (shouldRetry) {
        await sleepFn(retryDelayMs * attempt);
        continue;
      }
      break;
    } catch (err) {
      const latencyMs = Date.now() - reqStart;
      const timedOut = isAbortTimeoutError(err);
      const errCode = extractErrorCode(err) || (timedOut ? 'ETIMEDOUT' : 'NETWORK_ERROR');
      const rawDetail = timedOut
        ? `Request timed out after ${check.timeoutMs} ms (${errCode})`
        : `${errCode}: ${err.message || 'Network request failed'}`;

      lastResult = {
        id: check.id,
        name: check.name,
        targetLabel: check.targetLabel,
        healthy: false,
        httpStatus: null,
        latencyMs,
        attempts: attempt,
        maxAttempts,
        dnsLabel: dnsInfo.label,
        dnsErrorCode: null,
        timedOut,
        timeoutMs: check.timeoutMs,
        detail: sanitizeDetail(rawDetail, secrets)
      };

      const shouldRetry = attempt < maxAttempts && isTransientFailure({ error: err });
      if (shouldRetry) {
        await sleepFn(retryDelayMs * attempt);
        continue;
      }
      break;
    }
  }

  return lastResult;
}

function buildServiceChecks(env = process.env, options = {}) {
  const cloudflareUrl = cleanEnvValue(options.cloudflareUrl || env.HEALTHCHECK_FRONTEND_URL) || DEFAULT_CLOUDFLARE_URL;
  const renderHealthUrl = cleanEnvValue(options.renderHealthUrl || env.HEALTHCHECK_BACKEND_URL) || DEFAULT_RENDER_HEALTH_URL;
  const supabaseUrl = normalizeSupabaseBaseUrl(env.SUPABASE_URL || env.VITE_SUPABASE_URL || '');
  const supabaseKey = cleanEnvValue(
    env.SUPABASE_ANON_KEY || env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_ANON_KEY || ''
  );

  let supabaseHost = '';
  let supabaseUrlValid = false;
  if (supabaseUrl) {
    try {
      const parsed = new URL(supabaseUrl);
      supabaseHost = parsed.hostname;
      supabaseUrlValid = parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      supabaseUrlValid = false;
    }
  }

  const defaultTimeoutMs = Number(env.HEALTHCHECK_TIMEOUT_MS) > 0
    ? Number(env.HEALTHCHECK_TIMEOUT_MS)
    : DEFAULT_TIMEOUT_MS;
  const renderTimeoutMs = Number(env.HEALTHCHECK_RENDER_TIMEOUT_MS) > 0
    ? Number(env.HEALTHCHECK_RENDER_TIMEOUT_MS)
    : DEFAULT_RENDER_TIMEOUT_MS;

  const supabaseMisconfiguredReason = !supabaseUrl || !supabaseUrlValid
    ? 'Missing or invalid SUPABASE_URL secret.'
    : !supabaseKey
      ? 'Missing SUPABASE_ANON_KEY secret.'
      : null;

  const supabaseHeaders = supabaseKey ? { apikey: supabaseKey } : {};

  const checks = [
    {
      id: 'cloudflare_pages',
      name: 'Cloudflare Pages',
      targetLabel: cloudflareUrl,
      url: cloudflareUrl,
      method: 'GET',
      sensitiveHost: false,
      timeoutMs: defaultTimeoutMs,
      validateResponse(res, body) {
        if (res.status < 200 || res.status >= 300) {
          return { ok: false, detail: `HTTP ${res.status} from Cloudflare Pages` };
        }
        const looksLikeHtml = /<!doctype html|<html/i.test(body || '');
        if (!looksLikeHtml) {
          return { ok: false, detail: 'HTTP 2xx received but response is not an HTML document' };
        }
        return { ok: true, detail: 'Frontend HTML reachable' };
      }
    },
    {
      id: 'render_backend',
      name: 'Render Backend',
      targetLabel: renderHealthUrl,
      url: renderHealthUrl,
      method: 'GET',
      sensitiveHost: false,
      timeoutMs: renderTimeoutMs,
      validateResponse(res, body) {
        if (res.status !== 200) {
          return { ok: false, detail: `HTTP ${res.status} from Render backend health route` };
        }
        try {
          const parsed = JSON.parse(body || '{}');
          if (parsed && parsed.success === true) {
            return { ok: true, detail: parsed.message || 'API healthy' };
          }
          return { ok: false, detail: 'Health JSON missing success=true' };
        } catch {
          return { ok: false, detail: 'Invalid JSON body from /api/health' };
        }
      }
    },
    {
      id: 'supabase_auth',
      name: 'Supabase Auth',
      targetLabel: 'Configured Supabase Auth (/auth/v1/health)',
      url: supabaseUrl ? `${supabaseUrl}/auth/v1/health` : '',
      method: 'GET',
      headers: supabaseHeaders,
      sensitiveHost: true,
      timeoutMs: defaultTimeoutMs,
      misconfiguredReason: supabaseMisconfiguredReason,
      validateResponse(res, body) {
        if (res.status !== 200) {
          return { ok: false, detail: `HTTP ${res.status} from Supabase Auth health endpoint` };
        }
        try {
          const parsed = JSON.parse(body || '{}');
          if (parsed && (parsed.name === 'GoTrue' || parsed.version)) {
            return { ok: true, detail: `GoTrue ${parsed.version || 'OK'}` };
          }
          return { ok: false, detail: 'Auth health payload missing GoTrue metadata' };
        } catch {
          return { ok: false, detail: 'Invalid JSON body from Supabase Auth health' };
        }
      }
    },
    {
      id: 'supabase_storage',
      name: 'Supabase Storage',
      targetLabel: 'Configured Supabase Storage (/storage/v1/health)',
      url: supabaseUrl ? `${supabaseUrl}/storage/v1/health` : '',
      method: 'GET',
      headers: supabaseHeaders,
      sensitiveHost: true,
      timeoutMs: defaultTimeoutMs,
      misconfiguredReason: supabaseMisconfiguredReason,
      validateResponse(res, body) {
        if (res.status !== 200) {
          return { ok: false, detail: `HTTP ${res.status} from Supabase Storage health endpoint` };
        }
        try {
          const parsed = JSON.parse(body || '{}');
          if (parsed && parsed.healthy === true) {
            return { ok: true, detail: 'Storage healthy=true' };
          }
          return { ok: false, detail: 'Storage health payload did not report healthy=true' };
        } catch {
          return { ok: false, detail: 'Invalid JSON body from Supabase Storage health' };
        }
      }
    },
    {
      id: 'supabase_database_rest',
      name: 'Supabase Database REST',
      targetLabel: 'Configured Supabase PostgREST (HEAD /rest/v1/notes?select=id&limit=0)',
      url: supabaseUrl ? `${supabaseUrl}/rest/v1/notes?select=id&limit=0` : '',
      method: 'HEAD',
      headers: { ...supabaseHeaders, Prefer: 'count=none' },
      sensitiveHost: true,
      timeoutMs: defaultTimeoutMs,
      misconfiguredReason: supabaseMisconfiguredReason,
      validateResponse(res) {
        if (res.status >= 200 && res.status < 300) {
          return { ok: true, detail: 'Read-only schema/RLS connectivity OK (0 rows read)' };
        }
        return { ok: false, detail: `HTTP ${res.status} from Supabase PostgREST` };
      }
    }
  ];

  return {
    checks,
    secrets: {
      supabaseUrl,
      supabaseHost,
      supabaseKey
    }
  };
}

function escapeMarkdownCell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function formatMarkdownSummary(report) {
  const statusBadge = report.allHealthy ? 'PASS — All Services Healthy' : 'FAIL — Service Degradation Detected';
  const lines = [
    `## App Notes Daily Health Check`,
    ``,
    `- **Overall Status:** ${statusBadge}`,
    `- **Timestamp (UTC):** ${report.checkedAtUtc}`,
    `- **Healthy Checks:** ${report.healthyCount}/${report.totalCount}`,
    `- **Retry Policy:** Up to ${report.maxRetries} retries (${1 + report.maxRetries} attempts max) on transient network/DNS/timeout/5xx errors`,
    ``,
    `| Service | Status | HTTP | Attempts | Latency | DNS | Timeout | Details |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- |`
  ];

  for (const item of report.results) {
    const statusText = item.healthy ? 'HEALTHY' : 'UNHEALTHY';
    const httpText = item.httpStatus !== null && item.httpStatus !== undefined ? String(item.httpStatus) : 'N/A';
    const attemptsText = item.attempts > 0 ? `${item.attempts}/${item.maxAttempts}` : '0/1';
    const latencyText = `${item.latencyMs} ms`;
    const timeoutText = item.timedOut ? `Timed out (${item.timeoutMs} ms)` : `No (limit ${item.timeoutMs} ms)`;
    lines.push(
      `| ${escapeMarkdownCell(item.name)} | ${statusText} | ${httpText} | ${attemptsText} | ${latencyText} | ${escapeMarkdownCell(item.dnsLabel)} | ${escapeMarkdownCell(timeoutText)} | ${escapeMarkdownCell(item.detail)} |`
    );
  }

  lines.push('');
  lines.push('> Read-only checks only. No user data or credentials are accessed or logged.');
  return lines.join('\n') + '\n';
}

async function runHealthChecks(options = {}) {
  const env = options.env || process.env;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const dnsLookupFn = options.dnsLookupFn || ((hostname) => dns.lookup(hostname));
  const sleepFn = options.sleepFn || defaultSleep;
  const maxRetries = typeof options.maxRetries === 'number' ? options.maxRetries : MAX_RETRIES;
  const retryDelayMs = typeof options.retryDelayMs === 'number' ? options.retryDelayMs : DEFAULT_RETRY_DELAY_MS;
  const summaryPath = options.summaryPath !== undefined ? options.summaryPath : env.GITHUB_STEP_SUMMARY;
  const logger = options.logger || console;

  const { checks, secrets } = buildServiceChecks(env, options);
  const results = [];

  for (const check of checks) {
    const result = await runSingleServiceCheck(check, {
      fetchFn,
      dnsLookupFn,
      sleepFn,
      maxRetries,
      retryDelayMs,
      secrets
    });
    results.push(result);
  }

  const healthyCount = results.filter((r) => r.healthy).length;
  const report = {
    checkedAtUtc: new Date().toISOString(),
    allHealthy: healthyCount === results.length,
    healthyCount,
    totalCount: results.length,
    maxRetries,
    results
  };

  const markdown = formatMarkdownSummary(report);

  if (summaryPath) {
    fs.appendFileSync(summaryPath, markdown, 'utf8');
  }

  if (logger && typeof logger.log === 'function') {
    logger.log(markdown);
  }

  return { report, markdown };
}

if (require.main === module) {
  runHealthChecks()
    .then(({ report }) => {
      process.exit(report.allHealthy ? 0 : 1);
    })
    .catch((err) => {
      console.error('[HealthCheck Fatal Error]:', sanitizeDetail(err?.message || err));
      process.exit(1);
    });
}

module.exports = {
  DEFAULT_CLOUDFLARE_URL,
  DEFAULT_RENDER_HEALTH_URL,
  MAX_RETRIES,
  normalizeSupabaseBaseUrl,
  sanitizeDetail,
  isTransientFailure,
  buildServiceChecks,
  formatMarkdownSummary,
  runHealthChecks
};
