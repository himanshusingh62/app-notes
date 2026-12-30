const fs = require('fs')
const path = require('path')
const { YoutubeTranscript } = require('youtube-transcript')
const chunkEngine = require('./chunkEngine')
const storagePersistence = require('./storagePersistence')
const supabaseStorage = require('./supabaseStorage')

const SAFE_SEGMENT_REGEX = /^[a-zA-Z0-9_-]{1,128}$/
const MAX_SUBTITLE_FILE_BYTES = 2 * 1024 * 1024
const MAX_TRANSCRIPT_CHARS = 2000000
const DEFAULT_TRANSCRIPT_FETCH_TIMEOUT_MS = 15000
const ALLOWED_SUBTITLE_EXTENSIONS = new Set(['.srt', '.vtt', '.txt'])

const inFlightAutoFetches = new Map()
let customTranscriptFetcher = null

function setTranscriptFetcher(fn) {
  customTranscriptFetcher = typeof fn === 'function' ? fn : null
}

function resetTranscriptFetcher() {
  customTranscriptFetcher = null
}

function resetInFlightFetches() {
  inFlightAutoFetches.clear()
}

const MAX_DIAGNOSTIC_LENGTH = 300

const SENSITIVE_QUERY_PARAM_NAMES = [
  'token',
  'key',
  'api_key',
  'apikey',
  'sig',
  'signature',
  'auth',
  'password',
  'passwd',
  'pwd',
  'session',
  'session_id',
  'sessionid',
  'cookie',
  'access_token',
  'refresh_token',
  'id_token',
  'jwt',
  'secret',
  'client_secret',
  'credential',
  'oauth_token'
].join('|')

const SENSITIVE_QUERY_REGEX = new RegExp(
  `([?&](?:${SENSITIVE_QUERY_PARAM_NAMES})=)[^&#\\s"']+`,
  'gi'
)

/**
 * Redacts potential secrets (cookies, Authorization/Bearer headers, API keys, JWTs,
 * sensitive URL query parameters), strips CR/LF log-injection characters, and caps
 * diagnostic message length before emitting any logs.
 */
