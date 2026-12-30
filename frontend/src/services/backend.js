import { supabase } from './supabase.js'
import {
  API_URL,
  buildApiUrl,
  getApiBaseUrl,
  isHealthEndpointPath,
  normalizeApiBaseUrl,
  normalizeApiEndpointPath,
  sanitizeApiRequestUrl,
  validateApiBaseUrl
} from './apiConfig.js'

export {
  API_URL,
  buildApiUrl,
  getApiBaseUrl,
  isHealthEndpointPath,
  normalizeApiBaseUrl,
  normalizeApiEndpointPath,
  sanitizeApiRequestUrl,
  validateApiBaseUrl
}

let activeSupabaseClient = supabase
let inFlightSessionRefresh = null

export const setAuthClient = (client) => {
  activeSupabaseClient = client || supabase
  inFlightSessionRefresh = null
}

export const resetAuthClient = () => {
  activeSupabaseClient = supabase
  inFlightSessionRefresh = null
}

export const isSessionExpiringOrExpired = (session, bufferSeconds = 30) => {
  if (!session || typeof session.expires_at !== 'number') return false
  return session.expires_at * 1000 <= Date.now() + bufferSeconds * 1000
}

const refreshActiveSession = async () => {
  if (inFlightSessionRefresh) {
    return await inFlightSessionRefresh
  }

  inFlightSessionRefresh = (async () => {
    try {
      const { data: refreshData, error: refreshErr } =
        activeSupabaseClient === supabase
          ? await supabase.auth.refreshSession()
          : await activeSupabaseClient.auth.refreshSession()
      if (refreshErr || !refreshData?.session?.access_token) {
        return {
          accessToken: null,
          error: refreshErr || new Error('Session refresh returned no active session.')
        }
      }
      return {
        accessToken: refreshData.session.access_token,
        error: null
      }
    } catch (err) {
      return {
        accessToken: null,
        error: err
      }
    } finally {
      inFlightSessionRefresh = null
    }
  })()

  return await inFlightSessionRefresh
}

const normalizeAuthHeaders = (headersInput, token) => {
  const normalized = {}

  if (headersInput && typeof Headers !== 'undefined' && headersInput instanceof Headers) {
    headersInput.forEach((value, key) => {
      if (key.toLowerCase() !== 'authorization') {
        normalized[key] = value
      }
    })
  } else if (headersInput && typeof headersInput === 'object') {
    for (const [key, value] of Object.entries(headersInput)) {
      if (key.toLowerCase() !== 'authorization') {
        normalized[key] = value
      }
    }
  }

  if (token) {
    normalized.Authorization = `Bearer ${token}`
  }

  return normalized
}

// Helper to retrieve the active Supabase Bearer access token (proactively refreshing if expiring/expired)
const getAuthToken = async () => {
  try {
    const { data, error } = await activeSupabaseClient.auth.getSession()
    const session = data?.session

    if (!error && session?.access_token && !isSessionExpiringOrExpired(session)) {
      return session.access_token
    }

    const refreshed = await refreshActiveSession()
    return refreshed.accessToken || null
  } catch (_) {
    return null
  }
}

// Helper to execute an authenticated fetch with automatic 401 session refresh retry
const fetchWithAuth = async (url, options = {}) => {
  const requestUrl = sanitizeApiRequestUrl(url)
  const buildFetchOpts = (token) => ({
    ...options,
    headers: normalizeAuthHeaders(options.headers, token)
  })

  const token = await getAuthToken()
  let response = await fetch(requestUrl, buildFetchOpts(token))

  if (response.status === 401) {
    const { accessToken: refreshedToken, error: refreshErr } = await refreshActiveSession()

    if (!refreshErr && refreshedToken && refreshedToken !== token) {
      response = await fetch(requestUrl, buildFetchOpts(refreshedToken))
    }
  }

  return response
}

export { getAuthToken, fetchWithAuth }

// Helper to safely parse API responses and avoid "Unexpected token '<', '<!DOCTYPE '... is not valid JSON" errors
const safeFetchJson = async (url, options = {}) => {
  const requestUrl = sanitizeApiRequestUrl(url)
  const { auth = false, ...fetchOptions } = options
  const response = auth
    ? await fetchWithAuth(requestUrl, fetchOptions)
    : await fetch(requestUrl, fetchOptions)
  const contentType = response.headers.get('content-type') || ''

  let data
  if (contentType.includes('application/json')) {
    data = await response.json()
  } else {
    const rawText = await response.text()
    if (!response.ok) {
      const err = new Error(`Server returned error (${response.status}): ${rawText.slice(0, 150)}`)
      err.status = response.status
      throw err
    }
    return { success: true, message: rawText }
  }

  if (!response.ok) {
    const err = new Error(data?.message || `Request failed with status ${response.status}`)
    err.status = response.status
    err.errorCode = data?.errorCode || null
    err.manualPasteRecommended = data?.manualPasteRecommended
    err.persisted = data?.persisted === true
    throw err
  }

  return data
}

