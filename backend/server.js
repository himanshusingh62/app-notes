const express = require('express')
const path = require('path')
const fs = require('fs')
const cors = require('cors')
const helmet = require('helmet')
const { rateLimit, ipKeyGenerator } = require('express-rate-limit')
const crypto = require('crypto')
const multer = require('multer')
const { GoogleGenAI } = require('@google/genai')
const chunkEngine = require('./services/chunkEngine')
const frameExtractor = require('./services/frameExtractor')
const visualAnalyzer = require('./services/visualAnalyzer')
const slideStorage = require('./services/slideStorage')
const slideSynchronizer = require('./services/slideSynchronizer')
const snipStorage = require('./services/snipStorage')
const visualKnowledgeSync = require('./services/visualKnowledgeSync')
const storagePersistence = require('./services/storagePersistence')
const supabaseStorage = require('./services/supabaseStorage')
const transcriptService = require('./services/transcriptService')
const codeVerifier = require('./services/codeVerifier')
const directVideoService = require('./services/directVideoService')
const { requireAuth } = require('./middleware/auth')

const subtitleUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: transcriptService.MAX_SUBTITLE_FILE_BYTES,
    files: 1
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file?.originalname || '').toLowerCase()
    if (transcriptService.ALLOWED_SUBTITLE_EXTENSIONS.has(ext)) {
      cb(null, true)
    } else {
      const err = new Error('Unsupported subtitle format. Only .srt, .vtt, and .txt files are permitted.')
      err.errorCode = 'INVALID_SUBTITLE_FILE'
      cb(err)
    }
  }
})

/**
 * Helper for legacy transcript routes: if an Authorization header is supplied,
 * enforces Supabase JWT validation cleanly via requireAuth; otherwise proceeds
 * anonymously without accessing user-scoped persistent cache.
 */
function runOptionalAuth(req, res) {
  return new Promise((resolve) => {
    if (!req.headers || !req.headers.authorization) {
      return resolve(true)
    }
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      res.removeListener('finish', onResponseEnded)
      res.removeListener('close', onResponseEnded)
      resolve(ok)
    }
    const onResponseEnded = () => finish(false)
    res.once('finish', onResponseEnded)
    res.once('close', onResponseEnded)
    Promise.resolve()
      .then(() => requireAuth(req, res, () => finish(true)))
      .catch(() => finish(false))
  })
}

function sendStorageError(res, err, defaultStatus = 400) {
  const status = Number(err?.status) || defaultStatus
  return res.status(status).json({
    success: false,
    code: err?.code || undefined,
    message: err?.message || 'Storage operation failed.'
  })
}

// Ensure environment variables are loaded regardless of launch directory
require('dotenv').config({ path: path.join(__dirname, '.env') })
require('dotenv').config({ path: path.join(__dirname, '../.env') })

if (!process.env.GEMINI_API_KEY) {
  console.error('[CRITICAL] GEMINI_API_KEY is not defined!')
}

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || ''
})

const app = express()

// Trust Render / Cloudflare reverse proxy headers for accurate client IP rate limiting
app.set('trust proxy', 1)

// Security headers (preserve cross-origin image blobs, PDF responses, YouTube embeds, and SSE streaming)
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  crossOriginEmbedderPolicy: false
}))

// Configurable production + localhost development CORS allowlist
const DEFAULT_DEV_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173'
]

function parseAllowedOrigins() {
  const configured = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim().replace(/\/$/, ''))
    .filter(Boolean)

  const isProd = process.env.NODE_ENV === 'production'
  if (configured.length > 0) {
    return isProd ? new Set(configured) : new Set([...configured, ...DEFAULT_DEV_ORIGINS])
  }
  return new Set(DEFAULT_DEV_ORIGINS)
}

app.use(cors({
  origin: (origin, callback) => {
    // Allow non-browser clients / curl / platform health checks with no Origin header
    if (!origin) {
      return callback(null, true)
    }
    const normalizedOrigin = origin.trim().replace(/\/$/, '')
    const allowedOrigins = parseAllowedOrigins()
    if (allowedOrigins.has(normalizedOrigin)) {
      return callback(null, true)
    }
    const corsError = new Error(`CORS policy rejected unauthorized origin: ${origin}`)
    corsError.status = 403
    return callback(corsError, false)
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true
}))

app.use(express.json({ limit: '50mb' }))
app.use(express.urlencoded({ limit: '50mb', extended: true }))

// Rate limiters (in-memory store: zero external paid dependencies)
function getRateLimitKey(req) {
  if (req.user && req.user.id) {
    return `user:${req.user.id}`
  }
  const clientIp = req.ip || req.socket?.remoteAddress || '127.0.0.1'
  return `ip:${ipKeyGenerator(clientIp)}`
}

const generalApiLimiter = rateLimit({
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
  limit: () => Number(process.env.RATE_LIMIT_GENERAL_MAX) || 200,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: getRateLimitKey,
  skip: (req) => req.method === 'OPTIONS' || req.path === '/health',
  handler: (req, res) => {
    res.status(429).json({
      success: false,
      error: 'TooManyRequests',
      message: 'Too many API requests. Please wait a few minutes and try again.'
    })
  }
})

const aiApiLimiter = rateLimit({
  windowMs: Number(process.env.RATE_LIMIT_AI_WINDOW_MS) || 15 * 60 * 1000,
  limit: () => Number(process.env.RATE_LIMIT_AI_MAX) || 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: getRateLimitKey,
  skip: (req) => req.method === 'OPTIONS',
  handler: (req, res) => {
    res.status(429).json({
      success: false,
      error: 'TooManyRequests',
      message: 'AI rate limit exceeded. Please wait a few minutes before generating more AI responses.'
    })
  }
})

app.use('/api', generalApiLimiter)

// Cache directory path (honors STORAGE_BASE_DIR / CACHE_BASE_DIR when set; falls back to local backend/cache)
const CACHE_BASE_DIR = storagePersistence.getStorageBaseDir(
  (process.env.STORAGE_BASE_DIR || process.env.CACHE_BASE_DIR) ? null : path.join(__dirname, 'cache')
)
const UPLOADS_DIR = path.join(CACHE_BASE_DIR, 'uploads')
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true })
}

// Multer upload handler for authorized local media files (500 MB limit)
const videoUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => {
      const safeName = file.originalname.replace(/[^a-zA-Z0-9_.-]/g, '_')
      cb(null, `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${safeName}`)
    }
  }),
  limits: {
    fileSize: frameExtractor.MAX_FILE_SIZE_BYTES
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase()
    if (frameExtractor.ALLOWED_EXTENSIONS.has(ext)) {
      cb(null, true)
    } else {
      cb(new Error(`Invalid file type ${ext}. Only ${Array.from(frameExtractor.ALLOWED_EXTENSIONS).join(', ')} are supported.`))
    }
  }
})

// Multer upload handler for companion slide images (memory storage, max 10MB per slide, max 250 slides)
const slideUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: slideStorage.MAX_IMAGE_SIZE_BYTES,
    files: slideStorage.MAX_SLIDES_PER_LECTURE
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase()
    if (slideStorage.ALLOWED_EXTENSIONS.has(ext) || (file.mimetype && file.mimetype.startsWith('image/'))) {
      cb(null, true)
    } else {
      cb(new Error(`Invalid slide image file type (${ext}). Only JPEG, PNG, and WebP images are permitted.`))
    }
  }
})

// Multer upload handler for lecture visual snips (memory storage, max 10MB per image)
const snipUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: snipStorage.MAX_IMAGE_SIZE_BYTES,
    files: 1
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase()
    if (snipStorage.ALLOWED_EXTENSIONS.has(ext) || (file.mimetype && file.mimetype.startsWith('image/'))) {
      cb(null, true)
    } else {
      cb(new Error(`Invalid snip image file type (${ext}). Only JPEG, PNG, and WebP images are permitted.`))
    }
  }
})

// --- AI ARCHITECTURE CONFIGURATION ---
const PRIMARY_GEMINI_MODEL = 'gemini-3.8-flash'
const BACKUP_GEMINI_MODELS = ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']
const ALL_GEMINI_MODELS = [PRIMARY_GEMINI_MODEL, ...BACKUP_GEMINI_MODELS]
const OLLAMA_MODEL = 'gemma3:1b'
const OLLAMA_URL = 'http://127.0.0.1:11434/api/generate'

const DEFAULT_GEMINI_CHUNK_TIMEOUT_MS = Math.max(15000, Number(process.env.GEMINI_CHUNK_TIMEOUT_MS) || 90000)
const DEFAULT_GEMINI_SYNTHESIS_TIMEOUT_MS = Math.max(15000, Number(process.env.GEMINI_SYNTHESIS_TIMEOUT_MS) || 110000)
const DEFAULT_DAILY_COOLDOWN_MS = Math.max(60000, Number(process.env.GEMINI_DAILY_COOLDOWN_MS) || 3600000)
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000

// Timestamp-based model cooldown registry (replaces permanent in-memory Set blacklisting)
const modelCooldownMap = new Map()

function getDefaultDailyCooldownMs() {
  const envVal = Number(process.env.GEMINI_DAILY_COOLDOWN_MS)
  if (Number.isFinite(envVal) && envVal > 0) {
    return Math.max(60000, envVal)
  }
  return DEFAULT_DAILY_COOLDOWN_MS
}

