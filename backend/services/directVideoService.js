const { GoogleGenAI } = require('@google/genai')
const chunkEngine = require('./chunkEngine')
const codeVerifier = require('./codeVerifier')

// Verified POC baseline configuration (Phase POC: pcKY4hjDrxk)
const DIRECT_VIDEO_ENABLED = false
const DIRECT_VIDEO_MODEL = 'gemini-3.8-flash'
const DIRECT_VIDEO_RESOLUTION = 'low'
const DIRECT_VIDEO_PROCESSING_TYPE = 'static'
const DIRECT_VIDEO_FPS = 1

// Empirical video tokenization at low resolution / 1 FPS (~91 tok/s on pcKY4hjDrxk) + buffer
const EST_VIDEO_TOKENS_PER_SECOND = 100
const EST_OUTPUT_RESERVE_TOKENS = 8000

const DEFAULT_MAX_DURATION_SECONDS = 2400 // 40 minutes
const DEFAULT_MAX_TOKEN_BUDGET = 220000 // Safe margin below 250,000 TPM Free Tier
const DEFAULT_TIMEOUT_MS = 180000 // 3 minutes

let customClientFactory = null

function getDirectVideoConfig() {
  const maxDuration = Number(process.env.DIRECT_VIDEO_MAX_DURATION_SECONDS)
  const maxBudget = Number(process.env.DIRECT_VIDEO_MAX_TOKEN_BUDGET)
  const timeoutMs = Number(process.env.DIRECT_VIDEO_TIMEOUT_MS)

  return {
    enabled: DIRECT_VIDEO_ENABLED,
    model: DIRECT_VIDEO_MODEL,
    resolution: DIRECT_VIDEO_RESOLUTION,
    processingType: DIRECT_VIDEO_PROCESSING_TYPE,
    fps: DIRECT_VIDEO_FPS,
    maxDurationSeconds:
      Number.isFinite(maxDuration) && maxDuration > 0 ? Math.floor(maxDuration) : DEFAULT_MAX_DURATION_SECONDS,
    maxTokenBudget:
      Number.isFinite(maxBudget) && maxBudget >= 10000 ? Math.floor(maxBudget) : DEFAULT_MAX_TOKEN_BUDGET,
    timeoutMs:
      Number.isFinite(timeoutMs) && timeoutMs >= 5000 ? Math.floor(timeoutMs) : DEFAULT_TIMEOUT_MS
  }
}

function assertDirectVideoEnabled() {
  if (!DIRECT_VIDEO_ENABLED) {
    throw createDirectVideoError(
      'Gemini Direct Video processing is temporarily disabled to prevent unexpected API usage. Please use Transcript-Based Generation.',
      { status: 503, code: 'DIRECT_VIDEO_DISABLED' }
    )
  }
}

function createDirectVideoError(message, { status = 400, code = 'DIRECT_VIDEO_ERROR', details = null } = {}) {
  const err = new Error(message)
  err.status = status
  err.code = code
  if (details) err.details = details
  return err
}

function extractPublicYoutubeVideoId(input) {
  if (!input || typeof input !== 'string') return null
  const trimmed = input.trim()
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
    return trimmed
  }

  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.replace(/^www\./i, '').toLowerCase()
    if (host === 'youtu.be') {
      const seg = parsed.pathname.split('/').filter(Boolean)[0]
      return seg && /^[a-zA-Z0-9_-]{11}$/.test(seg) ? seg : null
    }
    if (host === 'youtube.com' || host === 'm.youtube.com') {
      if (parsed.pathname === '/watch') {
        const v = parsed.searchParams.get('v')
        return v && /^[a-zA-Z0-9_-]{11}$/.test(v) ? v : null
      }
      const pathMatch = parsed.pathname.match(/^\/(?:embed|live|shorts|v)\/([a-zA-Z0-9_-]{11})(?:\/|$)/)
      if (pathMatch) {
        return pathMatch[1]
      }
    }
  } catch (_) {
    return null
  }
  return null
}

