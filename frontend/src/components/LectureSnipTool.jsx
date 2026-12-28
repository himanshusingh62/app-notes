import React, { useState, useEffect, useRef } from 'react'
import {
  uploadLectureSnip,
  getLectureSnips,
  deleteLectureSnip,
  getSnipImageUrl,
  fetchAuthenticatedSnipBlob,
  analyzeLectureSnip
} from '../services/backend'
import { MermaidDiagramCard, FormulaCard, CodeBlockCard } from './StudyNotesViewer'

/**
 * Formats numerical seconds into MM:SS or HH:MM:SS string
 */
function formatTime(totalSec) {
  if (typeof totalSec !== 'number' || isNaN(totalSec) || totalSec < 0) return ''
  const s = Math.floor(totalSec)
  const hrs = Math.floor(s / 3600)
  const mins = Math.floor((s % 3600) / 60)
  const secs = s % 60
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

/**
 * Parses MM:SS or HH:MM:SS string into numerical seconds
 */
function parseTimeString(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return null
  const trimmed = timeStr.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return parseFloat(trimmed)
  }
  const parts = trimmed.split(':').map(p => parseFloat(p))
  if (parts.some(isNaN)) return null
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1]
  }
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2]
  }
  return null
}

/**
 * Individual saved lecture snip card with authenticated Blob image loading & Vision AI recognition
 */