function sanitizeDiagnosticMessage(msg) {
  return String(msg || '')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9\-_.]+/gi, 'Bearer [REDACTED]')
    .replace(/([?&])key=[^&\s,;}"']+/gi, '$1key=[REDACTED_KEY]')
    .replace(/(?<![?&])\b(?:api[_-]?key|key)\s*=\s*(?!\[REDACTED)[^\s,;&}"']+/gi, '[REDACTED_CREDENTIAL]')
    .replace(/\b(?:api[_-]?key|token|secret)\s*[:=]\s*(?!\[REDACTED)[^\s,;}"']+/gi, '[REDACTED_CREDENTIAL]')
    .slice(0, 400)
}

function getModelCooldownState(modelName, now = Date.now()) {
  if (!modelName) return null
  const entry = modelCooldownMap.get(modelName)
  if (!entry) return null
  if (now >= entry.exhaustedUntilMs) {
    modelCooldownMap.delete(modelName)
    console.log(`[Gemini Cooldown] Cooldown expired for ${modelName}; model reactivated.`)
    return null
  }
  return {
    ...entry,
    remainingMs: entry.exhaustedUntilMs - now
  }
}

function setModelCooldown(modelName, {
  retryDelayMs = null,
  type = 'DAILY_QUOTA_EXHAUSTED',
  reason = 'Quota limit reached',
  httpStatus = 429,
  now = Date.now()
} = {}) {
  if (!modelName) return null
  const parsedDelay = (retryDelayMs === null || retryDelayMs === undefined || retryDelayMs === '')
    ? NaN
    : Number(retryDelayMs)
  let cooldownMs
  if (type === 'DAILY_QUOTA_EXHAUSTED') {
    cooldownMs = Number.isFinite(parsedDelay) && parsedDelay > 0
      ? Math.min(Math.max(parsedDelay, 60000), MAX_COOLDOWN_MS)
      : getDefaultDailyCooldownMs()
  } else {
    cooldownMs = Number.isFinite(parsedDelay) && parsedDelay > 0
      ? Math.min(Math.max(parsedDelay, 5000), 120000)
      : 15000
  }

  let exhaustedUntilMs = now + cooldownMs
  const existing = getModelCooldownState(modelName, now)
  if (existing && Number.isFinite(existing.exhaustedUntilMs) && existing.exhaustedUntilMs > exhaustedUntilMs) {
    exhaustedUntilMs = existing.exhaustedUntilMs
  }
  const effectiveCooldownMs = Math.max(0, exhaustedUntilMs - now)

  const entry = {
    model: modelName,
    type: existing && existing.type === 'DAILY_QUOTA_EXHAUSTED' ? 'DAILY_QUOTA_EXHAUSTED' : type,
    httpStatus: Number(httpStatus) || 429,
    reason: sanitizeDiagnosticMessage(reason),
    setAtMs: now,
    cooldownMs: effectiveCooldownMs,
    exhaustedUntilMs,
    exhaustedUntilIso: new Date(exhaustedUntilMs).toISOString()
  }
  modelCooldownMap.set(modelName, entry)
  return entry
}

function clearModelCooldown(modelName) {
  return modelCooldownMap.delete(modelName)
}

function clearAllModelCooldowns() {
  modelCooldownMap.clear()
}

// Backward-compatible cooldown view so existing tests/callers inspecting dailyExhaustedModels continue working
const dailyExhaustedModels = {
  has: (modelName) => Boolean(getModelCooldownState(modelName)),
  add: (modelName) => {
    setModelCooldown(modelName, { type: 'DAILY_QUOTA_EXHAUSTED', reason: 'Marked daily quota exhausted' })
    return dailyExhaustedModels
  },
  delete: (modelName) => modelCooldownMap.delete(modelName),
  clear: () => modelCooldownMap.clear(),
  get size() {
    let active = 0
    for (const key of [...modelCooldownMap.keys()]) {
      if (getModelCooldownState(key)) active++
    }
    return active
  }
}

// In-flight active jobs registry for duplicate job protection and safe concurrency
const activeJobs = new Map()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ----------------------------------------------------
// EXISTING CORE ROUTES (Preserved 100%)
// ----------------------------------------------------

app.get('/', (req, res) => {
  res.send('App Notes Backend is Running!')
})

app.get('/api/health', (req, res) => {
  res.json({
    success: true,
    message: 'App Notes API is healthy!'
  })
})

app.post('/api/gemini/test', requireAuth, aiApiLimiter, async (req, res) => {
  const targetModel = req.body?.model || req.query?.model || PRIMARY_GEMINI_MODEL
  try {
    console.log(`Gemini request started for model: ${targetModel}...`)

    let response

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const timeoutPromise = new Promise((_, reject) => {
          setTimeout(() => reject(new Error(`Gemini (${targetModel}) request timed out after 30s`)), 30000)
        })

        const generatePromise = ai.models.generateContent({
          model: targetModel,
          contents: 'Reply with only: Gemini connection successful.'
        })

        response = await Promise.race([generatePromise, timeoutPromise])

        if (!response || !response.text) {
          throw new Error(`Gemini (${targetModel}) returned an empty response.`)
        }

        break

      } catch (error) {
        const classified = chunkEngine.classifyApiError(error)

        if (classified.type !== 'TEMPORARY_503' || attempt === 2) {
          throw error
        }

        console.log(`Gemini busy (${targetModel}). Retrying in 2s...`)
        await sleep(2000 * (attempt + 1))
      }
    }

    console.log(`Gemini response received from ${targetModel}!`)

    res.json({
      success: true,
      model: targetModel,
      message: response.text
    })

  } catch (error) {
    console.error('Gemini API Error:', error.message)
    const classified = chunkEngine.classifyApiError(error)
    const statusCode = classified.type === 'DAILY_QUOTA_EXHAUSTED' || classified.type === 'RATE_LIMIT_429' ? 429 : (classified.type === 'TEMPORARY_503' ? 503 : 500)

    res.status(statusCode).json({
      success: false,
      model: targetModel,
      type: classified.type,
      isDailyExhausted: classified.isDailyExhausted || false,
      message: error.message
    })
  }
})

app.post('/api/youtube/validate', (req, res) => {
  const { url } = req.body

  if (!url) {
    return res.status(400).json({
      success: false,
      message: 'YouTube URL is required.'
    })
  }

  try {
    const videoUrl = new URL(url)

    const allowedHosts = [
      'youtube.com',
      'www.youtube.com',
      'm.youtube.com',
      'youtu.be'
    ]

    if (!allowedHosts.includes(videoUrl.hostname)) {
      throw new Error('Invalid YouTube URL')
    }

    let videoId = ''

    if (videoUrl.hostname === 'youtu.be') {
      videoId = videoUrl.pathname.slice(1).split('/')[0] || ''
    } else if (videoUrl.pathname.startsWith('/shorts/')) {
      videoId = videoUrl.pathname.split('/')[2] || ''
    } else if (videoUrl.pathname.startsWith('/live/')) {
      videoId = videoUrl.pathname.split('/')[2] || ''
    } else if (videoUrl.pathname.startsWith('/embed/')) {
      videoId = videoUrl.pathname.split('/')[2] || ''
    } else {
      videoId = videoUrl.searchParams.get('v') || ''
    }

    if (videoId.includes('?')) {
      videoId = videoId.split('?')[0]
    }
    if (videoId.includes('&')) {
      videoId = videoId.split('&')[0]
    }

    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
      throw new Error('Invalid video ID')
    }

    res.json({
      success: true,
      message: 'YouTube link is valid!',
      videoId
    })

  } catch (error) {
    res.status(400).json({
      success: false,
      message: 'Please enter a valid YouTube video link.'
    })
  }
})

app.post('/api/youtube/info', async (req, res) => {
  console.log('YouTube Info API route reached!')
  const { videoId } = req.body

  if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid YouTube video ID.'
    })
  }

  try {
    const videoUrl = `https://www.youtube.com/watch?v=${videoId}`

    const response = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`
    )

    if (!response.ok) {
      throw new Error('Video information unavailable.')
    }

    const data = await response.json()

    res.json({
      success: true,
      title: data.title,
      channel: data.author_name,
      thumbnail: data.thumbnail_url
    })

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Could not fetch video information.'
    })
  }
})

app.post('/api/youtube/auto-transcript', async (req, res) => {
  await runOptionalAuth(req, res)
  if (res.headersSent) return

  const { videoId, language, forceRefresh } = req.body || {}

  if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).json({
      success: false,
      errorCode: 'INVALID_VIDEO_ID',
      message: 'Invalid YouTube video ID.'
    })
  }

  try {
    const result = await transcriptService.fetchAutoTranscript(videoId, {
      userId: req.user?.id || null,
      accessToken: req.accessToken || null,
      cacheBaseDir: CACHE_BASE_DIR,
      language: validateLanguage(language),
      forceRefresh: forceRefresh === true
    })
    return res.json(result)
  } catch (error) {
    const status = Number(error?.status) || 500
    return res.status(status).json({
      success: false,
      errorCode: error?.errorCode || 'TRANSCRIPT_FETCH_FAILED',
      manualPasteRecommended: error?.manualPasteRecommended !== false,
      message: error?.message || 'Transcript is unavailable for this video. You can paste the transcript manually in the box below.'
    })
  }
})

// Authenticated user-scoped persistent transcript cache retrieval
app.get('/api/youtube/transcript/:videoId', requireAuth, async (req, res) => {
  const { videoId } = req.params || {}
  if (!videoId || !/^[a-zA-Z0-9_-]{1,128}$/.test(videoId)) {
    return res.status(400).json({
      success: false,
      errorCode: 'INVALID_VIDEO_ID',
      message: 'Invalid videoId format.'
    })
  }

  try {
    const cached = await transcriptService.getCachedTranscriptRecord({
      videoId,
      userId: req.user.id,
      accessToken: req.accessToken,
      cacheBaseDir: CACHE_BASE_DIR
    })

    if (!cached) {
      return res.status(404).json({
        success: false,
        cached: false,
        persisted: false,
        errorCode: 'TRANSCRIPT_CACHE_MISS',
        message: 'No saved transcript found in cache for this lecture.'
      })
    }

    return res.json({
      success: true,
      cached: true,
      persisted: true,
      storageMode: cached.storageMode,
      source: cached.source || 'cache',
      language: cached.language || 'english',
      languagesUsed: cached.languagesUsed || [cached.language || 'english'],
      filename: cached.filename || null,
      updatedAt: cached.updatedAt || null,
      transcript: cached.transcript,
      segments: cached.segments || [],
      hasTimestamps: Boolean(cached.hasTimestamps),
      totalDuration: cached.totalDuration || 0,
      wordCount: cached.wordCount || cached.transcript.trim().split(/\s+/).length,
      message: 'Transcript loaded from persistent cache!'
    })
  } catch (err) {
    return sendStorageError(res, err, 503)
  }
})

// Authenticated user-scoped persistent transcript save (manual paste or edited text)
app.post('/api/youtube/transcript/save', requireAuth, async (req, res) => {
  const { videoId, transcript, segments, language, source } = req.body || {}
  if (!videoId || !/^[a-zA-Z0-9_-]{1,128}$/.test(videoId)) {
    return res.status(400).json({
      success: false,
      errorCode: 'INVALID_VIDEO_ID',
      message: 'Valid videoId is required to save transcript.'
    })
  }

  try {
    const saved = await transcriptService.saveCachedTranscriptRecord({
      videoId,
      userId: req.user.id,
      accessToken: req.accessToken,
      transcript,
      segments,
      language: validateLanguage(language),
      source: source || 'manual_paste',
      cacheBaseDir: CACHE_BASE_DIR
    })

    return res.json({
      success: true,
      cached: false,
      persisted: true,
      storageMode: saved.storageMode,
      source: saved.source,
      language: saved.language,
      languagesUsed: saved.languagesUsed,
      transcript: saved.transcript,
      segments: saved.segments,
      hasTimestamps: saved.hasTimestamps,
      totalDuration: saved.totalDuration,
      wordCount: saved.wordCount,
      updatedAt: saved.updatedAt,
      message: 'Transcript saved to persistent storage!'
    })
  } catch (err) {
    if (err?.status && err?.errorCode) {
      return res.status(err.status).json({
        success: false,
        persisted: false,
        errorCode: err.errorCode,
        message: err.message
      })
    }
    return sendStorageError(res, err, 503)
  }
})

// Authenticated user-scoped subtitle file upload (.srt, .vtt, .txt)
app.post('/api/youtube/transcript/upload', requireAuth, (req, res, next) => {
  subtitleUpload.single('subtitleFile')(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({
          success: false,
          persisted: false,
          errorCode: 'SUBTITLE_FILE_TOO_LARGE',
          message: `Subtitle file exceeds the maximum permitted size of ${transcriptService.MAX_SUBTITLE_FILE_BYTES / (1024 * 1024)} MB.`
        })
      }
      return res.status(400).json({
        success: false,
        persisted: false,
        errorCode: err.errorCode || 'INVALID_SUBTITLE_FILE',
        message: err.message || 'Invalid subtitle upload.'
      })
    }
    next()
  })
}, async (req, res) => {
  const { videoId, language } = req.body || {}
  if (!videoId || !/^[a-zA-Z0-9_-]{1,128}$/.test(videoId)) {
    return res.status(400).json({
      success: false,
      persisted: false,
      errorCode: 'INVALID_VIDEO_ID',
      message: 'Valid videoId is required for subtitle upload.'
    })
  }

  if (!req.file || !req.file.buffer) {
    return res.status(400).json({
      success: false,
      persisted: false,
      errorCode: 'INVALID_SUBTITLE_FILE',
      message: 'Please choose a .srt, .vtt, or .txt subtitle file to upload.'
    })
  }

  try {
    const parsedFile = transcriptService.parseSubtitleFileContent({
      filename: req.file.originalname,
      buffer: req.file.buffer
    })

    const saved = await transcriptService.saveCachedTranscriptRecord({
      videoId,
      userId: req.user.id,
      accessToken: req.accessToken,
      transcript: parsedFile.transcript,
      segments: parsedFile.segments,
      language: validateLanguage(language),
      source: 'subtitle_upload',
      filename: parsedFile.filename,
      cacheBaseDir: CACHE_BASE_DIR
    })

    return res.json({
      success: true,
      cached: false,
      persisted: true,
      storageMode: saved.storageMode,
      source: 'subtitle_upload',
      filename: parsedFile.filename,
      extension: parsedFile.extension,
      language: saved.language,
      languagesUsed: saved.languagesUsed,
      transcript: saved.transcript,
      segments: saved.segments,
      hasTimestamps: saved.hasTimestamps,
      totalDuration: saved.totalDuration,
      wordCount: saved.wordCount,
      updatedAt: saved.updatedAt,
      message: `Subtitle file (${parsedFile.filename}) parsed and saved!`
    })
  } catch (err) {
    if (err?.status && err?.errorCode) {
      return res.status(err.status).json({
        success: false,
        persisted: false,
        errorCode: err.errorCode,
        message: err.message
      })
    }
    return sendStorageError(res, err, 503)
  }
})

app.post('/api/youtube/transcript', async (req, res) => {
  await runOptionalAuth(req, res)
  if (res.headersSent) return

  const { transcript, segments, videoId, language } = req.body || {}

  const parsed = chunkEngine.parseTranscriptInput(segments && segments.length > 0 ? segments : transcript)

  if (!parsed.text) {
    return res.status(400).json({
      success: false,
      message: 'Please provide a video transcript.'
    })
  }

  if (parsed.text.length > 2000000) {
    return res.status(400).json({
      success: false,
      message: 'Transcript is too long (maximum 2,000,000 characters).'
    })
  }

  let persisted = false
  let storageMode = null
  if (req.user?.id && videoId && /^[a-zA-Z0-9_-]{1,128}$/.test(videoId)) {
    try {
      const saved = await transcriptService.saveCachedTranscriptRecord({
        videoId,
        userId: req.user.id,
        accessToken: req.accessToken || null,
        transcript: parsed.text,
        segments: parsed.segments,
        language: validateLanguage(language),
        source: 'manual_paste',
        cacheBaseDir: CACHE_BASE_DIR
      })
      persisted = Boolean(saved.persisted)
      storageMode = saved.storageMode || null
    } catch (_) {
      persisted = false
    }
  }

  res.json({
    success: true,
    persisted,
    storageMode,
    message: persisted
      ? 'Transcript received and saved to persistent storage!'
      : 'Transcript received successfully!',
    transcript: parsed.text,
    segments: parsed.segments,
    hasTimestamps: parsed.hasTimestamps,
    totalDuration: parsed.totalDuration,
    wordCount: parsed.text.trim().split(/\s+/).length
  })
})

// ----------------------------------------------------
// AI MODEL EXECUTORS & ROBUST FAILOVER PIPELINE
// Priority: Gemini 3.8 Flash -> Gemini 3.5 Flash -> Gemini 3.5 Flash Lite -> Gemini 3.1 Flash Lite -> Ollama gemma3:1b
// ----------------------------------------------------

/**
 * Call a specific Gemini model with:
 * - Timestamped cooldown gating (never permanently locks out models across resets)
 * - Real AbortController cancellation passed to @google/genai config.abortSignal + httpOptions.timeout
 * - Configurable timeout per stage (90s chunks / 110s synthesis default) + 1 controlled timeout retry
 * - Exponential backoff + jitter on HTTP 503 UNAVAILABLE without wasting scarce Free Tier quota
 * - Controlled RPM 429 wait (respecting Google retryDelay when short)
 * - Zero retries on permanent errors (400/401/403/404) or daily quota exhaustion
 */
async function callGeminiModelWithBackoff(modelName, prompt, onRetry = null, options = {}) {
  const activeCooldown = getModelCooldownState(modelName)
  if (activeCooldown) {
    console.warn(`[Gemini] Skipping ${modelName}: in ${activeCooldown.type} cooldown until ${activeCooldown.exhaustedUntilIso}.`)
    throw {
      model: modelName,
      type: activeCooldown.type,
      httpStatus: activeCooldown.httpStatus || 429,
      isDailyExhausted: activeCooldown.type === 'DAILY_QUOTA_EXHAUSTED',
      cooldownUntil: activeCooldown.exhaustedUntilIso,
      attempts: 0,
      message: `Model ${modelName} is in cooldown until ${activeCooldown.exhaustedUntilIso}.`
    }
  }

  const effectiveTimeoutMs = Math.max(20, Number(options.timeoutMs) || DEFAULT_GEMINI_CHUNK_TIMEOUT_MS)
  const max503Retries = options.max503Retries !== undefined ? Number(options.max503Retries) : 2
  const maxTimeoutRetries = options.maxTimeoutRetries !== undefined ? Number(options.maxTimeoutRetries) : 1
  const maxRpmRetries = options.maxRpmRetries !== undefined ? Number(options.maxRpmRetries) : 1
  const maxTotalRetries = options.maxTotalRetries !== undefined ? Number(options.maxTotalRetries) : 2
  const base503DelayMs = options.base503DelayMs !== undefined ? Number(options.base503DelayMs) : 3000
  const jitterMaxMs = options.jitterMaxMs !== undefined ? Number(options.jitterMaxMs) : 750
  const timeoutRetryDelayMs = options.timeoutRetryDelayMs !== undefined ? Number(options.timeoutRetryDelayMs) : 1500
  const maxRpmWaitMs = options.maxRpmWaitMs !== undefined ? Number(options.maxRpmWaitMs) : 20000

  let totalRetriesUsed = 0
  let unavailableRetriesUsed = 0
  let timeoutRetriesUsed = 0
  let rpmRetriesUsed = 0
  let attemptCount = 0
  const attemptHistory = []

  while (true) {
    attemptCount++
    const abortController = new AbortController()
    let timeoutHandle = null
    let didTimeOut = false

    try {
      console.log(`[Gemini] Calling model ${modelName} (attempt ${attemptCount}, timeout ${effectiveTimeoutMs}ms)...`)

      const timeoutPromise = new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => {
          didTimeOut = true
          const timeoutErr = new Error(`Gemini (${modelName}) request timed out after ${Math.round(effectiveTimeoutMs / 1000)}s`)
          timeoutErr.name = 'AbortError'
          timeoutErr.isTimeout = true
          abortController.abort(timeoutErr)
          reject(timeoutErr)
        }, effectiveTimeoutMs)
      })

      const rawContents = (typeof prompt === 'object' && prompt !== null && prompt.contents) ? prompt.contents : prompt
      const baseConfig = (typeof prompt === 'object' && prompt !== null && prompt.config) ? prompt.config : {}
      const requestConfig = {
        ...baseConfig,
        abortSignal: abortController.signal,
        httpOptions: {
          ...(baseConfig.httpOptions || {}),
          timeout: effectiveTimeoutMs
        }
      }

      const generatePromise = ai.models.generateContent({
        model: modelName,
        contents: rawContents,
        config: requestConfig
      })

      const response = await Promise.race([generatePromise, timeoutPromise])

      if (!response || !response.text) {
        throw new Error(`Gemini (${modelName}) returned an empty response.`)
      }

      attemptHistory.push({
        attempt: attemptCount,
        model: modelName,
        httpStatus: 200,
        errorType: null,
        message: null
      })

      if (Array.isArray(options.diagnosticsTrace)) {
        options.diagnosticsTrace.push(attemptHistory[attemptHistory.length - 1])
      }

      return response.text
    } catch (error) {
      if (didTimeOut && !error?.isTimeout) {
        error.isTimeout = true
      }

      const classified = chunkEngine.classifyApiError(error)
      const sanitizedMsg = sanitizeDiagnosticMessage(error?.message || classified.reason)
      console.error(`[Gemini] Model ${modelName} attempt ${attemptCount} error (${classified.type}, HTTP ${classified.httpStatus}):`, sanitizedMsg)

      attemptHistory.push({
        attempt: attemptCount,
        model: modelName,
        httpStatus: classified.httpStatus || 500,
        errorType: classified.type,
        message: sanitizedMsg
      })

      if (Array.isArray(options.diagnosticsTrace)) {
        options.diagnosticsTrace.push(attemptHistory[attemptHistory.length - 1])
      }

      // 1. Daily Quota Exhaustion: put model on timestamped cooldown and failover immediately (0 retries)
      if (classified.type === 'DAILY_QUOTA_EXHAUSTED' || classified.isDailyExhausted) {
        const cooldownEntry = setModelCooldown(modelName, {
          retryDelayMs: classified.retryDelayMs !== undefined ? classified.retryDelayMs : classified.suggestedWaitMs,
          type: 'DAILY_QUOTA_EXHAUSTED',
          reason: classified.reason,
          httpStatus: 429
        })
        console.warn(`[Gemini] Daily quota exhausted on ${modelName}. Cooldown set until ${cooldownEntry.exhaustedUntilIso} and failing over.`)
        throw {
          model: modelName,
          type: classified.type,
          httpStatus: 429,
          isDailyExhausted: true,
          cooldownUntil: cooldownEntry.exhaustedUntilIso,
          attempts: attemptCount,
          attemptHistory,
          message: classified.reason
        }
      }

      // 2. Permanent Errors (400 / 401 / 403 / 404): never retry
      if (
        classified.type === 'MODEL_UNSUPPORTED' ||
        classified.type === 'PERMISSION_DENIED' ||
        classified.type === 'INVALID_ARGUMENT'
      ) {
        console.warn(`[Gemini] Model ${modelName} failed with permanent ${classified.type} (HTTP ${classified.httpStatus}). Skipping retries.`)
        throw {
          model: modelName,
          type: classified.type,
          httpStatus: classified.httpStatus,
          attempts: attemptCount,
          attemptHistory,
          message: classified.reason
        }
      }

      // 3. Controlled Request Timeout Retry (at most 1 retry)
      if (classified.type === 'REQUEST_TIMEOUT' && timeoutRetriesUsed < maxTimeoutRetries && totalRetriesUsed < maxTotalRetries) {
        timeoutRetriesUsed++
        totalRetriesUsed++
        const delay = Math.max(0, timeoutRetryDelayMs)
        console.log(`[Gemini] Model ${modelName} timed out. Performing controlled timeout retry after ${delay}ms...`)
        if (typeof onRetry === 'function') {
          onRetry({
            attempt: totalRetriesUsed,
            maxRetries: maxTotalRetries,
            delayMs: delay,
            modelName,
            httpStatus: classified.httpStatus,
            errorType: classified.type,
            reason: classified.reason
          })
        }
        if (delay > 0) await sleep(delay)
        continue
      }

      // 4. Temporary 503 Service Overload: exponential backoff + bounded jitter
      if (classified.type === 'TEMPORARY_503' && unavailableRetriesUsed < max503Retries && totalRetriesUsed < maxTotalRetries) {
        const expDelay = base503DelayMs * Math.pow(2, unavailableRetriesUsed)
        const jitter = jitterMaxMs > 0 ? Math.floor(Math.random() * jitterMaxMs) : 0
        const delay = Math.round(expDelay + jitter)
        unavailableRetriesUsed++
        totalRetriesUsed++
        console.log(`[Gemini] Model ${modelName} 503 high demand. Backing off ${delay}ms before retry...`)
        if (typeof onRetry === 'function') {
          onRetry({
            attempt: totalRetriesUsed,
            maxRetries: maxTotalRetries,
            delayMs: delay,
            modelName,
            httpStatus: 503,
            errorType: classified.type,
            reason: classified.reason
          })
        }
        if (delay > 0) await sleep(delay)
        continue
      }

      // 5. Temporary 429 RPM/TPM Rate Limit: respect short Google retryDelay (<= 20s) once, else brief cooldown & failover
      if (classified.type === 'RATE_LIMIT_429') {
        if (classified.retryable && rpmRetriesUsed < maxRpmRetries && totalRetriesUsed < maxTotalRetries) {
          const delay = Math.min(Math.max(100, classified.suggestedWaitMs || 5000), maxRpmWaitMs)
          rpmRetriesUsed++
          totalRetriesUsed++
          console.log(`[Gemini] Model ${modelName} 429 rate limit. Waiting ${delay}ms per retryDelay before retry...`)
          if (typeof onRetry === 'function') {
            onRetry({
              attempt: totalRetriesUsed,
              maxRetries: maxTotalRetries,
              delayMs: delay,
              modelName,
              httpStatus: 429,
              errorType: classified.type,
              reason: classified.reason
            })
          }
          await sleep(delay)
          continue
        }

        const rpmCooldown = setModelCooldown(modelName, {
          retryDelayMs: classified.suggestedWaitMs,
          type: 'RATE_LIMIT_429',
          reason: classified.reason,
          httpStatus: 429
        })
        throw {
          model: modelName,
          type: classified.type,
          httpStatus: 429,
          isDailyExhausted: false,
          cooldownUntil: rpmCooldown.exhaustedUntilIso,
          attempts: attemptCount,
          attemptHistory,
          message: classified.reason
        }
      }

      throw {
        model: modelName,
        type: classified.type,
        httpStatus: classified.httpStatus || 500,
        attempts: attemptCount,
        attemptHistory,
        message: sanitizedMsg
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
    }
  }
}

/**
 * Calls Local Ollama with safety guards:
 * - Divides text into conservative sub-chunks (~5,500 chars max) via chunkEngine.createOllamaSubChunks
 * - Enforces num_ctx: 4096 ceiling for RTX 2050 (4GB VRAM)
 * - Processes sub-chunks sequentially to prevent memory exhaustion
 * - Aggregates sub-chunk results into a complete response
 */
async function callOllamaWithSubChunks(text, mode = 'extract', meta = {}) {
  console.log(`[Ollama] Processing text (${text.length} chars) using ${OLLAMA_MODEL} (mode: ${mode})...`)

  // Divide into conservative sub-chunks that strictly fit within num_ctx: 4096
  const subChunks = chunkEngine.createOllamaSubChunks(text)
  console.log(`[Ollama] Text divided into ${subChunks.length} conservative sub-chunk(s) (~5500 chars max each)`)

  const subjectProfile = (meta && meta.subjectProfile)
    || chunkEngine.analyzeSourceSubjectProfile({ title: meta.title || '', text })

  const subResults = []

  const targetLanguage = validateLanguage(meta.language)
  const isHinglish = targetLanguage === 'hinglish'
  const languageDirective = isHinglish
    ? 'in conversational Hinglish (Roman English alphabet only, NO Devanagari script; keep technical terms in English)'
    : 'in clear, authoritative academic English'

  for (const sub of subChunks) {
    console.log(`[Ollama] Processing sub-chunk ${sub.subIndex + 1}/${sub.totalSubs} (${sub.text.length} chars)...`)

    let prompt
    if (mode === 'extract') {
      const subjectRule = subjectProfile.allowProgrammingCode
        ? '- Practical Examples: Examples or code taught in this section'
        : `- Practical Examples: Subject-authentic equations, structures, reactions, timelines, or numerical examples (strictly NO Java/Python code for ${subjectProfile.domain})`
      prompt = `You are an expert tutor creating study notes.
${chunkEngine.buildSubjectGuidanceBlock(subjectProfile)}

Extract all key concepts, definitions, formulas, and lecture-relevant examples from this lecture transcript section ${languageDirective}:

=== INVENTORY ===
[TOPICS]: Key topic names covered here
[DEFINITIONS]: Defined terms
[FORMULAS]: Chemical or mathematical formulas/equations (or None)
[EXAMPLES]: Worked examples or demonstrations from lecture (or None; do not invent code)

=== SECTION_NOTES ===
### Section Notes:
- Key Concepts: Clear explanations ${isHinglish ? 'in Hinglish' : 'in English'}
- Definitions: Term meanings ${isHinglish ? 'in English and Hinglish' : 'in clear English'}
- Formulas & Rules: Exact chemical, physical, or mathematical rules mentioned
${subjectRule}

Transcript Section:
${sub.text}`
    } else if (mode === 'synthesize') {
      const bodyGuidance = subjectProfile.allowProgrammingCode
        ? 'Sequential detailed topic coverage with clear paragraphs, formulas ($$...$$), lecture-taught code, and tables where relevant.'
        : `Sequential detailed topic coverage with clear paragraphs, subject-appropriate formulas ($$...$$), diagrams, and tables only where relevant (strictly NO programming code for ${subjectProfile.domain}).`
      prompt = `You are an expert academic tutor.
${chunkEngine.buildSubjectGuidanceBlock(subjectProfile)}

Synthesize the following lecture notes into structured study notes ${languageDirective}:
# ${meta.title || 'Study Notes'}

## Overview
Concise introductory context and motivation.

## Lecture Topics & Detailed Notes
${bodyGuidance}

## Summary & Key Takeaways
Consolidated revision points and subject-appropriate Markdown comparison table (only if concepts are compared).

Chapter Notes:
${sub.text}`
    } else {
      prompt = sub.text
    }

    const response = await fetch(OLLAMA_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        prompt: prompt,
        stream: false,
        options: {
          num_ctx: chunkEngine.OLLAMA_NUM_CTX,
          temperature: 0.2
        }
      }),
      signal: AbortSignal.timeout(180000)
    })

    if (!response.ok) {
      const errText = await response.text()
      throw new Error(`Ollama returned HTTP ${response.status}: ${errText}`)
    }

    const data = await response.json()
    if (!data.response) {
      throw new Error('Ollama returned empty response.')
    }

    subResults.push(data.response.trim())
  }

  // If single sub-chunk, return as-is
  if (subResults.length === 1) {
    return subResults[0]
  }

  // If multiple sub-chunks, combine them cleanly
  return subResults.join('\n\n')
}

/**
 * Universal Multi-Model Fallback Dispatcher
 * Exact Priority:
/**
 * Universal Multi-Model Fallback Dispatcher
 * Exact Priority:
 * 1. Gemini 3.8 Flash (gemini-3.8-flash)
 * 2. Gemini 3.5 Flash (gemini-3.5-flash)
 * 3. Gemini 3.5 Flash Lite (gemini-3.5-flash-lite)
 * 4. Gemini 3.1 Flash Lite (gemini-3.1-flash-lite)
 * 5. Local Ollama (gemma3:1b)
 */
async function executeWithFallbackHierarchy({
  geminiPromptBuilder,
  ollamaExecutor,
  stageName = 'Task',
  onEvent = null,
  timeoutMs = DEFAULT_GEMINI_CHUNK_TIMEOUT_MS,
  diagnosticsCollector = null,
  backoffOptions = {}
}) {
  const geminiModels = [PRIMARY_GEMINI_MODEL, ...BACKUP_GEMINI_MODELS]
  const modelErrors = []
  const diagnosticsTrace = []
  let totalAttempts = 0
  let lastErrorType = null
  let lastHttpStatus = null
  let primaryCooldownUntil = null
  let primaryFallbackReason = null

  for (let idx = 0; idx < geminiModels.length; idx++) {
    const model = geminiModels[idx]
    const cooldownState = getModelCooldownState(model)
    if (cooldownState) {
      console.log(`[AI Hierarchy] [${stageName}] Skipping ${model} (cooldown active until ${cooldownState.exhaustedUntilIso})`)
      modelErrors.push({ model, error: `${cooldownState.type} (cooldown until ${cooldownState.exhaustedUntilIso})` })
      diagnosticsTrace.push({
        attempt: 0,
        model,
        httpStatus: cooldownState.httpStatus || 429,
        errorType: cooldownState.type,
        skippedDueToCooldown: true,
        cooldownUntil: cooldownState.exhaustedUntilIso,
        message: cooldownState.reason
      })
      if (model === PRIMARY_GEMINI_MODEL) {
        primaryCooldownUntil = cooldownState.exhaustedUntilIso
        lastErrorType = cooldownState.type
        lastHttpStatus = cooldownState.httpStatus || 429
        primaryFallbackReason = `${model} in ${cooldownState.type} cooldown until ${cooldownState.exhaustedUntilIso}`
      }
      continue
    }

    try {
      console.log(`[AI Hierarchy] [${stageName}] Attempting with Gemini model: ${model}`)
      if (typeof onEvent === 'function') {
        onEvent('model_selected', {
          modelName: model,
          stage: stageName,
          message: `Attempting with Gemini model: ${model}`
        })
      }

      const prompt = geminiPromptBuilder(model)
      const perModelTrace = []
      const text = await callGeminiModelWithBackoff(
        model,
        prompt,
        (retryData) => {
          if (typeof onEvent === 'function') {
            onEvent('retry_started', {
              modelName: retryData.modelName,
              attempt: retryData.attempt,
              maxRetries: retryData.maxRetries,
              delayMs: retryData.delayMs,
              httpStatus: retryData.httpStatus,
              errorType: retryData.errorType,
              reason: retryData.reason,
              message: `Retrying ${retryData.modelName} in ${retryData.delayMs}ms (attempt ${retryData.attempt}/${retryData.maxRetries})...`
            })
          }
        },
        {
          ...backoffOptions,
          timeoutMs: backoffOptions.timeoutMs !== undefined ? backoffOptions.timeoutMs : timeoutMs,
          stageName,
          diagnosticsTrace: perModelTrace
        }
      )

      diagnosticsTrace.push(...perModelTrace)
      totalAttempts += perModelTrace.length || 1
      console.log(`[AI Hierarchy] [${stageName}] Succeeded with Gemini model: ${model}`)

      const stageDiagnostic = {
        stage: stageName,
        requestedModel: PRIMARY_GEMINI_MODEL,
        actualModel: model,
        provider: 'Gemini',
        attempts: totalAttempts,
        httpStatus: lastHttpStatus || 200,
        finalHttpStatus: 200,
        errorType: lastErrorType,
        fallbackReason: model === PRIMARY_GEMINI_MODEL ? null : (primaryFallbackReason || `${PRIMARY_GEMINI_MODEL} failed prior to ${model}`),
        cooldownUntil: primaryCooldownUntil,
        attemptDetails: diagnosticsTrace,
        timestamp: new Date().toISOString()
      }
      if (Array.isArray(diagnosticsCollector)) {
        diagnosticsCollector.push(stageDiagnostic)
      }

      return {
        provider: 'Gemini',
        model: model,
        text: text,
        diagnostics: stageDiagnostic
      }
    } catch (err) {
      const errHistory = Array.isArray(err?.attemptHistory) ? err.attemptHistory : []
      if (errHistory.length > 0) {
        diagnosticsTrace.push(...errHistory)
      }
      totalAttempts += err?.attempts || errHistory.length || 1
      const errMsg = sanitizeDiagnosticMessage(err?.message || String(err))
      lastErrorType = err?.type || lastErrorType || 'GENERAL_ERROR'
      lastHttpStatus = err?.httpStatus || lastHttpStatus || 500
      if (model === PRIMARY_GEMINI_MODEL) {
        primaryFallbackReason = errMsg
        if (err?.cooldownUntil) primaryCooldownUntil = err.cooldownUntil
      }

      console.warn(`[AI Hierarchy] [${stageName}] Gemini model ${model} failed:`, errMsg)
      modelErrors.push({ model, error: errMsg })

      const nextModel = geminiModels[idx + 1] || OLLAMA_MODEL
      if (typeof onEvent === 'function') {
        onEvent('model_fallback', {
          fromModel: model,
          toModel: nextModel,
          httpStatus: lastHttpStatus,
          errorType: lastErrorType,
          cooldownUntil: err?.cooldownUntil || null,
          reason: errMsg || 'Model call failed or quota exhausted',
          message: `Model ${model} unavailable. Falling back to ${nextModel}...`
        })
      }
      // Proceed to next backup Gemini model
    }
  }

  // All Gemini models failed or exhausted -> Fall back to local Ollama
  console.log(`[AI Hierarchy] [${stageName}] All Gemini models unavailable. Falling back to Ollama (${OLLAMA_MODEL})...`)
  if (typeof onEvent === 'function') {
    onEvent('model_selected', {
      modelName: OLLAMA_MODEL,
      stage: stageName,
      message: `Falling back to local Ollama (${OLLAMA_MODEL})...`
    })
  }

  try {
    totalAttempts++
    const text = await ollamaExecutor()
    console.log(`[AI Hierarchy] [${stageName}] Succeeded with Local Ollama (${OLLAMA_MODEL})!`)

    const stageDiagnostic = {
      stage: stageName,
      requestedModel: PRIMARY_GEMINI_MODEL,
      actualModel: OLLAMA_MODEL,
      provider: 'Ollama',
      attempts: totalAttempts,
      httpStatus: lastHttpStatus || 503,
      finalHttpStatus: 200,
      errorType: lastErrorType,
      fallbackReason: primaryFallbackReason || 'All Gemini models failed or in cooldown',
      cooldownUntil: primaryCooldownUntil,
      attemptDetails: diagnosticsTrace,
      timestamp: new Date().toISOString()
    }
    if (Array.isArray(diagnosticsCollector)) {
      diagnosticsCollector.push(stageDiagnostic)
    }

    return {
      provider: 'Ollama',
      model: OLLAMA_MODEL,
      text: text,
      diagnostics: stageDiagnostic
    }
  } catch (ollamaErr) {
    const geminiSummary = modelErrors.map(e => `${e.model}: ${e.error}`).join(' | ')
    const failDiagnostic = {
      stage: stageName,
      requestedModel: PRIMARY_GEMINI_MODEL,
      actualModel: null,
      provider: null,
      attempts: totalAttempts,
      httpStatus: lastHttpStatus || 503,
      errorType: lastErrorType || 'ALL_PROVIDERS_FAILED',
      fallbackReason: sanitizeDiagnosticMessage(geminiSummary),
      cooldownUntil: primaryCooldownUntil,
      attemptDetails: diagnosticsTrace,
      timestamp: new Date().toISOString()
    }
    if (Array.isArray(diagnosticsCollector)) {
      diagnosticsCollector.push(failDiagnostic)
    }
    console.error(`[AI Hierarchy] [${stageName}] Local Ollama backup failed:`, ollamaErr.message)
    throw new Error(`All AI providers failed. [Gemini: ${geminiSummary}] [Ollama: ${ollamaErr.message}]`)
  }
}

/**
 * Normalizes and validates notes language selection.
 * Default: 'english'. Supported: 'english', 'hinglish'.
 */
function validateLanguage(lang) {
  if (!lang || typeof lang !== 'string') return 'english'
  const clean = lang.trim().toLowerCase()
  if (clean === 'hinglish') return 'hinglish'
  if (clean === 'english' || clean === 'en') return 'english'
  return 'english'
}

/**
 * Single-chunk master prompt builder (Phase 9B Deep Lecture Reconstruction)
 */
function buildSingleChunkMasterPrompt(transcriptText, title = 'Lecture Study Notes', language = 'english', options = {}) {
  const subjectProfile = (options && options.subjectProfile)
    || chunkEngine.analyzeSourceSubjectProfile({ title, text: transcriptText })
  const langConfig = chunkEngine.getLanguageInstructions(language, { subjectProfile })
  const subjectBlock = chunkEngine.buildSubjectGuidanceBlock(subjectProfile)

  const fidelityRule = subjectProfile.allowProgrammingCode
    ? '- Prioritize actual teacher explanations, board/slide work, dry runs, exact traversal sequences, and classroom ordering based on the transcript and available visual evidence. Keep adjacency lists consistent with dry-run table neighbor ordering.'
    : '- Prioritize actual teacher explanations, board/slide work, timelines, geographical processes, chemical/molecular structures, equations, derivations, biological processes, and classroom sequence strictly grounded in the transcript and available visual evidence.'

  const topicBodyInstruction = subjectProfile.allowProgrammingCode
    ? '(Explain the concept thoroughly in natural paragraphs grounded in the transcript and visual evidence. Include formulas, dry-run tables, diagrams, or lecture-taught code blocks ONLY where relevant — never force unused artifacts).'
    : `(Explain the concept thoroughly in natural paragraphs grounded in the transcript and visual evidence. Include subject-appropriate formulas, timelines, geographical processes, structural/process diagrams, tables, or worked examples ONLY where relevant — zero unrelated programming code).`

  const summaryTableGuidance = subjectProfile.domain === 'computer_science' && !subjectProfile.isMixedSubject
    ? 'When multiple algorithms or strategies are compared in the lecture (such as BFS vs. DFS), replace repetitive prose with a concise Markdown comparison table covering Data Structures, Tree Traversal Equivalents, Edge Classifications (e.g., Cross Edges vs. Back Edges), Backtracking / Expansion Behavior, and Time & Space Complexity ($\\mathcal{O}(V+E)$ vs. $\\mathcal{O}(V)$ sparse vs. $\\mathcal{O}(V^2)$ matrix/dense), followed by brief non-repetitive exam revision takeaways.'
    : 'When multiple concepts, compounds, reactions, biological processes, physical laws, theorems, historical events/timelines, geographical regions, or mixed-discipline frameworks are compared in the lecture, include a concise Markdown comparison table tailored strictly to the taught subject(s) (do NOT force a table if nothing is compared and do NOT insert unrelated CS complexity or programming tables), followed by brief high-yield exam revision takeaways.'

  return `You are an elite academic educator and master student creating exhaustive, university-grade lecture study notes from a YouTube video transcript.

CRITICAL INSTRUCTION: DO NOT PRODUCE A CONDENSED SUMMARY OR HIGH-LEVEL OUTLINE.
Your objective is full educational reconstruction: explain everything the instructor teaches so a student can master the entire lecture.

${subjectBlock}

${langConfig.extractionRules}

LECTURE FIDELITY & SOURCE ATTRIBUTION:
${fidelityRule}
- Ordinary lecture content is the default baseline. Label material directly from the transcript as [Lecture Content] where provenance distinction is necessary.
- If and ONLY if an incomplete explanation genuinely needs brief background clarification, keep it concise (at most 1–2 paragraphs), clearly label it as [AI Supplementary Explanation], and stay 100% inside the lecture's own subject (never add Java/Python/C++ code to non-programming topics).
- NEVER force an example into every supplementary topic. Include [AI-Generated Example] ONLY when strictly helpful and authentic to the subject.
- ZERO FABRICATION: Never claim an AI-generated example or diagram was demonstrated by the teacher. Never invent missing lecture facts.
- TIMESTAMP ANCHORS: Whenever [MM:SS] or [HH:MM:SS] markers appear in the transcript below, include accurate [MM:SS] citations next to major topic headings or key worked examples so students can jump straight to that moment in the lecture.

STRUCTURE OF THE NOTES:
# ${title}

## Overview
${langConfig.overviewInstruction}

## Lecture Topics & Detailed Notes
For EVERY substantive topic covered in the lecture (cover ALL topics in the sequence taught):

### [Topic Name in English]
${topicBodyInstruction}

## Summary & Key Takeaways
${summaryTableGuidance} Avoid duplicating explanations already covered in the lecture body.

YouTube Transcript:
${transcriptText}`;
}

// ----------------------------------------------------
// INTELLIGENT CHUNKED NOTES GENERATION PIPELINE (SHARED CORE)
// Used by both synchronous POST /generate-notes and streaming POST /generate-notes-stream
// ----------------------------------------------------

function buildScopedCacheKey(videoId, userId = null, language = 'english') {
  const safeVid = String(videoId || 'video').replace(/[^a-zA-Z0-9_-]/g, '_')
  const safeLang = validateLanguage(language)
  if (!userId) {
    return `${safeVid}__${safeLang}`
  }
  const safeUser = String(userId).replace(/[^a-zA-Z0-9_-]/g, '_')
  return `${safeUser}__${safeVid}__${safeLang}`
}

function buildScopedActiveJobKey(videoId, userId = null, language = 'english') {
  const safeVid = String(videoId || 'video').trim()
  const safeLang = validateLanguage(language)
  const safeUser = userId ? String(userId).trim() : 'anon'
  return `${safeUser}:${safeVid}:${safeLang}`
}

async function processNotesGenerationPipeline({ transcript, segments, videoId, videoTitle, language = 'english', userId = null, accessToken = null }, onEvent = null) {
  let activeManifest = null
  let lastValidProgress = 2
  let currentStage = 'initialization'
  const selectedLanguage = validateLanguage(language)
  const pipelineDiagnostics = []

  const emit = (type, data = {}) => {
    if (typeof data.progressPercentage === 'number') {
      lastValidProgress = Math.max(lastValidProgress, data.progressPercentage)
    }
    if (data.stage) {
      currentStage = data.stage
    }
    if (typeof onEvent === 'function') {
      try {
        onEvent(type, { ...data, language: selectedLanguage, timestamp: new Date().toISOString() })
      } catch (err) {
        console.warn(`[Pipeline] Failed to emit event ${type}:`, err.message)
      }
    }
  }

  // Polymorphically parse transcript (handles strings, structured segment arrays, or JSON)
  const parsed = chunkEngine.parseTranscriptInput(segments && segments.length > 0 ? segments : transcript)
  const rawTranscript = parsed.text

  // Ensure transcripts with identical text but different timestamps produce distinct identities
  const transcriptHash = parsed.hasTimestamps
    ? crypto.createHash('sha256').update(rawTranscript + '_temporal_' + parsed.temporalHash).digest('hex')
    : crypto.createHash('sha256').update(rawTranscript).digest('hex')

  const effectiveVideoId = (videoId && /^[a-zA-Z0-9_-]{6,64}$/.test(videoId))
    ? videoId
    : 'manual_' + transcriptHash.slice(0, 12)
  const cacheScopeId = buildScopedCacheKey(effectiveVideoId, userId, selectedLanguage)
  const displayTitle = videoTitle || 'Lecture Study Notes'
  const sourceSubjectProfile = chunkEngine.analyzeSourceSubjectProfile({ title: displayTitle, text: rawTranscript })

  try {
    emit('transcript_received', {
      videoId: effectiveVideoId,
      length: rawTranscript.length,
      transcriptHash,
      language: selectedLanguage,
      hasTimestamps: parsed.hasTimestamps,
      totalDuration: parsed.totalDuration,
      message: parsed.hasTimestamps
        ? `Transcript received (${rawTranscript.length} characters, ${parsed.totalDuration}s duration) in ${selectedLanguage}.`
        : `Transcript received (${rawTranscript.length} characters) in ${selectedLanguage}.`,
      progressPercentage: 5,
      stage: 'transcript'
    })

    // 1. Create intelligent sequential chunks covering 100% of the transcript with temporal mapping
    const chunks = chunkEngine.createIntelligentChunks(rawTranscript, { segments: parsed.segments })
    const charCoverage = chunkEngine.calculateCharacterCoverage(rawTranscript, chunks)
    console.log(`[Generate Notes] Transcript: ${rawTranscript.length} chars (hash: ${transcriptHash.slice(0, 8)}). Chunks: ${chunks.length}. Language: ${selectedLanguage}. Character Coverage: ${charCoverage.coveragePercent}% (zeroDropped: ${charCoverage.zeroDropped}), Timestamps: ${parsed.hasTimestamps}`)

    emit('chunking_started', {
      totalChunks: chunks.length,
      chunkSize: chunkEngine.DEFAULT_GEMINI_CHUNK_SIZE,
      overlap: chunkEngine.DEFAULT_GEMINI_CHUNK_OVERLAP,
      characterCoverage: charCoverage,
      hasTimestamps: parsed.hasTimestamps,
      totalDuration: parsed.totalDuration,
      language: selectedLanguage,
      message: `Divided transcript into ${chunks.length} intelligent chunk(s) with ${charCoverage.coveragePercent}% coverage for ${selectedLanguage} notes.`,
      progressPercentage: 10,
      stage: 'chunking'
    })

    // Check existing session manifest (user + language scoped) to verify if transcript, language, or prompt version changed
    const existingManifest = chunkEngine.getVideoManifest(CACHE_BASE_DIR, cacheScopeId)
    let isNewTranscript = false

    if (existingManifest) {
      if (existingManifest.transcriptHash && existingManifest.transcriptHash !== transcriptHash) {
        console.log(`[Manifest] Transcript changed for ${effectiveVideoId}. Old hash: ${existingManifest.transcriptHash.slice(0, 8)}, new hash: ${transcriptHash.slice(0, 8)}. Invalidating stale session cache.`)
        chunkEngine.clearVideoCache(CACHE_BASE_DIR, effectiveVideoId, userId)
        isNewTranscript = true
      } else if (existingManifest.language && existingManifest.language !== selectedLanguage) {
        console.log(`[Manifest] Language switched for ${effectiveVideoId} from ${existingManifest.language} to ${selectedLanguage}. Initiating fresh generation in ${selectedLanguage}.`)
        isNewTranscript = true
      } else if (existingManifest.promptVersion !== chunkEngine.PROMPT_VERSION) {
        console.log(`[Manifest] Prompt version updated (${existingManifest.promptVersion || 'unknown'} -> ${chunkEngine.PROMPT_VERSION}) for ${effectiveVideoId}. Invalidating stale prompt cache.`)
        chunkEngine.clearVideoCache(CACHE_BASE_DIR, cacheScopeId)
        isNewTranscript = true
      }
    }

    // Initialize or resume session manifest
    activeManifest = (existingManifest && !isNewTranscript)
      ? existingManifest
      : {
          videoId: effectiveVideoId,
          userId: userId || null,
          videoTitle: displayTitle,
          transcriptHash: transcriptHash,
          transcriptLength: rawTranscript.length,
          language: selectedLanguage,
          hasTimestamps: parsed.hasTimestamps,
          totalDuration: parsed.totalDuration,
          temporalHash: parsed.temporalHash,
          status: 'in_progress',
          totalChunks: chunks.length,
          chunkSize: chunkEngine.DEFAULT_GEMINI_CHUNK_SIZE,
          chunkOverlap: chunkEngine.DEFAULT_GEMINI_CHUNK_OVERLAP,
          promptVersion: chunkEngine.PROMPT_VERSION,
          completedChunks: [],
          failedChunks: [],
          chunkManifest: {},
          selectedModels: [],
          characterCoverage: charCoverage,
          topicCoverage: null,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          completedAt: null
        }

    activeManifest.userId = userId || activeManifest.userId || null
    activeManifest.language = selectedLanguage
    activeManifest.status = 'in_progress'
    chunkEngine.saveVideoManifest(CACHE_BASE_DIR, cacheScopeId, activeManifest)

    // CASE 1: Transcript fits comfortably in 1 chunk (<= 47,500 chars)
    if (chunks.length === 1) {
      const singleCacheKey = chunkEngine.generateChunkCacheKey({
        videoId: effectiveVideoId,
        chunkIndex: 0,
        chunkContent: chunks[0].text,
        modelId: 'single_pass',
        chunkSize: chunkEngine.DEFAULT_GEMINI_CHUNK_SIZE,
        overlap: chunkEngine.DEFAULT_GEMINI_CHUNK_OVERLAP,
        promptVersion: chunkEngine.PROMPT_VERSION,
        language: selectedLanguage,
        timeStart: chunks[0].timeStart,
        timeEnd: chunks[0].timeEnd,
        temporalHash: parsed.hasTimestamps ? parsed.temporalHash : null
      })

      const cached = chunkEngine.getChunkCache(CACHE_BASE_DIR, cacheScopeId, singleCacheKey, chunkEngine.PROMPT_VERSION)
      if (cached && typeof cached.summary === 'string' && cached.summary.trim().length > 0) {
        console.log(`[Generate Notes] Single chunk found in disk cache for ${selectedLanguage}. Reusing!`)
        const cachedRepaired = chunkEngine.repairStructuralMarkdownArtifacts(cached.summary)
        const cachedNotes = cachedRepaired.markdown || cached.summary
        const cachedAudit = cached.completenessAudit || chunkEngine.auditLectureNotesCompleteness(cachedNotes, [], { subjectProfile: sourceSubjectProfile })

        activeManifest.status = 'completed'
        activeManifest.completedChunks = [0]
        activeManifest.language = selectedLanguage
        activeManifest.completenessAudit = cachedAudit
        activeManifest.completedAt = new Date().toISOString()
        chunkEngine.saveVideoManifest(CACHE_BASE_DIR, cacheScopeId, activeManifest)

        emit('chunk_completed', {
          chunkIndex: 0,
          totalChunks: 1,
          cached: true,
          language: selectedLanguage,
          timeStart: chunks[0].timeStart,
          timeEnd: chunks[0].timeEnd,
          hasTimestamps: chunks[0].hasTimestamps,
          provider: cached.provider,
          model: cached.model,
          message: `Single chunk retrieved from disk cache (${selectedLanguage}).`,
          progressPercentage: 70,
          stage: 'chunking'
        })

        emit('synthesis_completed', {
          provider: cached.provider,
          model: cached.model,
          language: selectedLanguage,
          message: `Single pass notes ready (${selectedLanguage}, cached).`,
          progressPercentage: 85,
          stage: 'synthesis'
        })

        emit('coverage_audit_completed', {
          topicCoveragePercent: 100,
          verified: cachedAudit.isAcceptable,
          missingTopicsCount: 0,
          missingFormulasCount: 0,
          completenessIssuesCount: cachedAudit.issues.length,
          completenessWarningsCount: cachedAudit.warnings.length,
          language: selectedLanguage,
          message: `Single-pass quality audit complete (${cachedAudit.isAcceptable ? 'acceptable' : `${cachedAudit.issues.length} issue(s)`}, ${selectedLanguage}).`,
          progressPercentage: 92,
          stage: 'audit'
        })

        const finalResult = {
          success: true,
          videoId: effectiveVideoId,
          language: selectedLanguage,
          provider: cached.provider,
          model: cached.model,
          message: `Notes generated using ${cached.provider} (${cached.model}) in ${selectedLanguage}! (cached)`,
          notes: cachedNotes,
          chunksProcessed: 1,
          characterCoverage: charCoverage,
          hasTimestamps: parsed.hasTimestamps,
          totalDuration: parsed.totalDuration,
          topicCoverage: { topicCoveragePercent: 100, verified: cachedAudit.isAcceptable },
          coverage: { coveragePercent: 100, verified: cachedAudit.isAcceptable },
          completenessAudit: cachedAudit
        }

        emit('completed', {
          ...finalResult,
          message: `Notes generation completed successfully in ${selectedLanguage}!`,
          progressPercentage: 100,
          stage: 'completed'
        })

        return finalResult
      }

      emit('chunk_started', {
        chunkIndex: 0,
        totalChunks: 1,
        language: selectedLanguage,
        start: chunks[0].start,
        end: chunks[0].end,
        timeStart: chunks[0].timeStart,
        timeEnd: chunks[0].timeEnd,
        hasTimestamps: chunks[0].hasTimestamps,
        message: `Processing single chunk notes generation in ${selectedLanguage}...`,
        progressPercentage: 20,
        stage: 'extraction'
      })

      const singlePromptInput = chunks[0].promptText || chunks[0].text
      const singleResult = await executeWithFallbackHierarchy({
        stageName: `Single Pass Notes (${selectedLanguage})`,
        geminiPromptBuilder: (modelName) => buildSingleChunkMasterPrompt(singlePromptInput, displayTitle, selectedLanguage, { subjectProfile: sourceSubjectProfile }),
        ollamaExecutor: () => callOllamaWithSubChunks(singlePromptInput, 'synthesize', { title: displayTitle, language: selectedLanguage, subjectProfile: sourceSubjectProfile }),
        onEvent: emit,
        timeoutMs: DEFAULT_GEMINI_SYNTHESIS_TIMEOUT_MS,
        diagnosticsCollector: pipelineDiagnostics
      })

      if (!singleResult || typeof singleResult.text !== 'string' || !singleResult.text.trim()) {
        throw new Error('AI generation returned empty study notes. Please try again.')
      }

      const structuralRepair = chunkEngine.repairStructuralMarkdownArtifacts(singleResult.text)
      const repairedNotes = structuralRepair.markdown || singleResult.text
      const verifiedSingle = codeVerifier.verifyAndReconcileMarkdownCodeBlocks(repairedNotes)
      const finalSingleNotes =
        verifiedSingle && typeof verifiedSingle.markdown === 'string' && verifiedSingle.markdown.trim()
          ? verifiedSingle.markdown
          : repairedNotes

      const singleCompletenessAudit = chunkEngine.auditLectureNotesCompleteness(finalSingleNotes, [], { subjectProfile: sourceSubjectProfile })
      singleCompletenessAudit.codeVerification = verifiedSingle?.reports || []
      singleCompletenessAudit.repairsApplied = structuralRepair.repairsApplied

      chunkEngine.saveChunkCache(CACHE_BASE_DIR, cacheScopeId, singleCacheKey, {
        index: 0,
        total: 1,
        language: selectedLanguage,
        provider: singleResult.provider,
        model: singleResult.model,
        summary: finalSingleNotes,
        completenessAudit: singleCompletenessAudit,
        timeStart: chunks[0].timeStart,
        timeEnd: chunks[0].timeEnd,
        timeDuration: chunks[0].timeDuration,
        hasTimestamps: chunks[0].hasTimestamps,
        status: 'completed'
      })

      activeManifest.status = 'completed'
      activeManifest.completedChunks = [0]
      activeManifest.language = selectedLanguage
      activeManifest.provider = singleResult.provider
      activeManifest.model = singleResult.model
      activeManifest.completenessAudit = singleCompletenessAudit
      activeManifest.modelDiagnostics = pipelineDiagnostics
      activeManifest.completedAt = new Date().toISOString()
      chunkEngine.saveVideoManifest(CACHE_BASE_DIR, cacheScopeId, activeManifest)

      emit('chunk_completed', {
        chunkIndex: 0,
        totalChunks: 1,
        cached: false,
        language: selectedLanguage,
        timeStart: chunks[0].timeStart,
        timeEnd: chunks[0].timeEnd,
        hasTimestamps: chunks[0].hasTimestamps,
        provider: singleResult.provider,
        model: singleResult.model,
        message: `Single chunk processed successfully in ${selectedLanguage}.`,
        progressPercentage: 70,
        stage: 'extraction'
      })

      emit('synthesis_completed', {
        provider: singleResult.provider,
        model: singleResult.model,
        language: selectedLanguage,
        message: `Single pass notes generated successfully in ${selectedLanguage}.`,
        progressPercentage: 85,
        stage: 'synthesis'
      })

      emit('coverage_audit_completed', {
        topicCoveragePercent: 100,
        verified: singleCompletenessAudit.isAcceptable,
        missingTopicsCount: 0,
        missingFormulasCount: 0,
        completenessIssuesCount: singleCompletenessAudit.issues.length,
        completenessWarningsCount: singleCompletenessAudit.warnings.length,
        language: selectedLanguage,
        message: `Single-pass quality audit complete (${singleCompletenessAudit.isAcceptable ? 'acceptable' : `${singleCompletenessAudit.issues.length} issue(s)`}, ${selectedLanguage}).`,
        progressPercentage: 92,
        stage: 'audit'
      })

      let autoVisualKnowledgeManifest = null
      if (userId) {
        try {
          autoVisualKnowledgeManifest = await runDeterministicVisualSyncIfPresent({
            notesText: finalSingleNotes,
            videoId: effectiveVideoId,
            userId,
            accessToken,
            transcriptSegments: parsed.segments
          })
        } catch (_) {}
      }

      const finalResult = {
        success: true,
        videoId: effectiveVideoId,
        language: selectedLanguage,
        provider: singleResult.provider,
        model: singleResult.model,
        message: `Notes generated using ${singleResult.provider} (${singleResult.model}) in ${selectedLanguage}!`,
        notes: finalSingleNotes,
        chunksProcessed: 1,
        characterCoverage: charCoverage,
        hasTimestamps: parsed.hasTimestamps,
        totalDuration: parsed.totalDuration,
        topicCoverage: { topicCoveragePercent: 100, verified: singleCompletenessAudit.isAcceptable },
        coverage: { coveragePercent: 100, verified: singleCompletenessAudit.isAcceptable },
        completenessAudit: singleCompletenessAudit,
        modelDiagnostics: pipelineDiagnostics,
        visualKnowledgeManifest: autoVisualKnowledgeManifest
      }

      emit('completed', {
        ...finalResult,
        message: `Notes generation completed successfully in ${selectedLanguage}!`,
        progressPercentage: 100,
        stage: 'completed'
      })

      return finalResult
    }

    // CASE 2: Multi-chunk Transcript (> 47,500 chars)
    // Stage 1: Sequential Chunk Extraction with Topic Continuity & Resumption
    console.log(`[Generate Notes] Starting Stage 1: Processing ${chunks.length} chunks sequentially in ${selectedLanguage} (resuming: ${activeManifest.completedChunks.length}/${chunks.length} already done)...`)
    const chunkResults = new Array(chunks.length)
    let previousTopicContext = ''

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]
      const chunkStartPct = 10 + Math.floor((i / chunks.length) * 60)
      const chunkEndPct = 10 + Math.floor(((i + 1) / chunks.length) * 60)

      console.log(`[Generate Notes] Processing Chunk ${chunk.index + 1}/${chunks.length} (${chunk.length} chars, range: ${chunk.start}..${chunk.end}) in ${selectedLanguage}...`)

      emit('chunk_started', {
        chunkIndex: chunk.index,
        totalChunks: chunks.length,
        language: selectedLanguage,
        start: chunk.start,
        end: chunk.end,
        timeStart: chunk.timeStart,
        timeEnd: chunk.timeEnd,
        hasTimestamps: chunk.hasTimestamps,
        message: chunk.hasTimestamps
          ? `Processing Chunk ${chunk.index + 1}/${chunks.length} (${chunk.length} chars, [${chunk.timeStart}s - ${chunk.timeEnd}s]) in ${selectedLanguage}...`
          : `Processing Chunk ${chunk.index + 1}/${chunks.length} (${chunk.length} characters) in ${selectedLanguage}...`,
        progressPercentage: chunkStartPct,
        stage: 'extraction'
      })

      const chunkCacheKey = chunkEngine.generateChunkCacheKey({
        videoId: effectiveVideoId,
        chunkIndex: chunk.index,
        chunkContent: chunk.text,
        modelId: 'chunk_extract',
        chunkSize: chunkEngine.DEFAULT_GEMINI_CHUNK_SIZE,
        overlap: chunkEngine.DEFAULT_GEMINI_CHUNK_OVERLAP,
        promptVersion: chunkEngine.PROMPT_VERSION,
        language: selectedLanguage,
        timeStart: chunk.timeStart,
        timeEnd: chunk.timeEnd,
        temporalHash: chunk.hasTimestamps ? parsed.temporalHash : null
      })

      // Check cache for this chunk
      const cached = chunkEngine.getChunkCache(CACHE_BASE_DIR, cacheScopeId, chunkCacheKey, chunkEngine.PROMPT_VERSION)
      if (cached) {
        console.log(`[Generate Notes] Chunk ${chunk.index + 1}/${chunks.length} found in disk cache (${selectedLanguage}). Reusing!`)
        chunkResults[i] = cached
        if (!activeManifest.completedChunks.includes(i)) {
          activeManifest.completedChunks.push(i)
        }
        if (cached.inventory?.topics?.length) {
          previousTopicContext = cached.inventory.topics.slice(-3).join(', ')
        }

        emit('chunk_completed', {
          chunkIndex: chunk.index,
          totalChunks: chunks.length,
          cached: true,
          language: selectedLanguage,
          timeStart: chunk.timeStart,
          timeEnd: chunk.timeEnd,
          hasTimestamps: chunk.hasTimestamps,
          provider: cached.provider,
          model: cached.model,
          message: `Chunk ${chunk.index + 1}/${chunks.length} reused from disk cache (${selectedLanguage}).`,
          progressPercentage: chunkEndPct,
          stage: 'extraction'
        })

        continue
      }

      // Not cached: Process through AI fallback hierarchy with failure isolation
      const prevContext = previousTopicContext || ''
      const chunkPromptInput = chunk.promptText || chunk.text
      try {
        const chunkResult = await executeWithFallbackHierarchy({
          stageName: `Chunk ${chunk.index + 1}/${chunks.length} (${selectedLanguage})`,
          geminiPromptBuilder: (modelName) => chunkEngine.buildChunkExtractionPrompt(chunkPromptInput, chunk.index, chunks.length, prevContext, selectedLanguage, displayTitle, { subjectProfile: sourceSubjectProfile }),
          ollamaExecutor: () => callOllamaWithSubChunks(chunkPromptInput, 'extract', { title: displayTitle, language: selectedLanguage, subjectProfile: sourceSubjectProfile }),
          onEvent: emit,
          timeoutMs: DEFAULT_GEMINI_CHUNK_TIMEOUT_MS,
          diagnosticsCollector: pipelineDiagnostics
        })

        const inventory = chunkEngine.extractInventoryFromSummary(chunkResult.text)
        if (inventory.topics && inventory.topics.length > 0) {
          previousTopicContext = inventory.topics.slice(-3).join(', ')
        }

        const chunkRecord = {
          index: chunk.index,
          total: chunks.length,
          language: selectedLanguage,
          start: chunk.start,
          end: chunk.end,
          timeStart: chunk.timeStart,
          timeEnd: chunk.timeEnd,
          timeDuration: chunk.timeDuration,
          hasTimestamps: chunk.hasTimestamps,
          provider: chunkResult.provider,
          model: chunkResult.model,
          summary: chunkResult.text,
          sectionNotes: inventory.sectionNotes || chunkResult.text,
          inventory: inventory,
          status: 'completed'
        }

        // Atomically cache successfully completed chunk
        chunkEngine.saveChunkCache(CACHE_BASE_DIR, cacheScopeId, chunkCacheKey, chunkRecord)
        chunkResults[i] = chunkRecord

        // Update session manifest
        if (!activeManifest.completedChunks.includes(i)) {
          activeManifest.completedChunks.push(i)
        }
        activeManifest.chunkManifest[i] = {
          index: i,
          start: chunk.start,
          end: chunk.end,
          timeStart: chunk.timeStart,
          timeEnd: chunk.timeEnd,
          cacheKey: chunkCacheKey,
          language: selectedLanguage,
          provider: chunkResult.provider,
          model: chunkResult.model,
          completedAt: new Date().toISOString()
        }
        if (!activeManifest.selectedModels.includes(chunkResult.model)) {
          activeManifest.selectedModels.push(chunkResult.model)
        }
        activeManifest.failedChunks = activeManifest.failedChunks.filter(idx => idx !== i)
        chunkEngine.saveVideoManifest(CACHE_BASE_DIR, cacheScopeId, activeManifest)

        emit('chunk_completed', {
          chunkIndex: chunk.index,
          totalChunks: chunks.length,
          cached: false,
          language: selectedLanguage,
          timeStart: chunk.timeStart,
          timeEnd: chunk.timeEnd,
          hasTimestamps: chunk.hasTimestamps,
          provider: chunkResult.provider,
          model: chunkResult.model,
          message: `Chunk ${chunk.index + 1}/${chunks.length} completed with ${chunkResult.provider} (${chunkResult.model}) in ${selectedLanguage}.`,
          progressPercentage: chunkEndPct,
          stage: 'extraction'
        })

        // Pacing delay: pacing between sequential Gemini calls to comfortably respect TPM limits
        if (chunkResult.provider === 'Gemini' && i < chunks.length - 1) {
          console.log('[Pacing] Waiting 2500ms before next chunk to respect TPM limits...')
          await sleep(2500)
        }
      } catch (chunkErr) {
        console.error(`[Generate Notes] Chunk ${chunk.index + 1}/${chunks.length} execution failed:`, chunkErr.message)
        activeManifest.status = 'interrupted'
        if (!activeManifest.failedChunks.includes(i)) {
          activeManifest.failedChunks.push(i)
        }
        chunkEngine.saveVideoManifest(CACHE_BASE_DIR, cacheScopeId, activeManifest)
        throw chunkErr
      }
    }

    // Stage 2: Hierarchical Master Synthesis & Deduplication
    console.log(`[Generate Notes] Starting Stage 2: Synthesizing ${chunkResults.length} chunk summaries in ${selectedLanguage}...`)

    const totalSummaryChars = chunkResults.reduce((acc, c) => acc + (c.sectionNotes || c.summary || '').length, 0)
    const isHierarchical = chunkResults.length > 3 || totalSummaryChars > 50000

    emit('synthesis_started', {
      totalChunks: chunkResults.length,
      language: selectedLanguage,
      message: isHierarchical
        ? `Starting hierarchical synthesis for ${chunkResults.length} chunks in ${selectedLanguage}...`
        : `Starting direct synthesis for ${chunkResults.length} chunks in ${selectedLanguage}...`,
      progressPercentage: 72,
      stage: 'synthesis'
    })

    // Use robust hierarchical tree reduction for large transcripts (> 3 chunks OR > 50K chars)
    const reductionOutcome = await chunkEngine.reduceSummariesHierarchically(
      chunkResults,
      async (batchNotes, partIdx, totalParts) => {
        const reduced = await executeWithFallbackHierarchy({
          stageName: `Module Reduction Part ${partIdx}/${totalParts} (${selectedLanguage})`,
          geminiPromptBuilder: (modelName) => chunkEngine.buildIntermediateModulePrompt(batchNotes, partIdx, totalParts, selectedLanguage, displayTitle, { subjectProfile: sourceSubjectProfile }),
          ollamaExecutor: () => callOllamaWithSubChunks(batchNotes, 'extract', { title: displayTitle, language: selectedLanguage, subjectProfile: sourceSubjectProfile }),
          onEvent: emit,
          timeoutMs: DEFAULT_GEMINI_SYNTHESIS_TIMEOUT_MS,
          diagnosticsCollector: pipelineDiagnostics
        })
        return reduced.text
      },
      { maxInputChars: 50000, batchSize: 3 }
    )

    const combinedSummaries = reductionOutcome.combinedSummaries
    console.log(`[Generate Notes] Synthesis source material ready (${combinedSummaries.length} chars, reductionPerformed: ${reductionOutcome.reductionPerformed}, levels: ${reductionOutcome.levelsCount}) in ${selectedLanguage}`)

    // Pacing before master synthesis
    await sleep(1500)

    let finalNotes = ''
    let synthesisProvider = 'Gemini'
    let synthesisModel = PRIMARY_GEMINI_MODEL

    try {
      const synthesisResult = await executeWithFallbackHierarchy({
        stageName: `Master Synthesis (${selectedLanguage})`,
        geminiPromptBuilder: (modelName) => chunkEngine.buildMasterSynthesisPrompt(combinedSummaries, displayTitle, selectedLanguage, { subjectProfile: sourceSubjectProfile }),
        ollamaExecutor: () => callOllamaWithSubChunks(combinedSummaries, 'synthesize', { title: displayTitle, language: selectedLanguage, subjectProfile: sourceSubjectProfile }),
        onEvent: emit,
        timeoutMs: DEFAULT_GEMINI_SYNTHESIS_TIMEOUT_MS,
        diagnosticsCollector: pipelineDiagnostics
      })

      if (synthesisResult && synthesisResult.text && synthesisResult.text.trim().length >= 100) {
        finalNotes = synthesisResult.text
        synthesisProvider = synthesisResult.provider
        synthesisModel = synthesisResult.model
      } else {
        console.warn('[Generate Notes] Synthesis returned empty/malformed text. Using fallback consolidated notes.')
        finalNotes = chunkEngine.generateFallbackConsolidatedNotes(chunkResults, displayTitle)
        synthesisProvider = 'FallbackConsolidator'
        synthesisModel = 'deterministic'
      }
    } catch (synthErr) {
      console.warn('[Generate Notes] AI synthesis failed across providers. Falling back to structured chunk consolidation:', synthErr.message)
      finalNotes = chunkEngine.generateFallbackConsolidatedNotes(chunkResults, displayTitle)
      synthesisProvider = 'FallbackConsolidator'
      synthesisModel = 'deterministic'
    }

    emit('synthesis_completed', {
      provider: synthesisProvider,
      model: synthesisModel,
      language: selectedLanguage,
      notesLength: finalNotes.length,
      message: `Master synthesis completed using ${synthesisProvider} (${synthesisModel}) in ${selectedLanguage}.`,
      progressPercentage: 85,
      stage: 'synthesis'
    })

    // Step 3: Educational Topic & Formula Coverage Audit
    const allInventories = chunkResults.map(r => r.inventory).filter(Boolean)
    const totalTopics = allInventories.reduce((acc, inv) => acc + (inv.topics?.length || 0), 0)
    const totalFormulas = allInventories.reduce((acc, inv) => acc + (inv.formulas?.length || 0), 0)

    emit('coverage_audit_started', {
      totalTopics,
      totalFormulas,
      language: selectedLanguage,
      message: `Auditing topic coverage across ${totalTopics} detected topics and ${totalFormulas} formulas in ${selectedLanguage}...`,
      progressPercentage: 88,
      stage: 'audit'
    })

    let topicCoverageReport = chunkEngine.verifyTopicCoverage(allInventories, finalNotes)
    console.log(`[Generate Notes] Initial topic coverage: ${topicCoverageReport.topicCoveragePercent}% (matched: ${topicCoverageReport.matchedTopicsCount}/${topicCoverageReport.totalTopics}, missing: ${topicCoverageReport.missingTopicsCount})`)

    emit('coverage_audit_completed', {
      topicCoveragePercent: topicCoverageReport.topicCoveragePercent,
      verified: topicCoverageReport.verified,
      missingTopicsCount: topicCoverageReport.missingTopicsCount,
      missingFormulasCount: topicCoverageReport.missingFormulasCount,
      message: `Topic coverage audit complete: ${topicCoverageReport.topicCoveragePercent}% verified.`,
      progressPercentage: 92,
      stage: 'audit'
    })

    // Step 4: Targeted Missing Topic Recovery
    // If important topics or formulas are missing from the synthesized notes, recover them from chunk cache
    if (topicCoverageReport.missingTopicsCount > 0 || topicCoverageReport.missingFormulasCount > 0) {
      console.log(`[Generate Notes] Attempting targeted recovery for ${topicCoverageReport.missingTopicsCount} missing topics and ${topicCoverageReport.missingFormulasCount} missing formulas...`)

      emit('recovery_started', {
        missingTopicsCount: topicCoverageReport.missingTopicsCount,
        missingFormulasCount: topicCoverageReport.missingFormulasCount,
        missingTopics: topicCoverageReport.missingTopics,
        missingFormulas: topicCoverageReport.missingFormulas,
        message: `Attempting targeted recovery for ${topicCoverageReport.missingTopicsCount} missing topics...`,
        progressPercentage: 95,
        stage: 'recovery'
      })

      const recoveryOutcome = chunkEngine.recoverMissingTopics(
        finalNotes,
        topicCoverageReport.missingTopics,
        topicCoverageReport.missingFormulas,
        chunkResults,
        { language: selectedLanguage }
      )

      if (recoveryOutcome.recoveredCount > 0) {
        finalNotes = recoveryOutcome.recoveredNotes
        console.log(`[Generate Notes] Targeted recovery restored ${recoveryOutcome.recoveredCount} items into final notes. Re-auditing coverage...`)
        topicCoverageReport = chunkEngine.verifyTopicCoverage(allInventories, finalNotes)
        topicCoverageReport.recoveredItemsCount = recoveryOutcome.recoveredCount
        topicCoverageReport.recoveredItems = recoveryOutcome.recoveredItems
        console.log(`[Generate Notes] Re-audited topic coverage after recovery: ${topicCoverageReport.topicCoveragePercent}% (verified: ${topicCoverageReport.verified})`)

        emit('coverage_audit_completed', {
          topicCoveragePercent: topicCoverageReport.topicCoveragePercent,
          verified: topicCoverageReport.verified,
          recoveredItemsCount: recoveryOutcome.recoveredCount,
          message: `Topic coverage re-audited after recovery: ${topicCoverageReport.topicCoveragePercent}%`,
          progressPercentage: 97,
          stage: 'audit'
        })
      }
    }

    // Step 4b: Repair structural fences/delimiters and verify Python syntax
    const multiStructuralRepair = chunkEngine.repairStructuralMarkdownArtifacts(finalNotes)
    if (multiStructuralRepair && multiStructuralRepair.markdown) {
      finalNotes = multiStructuralRepair.markdown
    }

    const codeVerification = codeVerifier.verifyAndReconcileMarkdownCodeBlocks(finalNotes)
    if (codeVerification && typeof codeVerification.markdown === 'string' && codeVerification.markdown.trim()) {
      finalNotes = codeVerification.markdown
    }

    if (typeof finalNotes !== 'string' || !finalNotes.trim()) {
      throw new Error('Synthesized study notes came back empty. Please regenerate the notes.')
    }

    // Step 5: Phase 9B Deep Completeness & Quality Audit
    const completenessAudit = chunkEngine.auditLectureNotesCompleteness(finalNotes, allInventories, { subjectProfile: sourceSubjectProfile })
    completenessAudit.codeVerification = codeVerification.reports || []
    completenessAudit.repairsApplied = multiStructuralRepair?.repairsApplied || []
    console.log(`[Generate Notes] Phase 9B Completeness Audit: acceptable=${completenessAudit.isAcceptable}, issues=${completenessAudit.issues.length}, warnings=${completenessAudit.warnings.length}`)

    // Save Video Session Manifest
    activeManifest.status = 'completed'
    activeManifest.language = selectedLanguage
    activeManifest.provider = synthesisProvider
    activeManifest.model = synthesisModel
    activeManifest.characterCoverage = charCoverage
    activeManifest.topicCoverage = topicCoverageReport
    activeManifest.completenessAudit = completenessAudit
    activeManifest.modelDiagnostics = pipelineDiagnostics
    activeManifest.completedAt = new Date().toISOString()
    chunkEngine.saveVideoManifest(CACHE_BASE_DIR, cacheScopeId, activeManifest)

    let autoVisualKnowledgeManifest = null
    if (userId) {
      try {
        autoVisualKnowledgeManifest = await runDeterministicVisualSyncIfPresent({
          notesText: finalNotes,
          videoId: effectiveVideoId,
          userId,
          accessToken,
          transcriptSegments: parsed.segments
        })
      } catch (_) {}
    }

    const finalResult = {
      success: true,
      videoId: effectiveVideoId,
      language: selectedLanguage,
      provider: synthesisProvider,
      model: synthesisModel,
      message: `Notes generated using ${synthesisProvider} (${synthesisModel}) in ${selectedLanguage}!`,
      notes: finalNotes,
      chunksProcessed: chunks.length,
      characterCoverage: charCoverage,
      hasTimestamps: parsed.hasTimestamps,
      totalDuration: parsed.totalDuration,
      topicCoverage: topicCoverageReport,
      coverage: topicCoverageReport,
      completenessAudit,
      modelDiagnostics: pipelineDiagnostics,
      visualKnowledgeManifest: autoVisualKnowledgeManifest
    }

    emit('completed', {
      ...finalResult,
      message: `Notes generation completed successfully in ${selectedLanguage}!`,
      progressPercentage: 100,
      stage: 'completed'
    })

    return finalResult

  } catch (error) {
    if (activeManifest) {
      activeManifest.status = 'interrupted'
      activeManifest.error = error.message || String(error)
      activeManifest.updatedAt = new Date().toISOString()
      try {
        chunkEngine.saveVideoManifest(CACHE_BASE_DIR, cacheScopeId, activeManifest)
      } catch (manifestErr) {
        console.warn('[Pipeline] Could not update manifest on error:', manifestErr.message)
      }
    }

    emit('error', {
      message: error.message || 'Pipeline execution failed.',
      error: error.message || String(error),
      stage: currentStage,
      progressPercentage: lastValidProgress
    })
    throw error
  }
}

// ----------------------------------------------------
// SYNCHRONOUS NOTES GENERATION ROUTE (Backward Compatible)
// ----------------------------------------------------

/**
 * Resolves transcript input or falls back to authenticated user-scoped persistent cache,
 * and records language provenance cleanly for reuse across English and Hinglish generation.
 */
async function runDeterministicVisualSyncIfPresent({ notesText, videoId, userId, accessToken = null, transcriptSegments = [] }) {
  if (!userId || !videoId || !notesText || !slideStorage.validateVideoId(videoId)) return null
  const useSupabase = Boolean(accessToken && supabaseStorage.isSupabaseStorageActive())
  const snipsManifest = useSupabase
    ? await supabaseStorage.getSnipManifestRemote(accessToken, videoId, userId)
    : snipStorage.getSnipManifest(CACHE_BASE_DIR, videoId, userId)
  const slideManifest = useSupabase
    ? await supabaseStorage.getSlideManifestRemote(accessToken, videoId, userId)
    : slideStorage.getSlideManifest(CACHE_BASE_DIR, videoId, userId)
  let slideSyncManifest = useSupabase
    ? await supabaseStorage.getSlideSyncManifestRemote(accessToken, videoId, userId)
    : slideSynchronizer.getSlideSyncManifest(CACHE_BASE_DIR, videoId, userId)
  const visualManifest = useSupabase
    ? await supabaseStorage.getVisualManifestRemote(accessToken, videoId, userId)
    : visualAnalyzer.getVisualManifest(CACHE_BASE_DIR, videoId, userId)

  const hasSnips = Boolean(snipsManifest?.snips?.length)
  const hasSlides = Boolean(slideManifest?.slides?.length || slideSyncManifest?.results?.length)
  const hasFrames = Boolean(visualManifest?.items?.length)
  if (!hasSnips && !hasSlides && !hasFrames) return null

  const normalizedSegments = Array.isArray(transcriptSegments) && transcriptSegments.length > 0
    ? chunkEngine.normalizeTranscriptSegments(transcriptSegments)
    : []

  if (slideManifest?.slides?.length && !slideSyncManifest && normalizedSegments.length > 0) {
    slideSyncManifest = slideSynchronizer.synchronizeSlidesWithTranscript({
      slideManifest,
      transcriptSegments: normalizedSegments,
      videoId,
      userId
    })
    if (useSupabase) {
      await supabaseStorage.saveSlideSyncManifestRemote(accessToken, videoId, userId, slideSyncManifest)
    } else {
      slideSynchronizer.saveSlideSyncManifest(CACHE_BASE_DIR, videoId, userId, slideSyncManifest)
    }
  }

  const manifest = visualKnowledgeSync.synchronizeVisualKnowledge({
    notesText,
    videoId,
    userId,
    transcriptSegments: normalizedSegments,
    slideSyncManifest,
    slideManifest,
    snipsManifest,
    visualManifest,
    baseCacheDir: CACHE_BASE_DIR
  })
  if (useSupabase) {
    await supabaseStorage.saveVisualKnowledgeManifestRemote(accessToken, videoId, userId, manifest)
  }
  return manifest
}

async function resolveTranscriptForGeneration({ transcript, segments, videoId, selectedLanguage, req }) {
  let rawTranscript = typeof transcript === 'string' ? transcript.trim() : ''
  let activeSegments = Array.isArray(segments) ? segments : []
  const hasValidVideoId = Boolean(videoId && /^[a-zA-Z0-9_-]{6,64}$/.test(videoId))

  if (!rawTranscript && activeSegments.length === 0 && hasValidVideoId && req.user?.id) {
    try {
      const cached = await transcriptService.getCachedTranscriptRecord({
        videoId,
        userId: req.user.id,
        accessToken: req.accessToken || null,
        cacheBaseDir: CACHE_BASE_DIR
      })
      if (cached && cached.transcript) {
        rawTranscript = cached.transcript
        activeSegments = Array.isArray(cached.segments) ? cached.segments : []
      }
    } catch (_) {}
  }

  if (!rawTranscript && activeSegments.length === 0) {
    return { error: { status: 400, message: 'Transcript is required.' } }
  }

  if (rawTranscript.length > 2000000) {
    return { error: { status: 400, message: 'Transcript is too long (maximum 2,000,000 characters).' } }
  }

  const parsed = chunkEngine.parseTranscriptInput(activeSegments.length > 0 ? activeSegments : rawTranscript)
  const transcriptHash = parsed.hasTimestamps
    ? crypto.createHash('sha256').update(parsed.text + '_temporal_' + parsed.temporalHash).digest('hex')
    : crypto.createHash('sha256').update(parsed.text).digest('hex')
  const effectiveVideoId = hasValidVideoId ? videoId : 'manual_' + transcriptHash.slice(0, 12)

  // Ensure validated transcript & selected language remain persistently cached for English/Hinglish switching
  if (hasValidVideoId && req.user?.id && parsed.text) {
    try {
      await transcriptService.saveCachedTranscriptRecord({
        videoId,
        userId: req.user.id,
        accessToken: req.accessToken || null,
        transcript: parsed.text,
        segments: parsed.segments,
        language: selectedLanguage,
        source: 'generation_sync',
        cacheBaseDir: CACHE_BASE_DIR
      })
    } catch (_) {
      // Non-blocking: never fail AI generation on non-critical cache provenance sync
    }
  }

  return { parsed, effectiveVideoId }
}

app.post('/api/youtube/generate-notes', requireAuth, aiApiLimiter, async (req, res) => {
  console.log('YouTube Generate Notes API route reached!')

  try {
    const { transcript, segments, videoId, videoTitle, language } = req.body
    const selectedLanguage = validateLanguage(language)

    const resolved = await resolveTranscriptForGeneration({
      transcript,
      segments,
      videoId,
      selectedLanguage,
      req
    })
    if (resolved.error) {
      return res.status(resolved.error.status).json({
        success: false,
        message: resolved.error.message
      })
    }

    const { parsed, effectiveVideoId } = resolved
    const jobKey = buildScopedActiveJobKey(effectiveVideoId, req.user?.id, selectedLanguage)

    // In-flight concurrency check: reject concurrent identical requests for this user & language
    if (activeJobs.has(jobKey)) {
      return res.status(409).json({
        success: false,
        message: `A job for video ID "${effectiveVideoId}" in ${selectedLanguage} is already currently running. Please wait for it to complete.`,
        videoId: effectiveVideoId
      })
    }

    activeJobs.set(jobKey, { videoId: effectiveVideoId, userId: req.user?.id || null, language: selectedLanguage, startTime: Date.now() })

    try {
      const result = await processNotesGenerationPipeline(
        { transcript: parsed.text, segments: parsed.segments, videoId: effectiveVideoId, videoTitle, language: selectedLanguage, userId: req.user?.id || null, accessToken: req.accessToken || null },
        null
      )
      return res.json(result)
    } finally {
      activeJobs.delete(jobKey)
    }

  } catch (error) {
    console.error('AI Notes Generation Error:', error.message)

    res.status(500).json({
      success: false,
      message: error.message || 'AI services are currently unavailable. Please try again.'
    })
  }
})

// ----------------------------------------------------
// SERVER-SENT EVENTS (SSE) STREAMING NOTES GENERATION ROUTE
// (Phase 5 Live Progress System)
// ----------------------------------------------------

app.post('/api/youtube/generate-notes-stream', requireAuth, aiApiLimiter, async (req, res) => {
  console.log('YouTube Generate Notes Stream API route reached!')

  const { transcript, segments, videoId, videoTitle, language } = req.body
  const selectedLanguage = validateLanguage(language)

  const resolved = await resolveTranscriptForGeneration({
    transcript,
    segments,
    videoId,
    selectedLanguage,
    req
  })
  if (resolved.error) {
    return res.status(resolved.error.status).json({
      success: false,
      message: resolved.error.message
    })
  }

  const { parsed, effectiveVideoId } = resolved
  const jobKey = buildScopedActiveJobKey(effectiveVideoId, req.user?.id, selectedLanguage)

  // Duplicate Job Protection: Return 409 Conflict if this user's video/language job is already running
  if (activeJobs.has(jobKey)) {
    return res.status(409).json({
      success: false,
      message: `A job for video ID "${effectiveVideoId}" in ${selectedLanguage} is already currently running. Please wait for it to complete.`,
      videoId: effectiveVideoId
    })
  }

  // Set up SSE response headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  })
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders()
  }

  let isClosed = false

  const sendEvent = (type, data = {}) => {
    if (isClosed || res.writableEnded) return
    const payload = { type, timestamp: new Date().toISOString(), ...data }
    res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`)
    if (typeof res.flush === 'function') {
      res.flush()
    }
  }

  // Send initial connected event
  sendEvent('connected', {
    videoId: effectiveVideoId,
    message: 'SSE connection established. Starting notes generation...',
    progressPercentage: 2,
    stage: 'connected'
  })

  // Start 15-second heartbeat
  const heartbeatTimer = setInterval(() => {
    if (isClosed || res.writableEnded) {
      clearInterval(heartbeatTimer)
      return
    }
    sendEvent('heartbeat', { message: 'keep-alive' })
  }, 15000)

  // Register in active jobs
  const jobInfo = {
    videoId: effectiveVideoId,
    userId: req.user?.id || null,
    language: selectedLanguage,
    startTime: Date.now(),
    clientConnected: true
  }
  activeJobs.set(jobKey, jobInfo)

  // Client disconnect handling: keep job in activeJobs while background processing continues
  res.on('close', () => {
    if (!res.writableEnded) {
      console.log(`[SSE Stream] Client connection closed for video: ${effectiveVideoId}. Processing continues in background.`)
      isClosed = true
      jobInfo.clientConnected = false
      clearInterval(heartbeatTimer)
      // NOTE: Do not remove from activeJobs here.
      // The background pipeline continues processing chunks and caching them safely.
      // activeJobs.delete(jobKey) will be called when the pipeline completes in the finally block.
    }
  })

  try {
    await processNotesGenerationPipeline(
      { transcript: parsed.text, segments: parsed.segments, videoId: effectiveVideoId, videoTitle, language: selectedLanguage, userId: req.user?.id || null, accessToken: req.accessToken || null },
      sendEvent
    )
  } catch (streamErr) {
    console.error(`[SSE Stream] Generation failed for video ${effectiveVideoId}:`, streamErr.message)
    // The error event is already sent by processNotesGenerationPipeline emit('error')
  } finally {
    clearInterval(heartbeatTimer)
    activeJobs.delete(jobKey)
    if (!res.writableEnded) {
      res.end()
    }
  }
})