function normalizeLanguage(language) {
  if (!language || typeof language !== 'string') return 'english'
  const clean = language.trim().toLowerCase()
  if (clean === 'hinglish') return 'hinglish'
  return 'english'
}

function sanitizeLogErrorMessage(err) {
  const raw = String(err?.message || 'Unknown error')
  return raw
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 400)
}

function buildDirectVideoPrompt({ videoTitle = 'YouTube Lecture', durationSeconds = null, language = 'english' } = {}) {
  const normalizedLang = normalizeLanguage(language)
  const subjectProfile = chunkEngine.analyzeSourceSubjectProfile({ title: videoTitle })
  const langConfig = chunkEngine.getLanguageInstructions(normalizedLang, { subjectProfile })
  const subjectBlock = chunkEngine.buildSubjectGuidanceBlock(subjectProfile)
  const safeTitle = String(videoTitle || 'YouTube Lecture').replace(/[\r\n]+/g, ' ').trim().slice(0, 180)
  const durationLabel =
    Number.isFinite(durationSeconds) && durationSeconds > 0
      ? `${Math.floor(durationSeconds / 60)}m ${Math.floor(durationSeconds % 60)}s`
      : 'unspecified duration'

  return `You are an elite academic educator creating comprehensive, university-grade lecture study notes by directly analyzing both the visual frames (slides, whiteboard drawings, diagrams, equations, graphs, or code shown on screen) and spoken explanation in this YouTube lecture video ("${safeTitle}", ${durationLabel}).

${subjectBlock}

CRITICAL GROUNDING & ANTI-HALLUCINATION RULES:
1. ZERO FABRICATION: Include ONLY concepts, definitions, mechanisms, equations, diagrams, and worked examples that are genuinely taught or shown in this lecture video. Do NOT invent missing steps, hypothetical data, programming simulations, or unseen slides.
2. SOURCE ATTRIBUTION: Label material directly taught or shown in the video as [Lecture Content] where helpful, and if a concise clarification is strictly needed to explain an incomplete step, keep it short (1-2 paragraphs max) and explicitly mark it as [AI Supplementary Explanation]. Never force an example into every supplementary topic.
3. VISUAL EVIDENCE PRIORITY: Faithfully capture board diagrams, chemical/molecular structures, biological processes, formulas, or code shown on screen without altering variable names or notation.
4. TIMESTAMP PRESERVATION: Include accurate lecture timestamps in [MM:SS] or [HH:MM:SS] format beside major section headings, worked examples, and key transitions so the student can jump directly to the exact video moment.
5. CODE GUARDRAIL: Only write programming code when coding is genuinely taught in the lecture (never invent Java/Python for non-programming subjects), clearly noting any unverified output as "# Expected Output (Unverified):".

${langConfig.extractionRules}

REQUIRED DOCUMENT STRUCTURE:
1. Lecture Title & Overview (concise context, learning objectives, and key timestamps)
2. Core Concepts & Intuitions (deep academic prose + exact lecture board intuition + timestamps)
3. Mathematical Formulations, Chemical Equations & Reactions / Derivations (as applicable to the subject)
4. Diagrams, Structures & Visual Traces (Mermaid diagrams strictly grounded in visible board/slide structures + Markdown comparison tables)
5. Worked Examples (derivations, numericals, or lecture-taught code strictly matching the subject)
6. Structured Summary & Comparison Table (concise high-signal comparison or key takeaways table without repetitive boilerplate)`
}