function SnipCard({ snip, videoId, onSeekTo, onDelete, onOpenLightbox }) {
  const [blobUrl, setBlobUrl] = useState(null)
  const [loadingImg, setLoadingImg] = useState(true)
  const [imgError, setImgError] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const blobRef = useRef(null)

  // Vision AI Analysis State
  const [analysis, setAnalysis] = useState(snip.analysis || null)
  const [analyzing, setAnalyzing] = useState(false)
  const [analysisError, setAnalysisError] = useState(null)
  const [isQuotaExhausted, setIsQuotaExhausted] = useState(false)
  const [showAnalysis, setShowAnalysis] = useState(Boolean(snip.analysis))
  const [showExtractedText, setShowExtractedText] = useState(false)

  useEffect(() => {
    let isMounted = true
    const imageUrl = getSnipImageUrl(videoId, snip.filename)

    if (!imageUrl) {
      setLoadingImg(false)
      setImgError(true)
      return
    }

    fetchAuthenticatedSnipBlob(imageUrl)
      .then(url => {
        if (!isMounted) {
          if (url) URL.revokeObjectURL(url)
          return
        }
        if (blobRef.current) URL.revokeObjectURL(blobRef.current)
        blobRef.current = url
        setBlobUrl(url)
        setLoadingImg(false)
      })
      .catch(() => {
        if (isMounted) {
          setLoadingImg(false)
          setImgError(true)
        }
      })

    return () => {
      isMounted = false
      if (blobRef.current) {
        URL.revokeObjectURL(blobRef.current)
        blobRef.current = null
      }
    }
  }, [videoId, snip.filename])

  const handleSeek = () => {
    if (typeof onSeekTo === 'function' && typeof snip.timestampSeconds === 'number') {
      onSeekTo(snip.timestampSeconds)
    }
  }

  const handleAnalyze = async (forceRefresh = false) => {
    setAnalyzing(true)
    setAnalysisError(null)
    setIsQuotaExhausted(false)

    try {
      const res = await analyzeLectureSnip(videoId, snip.snipId, { forceRefresh })
      if (res && res.analysis) {
        setAnalysis(res.analysis)
        setShowAnalysis(true)
      }
    } catch (err) {
      console.error('Visual analysis error:', err.message)
      setAnalysisError(err.message || 'Analysis failed.')
      if (err.quotaExhausted || err.status === 429) {
        setIsQuotaExhausted(true)
      }
    } finally {
      setAnalyzing(false)
    }
  }

  const getVisualTypeBadge = (type) => {
    switch (type) {
      case 'graph':
        return { icon: '🕸️', label: 'Graph Topology', color: 'bg-emerald-50 text-emerald-800 border-emerald-200' }
      case 'tree':
        return { icon: '🌲', label: 'Tree Structure', color: 'bg-teal-50 text-teal-800 border-teal-200' }
      case 'flowchart':
        return { icon: '🔀', label: 'Process Flowchart', color: 'bg-cyan-50 text-cyan-800 border-cyan-200' }
      case 'formula':
        return { icon: '📐', label: 'Formula & Math', color: 'bg-amber-50 text-amber-900 border-amber-200' }
      case 'table':
        return { icon: '📊', label: 'Data Table', color: 'bg-indigo-50 text-indigo-800 border-indigo-200' }
      case 'code':
        return { icon: '💻', label: 'Program Code', color: 'bg-slate-100 text-slate-800 border-slate-300' }
      case 'whiteboard':
        return { icon: '📋', label: 'Board Note', color: 'bg-orange-50 text-orange-800 border-orange-200' }
      case 'general_diagram':
        return { icon: '🖼️', label: 'Diagram', color: 'bg-blue-50 text-blue-800 border-blue-200' }
      case 'mixed_visual':
        return { icon: '🧩', label: 'Mixed Visual', color: 'bg-purple-50 text-purple-800 border-purple-200' }
      default:
        return { icon: '❓', label: 'Visual Overview', color: 'bg-slate-50 text-slate-700 border-slate-200' }
    }
  }

  const badge = analysis ? getVisualTypeBadge(analysis.visualType) : null

  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xs hover:shadow-md transition flex flex-col justify-between">
      <div>
        {/* Original Thumbnail Preview with Lightbox Trigger (Ground Truth) */}
        <div
          onClick={() => blobUrl && onOpenLightbox(blobUrl, snip.title)}
          className="relative aspect-video bg-slate-900 cursor-pointer overflow-hidden group flex items-center justify-center"
        >
          {loadingImg && (
            <div className="flex items-center gap-2 text-xs text-slate-400">
              <span className="w-3.5 h-3.5 border-2 border-slate-400 border-t-transparent rounded-full animate-spin" />
              Loading...
            </div>
          )}

          {imgError && (
            <div className="text-xs text-slate-400 text-center px-2">
              ⚠️ Image unavailable
            </div>
          )}

          {blobUrl && (
            <img
              src={blobUrl}
              alt={snip.title || 'Lecture snip'}
              className="w-full h-full object-contain group-hover:scale-102 transition duration-200"
            />
          )}

          {/* Hover Overlay */}
          <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition flex items-center justify-center text-white text-xs font-medium gap-1.5 pointer-events-none">
            🔍 Click to Enlarge
          </div>

          {/* Ground Truth Label */}
          <div className="absolute top-2 left-2 bg-slate-950/80 backdrop-blur-xs text-slate-200 font-sans text-[10px] px-2 py-0.5 rounded border border-slate-700 shadow-sm">
            Original Visual
          </div>

          {/* Timestamp Pill */}
          {snip.formattedTimestamp && (
            <div className="absolute bottom-2 left-2 bg-slate-950/80 backdrop-blur-xs text-cyan-300 font-mono text-[11px] px-2 py-0.5 rounded-md border border-cyan-500/30 flex items-center gap-1 shadow-sm">
              <span>⏱️</span>
              <span>{snip.formattedTimestamp}</span>
            </div>
          )}
        </div>

        {/* Content Body */}
        <div className="p-3.5">
          <h4 className="font-semibold text-slate-800 text-sm leading-snug line-clamp-1">
            {snip.title || 'Lecture Snip'}
          </h4>

          {snip.description && (
            <p className="text-xs text-slate-500 mt-1 line-clamp-2 leading-relaxed">
              {snip.description}
            </p>
          )}

          {/* ================================================================ */}
          {/* VISION AI ANALYSIS & RECONSTRUCTION CONTAINER */}
          {/* ================================================================ */}
          <div className="mt-3 pt-3 border-t border-slate-100">
            {analysis ? (
              <div className="space-y-2.5">
                {/* Visual Category & Confidence Header */}
                <div className="flex items-center justify-between gap-1.5 flex-wrap">
                  <div className="flex items-center gap-1.5">
                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-xs font-medium ${badge.color}`}>
                      <span>{badge.icon}</span>
                      <span>{badge.label}</span>
                    </span>

                    <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                      analysis.confidence === 'high'
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        : analysis.confidence === 'medium'
                        ? 'bg-blue-50 text-blue-700 border border-blue-200'
                        : 'bg-amber-50 text-amber-700 border border-amber-200'
                    }`}>
                      {analysis.confidence === 'high' ? 'High Confidence' : analysis.confidence === 'medium' ? 'Medium Confidence' : 'Uncertain'}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => setShowAnalysis(!showAnalysis)}
                    className="text-xs text-slate-500 hover:text-slate-800 font-medium underline cursor-pointer"
                  >
                    {showAnalysis ? 'Collapse' : 'Expand'}
                  </button>
                </div>

                {/* Expanded Details */}
                {showAnalysis && (
                  <div className="space-y-3 pt-1">
                    {/* Summary */}
                    {analysis.summary && (
                      <p className="text-xs text-slate-700 leading-relaxed bg-slate-50 p-2.5 rounded-lg border border-slate-100">
                        {analysis.summary}
                      </p>
                    )}

                    {/* Reconstructed Mermaid Diagram (Graphs, Trees, Flowcharts) */}
                    {analysis.mermaidRepresentation && (
                      <div className="overflow-hidden">
                        <MermaidDiagramCard code={analysis.mermaidRepresentation} />
                      </div>
                    )}

                    {/* Reconstructed Mathematical Formulas */}
                    {(analysis.latexRepresentation || (analysis.formulas && analysis.formulas.length > 0)) && (
                      <div>
                        <FormulaCard
                          math={analysis.latexRepresentation || analysis.formulas[0]}
                          label={analysis.visualType === 'formula' ? 'Recognized Mathematical Equation' : 'Identified Formula'}
                        />
                        {analysis.formulas && analysis.formulas.length > 1 && (
                          <div className="space-y-1 mt-1">
                            {analysis.formulas.slice(1).map((f, fIdx) => (
                              <FormulaCard key={fIdx} math={f} label={`Formula ${fIdx + 2}`} />
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Reconstructed Table Data */}
                    {analysis.tableData && Array.isArray(analysis.tableData.headers) && analysis.tableData.headers.length > 0 && (
                      <div className="rounded-lg border border-slate-200 overflow-x-auto text-xs my-2">
                        <table className="w-full text-left border-collapse">
                          <thead>
                            <tr className="bg-slate-100 text-slate-800 font-semibold border-b border-slate-200">
                              {analysis.tableData.headers.map((h, hIdx) => (
                                <th key={hIdx} className="px-2.5 py-1.5">{h}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {analysis.tableData.rows.map((row, rIdx) => (
                              <tr key={rIdx} className={rIdx % 2 === 0 ? 'bg-white' : 'bg-slate-50/60'}>
                                {row.map((cell, cIdx) => (
                                  <td key={cIdx} className="px-2.5 py-1.5 text-slate-700">{cell}</td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}

                    {/* Reconstructed Program Code */}
                    {analysis.codeContent && analysis.codeContent.code && (
                      <div className="my-2">
                        <CodeBlockCard
                          language={analysis.codeContent.language || 'text'}
                          code={analysis.codeContent.code}
                        />
                      </div>
                    )}

                    {/* Extracted Text (Collapsible) */}
                    {analysis.extractedText && (
                      <div className="text-xs">
                        <button
                          type="button"
                          onClick={() => setShowExtractedText(!showExtractedText)}
                          className="text-[11px] text-slate-500 hover:text-slate-700 font-medium underline flex items-center gap-1"
                        >
                          <span>{showExtractedText ? 'Hide Extracted Text' : 'View Extracted Text'}</span>
                        </button>
                        {showExtractedText && (
                          <pre className="mt-1.5 p-2 bg-slate-50 rounded border border-slate-200 text-[11px] font-mono whitespace-pre-wrap text-slate-700 max-h-36 overflow-y-auto">
                            {analysis.extractedText}
                          </pre>
                        )}
                      </div>
                    )}

                    {/* Uncertainty & Ambiguity Notes */}
                    {analysis.uncertainties && analysis.uncertainties.length > 0 && (
                      <div className="p-2.5 rounded-lg bg-amber-50/80 border border-amber-200/80 text-xs">
                        <div className="font-semibold text-amber-900 flex items-center gap-1 mb-1">
                          <span>⚠️</span>
                          <span>Uncertainty & Ambiguity Warnings</span>
                        </div>
                        <ul className="list-disc list-inside space-y-0.5 text-[11px] text-amber-800">
                          {analysis.uncertainties.map((u, uIdx) => (
                            <li key={uIdx}>{u}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {/* Educational Ground Truth Disclaimer */}
                    <div className="text-[10px] text-slate-400 bg-slate-50/60 p-2 rounded border border-slate-100 flex items-start gap-1">
                      <span>ℹ️</span>
                      <span>AI Reconstruction — The original image above is the ground truth. Compare with instructor drawing.</span>
                    </div>

                    {/* Re-Analyze Action */}
                    <div className="text-right">
                      <button
                        type="button"
                        onClick={() => handleAnalyze(true)}
                        disabled={analyzing}
                        className="text-[11px] text-slate-500 hover:text-blue-600 underline cursor-pointer disabled:opacity-50"
                      >
                        {analyzing ? 'Refreshing...' : 'Re-analyze visual'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div>
                {/* Not yet analyzed: Explicit User Action */}
                {!analyzing && !analysisError && (
                  <div className="space-y-1.5">
                    <button
                      type="button"
                      onClick={() => handleAnalyze(false)}
                      className="w-full py-1.5 px-3 rounded-lg bg-blue-50 hover:bg-blue-100 border border-blue-200 text-blue-700 text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer"
                    >
                      <span>🔬</span>
                      <span>Analyze Visual</span>
                    </button>
                    <p className="text-[10px] text-slate-400 text-center">
                      Extract graphs, formulas, flowcharts & code using Vision AI (Free Tier).
                    </p>
                  </div>
                )}

                {/* In Progress Spinner */}
                {analyzing && (
                  <div className="py-2.5 flex items-center justify-center gap-2 text-xs text-blue-700 bg-blue-50/70 border border-blue-100 rounded-lg animate-pulse">
                    <span className="w-3.5 h-3.5 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
                    <span>Analyzing visual diagram with Vision AI...</span>
                  </div>
                )}

                {/* Error / Quota Exceeded State */}
                {analysisError && !analyzing && (
                  <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-xs space-y-1">
                    <div className="font-semibold text-amber-900 flex items-center gap-1">
                      <span>⚠️</span>
                      <span>{isQuotaExhausted ? 'AI Quota Limit' : 'Analysis Unavailable'}</span>
                    </div>
                    <p className="text-[11px] text-amber-800">
                      {isQuotaExhausted
                        ? 'Gemini free-tier quota is currently exhausted. Your original image is safely preserved above.'
                        : analysisError}
                    </p>
                    <div className="pt-1 flex items-center justify-between">
                      <button
                        type="button"
                        onClick={() => handleAnalyze(true)}
                        className="text-[11px] font-semibold text-blue-700 hover:underline cursor-pointer"
                      >
                        Retry Analysis
                      </button>
                      <button
                        type="button"
                        onClick={() => setAnalysisError(null)}
                        className="text-[11px] text-slate-500 hover:text-slate-700 cursor-pointer"
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Action Bar */}
      <div className="px-3.5 py-2.5 bg-slate-50 border-t border-slate-100 flex items-center justify-between gap-2 text-xs">
        {/* Playback Jump Button */}
        {typeof snip.timestampSeconds === 'number' && typeof onSeekTo === 'function' ? (
          <button
            type="button"
            onClick={handleSeek}
            title={`Jump video to ${snip.formattedTimestamp}`}
            className="inline-flex items-center gap-1 text-blue-600 hover:text-blue-700 font-medium hover:underline cursor-pointer"
          >
            <span>▶ Jump to</span>
            <span className="font-mono">{snip.formattedTimestamp}</span>
          </button>
        ) : (
          <span className="text-[11px] text-slate-400 font-mono">No timestamp</span>
        )}

        {/* Delete Trigger */}
        {confirmDelete ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => onDelete(snip.snipId)}
              className="text-red-600 hover:text-red-700 font-bold px-1.5 py-0.5 rounded bg-red-50 hover:bg-red-100 transition cursor-pointer"
            >
              Confirm
            </button>
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              className="text-slate-400 hover:text-slate-600 px-1 py-0.5 cursor-pointer"
            >
              ✕
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            title="Delete this snip"
            className="text-slate-400 hover:text-red-600 transition cursor-pointer p-1"
          >
            🗑️
          </button>
        )}
      </div>
    </div>
  )
}

/**
 * Main Interactive Lecture Snip & Bookmark Tool
 */
export default function LectureSnipTool({ videoId, getCurrentTime = null, onSeekTo = null }) {
  const [snips, setSnips] = useState([])
  const [loadingSnips, setLoadingSnips] = useState(false)
  const [isOpen, setIsOpen] = useState(false)

  // Capture Form State
  const [imageFile, setImageFile] = useState(null)
  const [imageBase64, setImageBase64] = useState(null)
  const [previewUrl, setPreviewUrl] = useState(null)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [timeInput, setTimeInput] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState(null)
  const [successMsg, setSuccessMsg] = useState(null)

  // Lightbox State
  const [lightboxUrl, setLightboxUrl] = useState(null)
  const [lightboxTitle, setLightboxTitle] = useState('')

  const fileInputRef = useRef(null)
  const dropzoneRef = useRef(null)

  // Load existing snips for this video on mount or videoId change
  useEffect(() => {
    if (!videoId) return
    let isMounted = true
    setLoadingSnips(true)

    getLectureSnips(videoId)
      .then(items => {
        if (isMounted) {
          setSnips(Array.isArray(items) ? items : [])
          setLoadingSnips(false)
        }
      })
      .catch(() => {
        if (isMounted) setLoadingSnips(false)
      })

    return () => {
      isMounted = false
    }
  }, [videoId])

  // Cleanup object preview URL on change
  useEffect(() => {
    return () => {
      if (previewUrl && previewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(previewUrl)
      }
    }
  }, [previewUrl])

  // Global Escape key listener to close lightbox
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && lightboxUrl) {
        setLightboxUrl(null)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [lightboxUrl])

  // Synchronize current video time into the form when opened
  const handleOpenCapture = () => {
    setError(null)
    setSuccessMsg(null)

    let currentSec = null
    if (typeof getCurrentTime === 'function') {
      try {
        const t = getCurrentTime()
        if (typeof t === 'number' && !isNaN(t) && t >= 0) {
          currentSec = t
        }
      } catch (_) {}
    }

    if (currentSec !== null) {
      setTimeInput(formatTime(currentSec))
    } else {
      setTimeInput('')
    }

    setIsOpen(true)
  }

  const handleCloseCapture = () => {
    setIsOpen(false)
    resetForm()
  }

  const resetForm = () => {
    if (previewUrl && previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(previewUrl)
    }
    setImageFile(null)
    setImageBase64(null)
    setPreviewUrl(null)
    setTitle('')
    setDescription('')
    setTimeInput('')
    setError(null)
    setSuccessMsg(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  // Handle image selection from file input
  const handleFileChange = (e) => {
    const file = e.target.files?.[0]
    if (file) processSelectedImage(file)
  }

  // Handle clipboard paste
  const handlePaste = (e) => {
    const items = e.clipboardData?.items
    if (!items) return

    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile()
        if (file) {
          processSelectedImage(file)
          e.preventDefault()
          return
        }
      }
    }
  }

  // Process chosen or pasted image file
  const processSelectedImage = (file) => {
    setError(null)
    if (!file) return

    // 10 MB limit check
    if (file.size > 10 * 1024 * 1024) {
      setError('Image exceeds maximum permitted size of 10 MB.')
      return
    }

    setImageFile(file)
    setImageBase64(null)

    if (previewUrl && previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(previewUrl)
    }
    const localUrl = URL.createObjectURL(file)
    setPreviewUrl(localUrl)

    // Suggest default title if empty
    if (!title) {
      setTitle('Whiteboard Explanation')
    }
  }

  // Submit and save lecture snip
  const handleSaveSnip = async (e) => {
    e.preventDefault()
    if (!imageFile && !imageBase64) {
      setError('Please select or paste an image first.')
      return
    }

    setSubmitting(true)
    setError(null)

    try {
      let timestampSeconds = null
      let formattedTimestamp = null

      if (timeInput && timeInput.trim()) {
        const parsedSec = parseTimeString(timeInput)
        if (parsedSec !== null) {
          timestampSeconds = parsedSec
          formattedTimestamp = formatTime(parsedSec)
        }
      }

      const snipPayload = {
        title: title.trim() || 'Lecture Snip',
        description: description.trim(),
        timestampSeconds,
        formattedTimestamp,
        imageFile: imageFile || null,
        imageBase64: imageBase64 || null
      }

      const res = await uploadLectureSnip(videoId, snipPayload)

      if (res.success && res.snip) {
        setSnips(prev => [res.snip, ...prev])
        setSuccessMsg('Snip saved to lecture bookmarks!')
        setTimeout(() => {
          handleCloseCapture()
        }, 800)
      }
    } catch (err) {
      setError(err.message || 'Failed to save snip.')
    } finally {
      setSubmitting(false)
    }
  }

  // Handle snip deletion
  const handleDeleteSnip = async (snipId) => {
    try {
      await deleteLectureSnip(videoId, snipId)
      setSnips(prev => prev.filter(s => s.snipId !== snipId))
    } catch (err) {
      alert(`Delete failed: ${err.message}`)
    }
  }

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
      {/* Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-100">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-xl">📸</span>
            <h3 className="text-lg font-bold text-slate-800">
              Lecture Visual Snips & Bookmarks
            </h3>
            <span className="bg-slate-100 text-slate-600 font-mono text-xs px-2 py-0.5 rounded-full font-semibold">
              {snips.length}
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Save whiteboard drawings, diagrams, graphs, and slides while studying this lecture.
          </p>
        </div>

        {!isOpen && (
          <button
            type="button"
            onClick={handleOpenCapture}
            className="inline-flex items-center justify-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold rounded-xl shadow-xs hover:shadow-sm transition cursor-pointer"
          >
            <span>+</span>
            <span>Add Lecture Snip</span>
          </button>
        )}
      </div>

      {/* Expandable Capture / Upload Drawer */}
      {isOpen && (
        <form onSubmit={handleSaveSnip} className="mt-5 bg-slate-50 border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between mb-4">
            <h4 className="font-semibold text-slate-800 text-sm flex items-center gap-1.5">
              <span>✂️</span>
              <span>New Visual Snip</span>
            </h4>
            <button
              type="button"
              onClick={handleCloseCapture}
              className="text-slate-400 hover:text-slate-600 text-sm font-bold cursor-pointer"
            >
              ✕ Cancel
            </button>
          </div>

          {/* Feedback Alerts */}
          {error && (
            <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg text-red-600 text-xs">
              {error}
            </div>
          )}
          {successMsg && (
            <div className="mb-4 p-3 bg-green-50 border border-green-200 rounded-lg text-green-700 text-xs font-semibold">
              ✓ {successMsg}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            {/* Left: Dropzone & Paste Area */}
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Image Source (Upload or Paste)
              </label>

              <div
                ref={dropzoneRef}
                tabIndex={0}
                onPaste={handlePaste}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault()
                  const file = e.dataTransfer.files?.[0]
                  if (file) processSelectedImage(file)
                }}
                onClick={() => fileInputRef.current?.click()}
                className={`border-2 border-dashed rounded-xl p-4 text-center cursor-pointer transition flex flex-col items-center justify-center min-h-[160px] outline-none ${
                  previewUrl
                    ? 'border-indigo-400 bg-white'
                    : 'border-slate-300 hover:border-indigo-400 bg-white hover:bg-indigo-50/20'
                }`}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={handleFileChange}
                  className="hidden"
                />

                {previewUrl ? (
                  <div className="relative w-full aspect-video max-h-48 rounded-lg overflow-hidden bg-slate-900 flex items-center justify-center">
                    <img
                      src={previewUrl}
                      alt="Snip preview"
                      className="w-full h-full object-contain"
                    />
                    <div className="absolute bottom-2 right-2 bg-black/70 text-white text-[10px] px-2 py-0.5 rounded">
                      Click or paste to replace
                    </div>
                  </div>
                ) : (
                  <div className="py-2">
                    <div className="text-2xl mb-1">📋</div>
                    <p className="text-xs font-semibold text-slate-700">
                      Paste screenshot <kbd className="px-1.5 py-0.5 bg-slate-100 border border-slate-200 rounded text-[10px] font-mono">Ctrl+V</kbd> or drop image
                    </p>
                    <p className="text-[11px] text-slate-400 mt-1">
                      PNG, JPG, or WebP up to 10 MB
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Right: Metadata Inputs */}
            <div className="flex flex-col justify-between gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Snip Title
                </label>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. BFS Queue Dry Run Diagram"
                  maxLength={120}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-indigo-500 bg-white text-slate-800"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1 flex items-center justify-between">
                  <span>Playback Timestamp</span>
                  {typeof getCurrentTime === 'function' && (
                    <button
                      type="button"
                      onClick={() => {
                        const t = getCurrentTime()
                        if (typeof t === 'number' && !isNaN(t)) {
                          setTimeInput(formatTime(t))
                        }
                      }}
                      className="text-[11px] text-indigo-600 hover:text-indigo-700 hover:underline cursor-pointer"
                    >
                      ⚡ Sync Current Video Time
                    </button>
                  )}
                </label>
                <input
                  type="text"
                  value={timeInput}
                  onChange={(e) => setTimeInput(e.target.value)}
                  placeholder="e.g. 04:32 or 272"
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-indigo-500 bg-white font-mono text-slate-800"
                />
                <p className="text-[10px] text-slate-400 mt-0.5">
                  Associates this snip with the video timestamp for quick navigation.
                </p>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Notes / Description (Optional)
                </label>
                <textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="e.g. Notice how vertex 10 and 9 are discovered from vertex 3..."
                  rows={2}
                  maxLength={500}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-indigo-500 bg-white text-slate-800 resize-none"
                />
              </div>

              {/* Action Buttons */}
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={handleCloseCapture}
                  disabled={submitting}
                  className="px-3.5 py-1.5 text-xs font-semibold text-slate-600 hover:text-slate-800 bg-white border border-slate-200 rounded-lg transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting || (!imageFile && !imageBase64)}
                  className="px-4 py-1.5 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-300 rounded-lg transition shadow-xs cursor-pointer flex items-center gap-1.5"
                >
                  {submitting ? (
                    <>
                      <span className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <span>💾 Save Snip</span>
                  )}
                </button>
              </div>
            </div>
          </div>
        </form>
      )}

      {/* Saved Snips Gallery */}
      <div className="mt-5">
        {loadingSnips ? (
          <div className="py-8 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
            <span className="w-4 h-4 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin" />
            Loading saved visual snips...
          </div>
        ) : snips.length === 0 ? (
          <div className="py-8 text-center border-2 border-dashed border-slate-100 rounded-xl">
            <div className="text-2xl mb-1 text-slate-300">🖼️</div>
            <p className="text-xs font-semibold text-slate-600">
              No lecture snips saved yet.
            </p>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Use "Add Lecture Snip" or paste screenshots (Ctrl+V) while watching to bookmark visual moments.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
            {snips.map(snip => (
              <SnipCard
                key={snip.snipId}
                snip={snip}
                videoId={videoId}
                onSeekTo={onSeekTo}
                onDelete={handleDeleteSnip}
                onOpenLightbox={(url, title) => {
                  setLightboxUrl(url)
                  setLightboxTitle(title)
                }}
              />
            ))}
          </div>
        )}
      </div>

      {/* Full-Screen Lightbox Modal with Zoom & Escape Dismissal */}
      {lightboxUrl && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-w-5xl max-h-[90vh] bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-2xl flex flex-col"
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between px-5 py-3 bg-slate-950/80 border-b border-slate-800 text-white">
              <span className="text-sm font-semibold truncate">
                {lightboxTitle || 'Lecture Visual Snip'}
              </span>
              <button
                type="button"
                onClick={() => setLightboxUrl(null)}
                className="text-slate-400 hover:text-white text-lg font-bold p-1 cursor-pointer"
              >
                ✕
              </button>
            </div>

            {/* Image Preview */}
            <div className="p-2 overflow-auto flex items-center justify-center">
              <img
                src={lightboxUrl}
                alt={lightboxTitle || 'Enlarged snip'}
                className="max-h-[80vh] w-auto object-contain rounded-lg shadow-lg"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