function sanitizeDiagnosticText(text, maxLength = MAX_DIAGNOSTIC_LENGTH) {
  if (text === null || text === undefined) return ''

  let cleaned = String(text)
    // 1. Redact complete Cookie / Set-Cookie header values per line (including multi-cookie chains)
    .replace(/(?<![?&])\b(set-cookie|cookie)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]+)/gi, '$1=[REDACTED]')
    // 2. Redact complete Authorization header values per line
    .replace(/(?<![?&])\b(authorization)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n,;]+)/gi, '$1=[REDACTED]')
    // 3. Redact Bearer / Basic / Token credentials wherever present
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9\-._~+/]+=*/gi, '$1 [REDACTED]')
    // 4. Redact URL embedded userinfo credentials (https://user:pass@host)
    .replace(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi, '$1[REDACTED]@')
    // 5. Redact sensitive URL query parameters
    .replace(SENSITIVE_QUERY_REGEX, '$1[REDACTED]')
    // 6. Redact standalone JSON/key-value secrets without swallowing adjacent query parameters
    .replace(
      /(?<![?&])(["']?(?:x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|password|passwd|secret)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&\r\n}]+)/gi,
      '$1[REDACTED]'
    )
    // 7. Redact JWTs and common API key formats (Google/Gemini, OpenAI/Stripe, GitHub, Supabase, AWS)
    .replace(/\beyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]*\b/g, '[REDACTED_JWT]')
    .replace(/\bAIza[0-9A-Za-z\-_]{16,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9\-_]{16,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, '[REDACTED_API_KEY]')
    .replace(/\bsb(?:p|_[a-z]+)_[A-Za-z0-9_\-]{12,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_API_KEY]')
    // 8. Neutralize CR/LF, Unicode line separators, and ASCII control chars to prevent log injection
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/[\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()

  const limit = Math.max(32, Number(maxLength) || MAX_DIAGNOSTIC_LENGTH)
  if (cleaned.length > limit) {
    const suffix = '... [truncated]'
    return `${cleaned.slice(0, Math.max(0, limit - suffix.length)).trimEnd()}${suffix}`
  }

  return cleaned
}

/**
 * Classifies errors from youtube-transcript or Node fetch into accurate HTTP status codes,
 * stable diagnostic errorCode values, and helpful user-facing messages.
 */
function classifyTranscriptError(error) {
  const ctorName = error?.constructor?.name && error.constructor.name !== 'Function' ? error.constructor.name : ''
  const errorName = error?.name && error.name !== 'Error' ? String(error.name) : ctorName || 'Error'
  const rawMessage = String(error?.message || 'Unknown transcript error')
  const lowerMessage = rawMessage.toLowerCase()
  const causeCode = String(error?.cause?.code || error?.code || '').toUpperCase()

  const networkCodes = new Set([
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EPIPE',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_SOCKET'
  ])

  if (
    networkCodes.has(causeCode) ||
    errorName === 'AbortError' ||
    lowerMessage.includes('fetch failed') ||
    lowerMessage.includes('network error') ||
    lowerMessage.includes('timed out') ||
    lowerMessage.includes('socket hang up')
  ) {
    return {
      status: 502,
      errorCode: 'TRANSCRIPT_NETWORK_ERROR',
      errorClass: errorName,
      causeCode: causeCode || 'NETWORK_ERROR',
      message: 'Network error while contacting YouTube for the transcript. Please try again or paste the transcript manually in the box below.'
    }
  }

  if (
    errorName === 'YoutubeTranscriptTooManyRequestError' ||
    lowerMessage.includes('too many requests') ||
    lowerMessage.includes('captcha') ||
    lowerMessage.includes('rate limit')
  ) {
    return {
      status: 429,
      errorCode: 'YOUTUBE_RATE_LIMITED',
      errorClass: errorName,
      causeCode: causeCode || 'HTTP_429',
      message: 'YouTube temporarily blocked or rate-limited automatic transcript requests from this server. You can paste the transcript manually in the box below.'
    }
  }

  if (
    errorName === 'YoutubeTranscriptDisabledError' ||
    lowerMessage.includes('transcript is disabled')
  ) {
    return {
      status: 404,
      errorCode: 'TRANSCRIPT_DISABLED',
      errorClass: errorName,
      causeCode: causeCode || 'CAPTIONS_DISABLED',
      message: 'Subtitles/transcripts are disabled or withheld by YouTube for this video on automated servers. You can paste the transcript manually in the box below.'
    }
  }

  if (
    errorName === 'YoutubeTranscriptNotAvailableError' ||
    errorName === 'YoutubeTranscriptNotAvailableLanguageError' ||
    lowerMessage.includes('no transcripts are available') ||
    lowerMessage.includes('transcript is empty')
  ) {
    return {
      status: 404,
      errorCode: 'TRANSCRIPT_NOT_AVAILABLE',
      errorClass: errorName,
      causeCode: causeCode || 'NO_CAPTIONS',
      message: 'Transcript is unavailable for this video. You can paste the transcript manually in the box below.'
    }
  }

  if (
    error?.status === 403 ||
    error?.code === 403 ||
    lowerMessage.includes('insufficient') ||
    lowerMessage.includes('forbidden') ||
    lowerMessage.includes('youtube.force-ssl') ||
    lowerMessage.includes('permission to edit')
  ) {
    return {
      status: 403,
      errorCode: 'YOUTUBE_OFFICIAL_API_UNAUTHORIZED',
      errorClass: errorName,
      causeCode: causeCode || 'HTTP_403_OWNER_REQUIRED',
      message: 'YouTube Data API caption download is restricted to the video owner via OAuth and cannot download captions for third-party public videos. Upload a .srt/.vtt/.txt file or paste the transcript manually.'
    }
  }

  if (
    errorName === 'YoutubeTranscriptVideoUnavailableError' ||
    lowerMessage.includes('no longer available') ||
    lowerMessage.includes('not a bot') ||
    lowerMessage.includes('login_required') ||
    lowerMessage.includes('consent')
  ) {
    return {
      status: 502,
      errorCode: 'YOUTUBE_FETCH_REJECTED',
      errorClass: errorName,
      causeCode: causeCode || 'YOUTUBE_UNAVAILABLE_OR_BLOCKED',
      message: 'YouTube rejected automated transcript access or reported the video page unavailable from this server. You can paste the transcript manually in the box below.'
    }
  }

  return {
    status: 500,
    errorCode: 'TRANSCRIPT_FETCH_FAILED',
    errorClass: errorName,
    causeCode: causeCode || 'UNKNOWN',
    message: 'Could not retrieve automatic transcript from YouTube. You can paste the transcript manually in the box below.'
  }
}

/**
 * Documents official YouTube Data API v3 caption support accurately without network calls.
 * captions.list only returns metadata; captions.download requires channel-owner OAuth scope.
 */
function checkOfficialCaptionApiSupport({ videoId = null, isChannelOwner = false } = {}) {
  return {
    videoId,
    isChannelOwner: Boolean(isChannelOwner),
    canDownloadArbitraryPublicCaptions: false,
    canDownloadOwnedCaptionsWithOAuth: Boolean(isChannelOwner),
    requiredScope: 'https://www.googleapis.com/auth/youtube.force-ssl',
    compliantAlternatives: [
      'cached_transcript_reuse',
      'user_subtitle_upload_srt_vtt_txt',
      'manual_transcript_paste',
      'gemini_direct_video'
    ],
    reason: isChannelOwner
      ? 'Channel owner may authorize via OAuth (youtube.force-ssl) for captions.download.'
      : 'YouTube Data API v3 captions.download rejects third-party public videos with HTTP 403 Forbidden.'
  }
}

function createTranscriptError(message, { status = 400, errorCode = 'TRANSCRIPT_VALIDATION_ERROR', manualPasteRecommended = true } = {}) {
  const err = new Error(message)
  err.status = status
  err.errorCode = errorCode
  err.manualPasteRecommended = manualPasteRecommended
  return err
}

function normalizeLanguageTag(language) {
  if (!language || typeof language !== 'string') return 'english'
  const clean = language.trim().toLowerCase()
  return clean === 'hinglish' ? 'hinglish' : 'english'
}

/**
 * Parses SRT / WebVTT timestamps (`HH:MM:SS,mmm`, `HH:MM:SS.mmm`, `MM:SS.mmm`) into decimal seconds.
 */
function parseSubtitleTimestamp(rawTs) {
  if (!rawTs || typeof rawTs !== 'string') return NaN
  const cleaned = rawTs.trim().replace(',', '.')
  const match = cleaned.match(/^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/)
  if (!match) return NaN

  const hasHours = match[1] !== undefined
  const hours = hasHours ? parseInt(match[1], 10) : 0
  const minutes = parseInt(match[2], 10)
  const seconds = parseInt(match[3], 10)
  const millisStr = (match[4] || '0').padEnd(3, '0').slice(0, 3)
  const millis = parseInt(millisStr, 10)

  if (minutes >= 60 || seconds >= 60 || hours < 0 || minutes < 0 || seconds < 0) {
    return NaN
  }

  return Number((hours * 3600 + minutes * 60 + seconds + millis / 1000).toFixed(3))
}

function decodeHtmlEntities(str) {
  if (!str || typeof str !== 'string') return ''
  return str
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/(?:&#39;|&#x27;|&apos;)/gi, "'")
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _
    })
    .replace(/&amp;/gi, '&')
}

function cleanSubtitleCueText(rawLines) {
  const joined = (Array.isArray(rawLines) ? rawLines.join(' ') : String(rawLines || '')).trim()
  if (!joined) return ''

  const cleaned = joined
    // Strip WebVTT inline timing tags <00:01:02.500> and styling cue tags <c>, <b>, <i>, <u>, <v Name>
    .replace(/<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}>/g, ' ')
    .replace(/<\/?(?:c|b|i|u|v|lang|ruby|rt)(?:[.\s][^>]*)?>/gi, '')

  return decodeHtmlEntities(cleaned)
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Deduplicates overlapping rolling-ASR captions (e.g. YouTube VTT rolling windows
 * where cue i+1 repeats the trailing phrase of cue i or emits exact consecutive repeats).
 */
function deduplicateRollingCaptions(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return []
  const cleaned = []
  let lastRawNorm = ''

  for (const seg of segments) {
    if (!seg || typeof seg.text !== 'string') continue
    const text = cleanSubtitleCueText(seg.text)
    if (!text) continue

    const currNorm = text.toLowerCase()

    if (cleaned.length === 0) {
      cleaned.push({ ...seg, text })
      lastRawNorm = currNorm
      continue
    }

    const prev = cleaned[cleaned.length - 1]
    const prevNorm = prev.text.toLowerCase()
    const closeInTime =
      typeof seg.start !== 'number' ||
      typeof prev.start !== 'number' ||
      (seg.start - prev.start) <= 8

    // Exact consecutive duplicate (comparing both trimmed prev and previous raw cue text)
    if (closeInTime && (currNorm === prevNorm || currNorm === lastRawNorm)) {
      if (typeof seg.end === 'number' && (typeof prev.end !== 'number' || seg.end > prev.end)) {
        prev.end = seg.end
        prev.duration = Number(Math.max(0, prev.end - prev.start).toFixed(3))
      }
      lastRawNorm = currNorm
      continue
    }

    // If current line fully extends previous line cleanly, trim rolling duplicate prefix
    if (closeInTime && currNorm.startsWith(prevNorm + ' ')) {
      const remainder = text.slice(prev.text.length).trim()
      lastRawNorm = currNorm
      if (!remainder) continue
      cleaned.push({ ...seg, text: remainder })
      continue
    }

    // If rolling window repeats earlier prefix followed by exact previous trimmed tail, skip duplicate
    if (closeInTime && prevNorm.length >= 12 && currNorm.endsWith(' ' + prevNorm)) {
      lastRawNorm = currNorm
      continue
    }

    // Word-level suffix-to-prefix overlap trimming (requires >= 2 matching boundary words)
    let trimmedText = text
    if (closeInTime) {
      const prevWords = prev.text.split(/\s+/)
      const currWords = text.split(/\s+/)
      const maxOverlap = Math.min(prevWords.length, currWords.length)
      let overlapCount = 0
      for (let k = maxOverlap; k >= 2; k--) {
        const tail = prevWords.slice(prevWords.length - k).join(' ').toLowerCase()
        const head = currWords.slice(0, k).join(' ').toLowerCase()
        if (tail === head) {
          overlapCount = k
          break
        }
      }
      if (overlapCount >= 2) {
        trimmedText = currWords.slice(overlapCount).join(' ').trim()
      }
    }

    lastRawNorm = currNorm
    if (trimmedText) {
      cleaned.push({ ...seg, text: trimmedText })
    }
  }

  return cleaned
}

/**
 * Parses `.srt` or `.vtt` subtitle text into normalized timestamped transcript data.
 */
function parseSrtOrVttContent(rawText, ext) {
  const text = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const blocks = text.split(/\n{2,}/)
  const rawSegments = []

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim() !== '')
    if (lines.length === 0) continue

    const firstTrimmed = lines[0].trim()
    if (ext === '.vtt' && (/^WEBVTT\b/i.test(firstTrimmed) || /^(?:NOTE|STYLE|REGION)\b/i.test(firstTrimmed))) {
      continue
    }

    let timingIdx = -1
    for (let i = 0; i < Math.min(lines.length, 3); i++) {
      if (lines[i].includes('-->')) {
        timingIdx = i
        break
      }
    }

    if (timingIdx === -1) {
      continue
    }

    const timingLine = lines[timingIdx]
    const arrowParts = timingLine.split('-->')
    if (arrowParts.length < 2) continue

    const startSec = parseSubtitleTimestamp(arrowParts[0].trim().split(/\s+/)[0])
    const endToken = arrowParts[1].trim().split(/\s+/)[0]
    const endSec = parseSubtitleTimestamp(endToken)

    if (!Number.isFinite(startSec) || startSec < 0) continue

    const cueLines = lines.slice(timingIdx + 1)
    const cueText = cleanSubtitleCueText(cueLines)
    if (!cueText) continue

    const duration = Number.isFinite(endSec) && endSec >= startSec
      ? Number((endSec - startSec).toFixed(3))
      : undefined

    rawSegments.push({
      text: cueText,
      start: startSec,
      duration
    })
  }

  if (rawSegments.length === 0) {
    throw createTranscriptError(
      `Invalid or empty ${ext.toUpperCase()} subtitle file: no valid timed cues were found.`,
      { status: 400, errorCode: 'INVALID_SUBTITLE_FILE' }
    )
  }

  return chunkEngine.parseTranscriptInput(deduplicateRollingCaptions(rawSegments))
}

