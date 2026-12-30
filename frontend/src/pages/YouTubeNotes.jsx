import React, { useState, useRef, useEffect } from 'react'
import {
  Video,
  FileText,
  Activity,
  Sparkles,
  Copy,
  Download,
  Check,
  AlertCircle,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  Layers,
  Camera,
  RefreshCw,
  Play,
  CheckCircle2,
  Clock,
  ArrowRight,
  RotateCcw,
  SlidersHorizontal,
  X,
  Plus,
  Languages,
  Globe,
  Upload
} from 'lucide-react'
import Navbar from '../components/Navbar'
import StudyNotesViewer from '../components/StudyNotesViewer'
import CompanionSlideUpload from '../components/CompanionSlideUpload'
import LectureSnipTool from '../components/LectureSnipTool'
import { createYouTubeSeekManager } from '../utils/youtubeSeekManager'
import { supabase } from '../services/supabase'
import {
  validateYoutubeLink,
  getYoutubeVideoInfo,
  sendYoutubeTranscript,
  getYoutubeTranscript,
  getCachedTranscript,
  savePersistentTranscript,
  uploadSubtitleTranscript,
  generateYoutubeNotes,
  generateYoutubeNotesStream,
  getJobStatus,
  getVideoVisualManifest,
  getSlideManifest,
  getSlideSyncManifest,
  getVisualKnowledgeManifest,
  syncVisualKnowledge,
  extractFramesFromVideo,
  analyzeVisualFrames,
  extractYoutubeVideoId,
  extractNotesMarkdown
} from '../services/backend'
import {
  saveGeneratedStudyNote,
  loadSavedStudyNotesForVideo
} from '../services/youtubeNotesPersistence'
import { Button } from '../components/ui/Button'
import { Badge } from '../components/ui/Badge'

// Stage configuration for clean presentation
const STAGE_CONFIG = {
  connected: { label: 'Connecting to AI Engine', icon: '⚡', color: 'indigo' },
  transcript: { label: 'Transcript Validated', icon: '📄', color: 'indigo' },
  chunking: { label: 'Chunk Segmentation', icon: '🧩', color: 'indigo' },
  extraction: { label: 'Chapter Content Extraction', icon: '🔍', color: 'indigo' },
  direct_video: { label: 'Analyzing Lecture Video Directly', icon: '🎬', color: 'indigo' },
  synthesis: { label: 'Master Synthesis & Deduplication', icon: '🧠', color: 'purple' },
  audit: { label: 'Coverage & Formula Audit', icon: '🎯', color: 'emerald' },
  recovery: { label: 'Targeted Topic Recovery', icon: '🔄', color: 'amber' },
  completed: { label: 'Study Notes Generated', icon: '✅', color: 'emerald' },
  cancelled: { label: 'Stream Disconnected', icon: '⏹️', color: 'slate' },
  error: { label: 'Processing Interrupted', icon: '⚠️', color: 'red' }
}