function estimateDirectVideoTokens({ durationSeconds, promptText = '' } = {}) {
  assertDirectVideoEnabled()
  const duration = Number(durationSeconds)
  if (!Number.isFinite(duration) || duration <= 0) {
    throw createDirectVideoError(
      'Valid positive video duration (in seconds) is required before running Gemini Direct Video.',
      { status: 400, code: 'VIDEO_DURATION_REQUIRED' }
    )
  }

  const videoTokens = Math.ceil(duration * EST_VIDEO_TOKENS_PER_SECOND)
  const promptTokens = Math.max(400, Math.ceil(String(promptText || '').length / 4))
  const estimatedInputTokens = videoTokens + promptTokens
  const estimatedOutputReserveTokens = EST_OUTPUT_RESERVE_TOKENS
  const estimatedTotalTokens = estimatedInputTokens + estimatedOutputReserveTokens

  return {
    durationSeconds: Math.round(duration),
    videoTokens,
    promptTokens,
    estimatedInputTokens,
    estimatedOutputReserveTokens,
    estimatedTotalTokens,
    model: DIRECT_VIDEO_MODEL,
    resolution: DIRECT_VIDEO_RESOLUTION,
    fps: DIRECT_VIDEO_FPS,
    tokensPerSecondRate: EST_VIDEO_TOKENS_PER_SECOND
  }
}

function validateDirectVideoRequest({ videoId, youtubeUrl, videoTitle, durationSeconds, language = 'english' } = {}) {
  assertDirectVideoEnabled()
  const config = getDirectVideoConfig()
  const resolvedId = extractPublicYoutubeVideoId(videoId || youtubeUrl)
  if (!resolvedId) {
    throw createDirectVideoError(
      'A valid public YouTube video URL or 11-character video ID is required for Direct Video generation.',
      { status: 400, code: 'INVALID_VIDEO_ID' }
    )
  }

  const duration = Number(durationSeconds)
  if (!Number.isFinite(duration) || duration <= 0) {
    throw createDirectVideoError(
      'Video duration could not be verified yet. Wait for the YouTube player to load metadata (or fetch transcript duration) before generating via Direct Video.',
      { status: 400, code: 'VIDEO_DURATION_REQUIRED' }
    )
  }

  if (duration > config.maxDurationSeconds) {
    const mins = (duration / 60).toFixed(1)
    const maxMins = (config.maxDurationSeconds / 60).toFixed(0)
    throw createDirectVideoError(
      `Video duration (${mins} min) exceeds the safe Direct Video limit (${maxMins} min / ${config.maxDurationSeconds}s) to protect free-tier TPM/RPD quota. Please use Transcript-Based Generation for longer lectures.`,
      {
        status: 400,
        code: 'VIDEO_TOO_LONG',
        details: { durationSeconds: duration, maxDurationSeconds: config.maxDurationSeconds }
      }
    )
  }

  const normalizedLang = normalizeLanguage(language)
  const prompt = buildDirectVideoPrompt({
    videoTitle,
    durationSeconds: duration,
    language: normalizedLang
  })
  const estimate = estimateDirectVideoTokens({
    durationSeconds: duration,
    promptText: prompt
  })

  if (estimate.estimatedTotalTokens > config.maxTokenBudget) {
    throw createDirectVideoError(
      `Estimated token usage (${estimate.estimatedTotalTokens.toLocaleString()} tokens) exceeds the configured safe token budget (${config.maxTokenBudget.toLocaleString()} tokens). Please use Transcript-Based Generation for this lecture.`,
      {
        status: 400,
        code: 'TOKEN_BUDGET_EXCEEDED',
        details: {
          estimatedTotalTokens: estimate.estimatedTotalTokens,
          maxTokenBudget: config.maxTokenBudget
        }
      }
    )
  }

  return {
    valid: true,
    videoId: resolvedId,
    canonicalUrl: `https://www.youtube.com/watch?v=${resolvedId}`,
    durationSeconds: Math.round(duration),
    language: normalizedLang,
    prompt,
    estimate,
    limits: {
      maxDurationSeconds: config.maxDurationSeconds,
      maxTokenBudget: config.maxTokenBudget,
      timeoutMs: config.timeoutMs
    }
  }
}