export const checkBackend = async () => {
  try {
    return await safeFetchJson(buildApiUrl('/api/health'))
  } catch (error) {
    console.error('Backend Error:', error)
    throw error
  }
}

export const validateYoutubeLink = async (url) => {
  try {
    return await safeFetchJson(buildApiUrl('/api/youtube/validate'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ url })
    })
  } catch (error) {
    console.error('YouTube Validation Error:', error)
    throw error
  }
}

export const getYoutubeVideoInfo = async (videoId) => {
  try {
    return await safeFetchJson(buildApiUrl('/api/youtube/info'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ videoId })
    })
  } catch (error) {
    console.error('YouTube Info Error:', error)
    throw error
  }
}

export const sendYoutubeTranscript = async (transcript, options = {}) => {
  try {
    const { videoId = null, segments = null, language = 'english' } = options || {}
    return await safeFetchJson(buildApiUrl('/api/youtube/transcript'), {
      method: 'POST',
      auth: true,
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ transcript, videoId, segments, language })
    })
  } catch (error) {
    console.error('Send Transcript Error:', error)
    throw error
  }
}

export const getYoutubeTranscript = async (videoId, options = {}) => {
  try {
    const { language = 'english', forceRefresh = false } = options || {}
    return await safeFetchJson(buildApiUrl('/api/youtube/auto-transcript'), {
      method: 'POST',
      auth: true,
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ videoId, language, forceRefresh })
    })
  } catch (error) {
    console.error('Automatic Transcript Error:', error)
    throw error
  }
}

export const getCachedTranscript = async (videoId) => {
  if (!videoId) return null
  const url = buildApiUrl(`/api/youtube/transcript/${encodeURIComponent(videoId)}`)
  const response = await fetchWithAuth(url, { method: 'GET' })
  if (response.status === 404) {
    return null
  }
  const contentType = response.headers.get('content-type') || ''
  const data = contentType.includes('application/json') ? await response.json() : null
  if (!response.ok) {
    const err = new Error(data?.message || `Failed to load cached transcript (${response.status})`)
    err.status = response.status
    err.errorCode = data?.errorCode || null
    throw err
  }
  return data
}

export const savePersistentTranscript = async ({ videoId, transcript, segments = null, language = 'english', source = 'manual_paste' }) => {
  return await safeFetchJson(buildApiUrl('/api/youtube/transcript/save'), {
    method: 'POST',
    auth: true,
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ videoId, transcript, segments, language, source })
  })
}

export const uploadSubtitleTranscript = async (videoId, file, language = 'english') => {
  const formData = new FormData()
  formData.append('videoId', videoId)
  formData.append('language', language)
  formData.append('subtitleFile', file)

  const response = await fetchWithAuth(buildApiUrl('/api/youtube/transcript/upload'), {
    method: 'POST',
    body: formData
  })
  const contentType = response.headers.get('content-type') || ''
  const data = contentType.includes('application/json')
    ? await response.json()
    : { message: await response.text() }

  if (!response.ok) {
    const err = new Error(data?.message || `Subtitle upload failed with status ${response.status}`)
    err.status = response.status
    err.errorCode = data?.errorCode || null
    err.persisted = false
    throw err
  }

  return data
}

export const extractNotesMarkdown = (payload) => {
  if (!payload) return ''
  if (typeof payload === 'string') return payload.trim()
  const candidates = [
    payload.notes,
    payload.content,
    payload.markdown,
    payload.text,
    payload.data?.notes,
    payload.data?.content
  ]
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim().length > 0) {
      return cand.trim()
    }
  }
  return ''
}

export const generateYoutubeNotes = async (transcript, videoId = null, videoTitle = null, segments = null, language = 'english') => {
  try {
    const data = await safeFetchJson(`${API_URL}/api/youtube/generate-notes`, {
      method: 'POST',
      auth: true,
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ transcript, videoId, videoTitle, segments, language })
    })
    const normalizedNotes = extractNotesMarkdown(data)
    if (!normalizedNotes) {
      throw new Error('AI generation returned empty study notes. Please try regenerating.')
    }
    return {
      ...data,
      notes: normalizedNotes
    }
  } catch (error) {
    console.error('AI Notes Generation Error:', error)
    throw error
  }
}