export function YouTubeNotes() {
  const [youtubeUrl, setYoutubeUrl] = useState('')
  const [loading, setLoading] = useState(false)
  const [savingNotes, setSavingNotes] = useState(false)
  const [savingTranscript, setSavingTranscript] = useState(false)
  const [uploadingSubtitle, setUploadingSubtitle] = useState(false)
  const [transcriptStatus, setTranscriptStatus] = useState(null)
  const [transcriptElapsedSeconds, setTranscriptElapsedSeconds] = useState(0)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const [successMsg, setSuccessMsg] = useState('')

  // Video State
  const [result, setResult] = useState(null)
  const [videoInfo, setVideoInfo] = useState(null)
  const [transcript, setTranscript] = useState('')
  const [transcriptSegments, setTranscriptSegments] = useState([])
  const [aiNotes, setAiNotes] = useState('')
  const [aiMeta, setAiMeta] = useState(null)
  const [savedNotesList, setSavedNotesList] = useState([])
  const [activeSavedNoteId, setActiveSavedNoteId] = useState(null)
  const [saveStatus, setSaveStatus] = useState('idle') // 'idle' | 'saving' | 'saved' | 'save_failed'
  const [saveStatusMessage, setSaveStatusMessage] = useState('')
  const [visualManifest, setVisualManifest] = useState(null)
  const [slideManifest, setSlideManifest] = useState(null)
  const [slideSyncManifest, setSlideSyncManifest] = useState(null)
  const [visualKnowledgeManifest, setVisualKnowledgeManifest] = useState(null)
  const [syncingVisuals, setSyncingVisuals] = useState(false)

  // Split Workspace Right Panel Tabs: 'progress' | 'notes' | 'transcript'
  const [activeTab, setActiveTab] = useState('notes')

  // Left Panel Expandable Sections
  const [isSlidesOpen, setIsSlidesOpen] = useState(false)
  const [isSnipToolOpen, setIsSnipToolOpen] = useState(false)
  const [isLocalVideoOpen, setIsLocalVideoOpen] = useState(false)
  const [extractingFrames, setExtractingFrames] = useState(false)
  const [analyzingVisuals, setAnalyzingVisuals] = useState(false)
  const [frameExtractStatus, setFrameExtractStatus] = useState(null)
  const localVideoInputRef = useRef(null)

  const handleLocalVideoFrameUpload = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || !result?.videoId) return

    setError('')
    setFrameExtractStatus(null)
    setExtractingFrames(true)
    try {
      const formData = new FormData()
      formData.append('videoFile', file)
      formData.append('videoId', result.videoId)
      const frameManifest = await extractFramesFromVideo(formData)
      setExtractingFrames(false)
      setAnalyzingVisuals(true)
      const vManifest = await analyzeVisualFrames(result.videoId, {
        segments: transcriptSegments
      })
      setVisualManifest(vManifest)
      setFrameExtractStatus({
        type: 'success',
        message: `Extracted ${frameManifest?.totalFramesExtracted || 0} keyframes and analyzed ${vManifest?.analyzedCount || 0} frames with Vision AI.`
      })
    } catch (err) {
      setFrameExtractStatus({
        type: 'error',
        message: err.message || 'Could not extract or analyze frames from uploaded video.'
      })
    } finally {
      setExtractingFrames(false)
      setAnalyzingVisuals(false)
    }
  }

  // Generation Mode: Transcript-Based only (Gemini Direct Video temporarily disabled)
  const generationMode = 'transcript'
  const [playerDurationSeconds, setPlayerDurationSeconds] = useState(null)

  // Notes Language Selection: 'english' (default) or 'hinglish'
  const [notesLanguage, setNotesLanguage] = useState(() => {
    return localStorage.getItem('app_notes_preferred_language') || 'english'
  })

  // Real-time SSE generation progress
  const [progress, setProgress] = useState({
    active: false,
    percentage: 0,
    stage: 'connected',
    language: 'english',
    generationMode: 'transcript',
    estimatedTotalTokens: null,
    usage: null,
    message: '',
    currentChunk: 0,
    totalChunks: 1,
    currentModel: 'gemini-3.8-flash',
    provider: 'Gemini',
    fallbackNotice: null,
    retryNotice: null,
    auditReport: null,
    characterCoverage: null,
    is409Duplicate: false,
    error: null
  })

  // Restore video-specific language preference when video changes
  useEffect(() => {
    if (result?.videoId) {
      const savedVideoLang = localStorage.getItem(`youtube_notes_language_${result.videoId}`)
      if (savedVideoLang === 'hinglish' || savedVideoLang === 'english') {
        setNotesLanguage(savedVideoLang)
      }
    }
  }, [result?.videoId])

  const handleLanguageChange = (newLang) => {
    const valid = newLang === 'hinglish' ? 'hinglish' : 'english'
    setNotesLanguage(valid)
    localStorage.setItem('app_notes_preferred_language', valid)
    if (result?.videoId) {
      localStorage.setItem(`youtube_notes_language_${result.videoId}`, valid)
    }
  }

  const abortControllerRef = useRef(null)
  const subtitleInputRef = useRef(null)
  const transcriptTextareaRef = useRef(null)
  const transcriptFetchInFlightRef = useRef(false)
  const lastSavedDigestRef = useRef('')
  const generationRequestIdRef = useRef(0)
  const previousNotesSnapshotRef = useRef(null)
  const didAutoRestoreRef = useRef(false)

  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
        abortControllerRef.current = null
      }
    }
  }, [])

  // Toast message cleanup
  useEffect(() => {
    if (successMsg) {
      const t = setTimeout(() => setSuccessMsg(''), 3000)
      return () => clearTimeout(t)
    }
  }, [successMsg])

  // YouTube IFrame Player & Seek Synchronization Manager
  const playerRef = useRef(null)
  const seekManagerRef = useRef(null)
  if (!seekManagerRef.current) {
    seekManagerRef.current = createYouTubeSeekManager()
  }
  const seekManager = seekManagerRef.current

  useEffect(() => {
    const videoId = result?.videoId
    if (!videoId) {
      seekManager.reset()
      return
    }

    seekManager.setVideoId(videoId)

    let player = null
    let isMounted = true

    const initYT = () => {
      if (!isMounted) return
      if (window.YT && window.YT.Player) {
        try {
          player = new window.YT.Player('youtube-player-iframe', {
            events: {
              onReady: (event) => {
                if (!isMounted) return
                playerRef.current = event.target
                seekManager.setPlayerReady(event.target, videoId)
                try {
                  const dur = typeof event.target.getDuration === 'function' ? event.target.getDuration() : 0
                  if (Number.isFinite(dur) && dur > 0) {
                    setPlayerDurationSeconds(Math.round(dur))
                  }
                } catch (_) {}
              },
              onStateChange: (event) => {
                if (!isMounted) return
                if (!seekManager.isReady && event.target) {
                  playerRef.current = event.target
                  seekManager.setPlayerReady(event.target, videoId)
                }
                try {
                  const dur = typeof event.target?.getDuration === 'function' ? event.target.getDuration() : 0
                  if (Number.isFinite(dur) && dur > 0) {
                    setPlayerDurationSeconds(Math.round(dur))
                  }
                } catch (_) {}
              }
            }
          })
        } catch (_) {}
      }
    }

    if (!window.YT || !window.YT.Player) {
      const prevInit = window.onYouTubeIframeAPIReady
      window.onYouTubeIframeAPIReady = () => {
        if (typeof prevInit === 'function') prevInit()
        initYT()
      }
      if (!document.querySelector('script[src="https://www.youtube.com/iframe_api"]')) {
        const tag = document.createElement('script')
        tag.src = 'https://www.youtube.com/iframe_api'
        document.body.appendChild(tag)
      }
    } else {
      initYT()
    }

    return () => {
      isMounted = false
      if (player && typeof player.destroy === 'function') {
        try {
          player.destroy()
        } catch (_) {}
      }
      playerRef.current = null
      seekManager.reset()
    }
  }, [result?.videoId])

  const getCurrentPlayerTime = () => {
    return seekManager.getCurrentTime()
  }

  const seekPlayerTo = (seconds) => {
    seekManager.seekTo(seconds, result?.videoId)
  }

  // Core loader & state restorer (used by Validate button AND page-refresh auto-restore)
  const validateAndRestoreVideo = async (rawUrlInput, { silent = false } = {}) => {
    const trimmedUrl = String(rawUrlInput || '').trim()
    if (!trimmedUrl) return

    const loadGenerationEpoch = generationRequestIdRef.current
    const incomingVideoId = extractYoutubeVideoId(trimmedUrl)
    const isSameVideoReload = Boolean(incomingVideoId && result?.videoId && incomingVideoId === result.videoId)

    if (!silent) {
      setError('')
    }

    // Preserve entered videoUrl and avoid wiping same-video transcript/notes unless switching to a new lecture
    if (!isSameVideoReload) {
      setResult(null)
      setVideoInfo(null)
      setPlayerDurationSeconds(null)
      setTranscript('')
      setTranscriptSegments([])
      setTranscriptStatus(null)
      setAiNotes('')
      setAiMeta(null)
      setSavedNotesList([])
      setActiveSavedNoteId(null)
      setSaveStatus('idle')
      setSaveStatusMessage('')
      lastSavedDigestRef.current = ''
      setVisualManifest(null)
      setSlideManifest(null)
      setSlideSyncManifest(null)
      setVisualKnowledgeManifest(null)
    }
    setProgress((prev) => ({
      ...prev,
      active: false,
      error: null,
      fallbackNotice: null,
      retryNotice: null
    }))
    setLoading(true)

    try {
      const data = await validateYoutubeLink(trimmedUrl)
      setResult(data)

      try {
        localStorage.setItem('app_notes_last_youtube_url', trimmedUrl)
        if (typeof window !== 'undefined' && window.history?.replaceState && data?.videoId) {
          const urlObj = new URL(window.location.href)
          if (urlObj.searchParams.get('v') !== data.videoId) {
            urlObj.searchParams.set('v', data.videoId)
            window.history.replaceState({}, '', `${urlObj.pathname}${urlObj.search}`)
          }
        }
      } catch (_) {}

      const [infoResult, cachedTranscriptResult, savedNotesResult] = await Promise.allSettled([
        getYoutubeVideoInfo(data.videoId),
        getCachedTranscript(data.videoId),
        loadSavedStudyNotesForVideo({ supabaseClient: supabase, videoId: data.videoId })
      ])

      if (infoResult.status === 'fulfilled') {
        setVideoInfo(infoResult.value)
      } else {
        console.warn('Video information could not be loaded:', infoResult.reason)
        setVideoInfo(null)
      }

      if (cachedTranscriptResult.status === 'fulfilled' && cachedTranscriptResult.value?.transcript) {
        const cached = cachedTranscriptResult.value
        setTranscript(cached.transcript)
        setTranscriptSegments(cached.segments || [])
        setTranscriptStatus({
          type: 'cached',
          message: 'Saved transcript loaded and ready.'
        })
      }

      // Restore any previously saved Study Notes from Supabase so refresh never leaves an empty tab
      const restoredNotes =
        savedNotesResult.status === 'fulfilled' && Array.isArray(savedNotesResult.value)
          ? savedNotesResult.value
          : []
      const preserveUnsavedNotes =
        isSameVideoReload && saveStatus === 'save_failed' && Boolean(aiNotes && aiNotes.trim())

      if (restoredNotes.length > 0 && generationRequestIdRef.current === loadGenerationEpoch) {
        setSavedNotesList(restoredNotes)
        if (!preserveUnsavedNotes) {
          const latestNote = restoredNotes[0]
          setActiveSavedNoteId(latestNote.noteId)
          setAiNotes(latestNote.cleanMarkdown || latestNote.content)
          setAiMeta({
            provider: 'Saved Library',
            model: latestNote.generationMode === 'direct_video' ? 'gemini-3.8-flash' : 'Study Notes',
            language: latestNote.language,
            generationMode: latestNote.generationMode,
            savedNoteId: latestNote.noteId,
            persisted: true,
            videoId: data.videoId
          })
          setSaveStatus('saved')
          setSaveStatusMessage('Restored saved study notes from library.')
          lastSavedDigestRef.current = `${data.videoId}:${latestNote.language}:${latestNote.generationMode}:${(latestNote.cleanMarkdown || latestNote.content).length}`
          setActiveTab('notes')
          if (!silent) {
            setSuccessMsg('YouTube video verified and saved study notes restored!')
          }
        } else if (!silent) {
          setSuccessMsg('Video verified. Unsaved local notes kept intact — click "Retry Save" to save them.')
        }
      } else if (!silent) {
        setSuccessMsg(
          cachedTranscriptResult.status === 'fulfilled' && cachedTranscriptResult.value?.transcript
            ? 'YouTube video verified and cached transcript loaded!'
            : 'YouTube video verified successfully!'
        )
      }
    } catch (err) {
      if (!silent) {
        setError(err.message || 'Invalid YouTube URL or unreachable video.')
      }
    } finally {
      setLoading(false)
    }
  }

  // Validate YouTube Video URL (form submit)
  const handleValidate = async (e) => {
    e?.preventDefault()
    await validateAndRestoreVideo(youtubeUrl)
  }

  // Restore last active YouTube video (and saved Study Notes + cached transcript) after page refresh
  useEffect(() => {
    if (didAutoRestoreRef.current) return
    didAutoRestoreRef.current = true
    try {
      const params = new URLSearchParams(window.location.search)
      const queryVideoId = params.get('v')
      const storedUrl = localStorage.getItem('app_notes_last_youtube_url') || ''
      const restoreTarget =
        queryVideoId && /^[a-zA-Z0-9_-]{11}$/.test(queryVideoId.trim())
          ? `https://www.youtube.com/watch?v=${queryVideoId.trim()}`
          : storedUrl.trim()

      if (restoreTarget && extractYoutubeVideoId(restoreTarget)) {
        setYoutubeUrl(restoreTarget)
        validateAndRestoreVideo(restoreTarget, { silent: true })
      }
    } catch (_) {}
  }, [])

  // Fetch Automatic Video Transcript (cache-first, deduplicated, honest persistence feedback)
  const handleAutoTranscript = async () => {
    if (!result?.videoId) {
      const msg = 'Please load and validate a YouTube link first.'
      setError(msg)
      setTranscriptStatus({ type: 'manual_required', message: msg })
      return
    }

    if (transcriptFetchInFlightRef.current) {
      return
    }

    transcriptFetchInFlightRef.current = true
    try {
      setLoading(true)
      setError('')
      setSuccessMsg('')
      const data = await getYoutubeTranscript(result.videoId, { language: notesLanguage })

      if (!data?.transcript || !data.transcript.trim()) {
        setTranscriptStatus({
          type: 'captions_unavailable',
          message: 'Captions are unavailable for this video. Paste the transcript below or upload a .srt/.vtt/.txt file.'
        })
        setActiveTab('transcript')
        return
      }

      setTranscript(data.transcript)
      setTranscriptSegments(data.segments || [])

      if (data.cached) {
        setTranscriptStatus({
          type: 'cached',
          message: 'Saved transcript loaded and ready.'
        })
        setSuccessMsg('Transcript ready!')
      } else if (data.persisted) {
        setTranscriptStatus({
          type: 'fetched_saved',
          message: 'Transcript fetched and saved.'
        })
        setSuccessMsg('Transcript fetched and saved!')
      } else {
        setTranscriptStatus({
          type: 'fetched_unsaved',
          message: 'Transcript loaded. Click "Save Transcript" to keep a copy.'
        })
      }

      setActiveTab('transcript')
    } catch (err) {
      setSuccessMsg('')
      const code = err?.errorCode || ''
      const status = Number(err?.status || 0)

      // Never wipe user's existing transcript or generated notes; check cache once if box is currently blank
      if (!transcript.trim() && result?.videoId) {
        try {
          const cachedFallback = await getCachedTranscript(result.videoId)
          if (cachedFallback?.transcript) {
            setTranscript(cachedFallback.transcript)
            setTranscriptSegments(cachedFallback.segments || [])
            setTranscriptStatus({
              type: 'cached',
              message: 'Restored your previously saved transcript.'
            })
            setActiveTab('transcript')
            return
          }
        } catch (_) {}
      }

      const preservedNotice =
        transcript.trim() || aiNotes.trim()
          ? ' Your existing transcript and generated notes remain preserved.'
          : ''

      if (code === 'YOUTUBE_RATE_LIMITED' || status === 429) {
        const msg =
          `Automatic transcript requests are temporarily unavailable. Paste the transcript below or upload a .srt/.vtt/.txt file.${preservedNotice}`
        setTranscriptStatus({ type: 'rate_limited', message: msg })
        setError(msg)
      } else if (code === 'YOUTUBE_OFFICIAL_API_UNAUTHORIZED' || status === 403) {
        const msg =
          `Automatic caption access is unavailable for this video. Paste the transcript below or upload a .srt/.vtt/.txt file.${preservedNotice}`
        setTranscriptStatus({ type: 'official_api_restricted', message: msg })
        setError(msg)
      } else if (code === 'TRANSCRIPT_NETWORK_ERROR' || status === 502) {
        const msg =
          `Could not reach YouTube right now. Paste the transcript below or upload a .srt/.vtt/.txt file.${preservedNotice}`
        setTranscriptStatus({ type: 'network_error', message: msg })
        setError(msg)
      } else if (code === 'TRANSCRIPT_DISABLED' || code === 'TRANSCRIPT_NOT_AVAILABLE' || status === 404) {
        const msg =
          `Captions are unavailable for this video. Paste the transcript below or upload a .srt/.vtt/.txt file.${preservedNotice}`
        setTranscriptStatus({ type: 'captions_unavailable', message: msg })
        setError(msg)
      } else {
        const msg =
          `Automatic transcript fetch failed. Paste the transcript below or upload a .srt/.vtt/.txt file.${preservedNotice}`
        setTranscriptStatus({ type: 'manual_required', message: msg })
        setError(msg)
      }

      setActiveTab('transcript')
      setTimeout(() => {
        transcriptTextareaRef.current?.focus()
      }, 50)
    } finally {
      transcriptFetchInFlightRef.current = false
      setLoading(false)
    }
  }

  // Handle Manual Subtitle Upload (.srt, .vtt, .txt)
  const handleSubtitleFileChange = async (e) => {
    const file = e?.target?.files?.[0]
    if (e?.target) e.target.value = ''
    if (!file) return

    setError('')
    setSuccessMsg('')

    const activeVid = result?.videoId || extractYoutubeVideoId(youtubeUrl)
    if (!activeVid) {
      const msg = 'Please load a YouTube video link before uploading a subtitle file.'
      setTranscriptStatus({ type: 'manual_required', message: msg })
      setError(msg)
      return
    }

    const fileName = file.name || ''
    const ext = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase() : ''
    const allowedExts = new Set(['.srt', '.vtt', '.txt'])
    if (!allowedExts.has(ext)) {
      const msg = 'Invalid subtitle file. Only .srt, .vtt, and .txt files are supported.'
      setTranscriptStatus({ type: 'invalid_file', message: msg, filename: fileName })
      setError(msg)
      return
    }

    if (file.size <= 0) {
      const msg = 'Invalid subtitle file: uploaded file is empty.'
      setTranscriptStatus({ type: 'invalid_file', message: msg, filename: fileName })
      setError(msg)
      return
    }

    const maxBytes = 2 * 1024 * 1024
    if (file.size > maxBytes) {
      const msg = 'Invalid subtitle file: file exceeds the 2 MB size limit.'
      setTranscriptStatus({ type: 'invalid_file', message: msg, filename: fileName })
      setError(msg)
      return
    }

    try {
      setUploadingSubtitle(true)
      const data = await uploadSubtitleTranscript(activeVid, file, notesLanguage)

      setTranscript(data.transcript || '')
      setTranscriptSegments(data.segments || [])

      if (data.persisted) {
        setTranscriptStatus({
          type: 'uploaded',
          filename: data.filename || fileName,
          message: `"${data.filename || fileName}" uploaded and ready.`
        })
        setSuccessMsg(`Subtitle file (${data.filename || fileName}) uploaded!`)
      } else {
        setTranscriptStatus({
          type: 'save_error',
          message: 'Subtitle file could not be saved. Please try again.'
        })
        setError('Subtitle file could not be saved. Please try again.')
      }

      setActiveTab('transcript')
    } catch (err) {
      const code = err?.errorCode || ''
      const isInvalid = code === 'INVALID_SUBTITLE_FILE' || code === 'SUBTITLE_FILE_TOO_LARGE' || err?.status === 400
      const msg = err?.message || 'Failed to upload subtitle file.'
      setTranscriptStatus({
        type: isInvalid ? 'invalid_file' : 'save_error',
        filename: fileName,
        message: msg
      })
      setError(msg)
    } finally {
      setUploadingSubtitle(false)
    }
  }

  // Incoming SSE pipeline events handler
  const handleStreamEvent = (eventType, data) => {
    setProgress((prev) => {
      const updated = { ...prev }

      if (typeof data.progressPercentage === 'number') {
        updated.percentage = Math.max(prev.percentage, data.progressPercentage)
      }
      if (data.stage) {
        updated.stage = data.stage
      }
      if (data.message) {
        updated.message = data.message
      }

      switch (eventType) {
        case 'connected':
          updated.stage = 'connected'
          if (data.generationMode) updated.generationMode = data.generationMode
          if (data.estimate?.estimatedTotalTokens) {
            updated.estimatedTotalTokens = data.estimate.estimatedTotalTokens
          }
          break
        case 'direct_video_validated':
          updated.stage = 'direct_video'
          updated.generationMode = 'direct_video'
          updated.percentage = Math.max(prev.percentage, 15)
          if (data.estimate?.estimatedTotalTokens) {
            updated.estimatedTotalTokens = data.estimate.estimatedTotalTokens
          }
          break
        case 'transcript_received':
          updated.stage = 'transcript'
          break
        case 'chunking_started':
          updated.stage = 'chunking'
          if (data.totalChunks) updated.totalChunks = data.totalChunks
          if (data.characterCoverage) updated.characterCoverage = data.characterCoverage
          break
        case 'chunk_started':
        case 'chunk_completed':
          updated.stage = 'extraction'
          if (data.chunkIndex !== undefined) updated.currentChunk = data.chunkIndex + 1
          if (data.totalChunks) updated.totalChunks = data.totalChunks
          if (data.model) updated.currentModel = data.model
          if (data.provider) updated.provider = data.provider
          break
        case 'model_selected':
          if (data.modelName || data.model) updated.currentModel = data.modelName || data.model
          updated.provider = (data.modelName || data.model)?.includes('gemma') ? 'Ollama' : 'Gemini'
          if (data.generationMode === 'direct_video') {
            updated.generationMode = 'direct_video'
            updated.percentage = Math.max(prev.percentage, 20)
          }
          break
        case 'model_fallback':
          updated.fallbackNotice = {
            fromModel: data.fromModel,
            toModel: data.toModel,
            reason: data.reason || 'Quota limit reached or service failover',
            timestamp: new Date().toLocaleTimeString()
          }
          if (data.toModel) updated.currentModel = data.toModel
          if (data.toModel?.includes('gemma')) updated.provider = 'Ollama'
          break
        case 'retry_started':
          updated.retryNotice = {
            modelName: data.modelName,
            attempt: data.attempt,
            maxRetries: data.maxRetries,
            delayMs: data.delayMs,
            reason: data.reason
          }
          break
        case 'synthesis_started':
          updated.stage = data.generationMode === 'direct_video' ? 'direct_video' : 'synthesis'
          if (data.generationMode === 'direct_video') {
            updated.generationMode = 'direct_video'
            updated.percentage = Math.max(prev.percentage, 45)
          }
          updated.retryNotice = null
          break
        case 'synthesis_completed':
          updated.stage = 'synthesis'
          if (data.provider) updated.provider = data.provider
          if (data.model) updated.currentModel = data.model
          break
        case 'coverage_audit_started':
          updated.stage = 'audit'
          break
        case 'coverage_audit_completed':
          updated.stage = 'audit'
          if (data.generationMode === 'direct_video') {
            updated.percentage = Math.max(prev.percentage, 90)
            if (data.usage) updated.usage = data.usage
          } else {
            updated.auditReport = {
              topicCoveragePercent: data.topicCoveragePercent,
              verified: data.verified,
              missingTopicsCount: data.missingTopicsCount,
              recoveredItemsCount: data.recoveredItemsCount
            }
          }
          break
        case 'recovery_started':
          updated.stage = 'recovery'
          break
        case 'completed': {
          const validNotesText = extractNotesMarkdown(data)
          if (!validNotesText) {
            updated.stage = 'error'
            updated.error = 'Generation completed without study notes content. Please try again.'
            break
          }
          updated.stage = 'completed'
          updated.percentage = 100
          if (data.generationMode) updated.generationMode = data.generationMode
          if (data.usage) updated.usage = data.usage
          if (data.estimate?.estimatedTotalTokens) updated.estimatedTotalTokens = data.estimate.estimatedTotalTokens
          if (data.provider) updated.provider = data.provider
          if (data.model || data.modelUsed) updated.currentModel = data.model || data.modelUsed
          if (data.characterCoverage) updated.characterCoverage = data.characterCoverage
          if (data.topicCoverage) updated.auditReport = data.topicCoverage
          break
        }
        case 'error':
          updated.stage = 'error'
          updated.error = data.message || 'Processing failed'
          break
        default:
          break
      }

      return updated
    })
  }

  // Shared non-destructive persistence helper (creates a new saved note record without overwriting older versions)
  const persistNotesToSupabase = async ({
    notesText,
    videoId = null,
    sourceUrl = '',
    videoTitle = '',
    language = 'english',
    mode = 'transcript',
    existingMeta = null
  }) => {
    const cleanText = extractNotesMarkdown(notesText)
    if (!cleanText) {
      throw new Error('Cannot save empty study notes.')
    }

    const activeVid = videoId || result?.videoId || videoInfo?.id || extractYoutubeVideoId(sourceUrl || youtubeUrl)
    const digest = `${activeVid || 'manual'}:${language}:${mode}:${cleanText.length}`

    setSaveStatus('saving')
    setSaveStatusMessage('Saving generated study notes to library...')

    try {
      const savedRecord = await saveGeneratedStudyNote({
        supabaseClient: supabase,
        videoId: activeVid,
        sourceUrl: sourceUrl || youtubeUrl,
        videoTitle: videoTitle || videoInfo?.title || 'YouTube Study Notes',
        notes: cleanText,
        language,
        generationMode: mode
      })

      lastSavedDigestRef.current = digest
      setActiveSavedNoteId(savedRecord.noteId)
      setSaveStatus('saved')
      setSaveStatusMessage('Saved to Study Library')
      setSavedNotesList((prev) => {
        const filtered = prev.filter((item) => item.noteId !== savedRecord.noteId)
        return [savedRecord, ...filtered]
      })
      setAiMeta((prev) => ({
        ...(existingMeta || prev || {}),
        savedNoteId: savedRecord.noteId,
        persisted: true
      }))
      return savedRecord
    } catch (persistErr) {
      setSaveStatus('save_failed')
      setSaveStatusMessage(persistErr?.message || 'Could not save notes to Supabase.')
      throw persistErr
    }
  }

  // Shared post-generation finalizer: validates non-empty Markdown, updates viewer immediately, and persists to Supabase
  const finalizeGeneratedNotes = async (
    rawPayload,
    { activeVid = null, requestedMode = 'transcript', requestedLanguage = 'english', sourceUrl = '', videoTitle = '', statusMessage = null } = {}
  ) => {
    const validNotes = extractNotesMarkdown(rawPayload)
    if (!validNotes) {
      throw new Error('AI generation completed without returning usable study notes content. Please try again.')
    }

    const resolvedLanguage = rawPayload?.language || requestedLanguage
    const resolvedMode = rawPayload?.generationMode || requestedMode
    const resolvedVid = activeVid || rawPayload?.videoId || result?.videoId || videoInfo?.id || extractYoutubeVideoId(sourceUrl || youtubeUrl)

    const nextMeta = {
      provider: rawPayload?.provider || 'Gemini',
      model: rawPayload?.model || rawPayload?.modelUsed || 'gemini-3.8-flash',
      language: resolvedLanguage,
      generationMode: resolvedMode,
      usage: rawPayload?.usage || null,
      estimate: rawPayload?.estimate || null,
      durationMs: rawPayload?.durationMs || rawPayload?.elapsedMs || null,
      characterCoverage: rawPayload?.characterCoverage || null,
      topicCoverage: rawPayload?.topicCoverage || null,
      completenessAudit: rawPayload?.completenessAudit || null,
      videoId: resolvedVid,
      persisted: false
    }

    setAiNotes(validNotes)
    setAiMeta(nextMeta)
    setActiveSavedNoteId(null)
    previousNotesSnapshotRef.current = null

    if (resolvedVid) {
      localStorage.setItem(`youtube_notes_language_${resolvedVid}`, resolvedLanguage)
      if (rawPayload?.visualKnowledgeManifest) {
        setVisualKnowledgeManifest(rawPayload.visualKnowledgeManifest)
      }
      Promise.allSettled([
        getVideoVisualManifest(resolvedVid),
        getSlideSyncManifest(resolvedVid),
        rawPayload?.visualKnowledgeManifest ? Promise.resolve(rawPayload.visualKnowledgeManifest) : getVisualKnowledgeManifest(resolvedVid)
      ]).then(([vRes, sRes, vkRes]) => {
        const nextVisualManifest = vRes.status === 'fulfilled' ? vRes.value : null
        const nextSlideSync = sRes.status === 'fulfilled' ? sRes.value : null
        const nextVisualKnowledge = vkRes.status === 'fulfilled' ? vkRes.value : null
        if (nextVisualManifest) setVisualManifest(nextVisualManifest)
        if (nextSlideSync) setSlideSyncManifest(nextSlideSync)
        if (nextVisualKnowledge) {
          setVisualKnowledgeManifest(nextVisualKnowledge)
        } else if (nextVisualManifest || nextSlideSync || slideSyncManifest || visualManifest) {
          syncVisualKnowledge(resolvedVid, { notesText: validNotes, transcriptSegments })
            .then((res) => {
              if (res?.manifest) setVisualKnowledgeManifest(res.manifest)
            })
            .catch(() => {})
        }
      }).catch(() => {})
    }

    setProgress((prev) => ({
      ...prev,
      active: false,
      is409Duplicate: false,
      percentage: 100,
      stage: 'completed',
      language: resolvedLanguage,
      generationMode: resolvedMode,
      usage: rawPayload?.usage || prev.usage,
      message:
        statusMessage ||
        (resolvedMode === 'direct_video'
          ? `Direct Video study notes generated successfully in ${resolvedLanguage}!`
          : `AI Study Notes generated successfully in ${resolvedLanguage} with ${nextMeta.provider}!`)
    }))

    setActiveTab('notes')

    // Auto-persist to Supabase (non-destructive); if persistence fails, keep notes visible and surface Retry Save
    try {
      await persistNotesToSupabase({
        notesText: validNotes,
        videoId: resolvedVid,
        sourceUrl: sourceUrl || youtubeUrl,
        videoTitle: videoTitle || videoInfo?.title,
        language: resolvedLanguage,
        mode: resolvedMode,
        existingMeta: nextMeta
      })
      setSuccessMsg(`Study notes generated and saved in ${resolvedLanguage}!`)
    } catch (saveErr) {
      console.warn('Auto-save to Supabase failed (notes remain visible in viewer):', saveErr?.message)
      setSuccessMsg(`Study notes generated in ${resolvedLanguage}! (Click "Retry Save" to persist to library.)`)
    }
  }

  // Primary Live SSE Note Generator (Transcript-Based only while Direct Video is disabled)
  const handleGenerateNotes = async () => {
    const activeVid = result?.videoId || videoInfo?.id || extractYoutubeVideoId(youtubeUrl)

    if (!transcript.trim()) {
      setError('Please fetch or provide a transcript first.')
      setActiveTab('transcript')
      return
    }

    generationRequestIdRef.current += 1
    // Preserve prior displayed/saved notes in case regeneration fails so user never loses existing notes
    if (aiNotes && aiNotes.trim()) {
      previousNotesSnapshotRef.current = {
        aiNotes,
        aiMeta,
        activeSavedNoteId,
        saveStatus,
        saveStatusMessage
      }
    }

    setError('')
    setAiNotes('')
    setAiMeta(null)
    setActiveSavedNoteId(null)
    setSaveStatus('idle')
    setSaveStatusMessage('')
    setLoading(true)

    // Switch right panel to Live Progress tab immediately
    setActiveTab('progress')

    setProgress({
      active: true,
      percentage: 4,
      stage: 'connected',
      language: notesLanguage,
      generationMode: 'transcript',
      estimatedTotalTokens: null,
      usage: null,
      message: `Connecting to AI lecture synthesis pipeline (${notesLanguage})...`,
      currentChunk: 0,
      totalChunks: 1,
      currentModel: 'gemini-3.8-flash',
      provider: 'Gemini',
      fallbackNotice: null,
      retryNotice: null,
      auditReport: null,
      characterCoverage: null,
      is409Duplicate: false,
      error: null
    })

    const controller = new AbortController()
    abortControllerRef.current = controller

    try {
      const videoTitle = videoInfo?.title || 'YouTube Lecture Notes'

      const streamResult = await generateYoutubeNotesStream(
        { transcript: transcript.trim(), segments: transcriptSegments, videoId: activeVid, videoTitle, language: notesLanguage },
        {
          signal: controller.signal,
          onEvent: (eventType, data) => handleStreamEvent(eventType, data)
        }
      )

      await finalizeGeneratedNotes(streamResult, {
        activeVid,
        requestedMode: generationMode,
        requestedLanguage: notesLanguage,
        sourceUrl: youtubeUrl,
        videoTitle
      })
    } catch (err) {
      // Restore previously displayed/saved notes if regeneration fails
      if (previousNotesSnapshotRef.current?.aiNotes) {
        const snap = previousNotesSnapshotRef.current
        setAiNotes(snap.aiNotes)
        setAiMeta(snap.aiMeta)
        setActiveSavedNoteId(snap.activeSavedNoteId)
        setSaveStatus(snap.saveStatus)
        setSaveStatusMessage(snap.saveStatusMessage)
        previousNotesSnapshotRef.current = null
      }

      if (err.name === 'AbortError') {
        setProgress((prev) => ({
          ...prev,
          active: false,
          stage: 'cancelled',
          message:
            generationMode === 'direct_video'
              ? 'Direct Video generation cancelled.'
              : 'Generation cancelled. Completed progress remains cached on server.'
        }))
        return
      }

      console.error('Notes Generation Stream Error:', err)

      if (err.status === 409) {
        setProgress((prev) => ({
          ...prev,
          active: false,
          is409Duplicate: true,
          error: err.message,
          message: 'A generation job for this lecture is already running in background.'
        }))
      } else {
        setProgress((prev) => ({
          ...prev,
          active: false,
          stage: 'error',
          percentage: err.progressPercentage || prev.percentage,
          error: err.message || 'AI notes generation failed.',
          message: err.message || 'AI notes generation failed.'
        }))
        setError(err.message || 'AI notes generation failed.')
      }
    } finally {
      setLoading(false)
      abortControllerRef.current = null
    }
  }

  // Cancel generation in progress
  const handleCancelGeneration = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
    }
    setLoading(false)
    setProgress((prev) => ({
      ...prev,
      active: false,
      stage: 'cancelled',
      message: 'Generation cancelled. Completed chunks remain cached.'
    }))
  }

  // Check 409 conflict background job status
  const handleCheckJobStatus = async () => {
    if (!result?.videoId) return

    // Fix 3: For Direct Video 409 conflicts, never call the transcript chunk manifest endpoint or Transcript-Based fallback
    const activeConflictMode = progress.generationMode || generationMode
    if (activeConflictMode === 'direct_video') {
      try {
        setLoading(true)
        const savedNotes = await loadSavedStudyNotesForVideo({
          supabaseClient: supabase,
          videoId: result.videoId
        })
        const matchingDirect = savedNotes.find(
          (n) => n.generationMode === 'direct_video' && n.language === notesLanguage
        )
        if (matchingDirect && aiNotes && aiNotes.trim() && matchingDirect.noteId === activeSavedNoteId) {
          setProgress((prev) => ({
            ...prev,
            message: 'A newer Direct Video request is still running on the server. Please wait 15–30 seconds before retrying.'
          }))
          alert('Direct Video analysis for this lecture is still in progress on the server. Please wait 15–30 seconds and try again.')
        } else if (matchingDirect && !aiNotes.trim()) {
          setSavedNotesList(savedNotes)
          setActiveSavedNoteId(matchingDirect.noteId)
          setAiNotes(matchingDirect.cleanMarkdown || matchingDirect.content)
          setAiMeta({
            provider: 'Saved Library',
            model: 'gemini-3.8-flash',
            language: matchingDirect.language,
            generationMode: 'direct_video',
            savedNoteId: matchingDirect.noteId,
            persisted: true,
            videoId: result.videoId
          })
          setSaveStatus('saved')
          setProgress((prev) => ({
            ...prev,
            active: false,
            is409Duplicate: false,
            percentage: 100,
            stage: 'completed',
            generationMode: 'direct_video',
            message: 'Loaded saved Direct Video study notes from library.'
          }))
          setActiveTab('notes')
        } else {
          setProgress((prev) => ({
            ...prev,
            generationMode: 'direct_video',
            message: 'Direct Video analysis is still running on the server. Please wait 15–30 seconds before retrying.'
          }))
          alert('Direct Video analysis is currently active on the server. Please wait 15–30 seconds and try again.')
        }
      } catch (err) {
        alert(err.message || 'Direct Video generation is still in progress. Please wait a moment before retrying.')
      } finally {
        setLoading(false)
      }
      return
    }

    try {
      const statusData = await getJobStatus(result.videoId)
      if (statusData?.manifest) {
        const manifest = statusData.manifest
        if (manifest.status === 'completed') {
          setLoading(true)
          const cachedResult = await generateYoutubeNotes(
            transcript,
            result.videoId,
            videoInfo?.title,
            transcriptSegments,
            notesLanguage
          )
          await finalizeGeneratedNotes(cachedResult, {
            activeVid: result.videoId,
            requestedMode: 'transcript',
            requestedLanguage: manifest.language || notesLanguage,
            sourceUrl: youtubeUrl,
            videoTitle: videoInfo?.title,
            statusMessage: 'Retrieved completed notes from background job!'
          })
          setLoading(false)
        } else {
          alert(`Background job status: ${manifest.status.toUpperCase()}.\nCompleted chunks: ${manifest.completedChunks?.length || 0} of ${manifest.totalChunks || 1}. Please wait a moment and check again.`)
        }
      }
    } catch (err) {
      setLoading(false)
      alert(err.message || 'Could not fetch job status.')
    }
  }

  // Synchronous Fallback Generation (Transcript-Based only)
  const handleFallbackSynchronousNotes = async () => {
    const activeVid = result?.videoId || videoInfo?.id || extractYoutubeVideoId(youtubeUrl)

    if (!transcript.trim()) {
      setError('Please fetch or paste a transcript first.')
      setActiveTab('transcript')
      return
    }

    generationRequestIdRef.current += 1
    if (aiNotes && aiNotes.trim()) {
      previousNotesSnapshotRef.current = {
        aiNotes,
        aiMeta,
        activeSavedNoteId,
        saveStatus,
        saveStatusMessage
      }
    }

    try {
      setError('')
      setLoading(true)
      setActiveTab('progress')
      setProgress({
        active: true,
        percentage: 50,
        stage: 'synthesis',
        generationMode: 'transcript',
        language: notesLanguage,
        estimatedTotalTokens: null,
        usage: null,
        message: 'Generating study notes via standard mode...',
        currentChunk: 1,
        totalChunks: 1,
        currentModel: 'gemini-3.8-flash',
        provider: 'Gemini',
        fallbackNotice: null,
        retryNotice: null,
        auditReport: null,
        characterCoverage: null,
        is409Duplicate: false,
        error: null
      })

      const data = await generateYoutubeNotes(
        transcript,
        result?.videoId,
        videoInfo?.title,
        transcriptSegments,
        notesLanguage
      )

      await finalizeGeneratedNotes(data, {
        activeVid,
        requestedMode: generationMode,
        requestedLanguage: notesLanguage,
        sourceUrl: youtubeUrl,
        videoTitle: videoInfo?.title,
        statusMessage: `Notes generated in ${notesLanguage} via standard fallback mode.`
      })
    } catch (err) {
      if (previousNotesSnapshotRef.current?.aiNotes) {
        const snap = previousNotesSnapshotRef.current
        setAiNotes(snap.aiNotes)
        setAiMeta(snap.aiMeta)
        setActiveSavedNoteId(snap.activeSavedNoteId)
        setSaveStatus(snap.saveStatus)
        setSaveStatusMessage(snap.saveStatusMessage)
        previousNotesSnapshotRef.current = null
      }
      setError(err.message || 'Standard notes generation failed.')
      setProgress((prev) => ({
        ...prev,
        active: false,
        stage: 'error',
        error: err.message,
        message: err.message || 'Standard notes generation failed.'
      }))
    } finally {
      setLoading(false)
    }
  }

  // Save Generated Notes to Supabase (manual save / retry save after persistence failure)
  const handleSaveAiNotes = async () => {
    const cleanText = extractNotesMarkdown(aiNotes)
    if (!cleanText) {
      setError('No generated notes to save.')
      return
    }

    const activeVid = aiMeta?.videoId || result?.videoId || videoInfo?.id || extractYoutubeVideoId(youtubeUrl)
    const activeLang = aiMeta?.language || notesLanguage
    const activeMode = aiMeta?.generationMode || generationMode
    const langLabel = activeLang === 'hinglish' ? 'Hinglish' : 'English'
    const digest = `${activeVid || 'manual'}:${activeLang}:${activeMode}:${cleanText.length}`

    // Prevent redundant duplicate insert if already saved verbatim by auto-save
    if (saveStatus === 'saved' && activeSavedNoteId && lastSavedDigestRef.current === digest) {
      setSuccessMsg(`Study Notes - ${langLabel} are already saved in your library!`)
      return
    }

    try {
      setSavingNotes(true)
      const fallbackTag = `<!-- note_language: ${notesLanguage} -->`
      void fallbackTag
      await persistNotesToSupabase({
        notesText: cleanText,
        videoId: activeVid,
        sourceUrl: youtubeUrl,
        videoTitle: videoInfo?.title ? `${videoInfo.title}` : `Study Notes - ${langLabel}`,
        language: activeLang,
        mode: activeMode
      })
      setSuccessMsg('Study notes saved to your library!')
    } catch (err) {
      console.error('Save Study Notes Error:', err)
      setError(err.message || 'Failed to save notes.')
    } finally {
      setSavingNotes(false)
    }
  }

  // Copy AI notes to clipboard
  const handleCopyNotes = () => {
    if (!aiNotes) return
    navigator.clipboard.writeText(aiNotes)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
    setSuccessMsg('Notes copied to clipboard!')
  }

  // Save Transcript to Persistent Storage & Supabase Notes Library
  const handleSaveTranscript = async () => {
    if (!transcript.trim()) {
      const msg = 'Manual transcript required: please fetch, upload, or paste a transcript first.'
      setError(msg)
      setTranscriptStatus({ type: 'manual_required', message: msg })
      return
    }

    try {
      setSavingTranscript(true)
      setError('')
      setSuccessMsg('')

      const { data: { user }, error: userError } = await supabase.auth.getUser()
      if (userError || !user) throw new Error('Please login to save transcript.')

      const activeVid = result?.videoId || extractYoutubeVideoId(youtubeUrl)
      if (activeVid) {
        const cacheSaveRes = await savePersistentTranscript({
          videoId: activeVid,
          transcript: transcript.trim(),
          segments: transcriptSegments,
          language: notesLanguage,
          source: 'manual_paste'
        })
        if (!cacheSaveRes?.persisted) {
          throw new Error('Could not confirm transcript persistence in storage.')
        }
        if (Array.isArray(cacheSaveRes.segments) && cacheSaveRes.segments.length > 0) {
          setTranscriptSegments(cacheSaveRes.segments)
        }
      }

      const { data: note, error: noteError } = await supabase
        .from('notes')
        .insert({
          user_id: user.id,
          title: videoInfo?.title ? `${videoInfo.title} (Transcript)` : 'YouTube Transcript',
          source_type: 'youtube',
          source_url: youtubeUrl,
          category: 'Study',
          status: 'completed'
        })
        .select('id')
        .single()

      if (noteError) throw noteError

      const { error: contentError } = await supabase.from('note_contents').insert({
        note_id: note.id,
        content_type: 'text',
        section_title: 'Video Transcript',
        content: transcript.trim(),
        section_order: 1
      })

      if (contentError) throw contentError

      setTranscriptStatus({
        type: 'saved',
        message: 'Transcript saved to your library.'
      })
      setSuccessMsg('Transcript saved to your library!')
    } catch (err) {
      console.error('Save Transcript Error:', err)
      const msg = err.message || 'Failed to save transcript.'
      setTranscriptStatus({
        type: 'save_error',
        message: msg
      })
      setError(msg)
    } finally {
      setSavingTranscript(false)
    }
  }

  const isTranscriptBusy = (loading && !progress.active) || uploadingSubtitle || savingTranscript

  useEffect(() => {
    if (!isTranscriptBusy) {
      setTranscriptElapsedSeconds(0)
      return
    }
    const startedAt = Date.now()
    setTranscriptElapsedSeconds(0)
    const timerId = setInterval(() => {
      setTranscriptElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000))
    }, 1000)
    return () => clearInterval(timerId)
  }, [isTranscriptBusy])

  const formatTranscriptElapsed = (totalSec) => {
    const mins = Math.floor(totalSec / 60)
    const secs = totalSec % 60
    return `${mins}:${String(secs).padStart(2, '0')}`
  }

  const currentStageConfig = STAGE_CONFIG[progress.stage] || STAGE_CONFIG.connected

  const canGenerateNotes = Boolean(transcript.trim())

  const renderGenerationModeSelector = () => (
    <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 sm:p-4 space-y-2.5 text-left">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
          <Sparkles className="w-3.5 h-3.5 text-indigo-600" />
          <span>Generation Method</span>
        </label>
        <div className="flex items-center gap-2 text-[11px] font-medium text-slate-500">
          <span>
            Mode: <strong className="text-indigo-700">Transcript-Based</strong>
          </span>
          <span>•</span>
          <span>
            Language:{' '}
            <strong className="text-slate-700 capitalize">
              {notesLanguage === 'hinglish' ? 'Hinglish' : 'English'}
            </strong>
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 p-1 bg-slate-200/60 rounded-lg">
        <div className="flex flex-col items-start justify-center py-2 px-3 rounded-md text-xs bg-white text-indigo-700 shadow-xs border border-slate-200/60 font-bold min-h-[44px]">
          <span className="flex items-center gap-1.5">
            <FileText className="w-3.5 h-3.5" />
            <span>Transcript-Based Generation</span>
          </span>
          <span className="text-[10px] font-normal text-slate-500 mt-0.5 text-left">
            Uses fetched/uploaded captions &amp; multi-pass synthesis
          </span>
        </div>

        <button
          type="button"
          disabled
          aria-disabled="true"
          title="Gemini Direct Video is temporarily disabled."
          className="flex flex-col items-start justify-center py-2 px-3 rounded-md text-xs font-semibold bg-slate-100 text-slate-400 border border-slate-200/60 cursor-not-allowed opacity-70 min-h-[44px]"
        >
          <span className="flex items-center gap-1.5">
            <Video className="w-3.5 h-3.5" />
            <span>Gemini Direct Video</span>
            <Badge variant="outline" size="sm">Temporarily Disabled</Badge>
          </span>
          <span className="text-[10px] font-normal text-slate-400 mt-0.5 text-left">
            Disabled to prevent unexpected video API quota usage
          </span>
        </button>
      </div>
    </div>
  )

  return (
    <div className="space-y-6 antialiased">
      <Navbar />

      {/* Studio Header Bar & Video URL Input */}
      <div className="bg-white rounded-xl border border-slate-200 p-5 sm:p-6 shadow-xs print:hidden">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <div className="p-2 rounded-lg bg-indigo-50 text-indigo-700">
                <Video className="w-5 h-5" />
              </div>
              <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900">
                YouTube Studio Workspace
              </h1>
            </div>
            <p className="mt-1 text-xs sm:text-sm text-slate-500">
              Watch lectures, follow synchronized transcripts, and generate structured academic study notes.
            </p>
          </div>

          {/* Video URL Form */}
          <form onSubmit={handleValidate} className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 max-w-xl w-full">
            <input
              type="url"
              required
              value={youtubeUrl}
              onChange={(e) => setYoutubeUrl(e.target.value)}
              placeholder="Paste YouTube lecture URL (e.g. https://www.youtube.com/watch?v=...)"
              className="flex-1 bg-slate-50 hover:bg-white focus:bg-white border border-slate-300 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-100 rounded-lg px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 outline-none transition-all"
            />
            <Button
              type="submit"
              variant="primary"
              size="md"
              isLoading={loading && !progress.active}
              icon={<Play className="w-4 h-4 fill-current" />}
            >
              Load Video
            </Button>
          </form>
        </div>

        {/* Global Notifications */}
        {error && (
          <div
            role="alert"
            className="mt-4 p-3.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs sm:text-sm flex items-start justify-between gap-2.5 animate-in fade-in"
          >
            <div className="flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-600 mt-0.5" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={() => setError('')}
              className="text-rose-500 hover:text-rose-800 p-0.5"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {successMsg && (
          <div
            role="status"
            className="mt-4 p-3.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs sm:text-sm flex items-center justify-between animate-in fade-in"
          >
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              <span>{successMsg}</span>
            </div>
            <button
              type="button"
              onClick={() => setSuccessMsg('')}
              className="text-emerald-600 hover:text-emerald-900 p-0.5"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}
      </div>

      {/* Main Dual-Pane Split Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start print:block print:w-full">
        {/* =====================================================================
            LEFT PANEL: VIDEO WORKSPACE (~50% width on Desktop)
           ===================================================================== */}
        <div className="lg:col-span-6 space-y-5 lg:sticky lg:top-4 print:hidden">
          {/* Video Player Card */}
          <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
            {result?.videoId ? (
              <div>
                {/* 16:9 Responsive Player Container with Official API Hook */}
                <div className="aspect-video w-full bg-slate-950 overflow-hidden relative">
                  <iframe
                    id="youtube-player-iframe"
                    className="w-full h-full"
                    src={`https://www.youtube.com/embed/${result.videoId}?enablejsapi=1`}
                    title={videoInfo?.title || 'YouTube Lecture Player'}
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                    allowFullScreen
                    referrerPolicy="strict-origin-when-cross-origin"
                  />
                </div>

                {/* Video Info Header */}
                <div className="p-4 sm:p-5 border-t border-slate-100">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h2 className="text-base sm:text-lg font-bold text-slate-900 tracking-tight line-clamp-2">
                        {videoInfo?.title || `YouTube Video (${result.videoId})`}
                      </h2>
                      <div className="flex flex-wrap items-center gap-2 mt-1.5 text-xs text-slate-500">
                        {videoInfo?.channel && (
                          <span className="font-medium text-slate-700">
                            Channel: {videoInfo.channel}
                          </span>
                        )}
                        <span>•</span>
                        <code className="bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded font-mono text-[11px]">
                          {result.videoId}
                        </code>
                      </div>
                    </div>

                    <a
                      href={`https://www.youtube.com/watch?v=${result.videoId}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-slate-400 hover:text-indigo-600 p-1.5 rounded-lg hover:bg-slate-50 transition-colors shrink-0"
                      title="Open in YouTube"
                    >
                      <ExternalLink className="w-4 h-4" />
                    </a>
                  </div>
                </div>
              </div>
            ) : (
              /* Video Placeholder State */
              <div className="p-8 sm:p-12 text-center space-y-3 bg-slate-50/50">
                <div className="inline-flex items-center justify-center h-14 w-14 rounded-2xl bg-indigo-50 text-indigo-700 mx-auto">
                  <Video className="w-7 h-7" />
                </div>
                <h3 className="text-base font-semibold text-slate-800">
                  No Lecture Loaded
                </h3>
                <p className="text-xs text-slate-500 max-w-sm mx-auto leading-relaxed">
                  Enter an educational YouTube video link above to load the synchronized lecture player, companion slides, and snip capture tool.
                </p>
              </div>
            )}
          </div>

          {/* Compact Docked Tool 1: Companion Lecture Slides */}
          {result?.videoId && (
            <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden transition-all">
              <button
                type="button"
                onClick={() => setIsSlidesOpen((prev) => !prev)}
                className="w-full flex items-center justify-between p-4 bg-slate-50/80 hover:bg-slate-100/80 text-left transition-colors cursor-pointer"
                aria-expanded={isSlidesOpen}
              >
                <div className="flex items-center gap-2.5">
                  <div className="p-1.5 rounded-lg bg-indigo-100 text-indigo-700">
                    <Layers className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-slate-800">
                      Companion Lecture Slides
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      Upload PDF slides for automatic speech timeline synchronization
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  {slideSyncManifest && (
                    <Badge variant="success" size="sm">
                      {slideSyncManifest.totalSlides || 0} Slides Synced
                    </Badge>
                  )}
                  {isSlidesOpen ? (
                    <ChevronUp className="w-4 h-4 text-slate-400" />
                  ) : (
                    <ChevronDown className="w-4 h-4 text-slate-400" />
                  )}
                </div>
              </button>

              {isSlidesOpen && (
                <div className="p-4 sm:p-5 border-t border-slate-100 animate-in fade-in duration-200">
                  <CompanionSlideUpload
                    videoId={result.videoId}
                    transcriptSegments={transcriptSegments}
                    transcript={transcript}
                    onManifestUpdated={(manifest) => setSlideManifest(manifest)}
                    onSyncCompleted={(manifest) => setSlideSyncManifest(manifest)}
                  />
                </div>
              )}
            </div>
          )}

          {/* Compact Docked Tool 2: Lecture Snip Tool */}
          {result?.videoId && (
            <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden transition-all">
              <button
                type="button"
                onClick={() => setIsSnipToolOpen((prev) => !prev)}
                className="w-full flex items-center justify-between p-4 bg-slate-50/80 hover:bg-slate-100/80 text-left transition-colors cursor-pointer"
                aria-expanded={isSnipToolOpen}
              >
                <div className="flex items-center gap-2.5">
                  <div className="p-1.5 rounded-lg bg-emerald-100 text-emerald-700">
                    <Camera className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-slate-800">
                      Lecture Snip & Vision Capture
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      Capture diagrams, code, and board notes with timestamp seek
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  {isSnipToolOpen ? (
                    <ChevronUp className="w-4 h-4 text-slate-400" />
                  ) : (
                    <ChevronDown className="w-4 h-4 text-slate-400" />
                  )}
                </div>
              </button>

              {isSnipToolOpen && (
                <div className="p-4 sm:p-5 border-t border-slate-100 animate-in fade-in duration-200">
                  <LectureSnipTool
                    videoId={result.videoId}
                    getCurrentTime={getCurrentPlayerTime}
                    onSeekTo={seekPlayerTo}
                  />
                </div>
              )}
            </div>
          )}

          {/* Compact Docked Tool 3: Local Video Frame & Vision Extraction */}
          {result?.videoId && (
            <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden transition-all">
              <button
                type="button"
                onClick={() => setIsLocalVideoOpen((prev) => !prev)}
                className="w-full flex items-center justify-between p-4 bg-slate-50/80 hover:bg-slate-100/80 text-left transition-colors cursor-pointer"
                aria-expanded={isLocalVideoOpen}
              >
                <div className="flex items-center gap-2.5">
                  <div className="p-1.5 rounded-lg bg-purple-100 text-purple-700">
                    <Video className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-slate-800">
                      Local Video Keyframes &amp; Vision OCR
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      Upload an authorized .mp4/.webm recording for FFmpeg scene extraction
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  {visualManifest?.analyzedCount > 0 && (
                    <Badge variant="success" size="sm">
                      {visualManifest.analyzedCount} Frames Analyzed
                    </Badge>
                  )}
                  {isLocalVideoOpen ? (
                    <ChevronUp className="w-4 h-4 text-slate-400" />
                  ) : (
                    <ChevronDown className="w-4 h-4 text-slate-400" />
                  )}
                </div>
              </button>

              {isLocalVideoOpen && (
                <div className="p-4 sm:p-5 border-t border-slate-100 space-y-3 animate-in fade-in duration-200">
                  <input
                    ref={localVideoInputRef}
                    type="file"
                    accept=".mp4,.webm,.mov,.m4v"
                    onChange={handleLocalVideoFrameUpload}
                    className="hidden"
                    aria-label="Upload local lecture video for frame extraction"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => localVideoInputRef.current?.click()}
                      isLoading={extractingFrames || analyzingVisuals}
                      disabled={extractingFrames || analyzingVisuals}
                      icon={<Upload className="w-3.5 h-3.5" />}
                    >
                      {extractingFrames
                        ? 'Extracting Keyframes...'
                        : analyzingVisuals
                        ? 'Analyzing Frames...'
                        : 'Upload Video & Extract Visuals'}
                    </Button>
                  </div>
                  {frameExtractStatus && (
                    <p className={`text-xs leading-relaxed ${frameExtractStatus.type === 'error' ? 'text-rose-700' : 'text-emerald-700'}`}>
                      {frameExtractStatus.message}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* =====================================================================
            RIGHT PANEL: STUDY WORKSPACE (~50% width on Desktop, Tabbed)
           ===================================================================== */}
        <div className="lg:col-span-6 bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden flex flex-col min-h-[560px] print:block print:w-full print:border-none print:shadow-none print:min-h-0 print:p-0">
          {/* Workspace Tabs Navigation */}
          <div className="flex items-center border-b border-slate-200 bg-slate-50/60 px-2 pt-1 gap-1 shrink-0 overflow-x-auto print:hidden">
            {/* Tab 1: Study Notes */}
            <button
              type="button"
              onClick={() => setActiveTab('notes')}
              className={`flex items-center gap-2 px-4 py-3 text-xs sm:text-sm font-semibold border-b-2 transition-all cursor-pointer whitespace-nowrap min-h-[44px] ${
                activeTab === 'notes'
                  ? 'border-indigo-700 text-indigo-700 bg-white rounded-t-lg'
                  : 'border-transparent text-slate-500 hover:text-slate-800 hover:bg-slate-100/60'
              }`}
            >
              <Sparkles className="w-4 h-4 text-indigo-600" />
              <span>Study Notes</span>
              {aiNotes && (
                <Badge variant="primary" size="sm" className="ml-1 text-[10px]">
                  Ready
                </Badge>
              )}
            </button>

            {/* Tab 2: Live Progress */}
            <button
              type="button"
              onClick={() => setActiveTab('progress')}
              className={`flex items-center gap-2 px-4 py-3 text-xs sm:text-sm font-semibold border-b-2 transition-all cursor-pointer whitespace-nowrap min-h-[44px] ${
                activeTab === 'progress'
                  ? 'border-indigo-700 text-indigo-700 bg-white rounded-t-lg'
                  : 'border-transparent text-slate-500 hover:text-slate-800 hover:bg-slate-100/60'
              }`}
            >
              <Activity className="w-4 h-4 text-emerald-600" />
              <span>Live Progress</span>
              {progress.active && (
                <span className="flex h-2 w-2 relative ml-1">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
                </span>
              )}
            </button>

            {/* Tab 3: Transcript */}
            <button
              type="button"
              onClick={() => setActiveTab('transcript')}
              className={`flex items-center gap-2 px-4 py-3 text-xs sm:text-sm font-semibold border-b-2 transition-all cursor-pointer whitespace-nowrap min-h-[44px] ${
                activeTab === 'transcript'
                  ? 'border-indigo-700 text-indigo-700 bg-white rounded-t-lg'
                  : 'border-transparent text-slate-500 hover:text-slate-800 hover:bg-slate-100/60'
              }`}
            >
              <FileText className="w-4 h-4 text-slate-500" />
              <span>Transcript</span>
              {transcript && (
                <Badge variant="default" size="sm" className="ml-1 text-[10px]">
                  Loaded
                </Badge>
              )}
            </button>
          </div>

          {/* Tab Panels Container (Keeps views mounted in DOM to prevent re-rendering diagrams/formulas) */}
          <div className="p-4 sm:p-6 flex-1 flex flex-col min-w-0">
            {/* ---------------------------------------------------------------
                TAB 1: STUDY NOTES PANEL
               --------------------------------------------------------------- */}
            <div className={`space-y-4 ${activeTab === 'notes' ? 'block' : 'hidden'}`}>
              {aiNotes ? (
                <div className="space-y-4">
                  {/* Notes Header Bar: Metadata & Actions */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100 print:hidden">
                    <div>
                      <h3 className="font-bold text-slate-900 text-sm sm:text-base">
                        AI Generated Study Notes
                      </h3>
                      {aiMeta && (
                        <div className="flex flex-wrap items-center gap-2 mt-1 text-xs text-slate-500">
                          <Badge variant="primary" size="sm">
                            {aiMeta.provider} ({aiMeta.model})
                          </Badge>
                          <Badge
                            variant={aiMeta.generationMode === 'direct_video' ? 'success' : 'outline'}
                            size="sm"
                            className="font-medium"
                          >
                            {aiMeta.generationMode === 'direct_video' ? 'Gemini Direct Video' : 'Transcript-Based'}
                          </Badge>
                          <Badge
                            variant={(aiMeta.language || notesLanguage) === 'hinglish' ? 'warning' : 'outline'}
                            size="sm"
                            className="font-medium"
                          >
                            <Languages className="w-3 h-3 mr-1 inline" />
                            {aiMeta.language
                              ? (aiMeta.language === 'hinglish' ? 'Hinglish Notes' : 'English Notes')
                              : (notesLanguage === 'hinglish' ? 'Hinglish Notes' : 'English Notes')}
                          </Badge>
                          {saveStatus === 'saved' && (
                            <Badge variant="success" size="sm" className="font-medium">
                              <CheckCircle2 className="w-3 h-3 mr-1 inline" />
                              Saved to Library
                            </Badge>
                          )}
                          {saveStatus === 'saving' && (
                            <span className="text-[11px] text-indigo-600 font-medium">Saving...</span>
                          )}
                          {aiMeta.usage?.total_tokens && (
                            <span>{Number(aiMeta.usage.total_tokens).toLocaleString()} tokens used</span>
                          )}
                          {aiMeta.characterCoverage && (
                            <span>{aiMeta.characterCoverage.coveragePercent}% coverage</span>
                          )}
                          {aiMeta.topicCoverage && (
                            <>
                              <span>•</span>
                              <span>{aiMeta.topicCoverage.topicCoveragePercent}% verified</span>
                            </>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {/* Language Switcher & Regeneration Control */}
                      <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-lg p-1">
                        <select
                          value={notesLanguage}
                          onChange={(e) => handleLanguageChange(e.target.value)}
                          disabled={loading}
                          aria-label="Notes generation language"
                          className="text-xs bg-transparent border-none text-slate-700 outline-none font-medium cursor-pointer pr-1"
                        >
                          <option value="english">English</option>
                          <option value="hinglish">Hinglish</option>
                        </select>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={handleGenerateNotes}
                          isLoading={loading}
                          icon={<RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />}
                          title={`Regenerate in ${notesLanguage === 'hinglish' ? 'Hinglish' : 'English'}`}
                        >
                          Regenerate
                        </Button>
                      </div>

                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={async () => {
                          const targetVid = result?.videoId || videoInfo?.id || extractYoutubeVideoId(youtubeUrl)
                          if (!targetVid || !aiNotes) return
                          setSyncingVisuals(true)
                          try {
                            const [sSyncRes, vkRes] = await Promise.allSettled([
                              getSlideSyncManifest(targetVid),
                              syncVisualKnowledge(targetVid, { notesText: aiNotes, transcriptSegments })
                            ])
                            if (sSyncRes.status === 'fulfilled' && sSyncRes.value) setSlideSyncManifest(sSyncRes.value)
                            if (vkRes.status === 'fulfilled' && vkRes.value?.manifest) {
                              setVisualKnowledgeManifest(vkRes.value.manifest)
                              setSuccessMsg(`Synchronized ${vkRes.value.manifest.matchedCount || 0} visual(s) with Study Notes.`)
                            }
                          } catch (syncErr) {
                            setError(syncErr?.message || 'Could not synchronize visuals with notes.')
                          } finally {
                            setSyncingVisuals(false)
                          }
                        }}
                        isLoading={syncingVisuals}
                        icon={<Layers className="w-3.5 h-3.5" />}
                        title="Align uploaded slides, snips, and extracted frames with Study Notes sections"
                      >
                        Sync Visuals
                      </Button>

                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={handleCopyNotes}
                        icon={<Copy className="w-3.5 h-3.5" />}
                      >
                        {copied ? 'Copied!' : 'Copy'}
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={handleSaveAiNotes}
                        isLoading={savingNotes}
                      >
                        {saveStatus === 'save_failed' ? 'Retry Save' : saveStatus === 'saved' ? 'Saved' : 'Save Notes'}
                      </Button>
                    </div>
                  </div>

                  {/* Save Failure Notice (non-blocking: notes remain visible while allowing retry) */}
                  {saveStatus === 'save_failed' && (
                    <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-amber-900 text-xs flex flex-wrap items-center justify-between gap-2 print:hidden">
                      <span>
                        <strong>Library Save Pending:</strong> {saveStatusMessage || 'Notes generated below, but Supabase persistence failed.'}
                      </span>
                      <Button variant="secondary" size="sm" onClick={handleSaveAiNotes} isLoading={savingNotes}>
                        Retry Save
                      </Button>
                    </div>
                  )}

                  {/* Subtle Completeness / Quality Audit Notice */}
                  {(aiMeta?.completenessAudit?.warnings?.length > 0 || aiMeta?.completenessAudit?.issues?.length > 0) && (
                    <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg text-slate-700 text-xs space-y-1 print:hidden">
                      <span className="font-semibold text-slate-800 block">
                        Quality Check Notice ({(aiMeta.completenessAudit.issues?.length || 0) + (aiMeta.completenessAudit.warnings?.length || 0)} note item(s)):
                      </span>
                      <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-slate-600">
                        {[...(aiMeta.completenessAudit.issues || []), ...(aiMeta.completenessAudit.warnings || [])]
                          .slice(0, 4)
                          .map((item, wIdx) => (
                            <li key={wIdx}>
                              {typeof item === 'string' ? item : item?.message || item?.type || 'Formatting check notice'}
                            </li>
                          ))}
                      </ul>
                    </div>
                  )}

                  {/* Saved Versions Switcher when multiple English/Hinglish/Mode versions exist for this video */}
                  {savedNotesList.length > 1 && (
                    <div className="flex flex-wrap items-center gap-2 p-2.5 bg-slate-50 border border-slate-200 rounded-lg text-xs print:hidden">
                      <span className="font-semibold text-slate-700">Saved Versions ({savedNotesList.length}):</span>
                      <div className="flex flex-wrap gap-1.5">
                        {savedNotesList.map((ver) => {
                          const isCurrent = activeSavedNoteId === ver.noteId
                          return (
                            <button
                              key={ver.noteId}
                              type="button"
                              onClick={() => {
                                setActiveSavedNoteId(ver.noteId)
                                setAiNotes(ver.cleanMarkdown || ver.content)
                                setAiMeta({
                                  provider: 'Saved Library',
                                  model: ver.generationMode === 'direct_video' ? 'gemini-3.8-flash' : 'Study Notes',
                                  language: ver.language,
                                  generationMode: ver.generationMode,
                                  savedNoteId: ver.noteId,
                                  persisted: true,
                                  videoId: ver.videoId
                                })
                                setSaveStatus('saved')
                                setSaveStatusMessage('Loaded saved version from library.')
                              }}
                              className={`px-2.5 py-1 rounded-md border text-[11px] font-medium transition cursor-pointer ${
                                isCurrent
                                  ? 'bg-indigo-600 text-white border-indigo-600'
                                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                              }`}
                            >
                              {ver.language === 'hinglish' ? 'Hinglish' : 'English'} • {ver.generationMode === 'direct_video' ? 'Direct Video' : 'Transcript'}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}

                  {/* Rendered Notes via StudyNotesViewer */}
                  <div className="overflow-x-auto print:overflow-visible">
                    <StudyNotesViewer
                      content={aiNotes}
                      title={videoInfo?.title || 'YouTube Study Notes'}
                      metadata={{ ...aiMeta, language: aiMeta?.language || notesLanguage }}
                      videoId={result?.videoId || videoInfo?.id || extractYoutubeVideoId(youtubeUrl)}
                      visualManifest={visualManifest}
                      slideSyncManifest={slideSyncManifest}
                      visualKnowledgeManifest={visualKnowledgeManifest}
                      onSeekTo={seekPlayerTo}
                    />
                  </div>
                </div>
              ) : loading || progress.active ? (
                /* Loading State during active generation/restore */
                <div className="py-16 text-center space-y-3">
                  <div className="inline-flex items-center justify-center h-12 w-12 rounded-xl bg-indigo-50 text-indigo-700 mx-auto">
                    <RefreshCw className="w-6 h-6 animate-spin" />
                  </div>
                  <h4 className="text-base font-semibold text-slate-800">
                    {progress.active ? 'Generating Study Notes...' : 'Loading Lecture Workspace...'}
                  </h4>
                  <p className="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
                    {progress.message || 'Please wait while we generate and save your structured study notes.'}
                  </p>
                  {progress.active && (
                    <div className="pt-2">
                      <Button variant="secondary" size="sm" onClick={() => setActiveTab('progress')}>
                        View Live Progress ({progress.percentage}%)
                      </Button>
                    </div>
                  )}
                </div>
              ) : (
                /* Empty Study Notes State */
                <div className="py-10 text-center space-y-4">
                  <div className="inline-flex items-center justify-center h-12 w-12 rounded-xl bg-indigo-50 text-indigo-700 mx-auto">
                    <Sparkles className="w-6 h-6" />
                  </div>
                  <div className="space-y-1.5">
                    <h4 className="text-base font-semibold text-slate-800">
                      No Study Notes Generated Yet
                    </h4>
                    <p className="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
                      Provide, upload, or fetch a lecture transcript to generate academic study notes with diagrams, formulas, code, and timestamps.
                    </p>
                  </div>

                  <div className="max-w-lg mx-auto">
                    {renderGenerationModeSelector()}
                  </div>

                  <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                    <Button
                      variant="primary"
                      size="sm"
                      icon={<ArrowRight className="w-3.5 h-3.5" />}
                      iconPosition="right"
                      onClick={() => setActiveTab('transcript')}
                    >
                      Go to Transcript
                    </Button>
                  </div>
                </div>
              )}
            </div>

            {/* ---------------------------------------------------------------
                TAB 2: LIVE PROGRESS PANEL
               --------------------------------------------------------------- */}
            <div className={`space-y-4 ${activeTab === 'progress' ? 'block' : 'hidden'}`}>
              <div className="p-5 sm:p-6 bg-slate-900 text-white rounded-xl border border-slate-800 shadow-md space-y-4">
                {/* Stage Header */}
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <span className="text-2xl">{currentStageConfig.icon}</span>
                    <div>
                      <h4 className="font-bold text-slate-100 text-sm sm:text-base">
                        {currentStageConfig.label}
                      </h4>
                      <p className="text-xs text-slate-400">
                        {progress.active ? 'Streaming live pipeline events' : 'Real-time pipeline status'}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    {progress.active && (
                      <Button
                        variant="danger"
                        size="sm"
                        onClick={handleCancelGeneration}
                        className="text-xs"
                      >
                        Cancel
                      </Button>
                    )}
                    <span className="text-xs font-mono font-bold bg-slate-800 px-2.5 py-1 rounded border border-slate-700 text-purple-300">
                      {progress.percentage}%
                    </span>
                  </div>
                </div>

                {/* Progress Bar */}
                <div className="w-full bg-slate-800 rounded-full h-2.5 overflow-hidden border border-slate-700">
                  <div
                    className="h-full rounded-full transition-all duration-500 bg-linear-to-r from-blue-500 via-indigo-500 to-purple-500"
                    style={{ width: `${Math.max(4, Math.min(100, progress.percentage))}%` }}
                  />
                </div>

                {/* Status Message */}
                <p className="text-xs text-slate-300 leading-relaxed bg-slate-800/60 p-3 rounded-lg border border-slate-700/60">
                  {progress.message || 'Ready to synthesize lecture transcript into structured notes.'}
                </p>

                {/* Metrics Breakdown Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-1">
                  <div className="bg-slate-800/80 p-2.5 rounded-lg border border-slate-700/60 text-xs">
                    <span className="text-slate-400 text-[11px] block">Mode &amp; Engine</span>
                    <span className="font-semibold text-slate-100 truncate block mt-0.5">
                      {(progress.generationMode || generationMode) === 'direct_video'
                        ? `Direct Video (${progress.currentModel})`
                        : progress.currentModel}
                    </span>
                  </div>
                  <div className="bg-slate-800/80 p-2.5 rounded-lg border border-slate-700/60 text-xs">
                    <span className="text-slate-400 text-[11px] block">Language</span>
                    <span className="font-semibold text-indigo-300 block mt-0.5">
                      {notesLanguage === 'hinglish' ? '🇮🇳 Hinglish' : '🇬🇧 English'}
                    </span>
                  </div>
                  <div className="bg-slate-800/80 p-2.5 rounded-lg border border-slate-700/60 text-xs">
                    <span className="text-slate-400 text-[11px] block">
                      {(progress.generationMode || generationMode) === 'direct_video' ? 'Token Budget' : 'Chapter Chunk'}
                    </span>
                    <span className="font-semibold text-slate-100 block mt-0.5">
                      {(progress.generationMode || generationMode) === 'direct_video'
                        ? progress.usage?.total_tokens
                          ? `${Number(progress.usage.total_tokens).toLocaleString()} used`
                          : progress.estimatedTotalTokens
                          ? `~${Number(progress.estimatedTotalTokens).toLocaleString()} est.`
                          : 'Low Res • 1 FPS'
                        : progress.totalChunks > 1
                        ? `${progress.currentChunk} / ${progress.totalChunks}`
                        : 'Single Pass'}
                    </span>
                  </div>
                  <div className="bg-slate-800/80 p-2.5 rounded-lg border border-slate-700/60 text-xs">
                    <span className="text-slate-400 text-[11px] block">Topic Audit</span>
                    <span className="font-semibold text-slate-100 block mt-0.5">
                      {progress.auditReport
                        ? `${progress.auditReport.topicCoveragePercent}% Verified`
                        : (progress.generationMode || generationMode) === 'direct_video' && progress.stage === 'completed'
                        ? 'Syntax Checked'
                        : 'Pending'}
                    </span>
                  </div>
                </div>

                {/* Failover / Retry Alert Notice */}
                {progress.fallbackNotice && (
                  <div className="p-3 bg-amber-500/10 border border-amber-500/30 rounded-lg text-amber-200 text-xs">
                    <span className="font-semibold">Model Failover: </span>
                    <span>Switched to {progress.fallbackNotice.toModel}. {progress.fallbackNotice.reason}</span>
                  </div>
                )}

                {progress.retryNotice && (
                  <div className="p-3 bg-blue-500/10 border border-blue-500/30 rounded-lg text-blue-200 text-xs">
                    <span className="font-semibold">Backoff Retry: </span>
                    <span>Retrying {progress.retryNotice.modelName} (Attempt {progress.retryNotice.attempt}/{progress.retryNotice.maxRetries}).</span>
                  </div>
                )}

                {/* 409 Duplicate Alert */}
                {progress.is409Duplicate && (
                  <div className="p-3 bg-amber-500/15 border border-amber-500/40 rounded-lg text-amber-200 text-xs space-y-2">
                    <p className="font-bold">Background Job Already In Progress</p>
                    <p>A notes generation job for this video is currently active on the server.</p>
                    <Button variant="secondary" size="sm" onClick={handleCheckJobStatus}>
                      Check Background Status & Retrieve
                    </Button>
                  </div>
                )}

                {/* Stream Error Notice */}
                {progress.error && !progress.is409Duplicate && (
                  <div className="p-3 bg-rose-500/15 border border-rose-500/40 rounded-lg text-rose-200 text-xs space-y-2">
                    <p className="font-bold">Stream Error: {progress.error}</p>
                    <div className="flex gap-2">
                      <Button variant="secondary" size="sm" onClick={handleGenerateNotes}>
                        Retry Stream
                      </Button>
                      <Button variant="secondary" size="sm" onClick={handleFallbackSynchronousNotes}>
                        Use Standard Mode
                      </Button>
                    </div>
                  </div>
                )}

                {/* View Notes Button when completed */}
                {aiNotes && !progress.active && (
                  <div className="pt-2">
                    <Button
                      variant="primary"
                      size="md"
                      fullWidth
                      icon={<ArrowRight className="w-4 h-4" />}
                      iconPosition="right"
                      onClick={() => setActiveTab('notes')}
                    >
                      Open Generated Study Notes
                    </Button>
                  </div>
                )}
              </div>
            </div>

            {/* ---------------------------------------------------------------
                TAB 3: TRANSCRIPT PANEL
               --------------------------------------------------------------- */}
            <div className={`space-y-4 ${activeTab === 'transcript' ? 'block' : 'hidden'}`}>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-slate-100">
                <div>
                  <h3 className="font-bold text-slate-900 text-sm">
                    Lecture Transcript
                  </h3>
                  <p className="text-xs text-slate-500">
                    Length: {transcript.length.toLocaleString()} chars • Words: {transcript.trim() ? transcript.trim().split(/\s+/).length.toLocaleString() : 0}
                    {transcriptSegments.length > 0 ? ` • Timed segments: ${transcriptSegments.length}` : ''}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    ref={subtitleInputRef}
                    type="file"
                    accept=".srt,.vtt,.txt"
                    onChange={handleSubtitleFileChange}
                    className="hidden"
                    aria-label="Upload subtitle file (.srt, .vtt, .txt)"
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleAutoTranscript}
                    isLoading={loading && !progress.active}
                    disabled={loading || uploadingSubtitle || savingTranscript}
                  >
                    Fetch Auto Transcript
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => subtitleInputRef.current?.click()}
                    isLoading={uploadingSubtitle}
                    disabled={loading || uploadingSubtitle || savingTranscript}
                    icon={<Upload className="w-3.5 h-3.5" />}
                  >
                    Upload .srt/.vtt/.txt
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleSaveTranscript}
                    isLoading={savingTranscript}
                    disabled={!transcript.trim() || loading || uploadingSubtitle}
                  >
                    Save Transcript
                  </Button>
                </div>
              </div>

              {/* Simple elapsed timer shown during active transcript processing */}
              {isTranscriptBusy ? (
                <div
                  role="status"
                  aria-live="polite"
                  className="flex items-center gap-2 px-3 py-2 rounded-lg bg-indigo-50 border border-indigo-200 text-xs font-medium text-indigo-800"
                >
                  <Clock className="w-3.5 h-3.5 text-indigo-600 animate-pulse shrink-0" />
                  <span>Processing transcript... {formatTranscriptElapsed(transcriptElapsedSeconds)}</span>
                </div>
              ) : transcriptStatus && (
                <div
                  role="status"
                  className={`flex items-start gap-2.5 p-3 rounded-lg border text-xs leading-relaxed ${
                    transcriptStatus.type === 'cached' ||
                    transcriptStatus.type === 'fetched_saved' ||
                    transcriptStatus.type === 'saved' ||
                    transcriptStatus.type === 'uploaded'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : transcriptStatus.type === 'rate_limited' ||
                        transcriptStatus.type === 'captions_unavailable' ||
                        transcriptStatus.type === 'official_api_restricted' ||
                        transcriptStatus.type === 'network_error' ||
                        transcriptStatus.type === 'fetched_unsaved' ||
                        transcriptStatus.type === 'manual_required'
                      ? 'bg-amber-50 border-amber-200 text-amber-900'
                      : 'bg-rose-50 border-rose-200 text-rose-900'
                  }`}
                >
                  {transcriptStatus.type === 'cached' ||
                  transcriptStatus.type === 'fetched_saved' ||
                  transcriptStatus.type === 'saved' ||
                  transcriptStatus.type === 'uploaded' ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600" />
                  ) : (
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  )}
                  <div className="space-y-2 flex-1">
                    <div className="space-y-0.5">
                      <span className="font-semibold block">
                        {transcriptStatus.type === 'cached' && 'Transcript Ready'}
                        {transcriptStatus.type === 'fetched_saved' && 'Transcript Ready'}
                        {transcriptStatus.type === 'fetched_unsaved' && 'Transcript Loaded'}
                        {transcriptStatus.type === 'uploaded' && 'Subtitle Uploaded'}
                        {transcriptStatus.type === 'saved' && 'Transcript Saved'}
                        {(transcriptStatus.type === 'rate_limited' ||
                          transcriptStatus.type === 'official_api_restricted' ||
                          transcriptStatus.type === 'network_error' ||
                          transcriptStatus.type === 'captions_unavailable' ||
                          transcriptStatus.type === 'manual_required') &&
                          'Manual Transcript Needed'}
                        {transcriptStatus.type === 'invalid_file' && 'Invalid Subtitle File'}
                        {transcriptStatus.type === 'save_error' && 'Save Failed'}
                      </span>
                      <span>{transcriptStatus.message}</span>
                    </div>

                    {(transcriptStatus.type === 'rate_limited' ||
                      transcriptStatus.type === 'official_api_restricted' ||
                      transcriptStatus.type === 'network_error' ||
                      transcriptStatus.type === 'captions_unavailable' ||
                      transcriptStatus.type === 'manual_required') && (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => subtitleInputRef.current?.click()}
                          icon={<Upload className="w-3.5 h-3.5" />}
                        >
                          Upload .srt / .vtt / .txt
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Minimal User-Friendly Manual Copy Instructions */}
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-1.5 text-xs text-slate-700">
                <p className="font-semibold text-slate-800">How to copy a YouTube transcript:</p>
                <ol className="list-decimal pl-4 space-y-0.5 text-[11px] sm:text-xs text-slate-600">
                  <li>Open the YouTube video.</li>
                  <li>Expand the video description if needed.</li>
                  <li>Select &ldquo;Show transcript&rdquo; where available.</li>
                  <li>Copy the transcript text and paste it into App Notes.</li>
                </ol>
                <p className="text-[11px] text-slate-500 pt-0.5">
                  You can also get the transcript using a third-party transcript website and paste it here.
                </p>
              </div>

              {/* Transcript Textarea */}
              <textarea
                ref={transcriptTextareaRef}
                value={transcript}
                onChange={(e) => {
                  const nextText = e.target.value
                  const prevLen = (transcript || '').length
                  setTranscript(nextText)
                  if (!nextText.trim() || (prevLen > 0 && Math.abs(nextText.length - prevLen) / prevLen > 0.35)) {
                    setTranscriptSegments([])
                  }
                  if (transcriptStatus?.type === 'cached' || transcriptStatus?.type === 'fetched_saved' || transcriptStatus?.type === 'saved' || transcriptStatus?.type === 'uploaded') {
                    setTranscriptStatus({
                      type: 'manual_required',
                      message: 'Edited locally. Click "Save Transcript" when you want to save your changes.'
                    })
                  }
                }}
                placeholder="Paste transcript text here, or use Fetch Auto Transcript / Upload .srt/.vtt/.txt above..."
                rows={14}
                className="w-full bg-slate-50 hover:bg-white focus:bg-white border border-slate-300 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-100 rounded-lg p-3 text-xs sm:text-sm font-sans text-slate-800 placeholder:text-slate-400 outline-none transition-all resize-y leading-relaxed"
              />

              {/* Generation Mode Selector Card */}
              {renderGenerationModeSelector()}

              {/* Language Selection Card / Segmented Control */}
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 sm:p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                    <Globe className="w-3.5 h-3.5 text-indigo-600" />
                    <span>Notes Language Selection</span>
                  </label>
                  <span className="text-[11px] font-medium text-slate-500">
                    Active: <strong className="text-indigo-700 capitalize">{notesLanguage === 'hinglish' ? 'Hinglish (Roman Hindi)' : 'English'}</strong>
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2 p-1 bg-slate-200/60 rounded-lg">
                  <button
                    type="button"
                    onClick={() => handleLanguageChange('english')}
                    className={`flex flex-col items-center justify-center py-2 px-3 rounded-md text-xs font-semibold transition-all cursor-pointer ${
                      notesLanguage === 'english'
                        ? 'bg-white text-indigo-700 shadow-xs border border-slate-200/60 font-bold'
                        : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100/50'
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <span>🇬🇧</span>
                      <span>English</span>
                    </span>
                    <span className="text-[10px] font-normal text-slate-500 mt-0.5">
                      Clear Academic English
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleLanguageChange('hinglish')}
                    className={`flex flex-col items-center justify-center py-2 px-3 rounded-md text-xs font-semibold transition-all cursor-pointer ${
                      notesLanguage === 'hinglish'
                        ? 'bg-white text-indigo-700 shadow-xs border border-slate-200/60 font-bold'
                        : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100/50'
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <span>🇮🇳</span>
                      <span>Hinglish</span>
                    </span>
                    <span className="text-[10px] font-normal text-slate-500 mt-0.5">
                      Roman Hindi + English Terms
                    </span>
                  </button>
                </div>

                <p className="text-[11px] text-slate-500 leading-relaxed bg-white/70 p-2 rounded border border-slate-200/50">
                  {notesLanguage === 'hinglish' ? (
                    <>
                      💡 <strong>Hinglish Mode:</strong> Explains concepts in natural Roman Hindi (no Devanagari script). Technical terms, programming keywords, formulas, and API names strictly in English.
                    </>
                  ) : (
                    <>
                      💡 <strong>English Mode:</strong> Produces exhaustive, university-grade academic study notes entirely in standard English with full technical rigor.
                    </>
                  )}
                </p>
              </div>

              {/* Primary Action Button */}
              <div>
                <Button
                  variant="primary"
                  size="md"
                  fullWidth
                  onClick={handleGenerateNotes}
                  isLoading={loading}
                  disabled={!canGenerateNotes}
                  icon={<Sparkles className="w-4 h-4" />}
                >
                  Generate AI Study Notes in {notesLanguage === 'hinglish' ? 'Hinglish' : 'English'} (Live Progress)
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export default YouTubeNotes
