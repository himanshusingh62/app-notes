import { useState, useRef, useEffect } from 'react'
import {
  FileText,
  UploadCloud,
  CheckCircle2,
  AlertTriangle,
  X,
  RefreshCw,
  Trash2,
  Layers
} from 'lucide-react'
import {
  validatePdfFile,
  formatFileSize,
  processAndUploadPdfSlides
} from '../services/pdfSlideRenderer'
import {
  getSlideManifest,
  clearSlideCache,
  getSlideSyncManifest,
  syncSlidesWithTranscript
} from '../services/backend'

/**
 * Phase 10B Step 2 & 3: Companion Slide PDF Upload & Synchronization Component
 *
 * Allows users to upload a lecture slides PDF alongside a YouTube lecture URL.
 * Renders slides in the browser and uploads them in secure batches with full progress
 * tracking, cancellation support, and server manifest verification.
 * Aligns slide content with lecture transcript timeline.
 */
export default function CompanionSlideUpload({
  videoId,
  transcriptSegments = [],
  transcript = '',
  onManifestUpdated,
  onSyncCompleted
}) {
  const [selectedFile, setSelectedFile] = useState(null)
  const [isDragging, setIsDragging] = useState(false)
  const [existingManifest, setExistingManifest] = useState(null)
  const [existingSyncManifest, setExistingSyncManifest] = useState(null)
  const [loadingManifest, setLoadingManifest] = useState(false)
  const [clearingSlides, setClearingSlides] = useState(false)
  const [isSyncing, setIsSyncing] = useState(false)

  // Upload & rendering state
  const [isProcessing, setIsProcessing] = useState(false)
  const [error, setError] = useState('')
  const [successMessage, setSuccessMessage] = useState('')
  const [cancelledMessage, setCancelledMessage] = useState('')

  const [progress, setProgress] = useState({
    stage: 'idle', // 'idle' | 'reading' | 'rendering' | 'uploading' | 'completed' | 'cancelled' | 'error'
    percentage: 0,
    totalPages: 0,
    renderedCount: 0,
    uploadedCount: 0,
    message: '',
    currentOperation: ''
  })

  const abortControllerRef = useRef(null)
  const fileInputRef = useRef(null)

  // Check for existing slides when videoId changes
  useEffect(() => {
    let isMounted = true

    const loadManifest = async () => {
      if (!videoId) {
        setExistingManifest(null)
        return
      }

      setLoadingManifest(true)
      try {
        const manifest = await getSlideManifest(videoId)
        let syncManifest = null
        try {
          syncManifest = await getSlideSyncManifest(videoId)
        } catch (_) {}

        if (isMounted) {
          setExistingManifest(manifest)
          setExistingSyncManifest(syncManifest)
          if (manifest && typeof onManifestUpdated === 'function') {
            onManifestUpdated(manifest)
          }
          if (syncManifest && typeof onSyncCompleted === 'function') {
            onSyncCompleted(syncManifest)
          }
        }
      } catch (_) {
        if (isMounted) {
          setExistingManifest(null)
          setExistingSyncManifest(null)
        }
      } finally {
        if (isMounted) setLoadingManifest(false)
      }
    }

    loadManifest()

    // Reset processing state when videoId changes
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
    }
    setIsProcessing(false)
    setSelectedFile(null)
    setError('')
    setSuccessMessage('')
    setCancelledMessage('')
    setProgress({
      stage: 'idle',
      percentage: 0,
      totalPages: 0,
      renderedCount: 0,
      uploadedCount: 0,
      message: '',
      currentOperation: ''
    })

    return () => {
      isMounted = false
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
        abortControllerRef.current = null
      }
    }
  }, [videoId])

  // Drag and drop event handlers
  const handleDragOver = (e) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(true)
  }

  const handleDragLeave = (e) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(false)
  }

  const handleDrop = (e) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(false)

    if (isProcessing) return

    const files = e.dataTransfer.files
    if (files && files.length > 0) {
      handleFileSelected(files[0])
    }
  }

  const handleFileInputChange = (e) => {
    const files = e.target.files
    if (files && files.length > 0) {
      handleFileSelected(files[0])
    }
  }

  const handleFileSelected = (file) => {
    setError('')
    setSuccessMessage('')
    setCancelledMessage('')

    try {
      validatePdfFile(file)
      setSelectedFile(file)
    } catch (err) {
      setError(err.message)
      setSelectedFile(null)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const handleRemoveFile = () => {
    if (isProcessing) return
    setSelectedFile(null)
    setError('')
    setSuccessMessage('')
    setCancelledMessage('')
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  // Start rendering and upload
  const handleStartUpload = async () => {
    if (!selectedFile) {
      setError('Please select a lecture slide PDF file.')
      return
    }

    if (!videoId) {
      setError('Please validate a YouTube link above before uploading companion slides.')
      return
    }

    setError('')
    setSuccessMessage('')
    setCancelledMessage('')
    setIsProcessing(true)

    const controller = new AbortController()
    abortControllerRef.current = controller

    try {
      const result = await processAndUploadPdfSlides({
        file: selectedFile,
        videoId,
        signal: controller.signal,
        onProgress: (prog) => {
          setProgress((prev) => ({
            ...prev,
            ...prog
          }))
        }
      })

      if (result.cancelled) {
        setIsProcessing(false)
        setCancelledMessage(
          result.message ||
            `Upload stopped. ${result.uploadedCount} slides uploaded before cancellation remain saved on the server.`
        )
        // Refresh manifest to reflect any slides that succeeded before cancellation
        const updatedManifest = await getSlideManifest(videoId)
        setExistingManifest(updatedManifest)
        if (updatedManifest && typeof onManifestUpdated === 'function') {
          onManifestUpdated(updatedManifest)
        }
        return
      }

      setExistingManifest(result.manifest)
      if (typeof onManifestUpdated === 'function') {
        onManifestUpdated(result.manifest)
      }

      // Automatically synchronize with transcript if transcript is already available
      const transInput = (transcriptSegments && transcriptSegments.length > 0) ? transcriptSegments : transcript
      if (transInput && (Array.isArray(transInput) ? transInput.length > 0 : transInput.trim().length > 0)) {
        try {
          const syncRes = await syncSlidesWithTranscript(videoId, transInput)
          if (syncRes?.manifest) {
            setExistingSyncManifest(syncRes.manifest)
            if (typeof onSyncCompleted === 'function') {
              onSyncCompleted(syncRes.manifest)
            }
            setSuccessMessage(
              `Uploaded ${result.totalSlides} slides & synchronized ${syncRes.manifest.matchedSlides} slides with lecture transcript!`
            )
            return
          }
        } catch (syncErr) {
          setSuccessMessage(
            `Uploaded ${result.totalSlides} slides, but automatic transcript alignment failed: ${syncErr?.message || 'try clicking Align Slides.'}`
          )
          return
        }
      }

      setSuccessMessage(
        `Successfully uploaded and verified ${result.totalSlides} companion lecture slides!`
      )
    } catch (err) {
      setError(err.message || 'An error occurred while rendering or uploading slides.')
      setProgress((prev) => ({
        ...prev,
        stage: 'error'
      }))
    } finally {
      setIsProcessing(false)
      abortControllerRef.current = null
    }
  }

  // Cancel in-flight rendering or uploading
  const handleCancelUpload = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
    }
  }

  // Manually trigger slide synchronization with lecture transcript
  const handleSyncSlides = async () => {
    if (!videoId) return
    const transInput = (transcriptSegments && transcriptSegments.length > 0) ? transcriptSegments : transcript
    if (!transInput || (typeof transInput === 'string' && !transInput.trim())) {
      setError('Please fetch or paste a lecture transcript first to align companion slides.')
      return
    }

    setIsSyncing(true)
    setError('')
    try {
      const syncRes = await syncSlidesWithTranscript(videoId, transInput)
      if (syncRes?.manifest) {
        setExistingSyncManifest(syncRes.manifest)
        setSuccessMessage(`Successfully aligned ${syncRes.manifest.matchedSlides} of ${syncRes.manifest.totalSlides} slides with lecture transcript!`)
        if (typeof onSyncCompleted === 'function') {
          onSyncCompleted(syncRes.manifest)
        }
      }
    } catch (err) {
      setError(err.message || 'Failed to synchronize slides with transcript.')
    } finally {
      setIsSyncing(false)
    }
  }

  // Clear existing slide cache for this video
  const handleClearExistingSlides = async () => {
    if (!videoId || clearingSlides) return
    const confirmed = window.confirm(
      'Are you sure you want to clear all companion slides for this video? This cannot be undone.'
    )
    if (!confirmed) return

    setClearingSlides(true)
    setError('')
    try {
      await clearSlideCache(videoId)
      setExistingManifest(null)
      setExistingSyncManifest(null)
      setSuccessMessage('Companion slides cleared successfully.')
      if (typeof onManifestUpdated === 'function') {
        onManifestUpdated(null)
      }
      if (typeof onSyncCompleted === 'function') {
        onSyncCompleted(null)
      }
    } catch (err) {
      setError(err.message || 'Failed to clear slides.')
    } finally {
      setClearingSlides(false)
    }
  }

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 sm:p-7">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-4">
        <div>
          <div className="flex items-center gap-2">
            <span className="p-1.5 bg-blue-100 text-blue-700 rounded-lg">
              <Layers className="w-5 h-5" />
            </span>
            <h3 className="text-lg font-bold text-slate-800">
              Companion Lecture Slides (PDF)
            </h3>
          </div>
          <p className="text-xs sm:text-sm text-slate-500 mt-1">
            Upload official lecture slides to accompany this video. Slides are rendered
            locally in your browser and synced with educational timestamps.
          </p>
        </div>

        {/* Existing slide count badge & sync status if available */}
        {existingManifest && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800 border border-emerald-200">
              <CheckCircle2 className="w-3.5 h-3.5" />
              {existingManifest.totalSlides} Slides Uploaded
            </span>

            {existingSyncManifest && (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-indigo-100 text-indigo-800 border border-indigo-200">
                <Layers className="w-3.5 h-3.5" />
                {existingSyncManifest.matchedSlides} Aligned with Speech
              </span>
            )}

            {((transcriptSegments && transcriptSegments.length > 0) || (transcript && transcript.trim())) && (
              <button
                type="button"
                onClick={handleSyncSlides}
                disabled={isSyncing || isProcessing}
                className="px-3 py-1 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-300 text-white rounded-lg text-xs font-semibold transition flex items-center gap-1.5 shadow-2xs"
                title="Re-align slides with current transcript"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                {isSyncing ? 'Aligning...' : 'Align with Speech'}
              </button>
            )}

            <button
              type="button"
              onClick={handleClearExistingSlides}
              disabled={clearingSlides || isProcessing}
              title="Clear uploaded slides"
              className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        )}
      </div>

      {/* Compliance / Authorization notice */}
      <div className="mb-5 p-3 bg-amber-50/70 border border-amber-200/80 rounded-xl text-amber-900 text-xs flex items-start gap-2.5">
        <span className="text-amber-600 text-base leading-none font-bold">ℹ️</span>
        <p className="leading-relaxed">
          <strong className="font-semibold">Educational Material Notice:</strong> Please upload
          only lecture slide decks and course materials that you own or are authorized to use for
          your personal educational study. Slides are rendered entirely on your device.
        </p>
      </div>

      {/* Warning if no video ID validated */}
      {!videoId && (
        <div className="mb-4 p-3 bg-slate-50 border border-slate-200 rounded-xl text-slate-600 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
          <span>Please enter and validate a YouTube video link above before uploading slides.</span>
        </div>
      )}

      {/* File Dropzone Area */}
      {!isProcessing && progress.stage !== 'completed' && (
        <div>
          {!selectedFile ? (
            <div
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              className={`border-2 border-dashed rounded-xl p-6 sm:p-8 text-center cursor-pointer transition flex flex-col items-center justify-center ${
                !videoId
                  ? 'opacity-60 cursor-not-allowed border-slate-200 bg-slate-50'
                  : isDragging
                  ? 'border-blue-500 bg-blue-50/60 scale-[0.99]'
                  : 'border-slate-300 hover:border-blue-400 hover:bg-slate-50/70 bg-white'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,application/pdf"
                onChange={handleFileInputChange}
                disabled={!videoId}
                className="hidden"
              />
              <div className="w-12 h-12 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center mb-3 shadow-xs">
                <UploadCloud className="w-6 h-6" />
              </div>
              <p className="text-sm font-semibold text-slate-700">
                Click to browse or drag and drop your lecture slide PDF
              </p>
              <p className="text-xs text-slate-400 mt-1">
                PDF format only • Max 250 slides • Up to 100 MB file size
              </p>
            </div>
          ) : (
            /* Selected File Card */
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-lg bg-red-100 text-red-700 flex items-center justify-center shrink-0">
                  <FileText className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-slate-800 truncate">
                    {selectedFile.name}
                  </p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {formatFileSize(selectedFile.size)} • Ready to render
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleRemoveFile}
                  className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-red-600 hover:bg-red-50 rounded-lg border border-slate-200 transition flex items-center gap-1"
                >
                  <X className="w-3.5 h-3.5" />
                  Remove
                </button>
                <button
                  type="button"
                  onClick={handleStartUpload}
                  disabled={!videoId}
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 text-white text-xs font-semibold rounded-lg shadow-xs transition flex items-center gap-1.5"
                >
                  <UploadCloud className="w-4 h-4" />
                  Render & Upload Slides
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* In-Flight Processing / Progress UI */}
      {isProcessing && (
        <div className="mt-4 p-5 bg-slate-900 text-white rounded-xl border border-slate-800 shadow-md">
          {/* Progress Header */}
          <div className="flex items-center justify-between gap-3 mb-3">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-blue-400 animate-ping" />
              <span className="text-xs font-bold uppercase tracking-wider text-blue-300">
                {progress.stage === 'reading' && '📖 Stage 1: Reading PDF'}
                {progress.stage === 'rendering' && '🎨 Stage 2: Rendering Slides'}
                {progress.stage === 'uploading' && '☁️ Stage 3: Uploading Batches'}
                {progress.stage === 'completed' && '✅ Stage 4: Verifying Manifest'}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-mono bg-slate-800 px-2.5 py-0.5 rounded border border-slate-700 text-blue-300 font-bold">
                {progress.percentage}%
              </span>
              <button
                type="button"
                onClick={handleCancelUpload}
                className="px-2.5 py-1 text-xs font-semibold bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/40 rounded transition"
              >
                ✕ Cancel
              </button>
            </div>
          </div>

          {/* Progress Bar */}
          <div className="w-full bg-slate-800 rounded-full h-2.5 overflow-hidden border border-slate-700">
            <div
              className="h-full bg-gradient-to-r from-blue-500 to-indigo-500 rounded-full transition-all duration-300 ease-out"
              style={{ width: `${Math.max(4, Math.min(100, progress.percentage))}%` }}
            />
          </div>

          {/* Progress Metrics */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 mt-3 pt-3 border-t border-slate-800 text-xs">
            <div>
              <span className="text-slate-400 block text-[11px]">Pages Rendered</span>
              <span className="font-semibold text-slate-200">
                {progress.renderedCount} / {progress.totalPages || '...'}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block text-[11px]">Slides Uploaded</span>
              <span className="font-semibold text-slate-200">
                {progress.uploadedCount} / {progress.totalPages || '...'}
              </span>
            </div>
            <div className="col-span-2 sm:col-span-1">
              <span className="text-slate-400 block text-[11px]">Current Operation</span>
              <span className="font-semibold text-slate-200 truncate block">
                {progress.currentOperation || 'Processing...'}
              </span>
            </div>
          </div>

          <p className="text-xs text-slate-400 mt-2 italic truncate">
            {progress.message}
          </p>
        </div>
      )}

      {/* Success Notification */}
      {successMessage && (
        <div className="mt-4 p-4 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl text-xs sm:text-sm flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold text-emerald-900">Upload Completed</p>
              <p className="mt-0.5">{successMessage}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setSuccessMessage('')
              setSelectedFile(null)
              setProgress((p) => ({ ...p, stage: 'idle' }))
            }}
            className="text-emerald-700 hover:text-emerald-900 font-bold text-xs"
          >
            ✕
          </button>
        </div>
      )}

      {/* Cancellation Notification */}
      {cancelledMessage && (
        <div className="mt-4 p-4 bg-slate-100 border border-slate-300 text-slate-700 rounded-xl text-xs sm:text-sm flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold text-slate-800">Upload Stopped</p>
              <p className="mt-0.5">{cancelledMessage}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setCancelledMessage('')}
            className="text-slate-500 hover:text-slate-800 font-bold text-xs"
          >
            ✕
          </button>
        </div>
      )}

      {/* Error Notification with Retry */}
      {error && (
        <div className="mt-4 p-4 bg-red-50 border border-red-200 text-red-700 rounded-xl text-xs sm:text-sm flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-5 h-5 text-red-500 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold text-red-900">Upload Error</p>
              <p className="mt-0.5">{error}</p>
              {selectedFile && (
                <button
                  type="button"
                  onClick={handleStartUpload}
                  className="mt-2.5 px-3 py-1 bg-red-600 hover:bg-red-700 text-white rounded-lg text-xs font-semibold transition flex items-center gap-1.5 shadow-xs"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Retry Upload
                </button>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setError('')}
            className="text-red-500 hover:text-red-800 font-bold text-xs"
          >
            ✕
          </button>
        </div>
      )}
    </div>
  )
}