function buildInteractionsPayload({ canonicalUrl, prompt }) {
  return {
    model: DIRECT_VIDEO_MODEL,
    input: [
      {
        type: 'video',
        uri: canonicalUrl,
        resolution: DIRECT_VIDEO_RESOLUTION,
        processing: {
          type: DIRECT_VIDEO_PROCESSING_TYPE,
          fps: DIRECT_VIDEO_FPS
        }
      },
      {
        type: 'text',
        text: prompt
      }
    ]
  }
}

function extractInteractionText(interaction) {
  if (!interaction) return ''
  if (typeof interaction.output_text === 'string' && interaction.output_text.trim()) {
    return interaction.output_text.trim()
  }
  const outputs = Array.isArray(interaction.outputs) ? interaction.outputs : []
  const chunks = []
  for (const item of outputs) {
    if (!item) continue
    if (typeof item.text === 'string' && item.text.trim()) {
      chunks.push(item.text.trim())
    } else if (typeof item.content === 'string' && item.content.trim()) {
      chunks.push(item.content.trim())
    } else if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part && typeof part.text === 'string' && part.text.trim()) {
          chunks.push(part.text.trim())
        }
      }
    }
  }
  return chunks.join('\n\n').trim()
}

function classifyDirectVideoFailure(err) {
  if (!err) {
    return createDirectVideoError('Unknown Direct Video failure.', { status: 500, code: 'DIRECT_VIDEO_FAILED' })
  }
  if (err.code === 'INVALID_VIDEO_ID' || err.code === 'VIDEO_DURATION_REQUIRED' || err.code === 'VIDEO_TOO_LONG' || err.code === 'TOKEN_BUDGET_EXCEEDED') {
    return err
  }
  if (err.code === 'DIRECT_VIDEO_TIMEOUT' || /timeout|timed out/i.test(String(err.message || ''))) {
    return createDirectVideoError(
      'Gemini Direct Video analysis timed out before completing. No automatic retry was triggered to protect your quota.',
      { status: 504, code: 'DIRECT_VIDEO_TIMEOUT' }
    )
  }
  if (err.code === 'DIRECT_VIDEO_ABORTED' || err.name === 'AbortError' || /aborted|cancelled/i.test(String(err.message || ''))) {
    return createDirectVideoError(
      'Direct Video generation was cancelled.',
      { status: 499, code: 'DIRECT_VIDEO_ABORTED' }
    )
  }

  const classified = chunkEngine.classifyApiError(err)
  if (classified.type === 'DAILY_QUOTA_EXHAUSTED') {
    return createDirectVideoError(
      'Gemini free-tier daily quota (RPD) is exhausted for Direct Video today. Please switch to Transcript-Based Generation or wait for quota reset.',
      { status: 429, code: 'DAILY_QUOTA_EXHAUSTED' }
    )
  }
  if (classified.type === 'RATE_LIMIT_429') {
    return createDirectVideoError(
      'Gemini API rate limit (RPM/TPM) reached during Direct Video request. No automatic retry was triggered to preserve quota; please wait a minute before trying again.',
      { status: 429, code: 'RATE_LIMIT_429' }
    )
  }
  if (classified.type === 'TEMPORARY_503') {
    return createDirectVideoError(
      'Gemini Direct Video service is temporarily busy (HTTP 503). Please retry manually shortly or use Transcript-Based Generation.',
      { status: 503, code: 'MODEL_UNAVAILABLE' }
    )
  }
  if (classified.type === 'INVALID_REQUEST_400') {
    return createDirectVideoError(
      'Gemini rejected the Direct Video request (ensure the video is public, non-age-restricted, and available on YouTube).',
      { status: 400, code: 'GEMINI_INVALID_VIDEO_REQUEST' }
    )
  }

  return createDirectVideoError(
    `Direct Video note generation failed: ${sanitizeLogErrorMessage(err)}`,
    { status: Number(err.status) >= 400 ? Number(err.status) : 500, code: err.code || 'DIRECT_VIDEO_FAILED' }
  )
}