/**
 * Validates and parses an uploaded `.srt`, `.vtt`, or `.txt` subtitle/transcript file.
 */
function parseSubtitleFileContent({ filename = '', buffer = null, text = null } = {}) {
  const safeName = path.basename(String(filename || '').trim())
  const ext = path.extname(safeName).toLowerCase()

  if (!safeName || !ALLOWED_SUBTITLE_EXTENSIONS.has(ext)) {
    throw createTranscriptError(
      'Unsupported subtitle format. Please upload a .srt, .vtt, or .txt file.',
      { status: 400, errorCode: 'INVALID_SUBTITLE_FILE' }
    )
  }

  let content = ''
  if (Buffer.isBuffer(buffer)) {
    if (buffer.length === 0) {
      throw createTranscriptError('Uploaded subtitle file is empty.', {
        status: 400,
        errorCode: 'INVALID_SUBTITLE_FILE'
      })
    }
    if (buffer.length > MAX_SUBTITLE_FILE_BYTES) {
      throw createTranscriptError(
        `Subtitle file exceeds maximum permitted size (${MAX_SUBTITLE_FILE_BYTES / (1024 * 1024)} MB).`,
        { status: 400, errorCode: 'SUBTITLE_FILE_TOO_LARGE' }
      )
    }
    if (buffer.includes(0)) {
      throw createTranscriptError('Invalid binary file content. Only UTF-8 text .srt, .vtt, or .txt files are allowed.', {
        status: 400,
        errorCode: 'INVALID_SUBTITLE_FILE'
      })
    }
    content = buffer.toString('utf8')
  } else if (typeof text === 'string') {
    const byteLen = Buffer.byteLength(text, 'utf8')
    if (byteLen === 0 || !text.trim()) {
      throw createTranscriptError('Uploaded subtitle file is empty.', {
        status: 400,
        errorCode: 'INVALID_SUBTITLE_FILE'
      })
    }
    if (byteLen > MAX_SUBTITLE_FILE_BYTES) {
      throw createTranscriptError(
        `Subtitle file exceeds maximum permitted size (${MAX_SUBTITLE_FILE_BYTES / (1024 * 1024)} MB).`,
        { status: 400, errorCode: 'SUBTITLE_FILE_TOO_LARGE' }
      )
    }
    content = text
  } else {
    throw createTranscriptError('Subtitle file content is missing.', {
      status: 400,
      errorCode: 'INVALID_SUBTITLE_FILE'
    })
  }

  const normalizedRaw = content.replace(/^\uFEFF/, '').trim()
  if (!normalizedRaw) {
    throw createTranscriptError('Uploaded subtitle file contains no readable text.', {
      status: 400,
      errorCode: 'INVALID_SUBTITLE_FILE'
    })
  }

  const parsed = ext === '.txt'
    ? chunkEngine.parseTranscriptInput(normalizedRaw)
    : parseSrtOrVttContent(normalizedRaw, ext)

  if (!parsed.text || !parsed.text.trim()) {
    throw createTranscriptError('Uploaded subtitle file yielded empty transcript text.', {
      status: 400,
      errorCode: 'INVALID_SUBTITLE_FILE'
    })
  }

  if (parsed.text.length > MAX_TRANSCRIPT_CHARS) {
    throw createTranscriptError('Parsed transcript exceeds maximum allowed length (2,000,000 characters).', {
      status: 400,
      errorCode: 'SUBTITLE_FILE_TOO_LARGE'
    })
  }

  const wordCount = parsed.text.trim().split(/\s+/).length
  return {
    filename: safeName,
    extension: ext,
    transcript: parsed.text,
    segments: parsed.segments,
    hasTimestamps: parsed.hasTimestamps,
    totalDuration: parsed.totalDuration,
    wordCount
  }
}