// ============================================================================
// TASK 2: GEMINI DIRECT VIDEO LECTURE NOTES GENERATION (INTERACTIONS API)
// ============================================================================

function rejectIfDirectVideoDisabled(res) {
  if (!directVideoService.DIRECT_VIDEO_ENABLED) {
    res.status(503).json({
      success: false,
      code: 'DIRECT_VIDEO_DISABLED',
      message: 'Gemini Direct Video generation is temporarily disabled to prevent unexpected API usage. Please use Transcript-Based Generation.'
    })
    return true
  }
  return false
}

// Pre-flight duration validation & token estimation (consumes zero Gemini quota)
app.post('/api/youtube/direct-video/estimate', requireAuth, (req, res) => {
  if (rejectIfDirectVideoDisabled(res)) return
  try {
    const { videoId, youtubeUrl, videoTitle, durationSeconds, language } = req.body || {}
    const selectedLanguage = validateLanguage(language)
    const validated = directVideoService.validateDirectVideoRequest({
      videoId,
      youtubeUrl,
      videoTitle,
      durationSeconds,
      language: selectedLanguage
    })

    return res.json({
      success: true,
      videoId: validated.videoId,
      canonicalUrl: validated.canonicalUrl,
      durationSeconds: validated.durationSeconds,
      language: validated.language,
      model: directVideoService.DIRECT_VIDEO_MODEL,
      estimate: validated.estimate,
      limits: validated.limits
    })
  } catch (err) {
    return res.status(Number(err?.status) || 400).json({
      success: false,
      code: err?.code || 'DIRECT_VIDEO_VALIDATION_FAILED',
      message: err?.message || 'Unable to estimate Direct Video token usage.',
      details: err?.details || undefined
    })
  }
})