function getDefaultClient() {
  if (typeof customClientFactory === 'function') {
    return customClientFactory()
  }
  if (!process.env.GEMINI_API_KEY) {
    throw createDirectVideoError(
      'GEMINI_API_KEY is not configured on the server.',
      { status: 500, code: 'GEMINI_NOT_CONFIGURED' }
    )
  }
  return new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
}

function setDirectVideoClientFactory(factory) {
  customClientFactory = typeof factory === 'function' ? factory : null
}

function resetDirectVideoClientFactory() {
  customClientFactory = null
}

async function generateNotesFromDirectVideo({
  videoId,
  youtubeUrl,
  videoTitle = 'YouTube Lecture',
  durationSeconds,
  language = 'english',
  abortSignal = null,
  client = null,
  onProgress = null
} = {}) {
  assertDirectVideoEnabled()
  const emit = typeof onProgress === 'function' ? onProgress : () => {}

  const validated = validateDirectVideoRequest({
    videoId,
    youtubeUrl,
    videoTitle,
    durationSeconds,
    language
  })

  const config = getDirectVideoConfig()
  const payload = buildInteractionsPayload({
    canonicalUrl: validated.canonicalUrl,
    prompt: validated.prompt
  })

  emit('direct_video_validated', {
    videoId: validated.videoId,
    durationSeconds: validated.durationSeconds,
    language: validated.language,
    model: DIRECT_VIDEO_MODEL,
    resolution: DIRECT_VIDEO_RESOLUTION,
    fps: DIRECT_VIDEO_FPS,
    estimate: validated.estimate
  })

  if (abortSignal && abortSignal.aborted) {
    throw createDirectVideoError('Direct Video generation was cancelled.', {
      status: 499,
      code: 'DIRECT_VIDEO_ABORTED'
    })
  }

  const activeClient = client || getDefaultClient()
  if (!activeClient?.interactions || typeof activeClient.interactions.create !== 'function') {
    throw createDirectVideoError(
      'Gemini Interactions API client is unavailable in the configured SDK.',
      { status: 500, code: 'INTERACTIONS_CLIENT_UNAVAILABLE' }
    )
  }

  const controller = new AbortController()
  let timeoutId = null
  let timedOut = false
  let abortedByCaller = false

  const onExternalAbort = () => {
    abortedByCaller = true
    controller.abort(new Error('DIRECT_VIDEO_ABORTED'))
  }

  if (abortSignal) {
    abortSignal.addEventListener('abort', onExternalAbort, { once: true })
  }

  emit('direct_video_started', {
    model: DIRECT_VIDEO_MODEL,
    language: validated.language,
    estimatedTotalTokens: validated.estimate.estimatedTotalTokens,
    message: `Analyzing lecture video directly via ${DIRECT_VIDEO_MODEL} (${validated.language})...`
  })

  const startedAt = Date.now()

  try {
    const apiPromise = activeClient.interactions.create(payload, {
      timeout_ms: config.timeoutMs,
      retries: { strategy: 'none' },
      signal: controller.signal
    })

    const guardPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        timedOut = true
        controller.abort(new Error('DIRECT_VIDEO_TIMEOUT'))
        reject(
          createDirectVideoError(
            `Gemini Direct Video request timed out after ${Math.round(config.timeoutMs / 1000)}s.`,
            { status: 504, code: 'DIRECT_VIDEO_TIMEOUT' }
          )
        )
      }, config.timeoutMs)

      if (abortSignal) {
        abortSignal.addEventListener(
          'abort',
          () => {
            reject(
              createDirectVideoError('Direct Video generation was cancelled.', {
                status: 499,
                code: 'DIRECT_VIDEO_ABORTED'
              })
            )
          },
          { once: true }
        )
      }
    })

    const interaction = await Promise.race([apiPromise, guardPromise])
    const durationMs = Date.now() - startedAt

    if (interaction?.status && interaction.status !== 'completed') {
      const apiErrMsg = Array.isArray(interaction.errors) && interaction.errors.length > 0
        ? interaction.errors.map((e) => e.message || e.code || String(e)).join('; ')
        : `Interaction ended with status: ${interaction.status}`
      throw createDirectVideoError(apiErrMsg, {
        status: interaction.status === 'cancelled' ? 499 : 502,
        code: interaction.status === 'cancelled' ? 'DIRECT_VIDEO_ABORTED' : 'INTERACTION_INCOMPLETE'
      })
    }

    const rawText = extractInteractionText(interaction)
    if (!rawText) {
      throw createDirectVideoError(
        'Gemini Direct Video returned an empty response. No study notes were generated.',
        { status: 502, code: 'EMPTY_DIRECT_VIDEO_RESPONSE' }
      )
    }

    // Post-process: verify Python syntax and keep all unexecuted outputs explicitly labeled Unverified (never run code!)
    const { markdown: verifiedNotesCandidate, reports: codeReports } =
      codeVerifier.verifyAndReconcileMarkdownCodeBlocks(rawText)
    const verifiedNotes =
      typeof verifiedNotesCandidate === 'string' && verifiedNotesCandidate.trim()
        ? verifiedNotesCandidate
        : rawText

    if (!verifiedNotes || !verifiedNotes.trim()) {
      throw createDirectVideoError(
        'Gemini Direct Video returned empty study notes after validation.',
        { status: 502, code: 'EMPTY_DIRECT_VIDEO_RESPONSE' }
      )
    }

    const auditResult = chunkEngine.auditLectureNotesCompleteness(verifiedNotes, [])
    const wordCount = verifiedNotes.split(/\s+/).filter(Boolean).length

    emit('direct_video_completed', {
      model: DIRECT_VIDEO_MODEL,
      durationMs,
      usage: interaction?.usage || null,
      charCount: verifiedNotes.length,
      wordCount
    })

    return {
      notes: verifiedNotes,
      rawCharCount: rawText.length,
      wordCount,
      durationMs,
      model: DIRECT_VIDEO_MODEL,
      language: validated.language,
      generationMode: 'direct_video',
      interactionId: interaction?.id || null,
      usage: interaction?.usage || null,
      estimate: validated.estimate,
      videoId: validated.videoId,
      canonicalUrl: validated.canonicalUrl,
      codeReports,
      qualityWarnings: auditResult?.issues || []
    }
  } catch (err) {
    if (abortedByCaller) {
      throw createDirectVideoError('Direct Video generation was cancelled.', {
        status: 499,
        code: 'DIRECT_VIDEO_ABORTED'
      })
    }
    if (timedOut) {
      throw createDirectVideoError(
        `Gemini Direct Video analysis timed out after ${Math.round(config.timeoutMs / 1000)}s.`,
        { status: 504, code: 'DIRECT_VIDEO_TIMEOUT' }
      )
    }
    throw classifyDirectVideoFailure(err)
  } finally {
    if (timeoutId) clearTimeout(timeoutId)
    if (abortSignal) abortSignal.removeEventListener('abort', onExternalAbort)
  }
}

module.exports = {
  DIRECT_VIDEO_ENABLED,
  DIRECT_VIDEO_MODEL,
  DIRECT_VIDEO_RESOLUTION,
  DIRECT_VIDEO_PROCESSING_TYPE,
  DIRECT_VIDEO_FPS,
  EST_VIDEO_TOKENS_PER_SECOND,
  EST_OUTPUT_RESERVE_TOKENS,
  DEFAULT_MAX_DURATION_SECONDS,
  DEFAULT_MAX_TOKEN_BUDGET,
  DEFAULT_TIMEOUT_MS,
  getDirectVideoConfig,
  assertDirectVideoEnabled,
  extractPublicYoutubeVideoId,
  normalizeLanguage,
  buildDirectVideoPrompt,
  estimateDirectVideoTokens,
  validateDirectVideoRequest,
  buildInteractionsPayload,
  extractInteractionText,
  classifyDirectVideoFailure,
  generateNotesFromDirectVideo,
  setDirectVideoClientFactory,
  resetDirectVideoClientFactory
}
