const { createClient } = require('@supabase/supabase-js');

function sanitizeEnvString(val) {
  if (typeof val !== 'string') return '';
  return val.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
}

function sanitizeSupabaseUrl(rawUrl) {
  const cleaned = sanitizeEnvString(rawUrl);
  if (!cleaned) return '';
  return cleaned
    .replace(/\/rest\/v1(?:\/.*)?$/i, '')
    .replace(/\/auth\/v1(?:\/.*)?$/i, '')
    .replace(/\/+$/, '');
}

function sanitizeSupabaseKey(rawKey) {
  return sanitizeEnvString(rawKey);
}

function getAuthConfig() {
  const rawUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
  const supabaseUrl = sanitizeSupabaseUrl(rawUrl);

  const candidateKey =
    sanitizeSupabaseKey(process.env.SUPABASE_ANON_KEY) ||
    sanitizeSupabaseKey(process.env.SUPABASE_PUBLISHABLE_KEY) ||
    sanitizeSupabaseKey(process.env.VITE_SUPABASE_ANON_KEY) ||
    '';

  return { supabaseUrl, supabaseKey: candidateKey };
}

let customSupabaseClient = null;
let cachedDefaultClient = null;
let cachedConfigSignature = '';

function resolveSupabaseClient() {
  if (customSupabaseClient) {
    return customSupabaseClient;
  }

  const { supabaseUrl, supabaseKey } = getAuthConfig();
  if (!supabaseUrl || !supabaseKey) {
    const err = new Error('Supabase authentication is not configured. Set SUPABASE_URL and SUPABASE_ANON_KEY.');
    err.code = 'AUTH_MISCONFIGURED';
    err.status = 503;
    throw err;
  }

  const signature = `${supabaseUrl}|${supabaseKey}`;
  if (!cachedDefaultClient || cachedConfigSignature !== signature) {
    cachedDefaultClient = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
    cachedConfigSignature = signature;
  }

  return cachedDefaultClient;
}

function classifySupabaseAuthError(error, supabaseUrl) {
  const errName = String(error?.name || 'AuthError');
  const errStatus = Number(error?.status || error?.statusCode || 0);
  const errCode = String(error?.code || '');
  const errMessage = String(error?.message || 'Unknown authentication error');
  const lowerMsg = errMessage.toLowerCase();

  let supabaseHost = 'unknown';
  try {
    supabaseHost = new URL(supabaseUrl).host;
  } catch (_) {}

  console.warn('[Auth] Session validation rejected:', {
    supabaseHost,
    errorName: errName,
    status: errStatus || null,
    code: errCode || null,
    message: errMessage
  });

  if (
    errCode === 'AUTH_MISCONFIGURED' ||
    lowerMsg.includes('invalid api key') ||
    lowerMsg.includes('no api key') ||
    lowerMsg.includes('supabase authentication is not configured')
  ) {
    return {
      status: 503,
      body: {
        success: false,
        error: 'Service Unavailable',
        errorCode: 'AUTH_MISCONFIGURED',
        message: 'Authentication service configuration error on server. Please contact the administrator.'
      }
    };
  }

  if (
    errStatus >= 500 ||
    errName === 'AuthRetryableFetchError' ||
    lowerMsg.includes('fetch failed') ||
    lowerMsg.includes('enotfound') ||
    lowerMsg.includes('etimedout') ||
    lowerMsg.includes('econnrefused')
  ) {
    return {
      status: 503,
      body: {
        success: false,
        error: 'Service Unavailable',
        errorCode: 'AUTH_SERVICE_UNAVAILABLE',
        message: 'Authentication service is temporarily unavailable. Please try again shortly.'
      }
    };
  }

  return {
    status: 401,
    body: {
      success: false,
      error: 'Unauthorized',
      errorCode: 'INVALID_SESSION_TOKEN',
      message: 'Invalid, expired, or revoked Supabase session token.'
    }
  };
}

/**
 * Creates authentication middleware with optional custom/mock Supabase client.
 */
function createAuthMiddleware(getClient = () => resolveSupabaseClient()) {
  return async function requireAuth(req, res, next) {
    let token = null;

    // 1. Check Authorization header (Bearer <token>)
    // Query string tokens are explicitly rejected to prevent token leakage in URLs, browser history, and proxy logs
    const authHeader = req.headers.authorization || req.headers.Authorization;
    if (authHeader && typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    }

    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        errorCode: 'MISSING_BEARER_TOKEN',
        message: 'Authentication required. No Supabase bearer token provided.'
      });
    }

    try {
      const client = typeof getClient === 'function' ? getClient() : getClient;
      // Server-side token validation directly against Supabase Auth
      const { data: { user } = {}, error } = await client.auth.getUser(token);

      if (error || !user || !user.id) {
        const { supabaseUrl } = getAuthConfig();
        const classified = classifySupabaseAuthError(
          error || new Error('Authenticated user record missing.'),
          supabaseUrl
        );
        return res.status(classified.status).json(classified.body);
      }

      // Attach verified authenticated user object and bearer token to request
      req.user = user;
      req.accessToken = token;
      next();
    } catch (err) {
      const { supabaseUrl } = getAuthConfig();
      const classified = classifySupabaseAuthError(err, supabaseUrl);
      if (classified.status === 503) {
        return res.status(503).json(classified.body);
      }
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        errorCode: 'AUTH_VALIDATION_ERROR',
        message: 'Failed to authenticate token with Supabase: ' + err.message
      });
    }
  };
}

module.exports = {
  createAuthMiddleware,
  requireAuth: createAuthMiddleware(() => resolveSupabaseClient()),
  setSupabaseClient: (newClient) => {
    customSupabaseClient = newClient || null;
  },
  resetSupabaseClient: () => {
    customSupabaseClient = null;
  },
  getSupabaseClient: () => resolveSupabaseClient(),
  getAuthConfig,
  sanitizeSupabaseUrl,
  classifySupabaseAuthError
};