export const getJobStatus = async (videoId) => {
  try {
    return await safeFetchJson(buildApiUrl(`/api/youtube/job-status/${encodeURIComponent(videoId)}`))
  } catch (error) {
    console.error('Job Status Error:', error)
    throw error
  }
}

/**
 * Server-Sent Events (SSE) Streaming Notes Generation via POST
 * Supports:
 * - ReadableStream chunk parsing with buffer for split frames
 * - Multiple events per network chunk
 * - Multiline data lines
 * - Heartbeat keep-alive ignoring / processing
 * - AbortController cancellation
 * - Structured event routing: connected, chunking_started, chunk_started, chunk_completed,
 *   model_selected, model_fallback, retry_started, synthesis_started, synthesis_completed,
 *   coverage_audit_started, coverage_audit_completed, recovery_started, completed, error
 * - HTTP 409 Conflict handling for duplicate jobs
 */
/**
 * Shared Server-Sent Events (SSE) stream reader for POST streaming endpoints.
 */
export const parseSseStream = async (response, { onEvent, signal, defaultVideoId = null } = {}) => {
  // Handle 409 Conflict (Duplicate in-flight job)
  if (response.status === 409) {
    const errorData = await response.json().catch(() => ({}))
    const err = new Error(errorData.message || 'A notes generation job for this video is already currently running.')
    err.status = 409
    err.code = errorData.code || 'JOB_ALREADY_RUNNING'
    err.videoId = errorData.videoId || defaultVideoId
    throw err
  }

  // Handle other non-200 responses
  if (!response.ok) {
    let errMsg = `Request failed with status ${response.status}`
    let errCode = null
    let errDetails = null
    try {
      const errJson = await response.json()
      errMsg = errJson.message || errMsg
      errCode = errJson.code || errJson.errorCode || null
      errDetails = errJson.details || null
    } catch (_) {
      const text = await response.text().catch(() => '')
      if (text) errMsg = text.slice(0, 150)
    }
    const err = new Error(errMsg)
    err.status = response.status
    err.code = errCode
    err.details = errDetails
    throw err
  }

  if (!response.body) {
    throw new Error('ReadableStream is not supported by your browser environment.')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let finalResult = null

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      // Normalize CRLF -> LF so reverse-proxy SSE line endings parse reliably
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n')

      let boundaryIndex
      while ((boundaryIndex = buffer.indexOf('\n\n')) !== -1) {
        const rawMessage = buffer.slice(0, boundaryIndex)
        buffer = buffer.slice(boundaryIndex + 2)

        if (!rawMessage.trim()) continue

        const lines = rawMessage.split('\n')
        let eventType = 'message'
        const dataLines = []

        for (const line of lines) {
          if (line.startsWith('event:')) {
            eventType = line.slice(6).trim()
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim())
          }
        }

        if (eventType === 'heartbeat') {
          if (typeof onEvent === 'function') {
            onEvent('heartbeat', { type: 'heartbeat', timestamp: new Date().toISOString() })
          }
          continue
        }

        const dataStr = dataLines.join('\n')
        if (!dataStr) continue

        let parsedData = null
        try {
          parsedData = JSON.parse(dataStr)
        } catch (e) {
          parsedData = { message: dataStr, raw: dataStr }
        }

        if (eventType === 'completed') {
          const validNotes = extractNotesMarkdown(parsedData)
          if (!validNotes) {
            const errMsg = 'AI generation finished without returning study notes content. Please retry.'
            if (typeof onEvent === 'function') {
              onEvent('error', { message: errMsg, stage: 'error' })
            }
            throw new Error(errMsg)
          }
          parsedData = { ...parsedData, notes: validNotes }
          finalResult = parsedData
          if (typeof onEvent === 'function') {
            onEvent('completed', parsedData)
          }
        } else if (eventType === 'error') {
          if (typeof onEvent === 'function') {
            onEvent('error', parsedData)
          }
          const err = new Error(parsedData.message || 'Stream processing failed.')
          err.stage = parsedData.stage
          err.code = parsedData.code || null
          err.progressPercentage = parsedData.progressPercentage
          throw err
        } else {
          if (typeof onEvent === 'function') {
            onEvent(eventType, parsedData)
          }
        }
      }
    }

    if (buffer.trim()) {
      const normalizedTrailing = buffer.replace(/\r\n?/g, '\n')
      const lines = normalizedTrailing.split('\n')
      let eventType = 'message'
      const dataLines = []
      for (const line of lines) {
        if (line.startsWith('event:')) eventType = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
      }
      const dataStr = dataLines.join('\n')
      if (dataStr) {
        let parsed = null
        let isJson = true
        try {
          parsed = JSON.parse(dataStr)
        } catch (_) {
          isJson = false
        }
        if (isJson && parsed) {
          if (eventType === 'completed') {
            const validNotes = extractNotesMarkdown(parsed)
            if (!validNotes) {
              const errMsg = 'AI generation finished without returning study notes content. Please retry.'
              if (typeof onEvent === 'function') {
                onEvent('error', { message: errMsg, stage: 'error' })
              }
              throw new Error(errMsg)
            }
            parsed = { ...parsed, notes: validNotes }
            finalResult = parsed
            if (typeof onEvent === 'function') onEvent('completed', parsed)
          } else if (eventType === 'error') {
            if (typeof onEvent === 'function') onEvent('error', parsed)
            const err = new Error(parsed.message || 'Stream processing failed.')
            err.code = parsed.code || null
            throw err
          } else if (typeof onEvent === 'function') {
            onEvent(eventType, parsed)
          }
        }
      }
    }

    if ((!finalResult || !extractNotesMarkdown(finalResult)) && !signal?.aborted) {
      throw new Error('SSE stream disconnected unexpectedly before valid study notes were received from the server.')
    }

    return finalResult
  } finally {
    reader.releaseLock()
  }
}

