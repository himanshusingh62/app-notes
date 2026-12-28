/**
 * Centralized API Base URL resolution, validation, and endpoint normalization.
 *
 * Ensures VITE_API_URL (and any fallback) always resolves to a clean origin/base
 * without trailing slashes, health-check endpoint suffixes (/api/health), or
 * duplicate /api prefixes.
 */

export const DEFAULT_LOCAL_API_URL = 'http://localhost:5000'

const HEALTH_PATH_REGEX = /(?:\/api)?\/health(?:\/.*)?$/i
const TRAILING_API_PATH_REGEX = /\/api$/i

function stripOuterQuotes(value) {
  return value.trim().replace(/^(['"])(.*)\1$/, '$2').trim()
}

function stripTrailingSlashes(value) {
  return String(value || '').replace(/\/+$/, '')
}

/**
 * Returns true if the provided URL or path points to a health-check endpoint
 * (e.g. "/api/health", "/health", "https://host.tld/api/health").
 */
export function isHealthEndpointPath(value) {
  if (typeof value !== 'string') return false
  const cleaned = stripOuterQuotes(value)
  if (!cleaned) return false

  try {
    if (/^https?:\/\//i.test(cleaned)) {
      const parsed = new URL(cleaned)
      const cleanPath = stripTrailingSlashes(parsed.pathname)
      return HEALTH_PATH_REGEX.test(cleanPath)
    }
  } catch (_) {
    return false
  }

  const withoutQuery = cleaned.split(/[?#]/)[0]
  return HEALTH_PATH_REGEX.test(stripTrailingSlashes(withoutQuery))
}

/**
 * Validates and normalizes a raw API base URL.
 * Returns diagnostic metadata alongside the safe normalized URL:
 * - isValid: false if rejected/sanitized due to health-check path, trailing /api, relative path, or invalid syntax
 * - normalizedUrl: safe base URL with no trailing slash, no /api/health, and no /api suffix
 * - issues: array of diagnostic issue codes
 */
export function validateApiBaseUrl(rawUrl, fallback = DEFAULT_LOCAL_API_URL) {
  const safeFallback = normalizeFallbackUrl(fallback)
  const issues = []

  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return {
      isValid: true,
      normalizedUrl: safeFallback,
      issues
    }
  }

  const cleaned = stripOuterQuotes(rawUrl)
  if (!cleaned) {
    return {
      isValid: true,
      normalizedUrl: safeFallback,
      issues
    }
  }

  if (!/^https?:\/\//i.test(cleaned)) {
    if (isHealthEndpointPath(cleaned)) {
      issues.push('HEALTH_ENDPOINT_REJECTED')
    }
    issues.push('RELATIVE_OR_PROTOCOL_MISSING_REJECTED')
    return {
      isValid: false,
      normalizedUrl: safeFallback,
      issues
    }
  }

  let parsed
  try {
    parsed = new URL(cleaned)
  } catch (_) {
    issues.push('INVALID_URL')
    return {
      isValid: false,
      normalizedUrl: safeFallback,
      issues
    }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    issues.push('UNSUPPORTED_PROTOCOL')
    return {
      isValid: false,
      normalizedUrl: safeFallback,
      issues
    }
  }

  let pathname = stripTrailingSlashes(parsed.pathname)

  if (HEALTH_PATH_REGEX.test(pathname)) {
    issues.push('HEALTH_ENDPOINT_REJECTED')
    pathname = stripTrailingSlashes(pathname.replace(HEALTH_PATH_REGEX, ''))
  }

  if (TRAILING_API_PATH_REGEX.test(pathname)) {
    issues.push('TRAILING_API_PATH_STRIPPED')
    pathname = stripTrailingSlashes(pathname.replace(TRAILING_API_PATH_REGEX, ''))
  }

  return {
    isValid: issues.length === 0,
    normalizedUrl: `${parsed.origin}${pathname}`,
    issues
  }
}

function normalizeFallbackUrl(fallback) {
  if (typeof fallback !== 'string' || !fallback.trim()) {
    return DEFAULT_LOCAL_API_URL
  }
  const cleaned = stripOuterQuotes(fallback)
  if (!/^https?:\/\//i.test(cleaned)) {
    return DEFAULT_LOCAL_API_URL
  }
  try {
    const parsed = new URL(cleaned)
    let pathname = stripTrailingSlashes(parsed.pathname)
    pathname = stripTrailingSlashes(pathname.replace(HEALTH_PATH_REGEX, ''))
    pathname = stripTrailingSlashes(pathname.replace(TRAILING_API_PATH_REGEX, ''))
    return `${parsed.origin}${pathname}`
  } catch (_) {
    return DEFAULT_LOCAL_API_URL
  }
}

/**
 * Normalizes a configured API base URL:
 * - Removes trailing slashes
 * - Rejects /api/health (or /health) paths as API base URLs (recovering origin if full URL, otherwise falling back)
 * - Strips accidental trailing /api prefix to prevent /api/api duplication
 */
export function normalizeApiBaseUrl(rawUrl, fallback = DEFAULT_LOCAL_API_URL) {
  const result = validateApiBaseUrl(rawUrl, fallback)

  if (!result.isValid) {
    if (result.issues.includes('HEALTH_ENDPOINT_REJECTED')) {
      console.warn(
        '[apiConfig] Rejected health-check endpoint path in VITE_API_URL; API base URL must point to the backend root origin (e.g. https://app-notes-62yz.onrender.com), not /api/health.'
      )
    } else if (result.issues.includes('TRAILING_API_PATH_STRIPPED')) {
      console.warn('[apiConfig] Stripped trailing /api segment from VITE_API_URL to prevent duplicate /api paths.')
    } else {
      console.warn('[apiConfig] Invalid VITE_API_URL configuration detected; using fallback base URL.')
    }
  }

  return result.normalizedUrl
}

/**
 * Normalizes an API endpoint path so leading slashes and /api prefixes are clean and single-occurring.
 */
export function normalizeApiEndpointPath(endpointPath) {
  if (typeof endpointPath !== 'string' || !endpointPath.trim()) {
    return ''
  }

  let cleanPath = endpointPath.trim()
  if (!cleanPath.startsWith('/')) {
    cleanPath = `/${cleanPath}`
  }

  cleanPath = cleanPath.replace(/\/{2,}/g, '/')
  cleanPath = cleanPath.replace(/^\/api\/health(\/api(?:\/.*)?)$/i, '$1')
  cleanPath = cleanPath.replace(/^\/api(?:\/api)+(\/.*|$)/i, '/api$1')

  return cleanPath
}

/**
 * Resolves the active API base URL from Vite environment variables or defaults.
 */
export function getApiBaseUrl(rawOverride) {
  const envUrl =
    rawOverride !== undefined
      ? rawOverride
      : (typeof import.meta !== 'undefined' && import.meta?.env?.VITE_API_URL) || ''

  return normalizeApiBaseUrl(envUrl, DEFAULT_LOCAL_API_URL)
}

export const API_URL = getApiBaseUrl()

/**
 * Builds a complete, normalized API endpoint URL exactly once without duplicate /api or /api/health paths.
 */
export function buildApiUrl(endpointPath, rawBaseUrl) {
  const base = rawBaseUrl !== undefined ? normalizeApiBaseUrl(rawBaseUrl, DEFAULT_LOCAL_API_URL) : API_URL
  const cleanPath = normalizeApiEndpointPath(endpointPath)
  if (!cleanPath) return base
  return `${base}${cleanPath}`
}

/**
 * Normalizes a full request URL string (second-layer safeguard in fetch helpers).
 */
export function sanitizeApiRequestUrl(fullUrl) {
  if (typeof fullUrl !== 'string' || !fullUrl.trim()) return fullUrl
  const trimmed = fullUrl.trim()

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      parsed.pathname = normalizeApiEndpointPath(parsed.pathname)
      return parsed.toString()
    } catch (_) {
      return trimmed
    }
  }

  return normalizeApiEndpointPath(trimmed)
}
