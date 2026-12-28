/**
 * Regression Test Suite: Supabase Storage Error Classification & Transcript Cache 404 Handling
 * Run: node backend/tests/test_supabase_storage_error_classification.cjs
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const auth = require(path.join(ROOT, 'backend/middleware/auth'));
const supabaseStorage = require(path.join(ROOT, 'backend/services/supabaseStorage'));
const { app } = require(path.join(ROOT, 'backend/server'));

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    failed++;
  }
}

function makeSdkStorageError({ name = 'StorageApiError', message, status, statusCode, code }) {
  const err = new Error(message);
  err.name = name;
  err.status = status;
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

(async () => {
  console.log('\n=== Supabase Storage Error Classification Regression Tests ===\n');

  const origNodeEnv = process.env.NODE_ENV;
  const origStorageProvider = process.env.MEDIA_STORAGE_PROVIDER;
  process.env.NODE_ENV = 'production';
  process.env.MEDIA_STORAGE_PROVIDER = 'supabase';

  const TEST_USER = { id: 'user_storage_err_01', email: 'storage-test@example.com' };
  const TEST_TOKEN = 'valid_test_jwt_token';

  auth.setSupabaseClient({
    auth: {
      getUser: async (token) => {
        if (token !== TEST_TOKEN) {
          return { data: { user: null }, error: { status: 401, message: 'Invalid token' } };
        }
        return { data: { user: TEST_USER }, error: null };
      }
    }
  });

  let mockDownloadError = null;
  supabaseStorage.setStorageClientFactory(() => ({
    storage: {
      from: () => ({
        download: async () => ({ data: null, error: mockDownloadError })
      })
    }
  }));

  const server = await new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unit: StorageApiError(status=400, statusCode='404', code present, 'Object not found') -> 404 NOT_FOUND
    await test('1. classifyStorageError normalizes StorageApiError(status=400, statusCode="404", code="NoSuchKey", "Object not found") to 404 NOT_FOUND', () => {
      const sdkErr = makeSdkStorageError({
        message: 'Object not found',
        status: 400,
        statusCode: '404',
        code: 'NoSuchKey'
      });
      const out = supabaseStorage.classifyStorageError(sdkErr, 'Download');
      assert.strictEqual(out.status, 404);
      assert.strictEqual(out.code, 'NOT_FOUND');
    });

    // 2. Unit: Missing bucket is prioritized as 503 BUCKET_MISSING even if statusCode is 404
    await test('2. classifyStorageError prioritizes 503 BUCKET_MISSING before NOT_FOUND', () => {
      const bucketErr = makeSdkStorageError({
        message: 'Bucket not found',
        status: 400,
        statusCode: '404',
        code: 'NoSuchBucket'
      });
      const out = supabaseStorage.classifyStorageError(bucketErr, 'Download');
      assert.strictEqual(out.status, 503);
      assert.strictEqual(out.code, 'BUCKET_MISSING');
    });

    // 3. Unit: RLS / permission errors return 401/403 ACCESS_DENIED
    await test('3. classifyStorageError normalizes permission and JWT errors to 401/403 ACCESS_DENIED', () => {
      const err401 = supabaseStorage.classifyStorageError(
        makeSdkStorageError({ message: 'Invalid JWT', status: 400, statusCode: '401', code: 'Unauthorized' }),
        'Download'
      );
      assert.strictEqual(err401.status, 401);
      assert.strictEqual(err401.code, 'ACCESS_DENIED');

      const err403 = supabaseStorage.classifyStorageError(
        makeSdkStorageError({
          message: 'new row violates row-level security policy',
          status: 400,
          statusCode: '403',
          code: 'AccessDenied'
        }),
        'Download'
      );
      assert.strictEqual(err403.status, 403);
      assert.strictEqual(err403.code, 'ACCESS_DENIED');
    });

    // 4. Unit: Quota and genuine storage failures stay 507 / 503 (never 400 or 404)
    await test('4. classifyStorageError preserves 507 QUOTA_EXCEEDED and 503 STORAGE_UNAVAILABLE', () => {
      const quotaErr = supabaseStorage.classifyStorageError(
        makeSdkStorageError({
          message: 'Payload too large',
          status: 400,
          statusCode: '413',
          code: 'EntityTooLarge'
        }),
        'Upload'
      );
      assert.strictEqual(quotaErr.status, 507);
      assert.strictEqual(quotaErr.code, 'QUOTA_EXCEEDED');

      const outageErr = supabaseStorage.classifyStorageError(
        makeSdkStorageError({
          message: 'Upstream storage gateway error',
          status: 400,
          statusCode: '400',
          code: 'InternalError'
        }),
        'Download'
      );
      assert.strictEqual(outageErr.status, 503);
      assert.strictEqual(outageErr.code, 'STORAGE_UNAVAILABLE');
    });

    // 5. HTTP API: Missing transcript returns 404 TRANSCRIPT_CACHE_MISS (reproducing StorageApiError status 400)
    await test('5. GET /api/youtube/transcript/:videoId returns 404 TRANSCRIPT_CACHE_MISS on StorageApiError 400/404 Object not found', async () => {
      mockDownloadError = makeSdkStorageError({
        message: 'Object not found',
        status: 400,
        statusCode: '404',
        code: 'not_found'
      });
      const res = await fetch(`${baseUrl}/api/youtube/transcript/pcKY4hjDrxk`, {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` }
      });
      const body = await res.json();
      assert.strictEqual(res.status, 404);
      assert.strictEqual(body.success, false);
      assert.strictEqual(body.cached, false);
      assert.strictEqual(body.errorCode, 'TRANSCRIPT_CACHE_MISS');
    });

    // 6. HTTP API: Missing bucket returns 503 BUCKET_MISSING (never disguised as 404)
    await test('6. GET /api/youtube/transcript/:videoId returns 503 BUCKET_MISSING when bucket is missing', async () => {
      mockDownloadError = makeSdkStorageError({
        message: 'Bucket not found',
        status: 400,
        statusCode: '404',
        code: 'NoSuchBucket'
      });
      const res = await fetch(`${baseUrl}/api/youtube/transcript/pcKY4hjDrxk`, {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` }
      });
      const body = await res.json();
      assert.strictEqual(res.status, 503);
      assert.strictEqual(body.success, false);
      assert.strictEqual(body.code, 'BUCKET_MISSING');
    });

    // 7. HTTP API: RLS/permission failure returns 401/403 ACCESS_DENIED (never disguised as 404)
    await test('7. GET /api/youtube/transcript/:videoId returns 401 and 403 on storage permission errors', async () => {
      mockDownloadError = makeSdkStorageError({
        message: 'row-level security policy violation',
        status: 403,
        statusCode: '403',
        code: 'AccessDenied'
      });
      const res403 = await fetch(`${baseUrl}/api/youtube/transcript/pcKY4hjDrxk`, {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` }
      });
      const body403 = await res403.json();
      assert.strictEqual(res403.status, 403);
      assert.strictEqual(body403.code, 'ACCESS_DENIED');

      mockDownloadError = makeSdkStorageError({
        message: 'Unauthorized token',
        status: 401,
        statusCode: '401',
        code: 'Unauthorized'
      });
      const res401 = await fetch(`${baseUrl}/api/youtube/transcript/pcKY4hjDrxk`, {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` }
      });
      const body401 = await res401.json();
      assert.strictEqual(res401.status, 401);
      assert.strictEqual(body401.code, 'ACCESS_DENIED');
    });

    // 8. HTTP API: Genuine storage failures remain 503 STORAGE_UNAVAILABLE
    await test('8. GET /api/youtube/transcript/:videoId returns 503 STORAGE_UNAVAILABLE on genuine storage failures', async () => {
      mockDownloadError = makeSdkStorageError({
        message: 'Storage service temporarily unreachable',
        status: 502,
        statusCode: '502',
        code: 'BadGateway'
      });
      const res = await fetch(`${baseUrl}/api/youtube/transcript/pcKY4hjDrxk`, {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` }
      });
      const body = await res.json();
      assert.strictEqual(res.status, 503);
      assert.strictEqual(body.success, false);
      assert.strictEqual(body.code, 'STORAGE_UNAVAILABLE');
    });

    // 9. Frontend strictness: only HTTP 404 is treated as an ordinary cache miss
    await test('9. Frontend getCachedTranscript only treats HTTP 404 as cache miss and throws on other errors', () => {
      const backendJsSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/services/backend.js'), 'utf8');
      assert.ok(backendJsSrc.includes('if (response.status === 404) {\n    return null\n  }') ||
        backendJsSrc.includes('if (response.status === 404) {\r\n    return null\r\n  }'));
      assert.ok(backendJsSrc.includes('if (!response.ok) {'));
    });

    // 10. Storage fails clearly with 503 STORAGE_MISCONFIGURED when Supabase env vars are missing
    await test('10. getStorageClientForToken fails with 503 STORAGE_MISCONFIGURED when Supabase env vars are unset', () => {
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
        supabaseStorage.resetStorageClientFactory();

        const cfg = supabaseStorage.getSupabaseConfig();
        assert.strictEqual(cfg.supabaseUrl, '');
        assert.strictEqual(cfg.supabaseKey, '');
        assert.throws(
          () => supabaseStorage.getStorageClientForToken(TEST_TOKEN),
          (err) => err.code === 'STORAGE_MISCONFIGURED' && err.status === 503
        );
      } finally {
        for (const [k, v] of Object.entries(origEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });
  } finally {
    auth.resetSupabaseClient();
    supabaseStorage.resetStorageClientFactory();
    process.env.NODE_ENV = origNodeEnv;
    if (origStorageProvider === undefined) {
      delete process.env.MEDIA_STORAGE_PROVIDER;
    } else {
      process.env.MEDIA_STORAGE_PROVIDER = origStorageProvider;
    }
    await new Promise((resolve) => server.close(resolve));
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