export const generateYoutubeNotesStream = async (
  { transcript, segments, videoId, videoTitle, language = 'english' },
  { onEvent, signal } = {}
) => {
  const response = await fetchWithAuth(`${API_URL}/api/youtube/generate-notes-stream`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ transcript, segments, videoId, videoTitle, language }),
    signal
  })

  return await parseSseStream(response, { onEvent, signal, defaultVideoId: videoId })
}

const createDirectVideoDisabledError = () => {
  const err = new Error('Gemini Direct Video generation is temporarily disabled. Please use Transcript-Based Generation.')
  err.status = 503
  err.code = 'DIRECT_VIDEO_DISABLED'
  err.errorCode = 'DIRECT_VIDEO_DISABLED'
  return err
}

export const estimateDirectVideoTokens = async () => {
  throw createDirectVideoDisabledError()
}

export const generateDirectVideoNotes = async () => {
  throw createDirectVideoDisabledError()
}

export const generateDirectVideoNotesStream = async () => {
  throw createDirectVideoDisabledError()
}

/**
 * Extracts YouTube video ID from various YouTube URL formats or raw ID string.
 */
export const extractYoutubeVideoId = (url) => {
  if (!url || typeof url !== 'string') return null
  const trimmed = url.trim()
  try {
    const videoUrl = new URL(trimmed)
    if (videoUrl.hostname === 'youtu.be') {
      return videoUrl.pathname.slice(1).split('/')[0] || null
    }
    if (videoUrl.pathname.startsWith('/shorts/') || videoUrl.pathname.startsWith('/live/') || videoUrl.pathname.startsWith('/embed/')) {
      return videoUrl.pathname.split('/')[2] || null
    }
    return videoUrl.searchParams.get('v') || null
  } catch (_) {
    // If input is already an alphanumeric 11-char video ID
    if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
      return trimmed
    }
    return null
  }
}

/**
 * Phase 9E: Generates safe relative URL for an extracted video frame image.
 * Validates video ID and frame filename pattern separately.
 * Defends against path traversal and arbitrary file access.
 */
export const getFrameImageUrl = (videoId, filename) => {
  if (!videoId || !filename || typeof videoId !== 'string' || typeof filename !== 'string') return ''
  const trimmedVid = videoId.trim()
  const trimmedFile = filename.trim()

  // 1. Separate Video ID validation: alphanumeric, underscore, hyphen (1 to 128 chars)
  // Rejects path traversal (..), directory slashes, null bytes, and non-whitelisted characters
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(trimmedVid)) {
    return ''
  }

  // 2. Legitimate Frame Filename validation: strictly expected frame filename pattern
  // Expected pattern: frame_<numbers or letters/underscores>.<jpg|jpeg>
  // Rejects path traversal (..), arbitrary filenames, and non-JPEG extensions
  if (!/^frame_[a-zA-Z0-9_-]+\.(?:jpg|jpeg)$/i.test(trimmedFile)) {
    return ''
  }

  return buildApiUrl(`/api/frames/${encodeURIComponent(trimmedVid)}/${encodeURIComponent(trimmedFile)}`)
}