function getLocalTranscriptCachePath(cacheBaseDir, userId, videoId) {
  if (!SAFE_SEGMENT_REGEX.test(String(userId || '')) || !SAFE_SEGMENT_REGEX.test(String(videoId || ''))) {
    throw createTranscriptError('Invalid userId or videoId for transcript cache path.', {
      status: 400,
      errorCode: 'VALIDATION_ERROR'
    })
  }
  const baseDir = storagePersistence.getStorageBaseDir(cacheBaseDir)
  return path.join(baseDir, 'transcripts', String(userId), String(videoId), 'transcript.json')
}

async function getCachedTranscriptRecord({ videoId, userId, accessToken = null, cacheBaseDir = null } = {}) {
  if (!videoId || !userId) return null
  if (!SAFE_SEGMENT_REGEX.test(String(videoId)) || !SAFE_SEGMENT_REGEX.test(String(userId))) {
    return null
  }

  if (supabaseStorage.isSupabaseStorageActive()) {
    if (!accessToken) return null
    const remote = await supabaseStorage.getTranscriptCacheRemote(accessToken, videoId, userId)
    if (!remote || typeof remote.transcript !== 'string' || !remote.transcript.trim()) return null
    return {
      ...remote,
      storageMode: 'supabase'
    }
  }

  const filePath = getLocalTranscriptCachePath(cacheBaseDir, userId, videoId)
  const readRes = storagePersistence.safeReadJsonWithRecovery(filePath)
  const localRecord = readRes?.data
  if (!localRecord || typeof localRecord.transcript !== 'string' || !localRecord.transcript.trim()) {
    return null
  }
  if (localRecord.ownerId && localRecord.ownerId !== userId) {
    return null
  }
  return {
    ...localRecord,
    storageMode: 'local'
  }
}