// Synchronous Direct Video generation endpoint (no automatic retries)
app.post('/api/youtube/direct-video/generate', requireAuth, aiApiLimiter, async (req, res) => {
  if (rejectIfDirectVideoDisabled(res)) return
  let directJobKey = null
  const abortController = new AbortController()
  const onResponseClose = () => {
    if (!res.writableEnded) {
      abortController.abort()
    }
  }
  res.on('close', onResponseClose)

  try {
    const { videoId, youtubeUrl, videoTitle, durationSeconds, language } = req.body || {}
    const selectedLanguage = validateLanguage(language)
    const validated = directVideoService.validateDirectVideoRequest({
      videoId,
      youtubeUrl,
      videoTitle,
      durationSeconds,
      language: selectedLanguage
    })

    directJobKey = `direct_${validated.videoId}`
    if (activeJobs.has(directJobKey)) {
      return res.status(409).json({
        success: false,
        code: 'JOB_ALREADY_RUNNING',
        message: 'A Direct Video notes generation job is already running for this video. Please wait for it to finish.'
      })
    }

    activeJobs.set(directJobKey, {
      startedAt: Date.now(),
      language: selectedLanguage,
      generationMode: 'direct_video',
      userId: req.user?.id || null
    })

    const result = await directVideoService.generateNotesFromDirectVideo({
      videoId: validated.videoId,
      youtubeUrl: validated.canonicalUrl,
      videoTitle,
      durationSeconds: validated.durationSeconds,
      language: selectedLanguage,
      abortSignal: abortController.signal
    })

    return res.json({
      success: true,
      notes: result.notes,
      language: result.language,
      modelUsed: result.model,
      generationMode: 'direct_video',
      usage: result.usage,
      estimate: result.estimate,
      durationMs: result.durationMs,
      wordCount: result.wordCount,
      interactionId: result.interactionId,
      qualityWarnings: result.qualityWarnings
    })
  } catch (err) {
    const status = Number(err?.status) || 500
    return res.status(status >= 400 && status < 600 ? status : 500).json({
      success: false,
      code: err?.code || 'DIRECT_VIDEO_FAILED',
      message: err?.message || 'Failed to generate notes via Gemini Direct Video.',
      details: err?.details || undefined
    })
  } finally {
    res.removeListener('close', onResponseClose)
    if (directJobKey) {
      activeJobs.delete(directJobKey)
    }
  }
})