/**
 * Phase 9E: Retrieves the frame extraction manifest for a video
 */
export const getVideoFrameManifest = async (videoId) => {
  if (!videoId || typeof videoId !== 'string') return null
  const cleanVid = videoId.trim()
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(cleanVid)) return null

  try {
    return await safeFetchJson(buildApiUrl(`/api/frames/${encodeURIComponent(cleanVid)}/manifest`), { auth: true })
  } catch (err) {
    console.warn(`[VisualNotes] Failed to fetch frame manifest for ${videoId}:`, err.message)
    return null
  }
}

/**
 * Phase 9C/9D: Uploads an authorized local lecture video file for FFmpeg keyframe extraction
 */
export const extractFramesFromVideo = async (formData) => {
  if (!(formData instanceof FormData)) {
    throw new Error('Valid FormData with videoFile is required.')
  }

  const res = await fetchWithAuth(buildApiUrl('/api/frames/extract'), {
    method: 'POST',
    body: formData
  })

  const data = await res.json()
  if (!res.ok || !data.success) {
    throw new Error(data.message || `Frame extraction failed (${res.status})`)
  }
  return data.manifest
}

/**
 * Phase 9D: Runs multimodal Vision OCR/formula/diagram analysis across extracted lecture frames
 */
export const analyzeVisualFrames = async (videoId, options = {}) => {
  if (!videoId || typeof videoId !== 'string') {
    throw new Error('Valid videoId is required for visual analysis.')
  }

  const res = await fetchWithAuth(buildApiUrl('/api/visual/analyze'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoId: videoId.trim(), options })
  })

  const data = await res.json()
  if (!res.ok || !data.success) {
    throw new Error(data.message || `Visual frame analysis failed (${res.status})`)
  }
  return data.manifest
}

/**
 * Phase 9E: Retrieves the visual analysis manifest for a video
 */
export const getVideoVisualManifest = async (videoId) => {
  if (!videoId || typeof videoId !== 'string') return null
  const cleanVid = videoId.trim()
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(cleanVid)) return null

  try {
    return await safeFetchJson(buildApiUrl(`/api/visual/${encodeURIComponent(cleanVid)}/manifest`), { auth: true })
  } catch (err) {
    console.warn(`[VisualNotes] Failed to fetch visual manifest for ${videoId}:`, err.message)
    return null
  }
}
/**
 * Phase 10B: Retrieves the companion slide manifest for a video
 */
export const getSlideManifest = async (videoId) => {
  if (!videoId || typeof videoId !== 'string') return null
  const cleanVid = videoId.trim()
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(cleanVid)) return null

  try {
    const res = await safeFetchJson(buildApiUrl(`/api/slides/${encodeURIComponent(cleanVid)}/manifest`), { auth: true })
    return res?.manifest || null
  } catch (err) {
    if (err.message && err.message.includes('404')) {
      return null
    }
    console.warn(`[CompanionSlides] Failed to fetch slide manifest for ${videoId}:`, err.message)
    return null
  }
}

/**
 * Phase 10B Step 2: Uploads a batch of rendered slide images to the authenticated backend.
 */
export const uploadSlideBatch = async (formData) => {
  if (!(formData instanceof FormData)) {
    throw new Error('Valid FormData is required for slide batch upload.')
  }

  const res = await fetchWithAuth(buildApiUrl('/api/slides/upload'), {
    method: 'POST',
    body: formData
  })

  const data = await res.json()
  if (!res.ok || !data.success) {
    throw new Error(data.message || `Failed to upload companion slides batch (${res.status})`)
  }

  return data
}

/**
 * Phase 10B: Clears the companion slide cache for a video
 */
export const clearSlideCache = async (videoId) => {
  if (!videoId || typeof videoId !== 'string') return { success: false }
  const cleanVid = videoId.trim()
  try {
    const res = await fetchWithAuth(buildApiUrl(`/api/slides/${encodeURIComponent(cleanVid)}/clear`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    })
    return await res.json()
  } catch (err) {
    console.warn(`[CompanionSlides] Failed to clear slide cache for ${videoId}:`, err.message)
    return { success: false, message: err.message }
  }
}