async function saveCachedTranscriptRecord({
  videoId,
  userId,
  accessToken = null,
  transcript,
  segments = null,
  language = 'english',
  source = 'manual_paste',
  filename = null,
  cacheBaseDir = null
} = {}) {
  if (!userId || !SAFE_SEGMENT_REGEX.test(String(userId))) {
    throw createTranscriptError('Authenticated user identity is required to save transcript cache.', {
      status: 401,
      errorCode: 'UNAUTHORIZED'
    })
  }
  if (!videoId || !SAFE_SEGMENT_REGEX.test(String(videoId))) {
    throw createTranscriptError('Valid videoId is required to save transcript cache.', {
      status: 400,
      errorCode: 'INVALID_VIDEO_ID'
    })
  }

  const parsed = chunkEngine.parseTranscriptInput(
    Array.isArray(segments) && segments.length > 0 ? segments : transcript
  )

  if (!parsed.text || !parsed.text.trim()) {
    throw createTranscriptError('Transcript text cannot be empty.', {
      status: 400,
      errorCode: 'EMPTY_TRANSCRIPT'
    })
  }
  if (parsed.text.length > MAX_TRANSCRIPT_CHARS) {
    throw createTranscriptError('Transcript is too long (maximum 2,000,000 characters).', {
      status: 400,
      errorCode: 'TRANSCRIPT_TOO_LARGE'
    })
  }

  const selectedLang = normalizeLanguageTag(language)
  let existing = null
  try {
    existing = await getCachedTranscriptRecord({ videoId, userId, accessToken, cacheBaseDir })
  } catch (_) {}

  const priorLanguages = Array.isArray(existing?.languagesUsed) ? existing.languagesUsed : []
  const languagesUsed = Array.from(new Set([...priorLanguages, selectedLang]))
  const wordCount = parsed.text.trim().split(/\s+/).length

  const record = {
    ownerId: userId,
    videoId,
    transcript: parsed.text,
    segments: parsed.segments,
    hasTimestamps: parsed.hasTimestamps,
    totalDuration: parsed.totalDuration,
    wordCount,
    language: selectedLang,
    languagesUsed,
    source: source || 'manual_paste',
    filename: filename ? path.basename(String(filename)) : null,
    updatedAt: new Date().toISOString()
  }

  if (supabaseStorage.isSupabaseStorageActive()) {
    await supabaseStorage.saveTranscriptCacheRemote(accessToken, videoId, userId, record)
    return {
      ...record,
      persisted: true,
      storageMode: 'supabase'
    }
  }

  const filePath = getLocalTranscriptCachePath(cacheBaseDir, userId, videoId)
  storagePersistence.safeAtomicWriteWithBackup(filePath, JSON.stringify(record, null, 2))
  return {
    ...record,
    persisted: true,
    storageMode: 'local'
  }
}