// Real-time SSE Direct Video generation stream (mirrors Transcript SSE events without silent fallback)
app.post('/api/youtube/direct-video/generate-stream', requireAuth, aiApiLimiter, async (req, res) => {
  if (rejectIfDirectVideoDisabled(res)) return
  const { videoId, youtubeUrl, videoTitle, durationSeconds, language } = req.body || {}
  const selectedLanguage = validateLanguage(language)

  let validated
  try {
    validated = directVideoService.validateDirectVideoRequest({
      videoId,
      youtubeUrl,
      videoTitle,
      durationSeconds,
      language: selectedLanguage
    })
  } catch (validationErr) {
    return res.status(Number(validationErr?.status) || 400).json({
      success: false,
      code: validationErr?.code || 'DIRECT_VIDEO_VALIDATION_FAILED',
      message: validationErr?.message || 'Invalid Direct Video request.',
      details: validationErr?.details || undefined
    })
  }

  const directJobKey = `direct_${validated.videoId}`
  if (activeJobs.has(directJobKey)) {
    return res.status(409).json({
      success: false,
      code: 'JOB_ALREADY_RUNNING',
      message: 'A Direct Video notes generation job is already in progress for this video.'
    })
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  })

  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders()
  }

  const sendEvent = (type, data = {}) => {
    if (!res.writableEnded) {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, timestamp: Date.now(), ...data })}\n\n`)
    }
  }

  const abortController = new AbortController()
  const onResponseClose = () => {
    if (!res.writableEnded) {
      abortController.abort()
    }
  }
  res.on('close', onResponseClose)

  const heartbeatTimer = setInterval(() => {
    if (!res.writableEnded) {
      sendEvent('heartbeat', { status: 'analyzing_video', generationMode: 'direct_video' })
    }
  }, 15000)

  activeJobs.set(directJobKey, {
    startedAt: Date.now(),
    language: selectedLanguage,
    generationMode: 'direct_video',
    userId: req.user?.id || null
  })

  sendEvent('connected', {
    message: `Direct Video stream opened (${selectedLanguage}). Checking safeguards & contacting ${directVideoService.DIRECT_VIDEO_MODEL}...`,
    videoId: validated.videoId,
    language: selectedLanguage,
    generationMode: 'direct_video',
    estimate: validated.estimate
  })

  try {
    sendEvent('model_selected', {
      model: directVideoService.DIRECT_VIDEO_MODEL,
      language: selectedLanguage,
      generationMode: 'direct_video'
    })

    sendEvent('synthesis_started', {
      model: directVideoService.DIRECT_VIDEO_MODEL,
      language: selectedLanguage,
      generationMode: 'direct_video',
      message: `Analyzing video frames & lecture audio directly with ${directVideoService.DIRECT_VIDEO_MODEL} (${validated.estimate.estimatedTotalTokens.toLocaleString()} est. tokens)...`
    })

    const result = await directVideoService.generateNotesFromDirectVideo({
      videoId: validated.videoId,
      youtubeUrl: validated.canonicalUrl,
      videoTitle,
      durationSeconds: validated.durationSeconds,
      language: selectedLanguage,
      abortSignal: abortController.signal
    })

    if (result.qualityWarnings && result.qualityWarnings.length > 0) {
      sendEvent('completeness_warnings', {
        issueCount: result.qualityWarnings.length,
        issues: result.qualityWarnings
      })
    }

    sendEvent('coverage_audit_completed', {
      model: result.model,
      generationMode: 'direct_video',
      charCount: result.notes.length,
      wordCount: result.wordCount,
      durationMs: result.durationMs,
      usage: result.usage
    })

    sendEvent('completed', {
      notes: result.notes,
      language: result.language,
      modelUsed: result.model,
      generationMode: 'direct_video',
      usage: result.usage,
      estimate: result.estimate,
      durationMs: result.durationMs,
      wordCount: result.wordCount,
      interactionId: result.interactionId,
      elapsedMs: result.durationMs
    })
  } catch (streamErr) {
    if (streamErr?.code !== 'DIRECT_VIDEO_ABORTED') {
      sendEvent('error', {
        code: streamErr?.code || 'DIRECT_VIDEO_FAILED',
        message: streamErr?.message || 'Direct Video generation failed.',
        generationMode: 'direct_video'
      })
    }
  } finally {
    clearInterval(heartbeatTimer)
    res.removeListener('close', onResponseClose)
    activeJobs.delete(directJobKey)
    if (!res.writableEnded) {
      res.end()
    }
  }
})

// Query user-scoped session manifest / job status for a video (strictly authenticated)
app.get('/api/youtube/job-status/:videoId', requireAuth, (req, res) => {
  const { videoId } = req.params
  if (!videoId || !/^[a-zA-Z0-9_-]{1,128}$/.test(String(videoId))) {
    return res.status(400).json({
      success: false,
      message: 'Invalid video ID.'
    })
  }

  const userId = req.user.id
  const candidateLangs = req.query.language
    ? [validateLanguage(req.query.language)]
    : ['english', 'hinglish']

  let manifest = null
  for (const lang of candidateLangs) {
    const scopeId = buildScopedCacheKey(videoId, userId, lang)
    const found = chunkEngine.getVideoManifest(CACHE_BASE_DIR, scopeId)
    if (found && (!found.userId || found.userId === userId)) {
      manifest = found
      break
    }
  }

  if (!manifest) {
    return res.status(404).json({
      success: false,
      message: 'No active or completed job manifest found for this video ID.'
    })
  }

  res.json({
    success: true,
    manifest
  })
})

// ============================================================================
// PHASE 9C: LOCAL VIDEO FRAME EXTRACTION ENGINE ENDPOINTS
// ============================================================================

// Extract frames from uploaded or authorized local video file
app.post('/api/frames/extract', requireAuth, videoUpload.single('videoFile'), async (req, res) => {
  let uploadedPath = null
  try {
    const userId = req.user.id
    const videoFile = req.file
    let videoPath = videoFile ? videoFile.path : req.body.videoPath
    let videoId = req.body.videoId

    if (videoFile) {
      uploadedPath = videoFile.path
      if (!videoId) {
        videoId = path.basename(videoFile.originalname, path.extname(videoFile.originalname))
      }
    }

    if (!videoPath) {
      return res.status(400).json({
        success: false,
        message: 'No video file uploaded or videoPath provided.'
      })
    }

    const sampleInterval = req.body.sampleInterval ? parseFloat(req.body.sampleInterval) : frameExtractor.DEFAULT_SAMPLE_INTERVAL
    const maxFrames = req.body.maxFrames ? parseInt(req.body.maxFrames, 10) : frameExtractor.DEFAULT_MAX_FRAMES
    const dedupThreshold = req.body.dedupThreshold !== undefined ? parseInt(req.body.dedupThreshold, 10) : frameExtractor.DEFAULT_DEDUP_THRESHOLD
    const sceneDetect = req.body.sceneDetect !== 'false' && req.body.sceneDetect !== false

    const manifest = await frameExtractor.extractVideoFrames(
      videoPath,
      videoId,
      {
        cacheDir: CACHE_BASE_DIR,
        userId,
        allowedBaseDir: !videoFile ? path.resolve(CACHE_BASE_DIR, 'uploads') : undefined,
        sampleInterval,
        maxFrames,
        dedupThreshold,
        sceneDetect
      }
    )

    if (supabaseStorage.isSupabaseStorageActive()) {
      const safeVid = String(manifest.videoId || videoId).replace(/[^a-zA-Z0-9_-]/g, '_')
      const frameDir = frameExtractor.getFramesCacheDir(CACHE_BASE_DIR, safeVid, userId)
      for (const frame of manifest.frames || []) {
        if (!frame || !frame.filename) continue
        const localFramePath = path.join(frameDir, path.basename(frame.filename))
        if (fs.existsSync(localFramePath)) {
          const buf = fs.readFileSync(localFramePath)
          const uploaded = await supabaseStorage.uploadBuffer(
            req.accessToken,
            userId,
            safeVid,
            'frames',
            frame.filename,
            buf,
            'image/jpeg'
          )
          frame.storagePath = uploaded.objectPath
        }
      }
      await supabaseStorage.saveVideoFrameManifestRemote(req.accessToken, safeVid, manifest, userId)
      frameExtractor.clearVideoFrameCache(CACHE_BASE_DIR, safeVid, userId)
    }

    res.json({
      success: true,
      manifest
    })
  } catch (err) {
    console.error('[Frames] Extraction failed:', err.message)
    sendStorageError(res, err, 400)
  } finally {
    // Clean up temporary uploaded raw video file to conserve disk space
    if (uploadedPath && fs.existsSync(uploadedPath)) {
      try { fs.unlinkSync(uploadedPath) } catch (_) {}
    }
  }
})

// Query frame extraction manifest for a video (requires authentication & user-scoped)
app.get('/api/frames/:videoId/manifest', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const safeVid = String(req.params.videoId).replace(/[^a-zA-Z0-9_-]/g, '_')
    const manifest = supabaseStorage.isSupabaseStorageActive()
      ? await supabaseStorage.getVideoFrameManifestRemote(req.accessToken, safeVid, userId)
      : frameExtractor.getVideoFrameManifest(CACHE_BASE_DIR, safeVid, userId)

    if (!manifest) {
      return res.status(404).json({
        success: false,
        message: 'No frame manifest found for this video ID.'
      })
    }
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      manifest
    })
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// Securely serve extracted visual frame image (path traversal defended & user-scoped)
app.get('/api/frames/:videoId/:filename', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = String(req.params.videoId || '').trim()
    const rawFilename = String(req.params.filename || '').trim()

    // Video ID validation: alphanumeric, underscore, hyphen
    if (!videoId || !/^[a-zA-Z0-9_-]{1,128}$/.test(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid videoId format.'
      })
    }

    // Filename validation: strictly expected frame filename pattern
    if (!rawFilename || !/^frame_[a-zA-Z0-9_-]+\.(?:jpg|jpeg)$/i.test(rawFilename)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid frame filename pattern. Only frame JPEG files are accepted.'
      })
    }

    const safeVid = videoId
    const safeFile = path.basename(rawFilename)

    if (supabaseStorage.isSupabaseStorageActive()) {
      const obj = await supabaseStorage.downloadBuffer(req.accessToken, userId, safeVid, 'frames', safeFile)
      if (!obj || !obj.buffer) {
        return res.status(404).json({
          success: false,
          message: 'Frame image not found.'
        })
      }
      res.setHeader('Content-Type', obj.contentType || 'image/jpeg')
      res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      return res.send(obj.buffer)
    }

    const frameDir = frameExtractor.getFramesCacheDir(CACHE_BASE_DIR, safeVid, userId)
    const framePath = path.join(frameDir, safeFile)

    // Path traversal defense: ensure file is strictly inside frameDir
    const resolvedPath = path.resolve(framePath)
    const resolvedDir = path.resolve(frameDir)
    if (!resolvedPath.startsWith(resolvedDir + path.sep) || !fs.existsSync(resolvedPath)) {
      return res.status(404).json({
        success: false,
        message: 'Frame image not found.'
      })
    }

    // Set private caching to prevent intermediate shared proxy / CDN leaks of user lecture visuals
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.sendFile(resolvedPath)
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// Cancel in-progress frame extraction job (requires authentication)
app.post('/api/frames/:videoId/cancel', requireAuth, (req, res) => {
  const userId = req.user.id
  const safeVid = String(req.params.videoId).replace(/[^a-zA-Z0-9_-]/g, '_')
  const cancelled = frameExtractor.cancelExtraction(`${userId}_${safeVid}`) || frameExtractor.cancelExtraction(safeVid)
  res.json({
    success: true,
    cancelled
  })
})

// ============================================================================
// PHASE 9D: GEMINI VISION + TRANSCRIPT SYNCHRONIZATION ENDPOINTS
// ============================================================================

// Analyze video frames with Gemini Vision and synchronize with transcript (requires auth & user-scoped)
app.post('/api/visual/analyze', requireAuth, aiApiLimiter, async (req, res) => {
  try {
    const userId = req.user.id
    const { videoId, options = {} } = req.body
    if (!videoId) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a videoId.'
      })
    }

    const safeVid = String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_')

    const useSupabase = supabaseStorage.isSupabaseStorageActive()

    // 1. Load extracted frames manifest from user's scoped cache / Supabase Storage
    const frameManifest = useSupabase
      ? await supabaseStorage.getVideoFrameManifestRemote(req.accessToken, safeVid, userId)
      : frameExtractor.getVideoFrameManifest(CACHE_BASE_DIR, safeVid, userId)
    if (!frameManifest || !Array.isArray(frameManifest.frames) || frameManifest.frames.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No extracted video frames found for this video. Please run frame extraction first.'
      })
    }

    // Hydrate frame images temporarily if stored in Supabase Storage
    let tempFrameDir = null
    const hydratedFrames = []
    if (useSupabase) {
      tempFrameDir = frameExtractor.getFramesCacheDir(CACHE_BASE_DIR, safeVid, userId)
      for (const frame of frameManifest.frames) {
        if (!frame || !frame.filename) continue
        const downloaded = await supabaseStorage.downloadBuffer(req.accessToken, userId, safeVid, 'frames', frame.filename)
        if (downloaded && downloaded.buffer) {
          const tempPath = path.join(tempFrameDir, path.basename(frame.filename))
          fs.writeFileSync(tempPath, downloaded.buffer)
          hydratedFrames.push({ ...frame, path: tempPath, framePath: tempPath })
        }
      }
    }

    // 2. Load transcript segments and topics from user-scoped persistent cache / chunk manifest
    let transcriptSegments = Array.isArray(options.segments) ? options.segments : []
    let topics = Array.isArray(options.topics) ? options.topics : []

    if (transcriptSegments.length === 0) {
      try {
        const cachedTranscript = await transcriptService.getCachedTranscriptRecord({
          videoId: safeVid,
          userId,
          accessToken: req.accessToken,
          cacheBaseDir: CACHE_BASE_DIR
        })
        if (cachedTranscript && Array.isArray(cachedTranscript.segments) && cachedTranscript.segments.length > 0) {
          transcriptSegments = cachedTranscript.segments
        }
      } catch (_) {}
    }

    if (topics.length === 0) {
      for (const candidateLang of ['english', 'hinglish']) {
        const scopedKey = buildScopedCacheKey(safeVid, userId, candidateLang)
        const chunkManifest = chunkEngine.getVideoManifest(CACHE_BASE_DIR, scopedKey)
        if (chunkManifest && chunkManifest.topicCoverage && Array.isArray(chunkManifest.topicCoverage.allTopics)) {
          topics = chunkManifest.topicCoverage.allTopics
          break
        }
      }
    }

    // 3. Select active vision model with automatic backup Vision fallback
    const activeVisionModel = options.modelId || PRIMARY_GEMINI_MODEL
    const visionModels = [
      activeVisionModel,
      ...BACKUP_GEMINI_MODELS.filter((m) => m !== activeVisionModel && visualAnalyzer.isVisionCapableModel(m))
    ]
    const modelExecutor = async (multimodalPayload, requestedModelId) => {
      const ordered = [
        requestedModelId || activeVisionModel,
        ...visionModels.filter((m) => m !== (requestedModelId || activeVisionModel))
      ]
      let lastErr = null
      for (const candidateModel of ordered) {
        if (dailyExhaustedModels.has(candidateModel)) continue
        try {
          return await callGeminiModelWithBackoff(candidateModel, multimodalPayload)
        } catch (err) {
          lastErr = err
        }
      }
      throw lastErr || new Error('All Gemini Vision models failed or exhausted.')
    }

    let visualManifest
    try {
      visualManifest = await visualAnalyzer.analyzeVideoFramesMultimodal({
        videoId: safeVid,
        frames: useSupabase ? hydratedFrames : frameManifest.frames,
        transcriptSegments,
        topics,
        modelExecutor,
        activeModelId: activeVisionModel,
        options: {
          cacheDir: CACHE_BASE_DIR,
          userId,
          promptVersion: options.promptVersion || visualAnalyzer.VISION_PROMPT_VERSION
        }
      })

      if (useSupabase) {
        await supabaseStorage.saveVisualManifestRemote(req.accessToken, safeVid, visualManifest, userId)
      }
    } finally {
      if (useSupabase) {
        frameExtractor.clearVideoFrameCache(CACHE_BASE_DIR, safeVid, userId)
        visualAnalyzer.clearVisualCache(CACHE_BASE_DIR, safeVid, userId)
      }
    }

    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      manifest: visualManifest
    })
  } catch (err) {
    console.error('[Visual] Analysis error:', err.message)
    sendStorageError(res, err, 500)
  }
})

// Retrieve visual analysis manifest (requires authentication & user-scoped)
app.get('/api/visual/:videoId/manifest', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const safeVid = String(req.params.videoId).replace(/[^a-zA-Z0-9_-]/g, '_')
    const manifest = supabaseStorage.isSupabaseStorageActive()
      ? await supabaseStorage.getVisualManifestRemote(req.accessToken, safeVid, userId)
      : visualAnalyzer.getVisualManifest(CACHE_BASE_DIR, safeVid, userId)
    if (!manifest) {
      return res.status(404).json({
        success: false,
        message: 'No visual analysis manifest found for this video ID.'
      })
    }
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      manifest
    })
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// Clear visual analysis cache (requires authentication & user-scoped)
app.post('/api/visual/:videoId/clear', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const safeVid = String(req.params.videoId).replace(/[^a-zA-Z0-9_-]/g, '_')
    const cleared = supabaseStorage.isSupabaseStorageActive()
      ? await supabaseStorage.clearVisualCacheRemote(req.accessToken, safeVid, userId)
      : visualAnalyzer.clearVisualCache(CACHE_BASE_DIR, safeVid, userId)
    res.json({
      success: true,
      cleared
    })
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// ============================================================================
// PHASE 10B: COMPANION SLIDE STORAGE & SECURE ROUTES (STEP 1)
// ============================================================================

// Upload rendered companion slide image(s) from authenticated frontend
app.post('/api/slides/upload', requireAuth, (req, res, next) => {
  slideUpload.any()(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({
          success: false,
          message: `Slide image exceeds the maximum permitted size of ${slideStorage.MAX_IMAGE_SIZE_BYTES / (1024 * 1024)} MB.`
        })
      }
      return res.status(400).json({
        success: false,
        message: err.message
      })
    }
    next()
  })
}, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = req.body.videoId

    if (!slideStorage.validateVideoId(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid or missing videoId. Must be 1-128 alphanumeric, underscore, or hyphen characters.'
      })
    }

    const files = req.files || []
    const useSupabase = supabaseStorage.isSupabaseStorageActive()

    // 1. Check for single or batch multipart upload
    if (files.length > 0) {
      // If single file uploaded
      if (files.length === 1 && req.body.slideNumber) {
        const file = files[0]
        const slideMeta = {
          slideNumber: req.body.slideNumber,
          width: req.body.width,
          height: req.body.height,
          text: req.body.text
        }
        const result = useSupabase
          ? await supabaseStorage.saveSingleSlideRemote(req.accessToken, videoId, userId, slideMeta, file.buffer)
          : slideStorage.saveSingleSlide(CACHE_BASE_DIR, videoId, userId, slideMeta, file.buffer)
        return res.json({
          success: true,
          message: `Slide ${result.slideEntry.slideNumber} uploaded successfully.`,
          slide: result.slideEntry,
          manifest: result.manifest
        })
      }

      // If multiple files uploaded
      let parsedMeta = []
      if (req.body.slidesMeta) {
        try {
          parsedMeta = typeof req.body.slidesMeta === 'string' ? JSON.parse(req.body.slidesMeta) : req.body.slidesMeta
        } catch (_) {}
      }

      const slidesBatch = files.map((file, idx) => {
        const meta = parsedMeta[idx] || {}
        return {
          slideNumber: meta.slideNumber || (idx + 1),
          width: meta.width || req.body.width,
          height: meta.height || req.body.height,
          text: meta.text || '',
          buffer: file.buffer
        }
      })

      const batchResult = useSupabase
        ? await supabaseStorage.saveSlideBatchRemote(req.accessToken, videoId, userId, slidesBatch)
        : slideStorage.saveSlideBatch(CACHE_BASE_DIR, videoId, userId, slidesBatch)
      return res.json({
        success: true,
        message: `Successfully uploaded ${batchResult.uploadedCount} slide(s).`,
        uploadedCount: batchResult.uploadedCount,
        manifest: batchResult.manifest
      })
    }

    // 2. Check for JSON Base64 payload
    if (req.body.imageBase64 && req.body.slideNumber) {
      const rawBase64 = req.body.imageBase64.replace(/^data:image\/\w+;base64,/, '')
      const imageBuffer = Buffer.from(rawBase64, 'base64')
      const slideMeta = {
        slideNumber: req.body.slideNumber,
        width: req.body.width,
        height: req.body.height,
        text: req.body.text
      }
      const result = useSupabase
        ? await supabaseStorage.saveSingleSlideRemote(req.accessToken, videoId, userId, slideMeta, imageBuffer)
        : slideStorage.saveSingleSlide(CACHE_BASE_DIR, videoId, userId, slideMeta, imageBuffer)
      return res.json({
        success: true,
        message: `Slide ${result.slideEntry.slideNumber} uploaded successfully.`,
        slide: result.slideEntry,
        manifest: result.manifest
      })
    }

    // 3. Check for JSON batch of Base64 slides
    if (Array.isArray(req.body.slides) && req.body.slides.length > 0) {
      const slidesBatch = req.body.slides.map((s, idx) => {
        const rawBase64 = String(s.imageBase64 || '').replace(/^data:image\/\w+;base64,/, '')
        return {
          slideNumber: s.slideNumber || (idx + 1),
          width: s.width,
          height: s.height,
          text: s.text,
          buffer: Buffer.from(rawBase64, 'base64')
        }
      })
      const batchResult = useSupabase
        ? await supabaseStorage.saveSlideBatchRemote(req.accessToken, videoId, userId, slidesBatch)
        : slideStorage.saveSlideBatch(CACHE_BASE_DIR, videoId, userId, slidesBatch)
      return res.json({
        success: true,
        message: `Successfully uploaded ${batchResult.uploadedCount} slide(s).`,
        uploadedCount: batchResult.uploadedCount,
        manifest: batchResult.manifest
      })
    }

    return res.status(400).json({
      success: false,
      message: 'No slide image files or base64 payloads provided.'
    })
  } catch (err) {
    console.error('[Slides] Upload failed:', err.message)
    sendStorageError(res, err, 400)
  }
})

// Query companion slide manifest for a video (requires authentication & user-scoped)
app.get('/api/slides/:videoId/manifest', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = req.params.videoId

    if (!slideStorage.validateVideoId(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid videoId format.'
      })
    }

    const manifest = supabaseStorage.isSupabaseStorageActive()
      ? await supabaseStorage.getSlideManifestRemote(req.accessToken, videoId, userId)
      : slideStorage.getSlideManifest(CACHE_BASE_DIR, videoId, userId)
    if (!manifest) {
      return res.status(404).json({
        success: false,
        message: 'No companion slide manifest found for this video ID.'
      })
    }

    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      manifest
    })
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// Query companion slide synchronization manifest (registered before :filename wildcard route)
app.get('/api/slides/:videoId/sync', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = req.params.videoId

    if (!slideStorage.validateVideoId(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid videoId format.'
      })
    }

    const syncManifest = supabaseStorage.isSupabaseStorageActive()
      ? await supabaseStorage.getSlideSyncManifestRemote(req.accessToken, videoId, userId)
      : slideSynchronizer.getSlideSyncManifest(CACHE_BASE_DIR, videoId, userId)
    if (!syncManifest) {
      return res.status(404).json({
        success: false,
        message: 'No companion slide synchronization manifest found for this video.'
      })
    }

    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      manifest: syncManifest
    })
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// Securely serve individual companion slide image (path traversal defended & user-scoped)
app.get('/api/slides/:videoId/:filename', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = String(req.params.videoId || '').trim()
    const rawFilename = String(req.params.filename || '').trim()

    if (!slideStorage.validateVideoId(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid videoId format.'
      })
    }

    if (!slideStorage.validateSlideFilename(rawFilename)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid slide filename pattern. Only slide image files (JPEG, PNG, WebP) are accepted.'
      })
    }

    const safeFile = path.basename(rawFilename)

    if (supabaseStorage.isSupabaseStorageActive()) {
      const obj = await supabaseStorage.downloadBuffer(req.accessToken, userId, videoId, 'slides', safeFile)
      if (!obj || !obj.buffer) {
        return res.status(404).json({
          success: false,
          message: 'Slide image not found.'
        })
      }
      res.setHeader('Content-Type', obj.contentType || 'image/jpeg')
      res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      return res.send(obj.buffer)
    }

    const slidesDir = slideStorage.getSlidesCacheDir(CACHE_BASE_DIR, videoId, userId)
    const slidePath = path.join(slidesDir, safeFile)

    // Path traversal defense: ensure file is strictly inside slidesDir
    const resolvedPath = path.resolve(slidePath)
    const resolvedDir = path.resolve(slidesDir)
    if (!resolvedPath.startsWith(resolvedDir + path.sep) || !fs.existsSync(resolvedPath)) {
      return res.status(404).json({
        success: false,
        message: 'Slide image not found.'
      })
    }

    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.sendFile(resolvedPath)
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// Clear companion slide cache for that video (requires authentication & user-scoped)
app.post('/api/slides/:videoId/clear', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = req.params.videoId

    if (!slideStorage.validateVideoId(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid videoId format.'
      })
    }

    const cleared = supabaseStorage.isSupabaseStorageActive()
      ? await supabaseStorage.clearSlideCacheRemote(req.accessToken, videoId, userId)
      : slideStorage.clearSlideCache(CACHE_BASE_DIR, videoId, userId)
    res.json({
      success: true,
      message: cleared ? 'Slide cache cleared successfully.' : 'No slide cache found to clear.',
      videoId,
      cleared
    })
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// Synchronize uploaded slides with timestamped transcript segments (Phase 10B Step 3)
app.post('/api/slides/:videoId/sync', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = req.params.videoId

    if (!slideStorage.validateVideoId(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid videoId format.'
      })
    }

    const useSupabase = supabaseStorage.isSupabaseStorageActive()
    const slideManifest = useSupabase
      ? await supabaseStorage.getSlideManifestRemote(req.accessToken, videoId, userId)
      : slideStorage.getSlideManifest(CACHE_BASE_DIR, videoId, userId)
    if (!slideManifest || !Array.isArray(slideManifest.slides) || slideManifest.slides.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No companion slide manifest found for this video. Please upload lecture slides first.'
      })
    }

    let rawInput = req.body
    if (req.body && !Array.isArray(req.body)) {
      if (Array.isArray(req.body.transcriptSegments) && req.body.transcriptSegments.length > 0) {
        rawInput = req.body.transcriptSegments
      } else if (Array.isArray(req.body.segments) && req.body.segments.length > 0) {
        rawInput = req.body.segments
      } else if (req.body.transcript) {
        rawInput = req.body.transcript
      } else if (req.body.text) {
        rawInput = req.body.text
      }
    }

    const parsedInput = chunkEngine.parseTranscriptInput(rawInput)
    let segments = Array.isArray(parsedInput.segments) ? parsedInput.segments : []

    // Support plain text transcripts cleanly by synthesizing pseudo-timed segments when raw text has no timestamps
    if (segments.length === 0 && parsedInput.text && parsedInput.text.trim()) {
      const sentences = parsedInput.text.match(/[^.!?\n]+[.!?\n]*/g) || [parsedInput.text]
      segments = sentences
        .map((sentence, idx) => ({
          text: sentence.trim(),
          start: idx * 15,
          duration: 15
        }))
        .filter((seg) => seg.text.length > 0)
    }

    if (!Array.isArray(segments) || segments.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Valid transcript segments or raw transcript text are required for slide synchronization.'
      })
    }

    const normalizedSegments = chunkEngine.normalizeTranscriptSegments(segments)

    const syncManifest = slideSynchronizer.synchronizeSlidesWithTranscript({
      slideManifest,
      transcriptSegments: normalizedSegments,
      videoId,
      userId
    })

    if (useSupabase) {
      await supabaseStorage.saveSlideSyncManifestRemote(req.accessToken, videoId, userId, syncManifest)
    } else {
      slideSynchronizer.saveSlideSyncManifest(CACHE_BASE_DIR, videoId, userId, syncManifest)
    }

    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      message: `Synchronized ${syncManifest.matchedSlides} of ${syncManifest.totalSlides} slides with lecture transcript.`,
      manifest: syncManifest
    })
  } catch (err) {
    console.error('[SlideSync] Synchronization failed:', err.message)
    sendStorageError(res, err, 500)
  }
})

// ============================================================================
// PHASE 10D-5: VISUAL KNOWLEDGE INTEGRATION & SYNCHRONIZATION ENDPOINTS
// ============================================================================

// 1. Synchronize all visual knowledge (Snips, Slides, Video Frames) with Study Notes
app.post('/api/visual-knowledge/:videoId/sync', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = req.params.videoId
    const { notesText, transcriptSegments, options = {} } = req.body

    if (!slideStorage.validateVideoId(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid videoId format.'
      })
    }

    if (!notesText || typeof notesText !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'notesText string is required for visual knowledge synchronization.'
      })
    }

    const useSupabase = supabaseStorage.isSupabaseStorageActive()

    // Load available visual sources for this user and video
    const snipsManifest = useSupabase
      ? await supabaseStorage.getSnipManifestRemote(req.accessToken, videoId, userId)
      : snipStorage.getSnipManifest(CACHE_BASE_DIR, videoId, userId)
    const slideManifest = useSupabase
      ? await supabaseStorage.getSlideManifestRemote(req.accessToken, videoId, userId)
      : slideStorage.getSlideManifest(CACHE_BASE_DIR, videoId, userId)
    const slideSyncManifest = useSupabase
      ? await supabaseStorage.getSlideSyncManifestRemote(req.accessToken, videoId, userId)
      : slideSynchronizer.getSlideSyncManifest(CACHE_BASE_DIR, videoId, userId)
    const visualManifest = useSupabase
      ? await supabaseStorage.getVisualManifestRemote(req.accessToken, videoId, userId)
      : visualAnalyzer.getVisualManifest(CACHE_BASE_DIR, videoId, userId)

    // Normalize transcript segments if provided
    let normalizedSegments = []
    if (Array.isArray(transcriptSegments) && transcriptSegments.length > 0) {
      normalizedSegments = chunkEngine.normalizeTranscriptSegments(transcriptSegments)
    }

    // Run unified visual knowledge synchronization
    const manifest = visualKnowledgeSync.synchronizeVisualKnowledge({
      notesText,
      videoId,
      userId,
      transcriptSegments: normalizedSegments,
      slideSyncManifest,
      slideManifest,
      snipsManifest,
      visualManifest,
      baseCacheDir: CACHE_BASE_DIR
    })

    if (useSupabase) {
      await supabaseStorage.saveVisualKnowledgeManifestRemote(req.accessToken, videoId, userId, manifest)
    }

    // Generate section-enriched study notes
    const enrichedNotes = visualKnowledgeSync.enrichNotesWithUnifiedVisuals(notesText, manifest)

    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      message: `Synchronized ${manifest.matchedCount} visual(s) across note sections (${manifest.unmatchedCount} unmatched).`,
      manifest,
      enrichedNotes
    })
  } catch (err) {
    console.error('[VisualKnowledgeSync] Sync error:', err.message)
    sendStorageError(res, err, 500)
  }
})

// 2. Query existing visual knowledge manifest
app.get('/api/visual-knowledge/:videoId/manifest', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = req.params.videoId

    if (!slideStorage.validateVideoId(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid videoId format.'
      })
    }

    const manifest = supabaseStorage.isSupabaseStorageActive()
      ? await supabaseStorage.getVisualKnowledgeManifestRemote(req.accessToken, videoId, userId)
      : visualKnowledgeSync.getVisualKnowledgeManifest(CACHE_BASE_DIR, videoId, userId)
    if (!manifest) {
      return res.status(404).json({
        success: false,
        message: 'No visual knowledge manifest found for this lecture.'
      })
    }

    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      manifest
    })
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// 3. Re-enrich existing notes with visual knowledge manifest
app.post('/api/visual-knowledge/:videoId/enrich', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = req.params.videoId
    const { notesText } = req.body

    if (!slideStorage.validateVideoId(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid videoId format.'
      })
    }

    if (!notesText || typeof notesText !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'notesText string is required.'
      })
    }

    const manifest = supabaseStorage.isSupabaseStorageActive()
      ? await supabaseStorage.getVisualKnowledgeManifestRemote(req.accessToken, videoId, userId)
      : visualKnowledgeSync.getVisualKnowledgeManifest(CACHE_BASE_DIR, videoId, userId)
    if (!manifest) {
      return res.json({
        success: true,
        enrichedNotes: notesText,
        message: 'No visual knowledge manifest found; returned original notes.'
      })
    }

    const enrichedNotes = visualKnowledgeSync.enrichNotesWithUnifiedVisuals(notesText, manifest)

    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      enrichedNotes
    })
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// 4. Query storage persistence health and deployment status
app.get('/api/storage/health', requireAuth, async (req, res) => {
  try {
    if (supabaseStorage.isSupabaseStorageActive()) {
      const remoteHealth = await supabaseStorage.checkSupabaseStorageHealth(req.accessToken)
      res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
      return res.status(remoteHealth.healthy ? 200 : 503).json({
        success: remoteHealth.healthy,
        storage: remoteHealth,
        ...remoteHealth
      })
    }

    const health = storagePersistence.checkStorageHealth(CACHE_BASE_DIR)
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: health.healthy,
      storage: health,
      storageEngine: 'Local Development Filesystem',
      mode: 'local',
      healthy: health.healthy
    })
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// 5. Generate short-lived temporary signed URL for private media object (never stored in study notes)
app.get('/api/storage/signed-url', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = String(req.query.videoId || '').trim()
    const category = String(req.query.category || '').trim()
    const filename = String(req.query.filename || '').trim()
    const expiresIn = Number(req.query.expiresIn) || 60

    if (!supabaseStorage.isSupabaseStorageActive()) {
      return res.status(400).json({
        success: false,
        message: 'Signed URLs are only available when Supabase Storage mode is active. Use authenticated proxy routes in local development.'
      })
    }

    const result = await supabaseStorage.createSignedAccessUrl(
      req.accessToken,
      userId,
      videoId,
      category,
      filename,
      expiresIn
    )

    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      ...result
    })
  } catch (err) {
    sendStorageError(res, err, 400)
  }
})

// ============================================================================
// PHASE 10D-3: LECTURE VISUAL SNIP & BOOKMARK TOOL ENDPOINTS
// ============================================================================

// 1. Upload or paste a lecture visual snip (supports Multipart FormData or Base64 JSON)
app.post('/api/snips/:videoId', requireAuth, (req, res, next) => {
  snipUpload.single('snipImage')(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({
          success: false,
          message: `Snip image exceeds the maximum permitted size of ${snipStorage.MAX_IMAGE_SIZE_BYTES / (1024 * 1024)} MB.`
        })
      }
      return res.status(400).json({
        success: false,
        message: err.message
      })
    }
    next()
  })
}, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = req.params.videoId

    if (!snipStorage.validateVideoId(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid or missing videoId. Must be 1-128 alphanumeric, underscore, or hyphen characters.'
      })
    }

    let imageBuffer = null

    // Check for multipart file upload
    if (req.file && req.file.buffer) {
      imageBuffer = req.file.buffer
    } else if (req.body && req.body.imageBase64) {
      // Check for Base64 payload (e.g. from clipboard paste)
      const base64Data = req.body.imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '')
      try {
        imageBuffer = Buffer.from(base64Data, 'base64')
      } catch (_) {
        return res.status(400).json({
          success: false,
          message: 'Invalid Base64 image payload.'
        })
      }
    }

    if (!imageBuffer || imageBuffer.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No image file or base64 image payload provided.'
      })
    }

    const snipMeta = {
      title: req.body.title,
      description: req.body.description,
      timestampSeconds: req.body.timestampSeconds !== undefined ? req.body.timestampSeconds : null,
      formattedTimestamp: req.body.formattedTimestamp
    }

    const { snip, manifest, deduplicated } = supabaseStorage.isSupabaseStorageActive()
      ? await supabaseStorage.saveSnipRemote(req.accessToken, videoId, userId, snipMeta, imageBuffer)
      : snipStorage.saveSnip(
          CACHE_BASE_DIR,
          videoId,
          userId,
          snipMeta,
          imageBuffer
        )

    res.status(201).json({
      success: true,
      deduplicated: Boolean(deduplicated),
      message: deduplicated ? 'Duplicate lecture snip detected; existing snip reused.' : 'Lecture snip saved successfully!',
      snip,
      manifest
    })
  } catch (err) {
    console.error('[SnipStorage] Failed to save snip:', err.message)
    sendStorageError(res, err, 400)
  }
})

// 2. List saved snips for a lecture
app.get('/api/snips/:videoId', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = req.params.videoId

    if (!snipStorage.validateVideoId(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid videoId format.'
      })
    }

    const manifest = supabaseStorage.isSupabaseStorageActive()
      ? await supabaseStorage.getSnipManifestRemote(req.accessToken, videoId, userId)
      : snipStorage.getSnipManifest(CACHE_BASE_DIR, videoId, userId)

    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      totalSnips: manifest ? manifest.snips.length : 0,
      snips: manifest ? manifest.snips : []
    })
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// 3. Serve a single snip image securely with strict Bearer authentication and user isolation
app.get('/api/snips/:videoId/:filename', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = req.params.videoId
    const filename = req.params.filename

    if (!snipStorage.validateVideoId(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid videoId.'
      })
    }

    // Strict filename pattern defense against path traversal
    if (!/^snip_[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp)$/i.test(filename)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid snip filename.'
      })
    }

    const ext = path.extname(filename).toLowerCase()
    const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'

    if (supabaseStorage.isSupabaseStorageActive()) {
      const obj = await supabaseStorage.downloadBuffer(req.accessToken, userId, videoId, 'snips', filename)
      if (!obj || !obj.buffer) {
        return res.status(404).json({
          success: false,
          message: 'Snip image not found.'
        })
      }
      res.setHeader('Content-Type', obj.contentType || mimeType)
      res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      return res.send(obj.buffer)
    }

    const snipsDir = snipStorage.getSnipsCacheDir(CACHE_BASE_DIR, videoId, userId)
    const filePath = path.join(snipsDir, filename)

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({
        success: false,
        message: 'Snip image not found.'
      })
    }

    res.setHeader('Content-Type', mimeType)
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.setHeader('X-Content-Type-Options', 'nosniff')

    const stream = fs.createReadStream(filePath)
    stream.on('error', (err) => {
      console.error('[SnipImage] Stream error:', err.message)
      if (!res.headersSent) {
        res.status(500).json({ success: false, message: 'Failed to stream snip image.' })
      }
    })
    stream.pipe(res)
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// 4. Delete an existing snip
app.delete('/api/snips/:videoId/:snipId', requireAuth, async (req, res) => {
  const userId = req.user.id
  const videoId = req.params.videoId
  const snipId = req.params.snipId

  if (!snipStorage.validateVideoId(videoId)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid videoId.'
    })
  }

  if (!snipStorage.validateSnipId(snipId)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid snipId.'
    })
  }

  try {
    const { deletedSnip, manifest } = supabaseStorage.isSupabaseStorageActive()
      ? await supabaseStorage.deleteSnipRemote(req.accessToken, videoId, userId, snipId)
      : snipStorage.deleteSnip(CACHE_BASE_DIR, videoId, userId, snipId)
    res.json({
      success: true,
      message: 'Snip deleted successfully.',
      deletedSnip,
      manifest
    })
  } catch (err) {
    sendStorageError(res, err, 404)
  }
})

// ============================================================================
// PHASE 10D-4: VISUAL DIAGRAM & FORMULA RECOGNITION ENDPOINTS
// ============================================================================

// 5. Analyze an educational visual snip on-demand with Vision AI
app.post('/api/snips/:videoId/:snipId/analyze', requireAuth, aiApiLimiter, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = req.params.videoId
    const snipId = req.params.snipId

    if (!snipStorage.validateVideoId(videoId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid videoId.'
      })
    }

    if (!snipStorage.validateSnipId(snipId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid snipId.'
      })
    }

    const useSupabase = supabaseStorage.isSupabaseStorageActive()
    const manifest = useSupabase
      ? await supabaseStorage.getSnipManifestRemote(req.accessToken, videoId, userId)
      : snipStorage.getSnipManifest(CACHE_BASE_DIR, videoId, userId)
    if (!manifest || !Array.isArray(manifest.snips)) {
      return res.status(404).json({
        success: false,
        message: 'No snips found for this lecture.'
      })
    }

    const snip = manifest.snips.find(s => s.snipId === snipId)
    if (!snip) {
      return res.status(404).json({
        success: false,
        message: `Snip "${snipId}" not found.`
      })
    }

    let imageBuffer = null
    if (useSupabase) {
      const downloaded = await supabaseStorage.downloadBuffer(req.accessToken, userId, videoId, 'snips', snip.filename)
      imageBuffer = downloaded?.buffer || null
    } else {
      const snipsDir = snipStorage.getSnipsCacheDir(CACHE_BASE_DIR, videoId, userId)
      const imagePath = path.join(snipsDir, snip.filename)
      if (fs.existsSync(imagePath)) {
        imageBuffer = fs.readFileSync(imagePath)
      }
    }

    if (!imageBuffer) {
      return res.status(404).json({
        success: false,
        message: 'Snip image file not found in storage.'
      })
    }
    const imageHash = visualAnalyzer.hashImageBuffer(imageBuffer)
    const activeVisionModel = req.body.modelId || PRIMARY_GEMINI_MODEL
    const forceRefresh = Boolean(req.body.forceRefresh)

    if (!visualAnalyzer.isVisionCapableModel(activeVisionModel)) {
      return res.status(400).json({
        success: false,
        message: `Model "${activeVisionModel}" is not multimodal vision capable.`
      })
    }

    const cacheKey = visualAnalyzer.getSnipAnalysisCacheKey({
      imageHash,
      modelId: activeVisionModel,
      promptVersion: visualAnalyzer.VISUAL_PROMPT_VERSION,
      schemaVersion: visualAnalyzer.VISUAL_ANALYSIS_SCHEMA_VERSION
    })

    // Check disk cache first unless forceRefresh is true
    if (!forceRefresh) {
      const cached = visualAnalyzer.getSnipAnalysisCache(CACHE_BASE_DIR, userId, cacheKey)
      if (cached && cached.analysis) {
        if (useSupabase) {
          await supabaseStorage.updateSnipAnalysisRemote(req.accessToken, videoId, userId, snipId, cached.analysis)
        } else {
          snipStorage.updateSnipAnalysis(CACHE_BASE_DIR, videoId, userId, snipId, cached.analysis)
        }
        res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
        return res.json({
          success: true,
          cached: true,
          analysis: cached.analysis,
          message: 'Retrieved cached visual analysis.'
        })
      }
    }

    // Check if model is in temporary quota cooldown
    const snipCooldown = getModelCooldownState(activeVisionModel)
    if (snipCooldown) {
      return res.status(429).json({
        success: false,
        quotaExhausted: true,
        cooldownUntil: snipCooldown.exhaustedUntilIso,
        message: 'Gemini free-tier quota cooldown is active. Please try again shortly or continue studying with the original visual.'
      })
    }

    // Model executor using server's callGeminiModelWithBackoff
    const modelExecutor = async (multimodalPayload, modelId) => {
      return await callGeminiModelWithBackoff(modelId, multimodalPayload)
    }

    // Run multimodal recognition
    const analysis = await visualAnalyzer.analyzeEducationalImage({
      imageBuffer,
      mimeType: snip.mimeType || 'image/jpeg',
      modelExecutor,
      modelId: activeVisionModel,
      options: {
        title: snip.title,
        context: {
          title: snip.title,
          description: snip.description,
          timestamp: snip.timestampSeconds,
          formattedTime: snip.formattedTimestamp
        },
        sourceImageReference: {
          videoId,
          snipId,
          filename: snip.filename,
          imageHash
        }
      }
    })

    // Persist to user-scoped cache atomically
    visualAnalyzer.saveSnipAnalysisCache(CACHE_BASE_DIR, userId, cacheKey, {
      analysis,
      videoId,
      snipId,
      filename: snip.filename
    })

    // Update manifest so analysis is persistent with the snip
    if (useSupabase) {
      await supabaseStorage.updateSnipAnalysisRemote(req.accessToken, videoId, userId, snipId, analysis)
    } else {
      snipStorage.updateSnipAnalysis(CACHE_BASE_DIR, videoId, userId, snipId, analysis)
    }

    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      cached: false,
      analysis,
      message: 'Visual analysis complete!'
    })

  } catch (err) {
    console.error('[SnipAnalysis] Error analyzing snip:', err.message)
    const classified = chunkEngine.classifyApiError(err)

    if (classified.type === 'DAILY_QUOTA_EXHAUSTED' || classified.type === 'RATE_LIMIT_429' || err.isDailyExhausted) {
      return res.status(429).json({
        success: false,
        quotaExhausted: true,
        message: err.message || 'Gemini rate limit or quota exceeded. Original image preserved.'
      })
    }

    res.status(500).json({
      success: false,
      message: err.message || 'Failed to analyze visual snip.'
    })
  }
})

// 6. Retrieve existing visual analysis for a snip
app.get('/api/snips/:videoId/:snipId/analysis', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id
    const videoId = req.params.videoId
    const snipId = req.params.snipId

    if (!snipStorage.validateVideoId(videoId) || !snipStorage.validateSnipId(snipId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid videoId or snipId.'
      })
    }

    const manifest = supabaseStorage.isSupabaseStorageActive()
      ? await supabaseStorage.getSnipManifestRemote(req.accessToken, videoId, userId)
      : snipStorage.getSnipManifest(CACHE_BASE_DIR, videoId, userId)
    if (!manifest || !Array.isArray(manifest.snips)) {
      return res.status(404).json({
        success: false,
        message: 'Snip not found.'
      })
    }

    const snip = manifest.snips.find(s => s.snipId === snipId)
    if (!snip) {
      return res.status(404).json({
        success: false,
        message: 'Snip not found.'
      })
    }

    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      analysis: snip.analysis || null
    })
  } catch (err) {
    sendStorageError(res, err, 500)
  }
})

// 7. Standalone Educational Visual Analysis endpoint (supports image upload or base64)
app.post('/api/visual/analyze-image', requireAuth, aiApiLimiter, (req, res, next) => {
  snipUpload.single('image')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ success: false, message: err.message })
    }
    next()
  })
}, async (req, res) => {
  try {
    const userId = req.user.id
    let imageBuffer = null
    let mimeType = 'image/jpeg'

    if (req.file && req.file.buffer) {
      imageBuffer = req.file.buffer
      mimeType = req.file.mimetype || 'image/jpeg'
    } else if (req.body && req.body.imageBase64) {
      const base64Data = req.body.imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '')
      imageBuffer = Buffer.from(base64Data, 'base64')
      const match = req.body.imageBase64.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/)
      if (match) mimeType = match[1]
    }

    if (!imageBuffer || imageBuffer.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No image provided for visual analysis.'
      })
    }

    const validation = snipStorage.validateImageBuffer(imageBuffer)
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: validation.error
      })
    }

    const imageHash = visualAnalyzer.hashImageBuffer(imageBuffer)
    const activeVisionModel = req.body.modelId || PRIMARY_GEMINI_MODEL
    const cacheKey = visualAnalyzer.getSnipAnalysisCacheKey({
      imageHash,
      modelId: activeVisionModel,
      promptVersion: visualAnalyzer.VISUAL_PROMPT_VERSION,
      schemaVersion: visualAnalyzer.VISUAL_ANALYSIS_SCHEMA_VERSION
    })

    if (!req.body.forceRefresh) {
      const cached = visualAnalyzer.getSnipAnalysisCache(CACHE_BASE_DIR, userId, cacheKey)
      if (cached && cached.analysis) {
        res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
        return res.json({
          success: true,
          cached: true,
          analysis: cached.analysis
        })
      }
    }

    const imgCooldown = getModelCooldownState(activeVisionModel)
    if (imgCooldown) {
      return res.status(429).json({
        success: false,
        quotaExhausted: true,
        cooldownUntil: imgCooldown.exhaustedUntilIso,
        message: 'Gemini free-tier quota cooldown is active. Please retry after cooldown expires.'
      })
    }

    const modelExecutor = async (multimodalPayload, modelId) => {
      return await callGeminiModelWithBackoff(modelId, multimodalPayload)
    }

    const analysis = await visualAnalyzer.analyzeEducationalImage({
      imageBuffer,
      mimeType: validation.mimeType,
      modelExecutor,
      modelId: activeVisionModel,
      options: {
        title: req.body.title || 'User Educational Image',
        context: {
          title: req.body.title,
          description: req.body.description
        },
        sourceImageReference: {
          imageHash
        }
      }
    })

    visualAnalyzer.saveSnipAnalysisCache(CACHE_BASE_DIR, userId, cacheKey, { analysis })

    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    res.json({
      success: true,
      cached: false,
      analysis
    })
  } catch (err) {
    const classified = chunkEngine.classifyApiError(err)
    const statusCode = classified.type === 'DAILY_QUOTA_EXHAUSTED' || classified.type === 'RATE_LIMIT_429' ? 429 : 500
    res.status(statusCode).json({
      success: false,
      message: err.message
    })
  }
})

// Global Express Error Handler: Guarantees the API ALWAYS returns JSON, never HTML
app.use((err, req, res, next) => {
  console.error('Express Error Handler caught:', err.message)

  if (err.type === 'entity.too.large') {
    return res.status(413).json({
      success: false,
      message: 'Request payload is too large. Please try a shorter video or transcript.'
    })
  }

  res.status(err.status || 500).json({
    success: false,
    message: err.message || 'An internal server error occurred.'
  })
})

const PORT = process.env.PORT || 5000

if (require.main === module) {
  const storageHealth = storagePersistence.checkStorageHealth(CACHE_BASE_DIR)
  if (!storageHealth.healthy) {
    console.error('[STORAGE WARNING] Storage health check failed:', storageHealth.error)
  } else if (!storageHealth.isPersistent) {
    console.warn(storageHealth.warning)
  } else {
    console.log(`[Storage] Base directory verified: ${storageHealth.baseDir} (${storageHealth.provider})`)
  }
  const cleaned = storagePersistence.cleanupOrphanedTempFiles(CACHE_BASE_DIR)
  if (cleaned > 0) {
    console.log(`[Storage] Cleaned ${cleaned} orphaned temp file(s).`)
  }

  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`)
  })
}

module.exports = {
  app,
  CACHE_BASE_DIR,
  storagePersistence,
  supabaseStorage,
  transcriptService,
  codeVerifier,
  directVideoService,
  slideStorage,
  slideSynchronizer,
  snipStorage,
  visualAnalyzer,
  visualKnowledgeSync,
  callGeminiModelWithBackoff,
  callOllamaWithSubChunks,
  executeWithFallbackHierarchy,
  dailyExhaustedModels,
  modelCooldownMap,
  getModelCooldownState,
  setModelCooldown,
  clearModelCooldown,
  clearAllModelCooldowns,
  DEFAULT_GEMINI_CHUNK_TIMEOUT_MS,
  DEFAULT_GEMINI_SYNTHESIS_TIMEOUT_MS,
  activeJobs,
  runOptionalAuth,
  buildSingleChunkMasterPrompt,
  processNotesGenerationPipeline,
  PRIMARY_GEMINI_MODEL,
  BACKUP_GEMINI_MODELS,
  ALL_GEMINI_MODELS,
  OLLAMA_MODEL,
  parseAllowedOrigins,
  getRateLimitKey,
  generalApiLimiter,
  aiApiLimiter
}