/**
 * Phase 10B: Validates and formats the secure relative API URL for a slide image.
 * Tokens are strictly passed in Bearer Authorization header, never query strings.
 */
export const getSlideImageUrl = (videoId, filename) => {
  if (!videoId || !filename || typeof videoId !== 'string' || typeof filename !== 'string') return ''
  const trimmedVid = videoId.trim()
  const trimmedFile = filename.trim()

  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(trimmedVid)) return ''
  if (!/^slide_[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i.test(trimmedFile)) return ''

  return buildApiUrl(`/api/slides/${encodeURIComponent(trimmedVid)}/${encodeURIComponent(trimmedFile)}`)
}

/**
 * Phase 10B: Fetches private slide image using Supabase Bearer token and returns an Object URL.
 * Automatically attempts to refresh session if expired (401).
 */
export const fetchAuthenticatedSlideBlob = async (imageUrl) => {
  if (!imageUrl || typeof imageUrl !== 'string') return null

  const doFetch = async () => {
    let headers = {}
    try {
      const { data } = await supabase.auth.getSession()
      if (data?.session?.access_token) {
        headers['Authorization'] = `Bearer ${data.session.access_token}`
      }
    } catch (_) {}

    return await fetch(imageUrl, { headers })
  }

  let res = await doFetch()

  if (res.status === 401) {
    try {
      const { data: refreshData, error: refreshErr } = await supabase.auth.refreshSession()
      if (!refreshErr && refreshData?.session?.access_token) {
        res = await doFetch()
      }
    } catch (_) {}
  }

  if (!res.ok) {
    throw new Error(`Failed to load slide image (${res.status})`)
  }

  const blob = await res.blob()
  const createUrl = (typeof URL !== 'undefined' && URL.createObjectURL) ? URL.createObjectURL.bind(URL) : () => 'blob:mock-url'
  return createUrl(blob)
}

/**
 * Phase 10B Step 3: Synchronizes companion lecture slides with timestamped transcript segments
 */
export const syncSlidesWithTranscript = async (videoId, transcriptData) => {
  if (!videoId || typeof videoId !== 'string') {
    throw new Error('Valid videoId is required for slide synchronization.')
  }

  const cleanVid = videoId.trim()
  const payload = Array.isArray(transcriptData)
    ? { transcriptSegments: transcriptData }
    : typeof transcriptData === 'string'
      ? { transcript: transcriptData }
      : {
          transcriptSegments: transcriptData?.transcriptSegments || transcriptData?.segments || [],
          transcript: transcriptData?.transcript || transcriptData?.text || ''
        }

  const res = await fetchWithAuth(buildApiUrl(`/api/slides/${encodeURIComponent(cleanVid)}/sync`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  })

  const data = await res.json()
  if (!res.ok || !data.success) {
    throw new Error(data.message || `Failed to synchronize slides with transcript (${res.status})`)
  }

  return data
}

/**
 * Phase 10B Step 3: Retrieves the saved slide synchronization manifest
 */
export const getSlideSyncManifest = async (videoId) => {
  if (!videoId || typeof videoId !== 'string') return null
  const cleanVid = videoId.trim()
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(cleanVid)) return null

  try {
    const res = await safeFetchJson(buildApiUrl(`/api/slides/${encodeURIComponent(cleanVid)}/sync`), { auth: true })
    return res?.manifest || null
  } catch (err) {
    if (err.message && err.message.includes('404')) {
      return null
    }
    console.warn(`[SlideSync] Failed to fetch sync manifest for ${videoId}:`, err.message)
    return null
  }
}
// ============================================================================
// PHASE 10D-3: LECTURE VISUAL SNIP & BOOKMARK SERVICES
// ============================================================================

/**
 * Validates and formats the secure relative API URL for a lecture snip image.
 * Tokens are strictly passed in Bearer Authorization header, never query strings.
 */
export const getSnipImageUrl = (videoId, filename) => {
  if (!videoId || !filename || typeof videoId !== 'string' || typeof filename !== 'string') return ''
  const trimmedVid = videoId.trim()
  const trimmedFile = filename.trim()

  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(trimmedVid)) return ''
  if (!/^snip_[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i.test(trimmedFile)) return ''

  return buildApiUrl(`/api/snips/${encodeURIComponent(trimmedVid)}/${encodeURIComponent(trimmedFile)}`)
}

/**
 * Fetches private snip image using Supabase Bearer token and returns an Object URL.
 * Automatically attempts to refresh session if expired (401).
 */