/**
 * Fetches and normalizes a YouTube lecture transcript using youtube-transcript,
 * checking user-scoped persistent cache first and deduplicating concurrent requests.
 */
async function fetchAutoTranscript(videoId, options = {}) {
  const startedAt = Date.now()
  const runtime = process.env.RENDER ? 'render' : 'local'
  const envName = process.env.NODE_ENV || 'development'
  const hasCustomFetcher = typeof options.fetchTranscriptFn === 'function'
  const defaultFetcher = (id, config = {}) => YoutubeTranscript.fetchTranscript(id, config)
  const fetcher = hasCustomFetcher
    ? options.fetchTranscriptFn
    : customTranscriptFetcher || defaultFetcher

  const userId = options.userId || null
  const accessToken = options.accessToken || null
  const cacheBaseDir = options.cacheBaseDir || null
  const language = normalizeLanguageTag(options.language)
  const forceRefresh = options.forceRefresh === true
  const shouldDeduplicate = options.deduplicate === true || (!hasCustomFetcher && !customTranscriptFetcher)

  const safeVideoId = sanitizeDiagnosticText(videoId, 64)

  // 1. Check user-scoped persistent cache before hitting YouTube
  if (userId && !forceRefresh) {
    try {
      const cachedRecord = await getCachedTranscriptRecord({
        videoId,
        userId,
        accessToken,
        cacheBaseDir
      })
      if (cachedRecord) {
        const durationMs = Date.now() - startedAt
        console.log(
          `[Transcript] Persistent cache hit: videoId=${safeVideoId}, storage=${cachedRecord.storageMode}, chars=${cachedRecord.transcript.length}, durationMs=${durationMs}`
        )
        return {
          success: true,
          cached: true,
          persisted: true,
          storageMode: cachedRecord.storageMode,
          source: cachedRecord.source || 'cache',
          language: cachedRecord.language || language,
          languagesUsed: cachedRecord.languagesUsed || [cachedRecord.language || language],
          message: 'Transcript loaded from persistent cache!',
          transcript: cachedRecord.transcript,
          segments: cachedRecord.segments || [],
          hasTimestamps: Boolean(cachedRecord.hasTimestamps),
          totalDuration: cachedRecord.totalDuration || 0,
          wordCount: cachedRecord.wordCount || cachedRecord.transcript.trim().split(/\s+/).length
        }
      }
    } catch (cacheErr) {
      const safeCacheMsg = sanitizeDiagnosticText(cacheErr?.message)
      console.warn(
        `[Transcript] Persistent cache lookup skipped/failed: videoId=${safeVideoId}, detail="${safeCacheMsg}"`
      )
    }
  }

  console.log(
    `[Transcript] Auto-fetch attempt: videoId=${safeVideoId}, runtime=${runtime}, env=${envName}, node=${process.version}, provider=youtube-transcript`
  )

  const timeoutMs =
    Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : Number(process.env.TRANSCRIPT_FETCH_TIMEOUT_MS) > 0
      ? Number(process.env.TRANSCRIPT_FETCH_TIMEOUT_MS)
      : DEFAULT_TRANSCRIPT_FETCH_TIMEOUT_MS

  const baseHttpFetch = typeof options.httpFetch === 'function' ? options.httpFetch : fetch

  const executeUpstreamFetch = async () => {
    const abortController = new AbortController()
    const abortAwareFetch = (url, init = {}) => {
      if (abortController.signal.aborted) {
        const alreadyAbortedErr = new Error(`Transcript fetch timed out after ${timeoutMs}ms`)
        alreadyAbortedErr.name = 'AbortError'
        return Promise.reject(alreadyAbortedErr)
      }
      const mergedInit = { ...init }
      if (init && init.signal && typeof AbortSignal?.any === 'function') {
        mergedInit.signal = AbortSignal.any([init.signal, abortController.signal])
      } else {
        mergedInit.signal = abortController.signal
      }
      return baseHttpFetch(url, mergedInit)
    }

    let timerId = null
    const fetchPromise = Promise.resolve().then(() =>
      fetcher(videoId, {
        signal: abortController.signal,
        fetch: abortAwareFetch
      })
    )
    // Prevent delayed unhandled promise rejections if upstream settles after timeout
    fetchPromise.catch(() => {})

    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => {
        const timeoutErr = new Error(`Transcript fetch timed out after ${timeoutMs}ms`)
        timeoutErr.name = 'AbortError'
        abortController.abort(timeoutErr)
        reject(timeoutErr)
      }, timeoutMs)
    })

    let transcriptData
    try {
      transcriptData = await Promise.race([fetchPromise, timeoutPromise])
    } finally {
      if (timerId) clearTimeout(timerId)
    }

    const rawCleanedSegments = Array.isArray(transcriptData)
      ? transcriptData.map((seg) =>
          seg && typeof seg === 'object'
            ? { ...seg, text: cleanSubtitleCueText(seg.text || '') }
            : { text: cleanSubtitleCueText(seg || '') }
        )
      : []
    const normalizedSegments = deduplicateRollingCaptions(chunkEngine.normalizeTranscriptSegments(rawCleanedSegments))
    const transcript = normalizedSegments.length > 0
      ? normalizedSegments.map((item) => item.text).join(' ')
      : ''

    if (!transcript.trim()) {
      const emptyErr = new Error('Transcript is empty.')
      emptyErr.name = 'YoutubeTranscriptNotAvailableError'
      throw emptyErr
    }

    const hasTimestamps = normalizedSegments.length > 0 && normalizedSegments.some((s) => s.duration > 0 || s.start > 0)
    const totalDuration = normalizedSegments.length > 0 ? normalizedSegments[normalizedSegments.length - 1].end : 0
    const wordCount = transcript.trim().split(/\s+/).length

    return {
      transcript,
      segments: normalizedSegments,
      hasTimestamps,
      totalDuration,
      wordCount
    }
  }

  try {
    let upstreamResult
    if (shouldDeduplicate && SAFE_SEGMENT_REGEX.test(String(videoId || ''))) {
      let pendingPromise = inFlightAutoFetches.get(videoId)
      if (!pendingPromise) {
        pendingPromise = executeUpstreamFetch().finally(() => {
          if (inFlightAutoFetches.get(videoId) === pendingPromise) {
            inFlightAutoFetches.delete(videoId)
          }
        })
        inFlightAutoFetches.set(videoId, pendingPromise)
      }
      upstreamResult = await pendingPromise
    } else {
      upstreamResult = await executeUpstreamFetch()
    }

    // 2. Persist successful fetch for authenticated user scope (survives Render restarts)
    let persisted = false
    let storageMode = null
    let storageWarning = null
    if (userId) {
      try {
        const saved = await saveCachedTranscriptRecord({
          videoId,
          userId,
          accessToken,
          transcript: upstreamResult.transcript,
          segments: upstreamResult.segments,
          language,
          source: 'youtube_auto',
          cacheBaseDir
        })
        persisted = Boolean(saved.persisted)
        storageMode = saved.storageMode || null
      } catch (saveErr) {
        persisted = false
        storageWarning = saveErr?.message || 'Transcript fetched from YouTube, but failed to persist to storage.'
        console.warn(
          `[Transcript] Auto-fetch persistence failed: videoId=${safeVideoId}, detail="${sanitizeDiagnosticText(storageWarning)}"`
        )
      }
    }

    const durationMs = Date.now() - startedAt
    console.log(
      `[Transcript] Auto-fetch succeeded: videoId=${safeVideoId}, segments=${upstreamResult.segments.length}, chars=${upstreamResult.transcript.length}, words=${upstreamResult.wordCount}, persisted=${persisted}, durationMs=${durationMs}`
    )

    return {
      success: true,
      cached: false,
      persisted,
      storageMode,
      storageWarning: storageWarning || undefined,
      source: 'youtube_auto',
      language,
      message: persisted
        ? 'Transcript fetched and saved to persistent storage!'
        : 'Transcript fetched successfully!',
      transcript: upstreamResult.transcript,
      segments: upstreamResult.segments,
      hasTimestamps: upstreamResult.hasTimestamps,
      totalDuration: upstreamResult.totalDuration,
      wordCount: upstreamResult.wordCount
    }
  } catch (error) {
    const durationMs = Date.now() - startedAt
    const classified = classifyTranscriptError(error)
    const safeMsg = sanitizeDiagnosticText(error?.message)

    console.error(
      `[Transcript] Auto-fetch failed: videoId=${safeVideoId}, runtime=${runtime}, env=${envName}, errorClass=${classified.errorClass}, errorCode=${classified.errorCode}, httpStatus=${classified.status}, causeCode=${classified.causeCode}, durationMs=${durationMs}, detail="${safeMsg}"`
    )

    const enrichedError = new Error(classified.message)
    enrichedError.status = classified.status
    enrichedError.errorCode = classified.errorCode
    enrichedError.errorClass = classified.errorClass
    enrichedError.causeCode = classified.causeCode
    enrichedError.manualPasteRecommended = true
    throw enrichedError
  }
}

module.exports = {
  MAX_DIAGNOSTIC_LENGTH,
  MAX_SUBTITLE_FILE_BYTES,
  MAX_TRANSCRIPT_CHARS,
  DEFAULT_TRANSCRIPT_FETCH_TIMEOUT_MS,
  ALLOWED_SUBTITLE_EXTENSIONS,
  fetchAutoTranscript,
  classifyTranscriptError,
  checkOfficialCaptionApiSupport,
  sanitizeDiagnosticText,
  parseSubtitleTimestamp,
  parseSrtOrVttContent,
  parseSubtitleFileContent,
  decodeHtmlEntities,
  cleanSubtitleCueText,
  deduplicateRollingCaptions,
  getCachedTranscriptRecord,
  saveCachedTranscriptRecord,
  setTranscriptFetcher,
  resetTranscriptFetcher,
  resetInFlightFetches
}