export const fetchAuthenticatedSnipBlob = async (imageUrl) => {
  if (!imageUrl || typeof imageUrl !== 'string') return null

  const doFetch = async () => {
    let headers = {}
    try {
      const { data } = await supabase.auth.getSession()
      if (data?.session?.access_token) {
        headers['Authorization'] = `Bearer ${data.session.access_token}`
      }
    } catch (_) {}

    return await fetch(imageUrl, { headers })
  }

  let res = await doFetch()

  if (res.status === 401) {
    try {
      const { data: refreshData, error: refreshErr } = await supabase.auth.refreshSession()
      if (!refreshErr && refreshData?.session?.access_token) {
        res = await doFetch()
      }
    } catch (_) {}
  }

  if (!res.ok) {
    throw new Error(`Failed to load snip image (${res.status})`)
  }

  const blob = await res.blob()
  return URL.createObjectURL(blob)
}

/**
 * Uploads a user lecture visual snip (supports file upload or base64 clipboard paste).
 */
export const uploadLectureSnip = async (videoId, snipData) => {
  if (!videoId || typeof videoId !== 'string') {
    throw new Error('Valid videoId is required to upload lecture snip.')
  }

  const cleanVid = videoId.trim()
  const headers = {}

  let body
  if (snipData.imageFile instanceof File || snipData.imageFile instanceof Blob) {
    const formData = new FormData()
    formData.append('snipImage', snipData.imageFile)
    if (snipData.title) formData.append('title', snipData.title)
    if (snipData.description) formData.append('description', snipData.description)
    if (snipData.timestampSeconds !== undefined && snipData.timestampSeconds !== null) {
      formData.append('timestampSeconds', String(snipData.timestampSeconds))
    }
    if (snipData.formattedTimestamp) {
      formData.append('formattedTimestamp', snipData.formattedTimestamp)
    }
    body = formData
  } else if (snipData.imageBase64) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify({
      imageBase64: snipData.imageBase64,
      title: snipData.title,
      description: snipData.description,
      timestampSeconds: snipData.timestampSeconds,
      formattedTimestamp: snipData.formattedTimestamp
    })
  } else {
    throw new Error('No image file or base64 image payload provided.')
  }

  const res = await fetchWithAuth(buildApiUrl(`/api/snips/${encodeURIComponent(cleanVid)}`), {
    method: 'POST',
    headers,
    body
  })

  const data = await res.json()
  if (!res.ok || !data.success) {
    throw new Error(data.message || `Failed to save lecture snip (${res.status})`)
  }

  return data
}

/**
 * Retrieves the list of saved snips for a lecture.
 */
export const getLectureSnips = async (videoId) => {
  if (!videoId || typeof videoId !== 'string') return []
  const cleanVid = videoId.trim()
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(cleanVid)) return []

  try {
    const res = await safeFetchJson(buildApiUrl(`/api/snips/${encodeURIComponent(cleanVid)}`), { auth: true })
    return res?.snips || []
  } catch (err) {
    console.warn(`[SnipStorage] Failed to fetch snips for ${videoId}:`, err.message)
    return []
  }
}

/**
 * Deletes a lecture snip by snipId.
 */
export const deleteLectureSnip = async (videoId, snipId) => {
  if (!videoId || !snipId) {
    throw new Error('videoId and snipId are required to delete a snip.')
  }

  const cleanVid = videoId.trim()
  const cleanSnipId = snipId.trim()

  const res = await fetchWithAuth(buildApiUrl(`/api/snips/${encodeURIComponent(cleanVid)}/${encodeURIComponent(cleanSnipId)}`), {
    method: 'DELETE'
  })

  const data = await res.json()
  if (!res.ok || !data.success) {
    throw new Error(data.message || `Failed to delete lecture snip (${res.status})`)
  }

  return data
}

// ============================================================================
// PHASE 10D-4: VISUAL DIAGRAM & FORMULA RECOGNITION SERVICES
// ============================================================================

/**
 * Triggers on-demand Vision AI analysis for a saved lecture snip.
 */
export const analyzeLectureSnip = async (videoId, snipId, options = {}) => {
  if (!videoId || !snipId) {
    throw new Error('videoId and snipId are required for visual analysis.')
  }

  const cleanVid = videoId.trim()
  const cleanSnipId = snipId.trim()

  const res = await fetchWithAuth(buildApiUrl(`/api/snips/${encodeURIComponent(cleanVid)}/${encodeURIComponent(cleanSnipId)}/analyze`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      modelId: options.modelId,
      forceRefresh: Boolean(options.forceRefresh)
    })
  })

  const data = await res.json()
  if (!res.ok || !data.success) {
    const error = new Error(data.message || `Visual analysis failed (${res.status})`)
    error.status = res.status
    error.quotaExhausted = Boolean(data.quotaExhausted)
    throw error
  }

  return data
}

/**
 * Retrieves existing visual analysis for a snip.
 */
export const getLectureSnipAnalysis = async (videoId, snipId) => {
  if (!videoId || !snipId) return null
  const cleanVid = videoId.trim()
  const cleanSnipId = snipId.trim()

  try {
    const res = await safeFetchJson(buildApiUrl(`/api/snips/${encodeURIComponent(cleanVid)}/${encodeURIComponent(cleanSnipId)}/analysis`), { auth: true })
    return res?.analysis || null
  } catch (err) {
    console.warn(`[VisualEngine] Failed to load analysis for snip ${snipId}:`, err.message)
    return null
  }
}

/**
 * Analyzes any standalone educational visual image (file or base64) with Vision AI.
 */
export const analyzeVisualImage = async (imageInput, options = {}) => {
  const headers = {}

  let body
  if (imageInput instanceof File || imageInput instanceof Blob) {
    const formData = new FormData()
    formData.append('image', imageInput)
    if (options.title) formData.append('title', options.title)
    if (options.description) formData.append('description', options.description)
    if (options.modelId) formData.append('modelId', options.modelId)
    body = formData
  } else if (typeof imageInput === 'string') {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify({
      imageBase64: imageInput,
      title: options.title,
      description: options.description,
      modelId: options.modelId
    })
  } else {
    throw new Error('Valid image file or base64 string is required.')
  }

  const res = await fetchWithAuth(buildApiUrl('/api/visual/analyze-image'), {
    method: 'POST',
    headers,
    body
  })

  const data = await res.json()
  if (!res.ok || !data.success) {
    const error = new Error(data.message || `Visual analysis failed (${res.status})`)
    error.status = res.status
    error.quotaExhausted = Boolean(data.quotaExhausted)
    throw error
  }

  return data
}

// ============================================================================
// PHASE 10D-5: UNIFIED VISUAL KNOWLEDGE SERVICES
// ============================================================================

/**
 * Synchronizes all educational visuals (Snips, Slides, Video Frames) across study note sections.
 */
export const syncVisualKnowledge = async (videoId, { notesText, transcriptSegments = [], options = {} }) => {
  if (!videoId || typeof videoId !== 'string') {
    throw new Error('Valid videoId is required for visual knowledge sync.')
  }
  if (!notesText || typeof notesText !== 'string') {
    throw new Error('notesText is required for visual knowledge sync.')
  }

  const cleanVid = videoId.trim()

  const res = await fetchWithAuth(buildApiUrl(`/api/visual-knowledge/${encodeURIComponent(cleanVid)}/sync`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      notesText,
      transcriptSegments,
      options
    })
  })

  const data = await res.json()
  if (!res.ok || !data.success) {
    throw new Error(data.message || `Visual knowledge synchronization failed (${res.status})`)
  }

  return data
}

/**
 * Retrieves the existing visual knowledge manifest for a video.
 */
export const getVisualKnowledgeManifest = async (videoId) => {
  if (!videoId || typeof videoId !== 'string') return null
  const cleanVid = videoId.trim()

  try {
    const res = await safeFetchJson(buildApiUrl(`/api/visual-knowledge/${encodeURIComponent(cleanVid)}/manifest`), { auth: true })
    return res?.manifest || null
  } catch (err) {
    console.warn(`[VisualKnowledge] Failed to load manifest for ${videoId}:`, err.message)
    return null
  }
}

/**
 * Re-enriches notes with the latest visual knowledge manifest.
 */
export const enrichNotesWithVisualKnowledge = async (videoId, notesText) => {
  if (!videoId || !notesText) return notesText
  const cleanVid = videoId.trim()

  try {
    const res = await fetchWithAuth(buildApiUrl(`/api/visual-knowledge/${encodeURIComponent(cleanVid)}/enrich`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notesText })
    })

    const data = await res.json()
    if (res.ok && data.success && data.enrichedNotes) {
      return data.enrichedNotes
    }
    return notesText
  } catch (err) {
    console.warn(`[VisualKnowledge] Failed to enrich notes for ${videoId}:`, err.message)
    return notesText
  }
}
