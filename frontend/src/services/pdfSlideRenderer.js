/**
 * Phase 10B Step 2: Client-Side PDF Slide Rendering & Upload Pipeline
 *
 * Renders companion lecture slide PDFs locally in the browser using pdfjs-dist.
 * Converts pages into optimized JPEG blobs, uploads them in bounded batches to the
 * authenticated backend (/api/slides/upload), and verifies the resulting manifest.
 *
 * Resource Controls:
 * - Max 250 pages ceiling.
 * - Max 10 MB per rendered slide image.
 * - Max 100 MB PDF input file size.
 * - Sequential page rendering with immediate canvas and page cleanup to maintain responsiveness on 12GB laptops.
 * - Clean AbortController cancellation preserving already-uploaded slides.
 */

import * as pdfjsLib from 'pdfjs-dist'
import { uploadSlideBatch, getSlideManifest } from './backend.js'

// Initialize pdfjs-dist worker in browser contexts
if (typeof window !== 'undefined') {
  import('pdfjs-dist/build/pdf.worker.min.mjs?url')
    .then((worker) => {
      if (worker && worker.default && !pdfjsLib.GlobalWorkerOptions?.workerSrc) {
        pdfjsLib.GlobalWorkerOptions.workerSrc = worker.default
      }
    })
    .catch(() => {
      if (!pdfjsLib.GlobalWorkerOptions?.workerSrc) {
        pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${pdfjsLib.version || '6.5.438'}/build/pdf.worker.min.mjs`
      }
    })
}

// Operational Constants
export const MAX_PDF_PAGES = 250
export const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024 // 100 MB
export const MAX_SLIDE_IMAGE_SIZE_BYTES = 10 * 1024 * 1024 // 10 MB
export const MAX_TARGET_DIMENSION = 1920 // Max width/height in px for crisp Full-HD presentation
export const JPEG_QUALITY = 0.85 // High visual fidelity, reasonable file size (~150-400 KB)
export const DEFAULT_BATCH_SIZE = 10 // 10 slides per upload request keeps memory bounded (< 5MB)

/**
 * Format bytes into human-readable file sizes (KB, MB)
 */
export const formatFileSize = (bytes) => {
  if (typeof bytes !== 'number' || isNaN(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

/**
 * Validates the uploaded file object before opening or reading
 */
export const validatePdfFile = (file) => {
  if (!file) {
    throw new Error('No PDF file provided.')
  }

  const name = String(file.name || '').trim().toLowerCase()
  const type = String(file.type || '').trim().toLowerCase()

  const isPdf = name.endsWith('.pdf') || type === 'application/pdf'
  if (!isPdf) {
    throw new Error('Invalid file format. Only PDF files (.pdf) are supported for companion slides.')
  }

  if (typeof file.size === 'number' && file.size > MAX_FILE_SIZE_BYTES) {
    throw new Error(
      `File size (${formatFileSize(file.size)}) exceeds the maximum allowed limit of ${formatFileSize(MAX_FILE_SIZE_BYTES)}.`
    )
  }

  if (typeof file.size === 'number' && file.size <= 0) {
    throw new Error('The selected PDF file is empty (0 bytes).')
  }

  return true
}

/**
 * Calculates a dynamic rendering scale preserving aspect ratio.
 * Ensures output dimensions do not exceed maxDimension (1920px), while scaling up smaller
 * viewports (e.g. 720p or 960x540) up to 2.0x for crisp legibility.
 */
export const calculateDynamicScale = (viewport, maxDimension = MAX_TARGET_DIMENSION) => {
  if (!viewport || typeof viewport.width !== 'number' || typeof viewport.height !== 'number') {
    return 1.0
  }

  const currentMax = Math.max(viewport.width, viewport.height)
  if (currentMax <= 0) return 1.0

  // If page exceeds maxDimension, scale down to fit maxDimension exactly
  if (currentMax > maxDimension) {
    return Math.max(0.2, maxDimension / currentMax)
  }

  // If page is smaller, scale up for crisp text up to 2.0x, but cap at maxDimension
  return Math.min(2.0, maxDimension / currentMax)
}

/**
 * Renders a single PDF page to a canvas and converts it to a JPEG Blob.
 * Performs immediate canvas and page cleanup to prevent browser memory leaks.
 */
export const renderPdfPageToBlob = async (pdfPage, pageNumber, options = {}) => {
  const maxDimension = options.maxDimension || MAX_TARGET_DIMENSION
  const quality = typeof options.quality === 'number' ? options.quality : JPEG_QUALITY

  // 1. Unscaled base viewport to inspect dimensions
  const baseViewport = pdfPage.getViewport({ scale: 1.0 })
  const scale = calculateDynamicScale(baseViewport, maxDimension)
  const viewport = pdfPage.getViewport({ scale })

  const width = Math.round(viewport.width)
  const height = Math.round(viewport.height)

  // 2. Prepare canvas (in-memory DOM canvas)
  let canvas
  if (options.canvasFactory) {
    canvas = options.canvasFactory(width, height)
  } else if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
  } else {
    throw new Error('Canvas environment unavailable for rendering PDF page.')
  }

  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: false })
  if (!ctx) {
    throw new Error(`Failed to create 2D canvas context for page ${pageNumber}.`)
  }

  // Fill canvas with white background in case PDF has transparent areas
  ctx.fillStyle = '#FFFFFF'
  ctx.fillRect(0, 0, width, height)

  // 3. Render PDF page into canvas context
  const renderTask = pdfPage.render({
    canvasContext: ctx,
    viewport: viewport
  })

  await renderTask.promise

  // 4. Convert canvas to JPEG Blob
  let blob
  if (typeof canvas.toBlob === 'function') {
    blob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => {
          if (!b) reject(new Error(`Failed to convert slide ${pageNumber} to image blob.`))
          else resolve(b)
        },
        'image/jpeg',
        quality
      )
    })
  } else if (typeof canvas.convertToBlob === 'function') {
    blob = await canvas.convertToBlob({ type: 'image/jpeg', quality })
  } else {
    throw new Error(`Canvas toBlob conversion unavailable for page ${pageNumber}.`)
  }

  // 5. Explicitly release canvas memory immediately
  canvas.width = 0
  canvas.height = 0

  // 6. Release pdfPage internal font/stream resources
  if (typeof pdfPage.cleanup === 'function') {
    try {
      pdfPage.cleanup()
    } catch (_) {}
  }

  // 7. Validate rendered image size
  if (blob.size > MAX_SLIDE_IMAGE_SIZE_BYTES) {
    throw new Error(
      `Rendered slide ${pageNumber} exceeds the maximum size limit of ${formatFileSize(MAX_SLIDE_IMAGE_SIZE_BYTES)} (got ${formatFileSize(blob.size)}).`
    )
  }

  // 8. Extract optional text content for search / slide manifest metadata
  let extractedText = ''
  try {
    if (typeof pdfPage.getTextContent === 'function') {
      const textContent = await pdfPage.getTextContent()
      if (Array.isArray(textContent?.items)) {
        extractedText = textContent.items
          .map((item) => (item && item.str ? item.str : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
      }
    }
  } catch (_) {
    // Non-blocking: failure to extract text does not prevent slide image usage
  }

  return {
    slideNumber: pageNumber,
    blob,
    width,
    height,
    sizeBytes: blob.size,
    text: extractedText
  }
}

/**
 * Master orchestrator for loading, rendering, and batch-uploading companion slides.
 *
 * Progress stages:
 * 1. 'reading'    - Parsing PDF file structure and counting pages
 * 2. 'rendering'  - Rendering each slide page sequentially to canvas
 * 3. 'uploading'  - Transmitting batch FormData to /api/slides/upload
 * 4. 'completed'  - Verifying backend manifest matches uploaded count
 * 5. 'cancelled'  - Aborted by user; reports slides safely preserved on server
 */
export const processAndUploadPdfSlides = async ({
  file,
  videoId,
  onProgress,
  signal,
  batchSize = DEFAULT_BATCH_SIZE,
  customUploader = uploadSlideBatch,
  customManifestFetcher = getSlideManifest,
  customPdfLoader = null,
  canvasFactory = null
}) => {
  // Validate input file format & size
  validatePdfFile(file)

  if (!videoId || typeof videoId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(videoId.trim())) {
    throw new Error('A valid YouTube video ID is required to associate companion slides.')
  }
  const cleanVid = videoId.trim()

  if (signal?.aborted) {
    throw new Error('Upload cancelled before starting.')
  }

  // STAGE 1: Reading PDF
  onProgress?.({
    stage: 'reading',
    percentage: 5,
    totalPages: 0,
    renderedCount: 0,
    uploadedCount: 0,
    message: `Reading PDF: ${file.name} (${formatFileSize(file.size)})...`,
    currentOperation: 'Parsing PDF document structure'
  })

  let arrayBuffer
  if (typeof file.arrayBuffer === 'function') {
    arrayBuffer = await file.arrayBuffer()
  } else if (file.buffer) {
    arrayBuffer = file.buffer
  } else {
    throw new Error('Unable to read binary data from PDF file.')
  }

  if (signal?.aborted) {
    throw new Error('Upload cancelled by user.')
  }

  // Load PDF document
  let pdfDoc
  try {
    if (customPdfLoader) {
      pdfDoc = await customPdfLoader(arrayBuffer)
    } else {
      const loadingTask = pdfjsLib.getDocument({
        data: arrayBuffer,
        cMapUrl: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/cmaps/',
        cMapPacked: true
      })
      pdfDoc = await loadingTask.promise
    }
  } catch (err) {
    if (err.name === 'PasswordException') {
      throw new Error('This PDF is password-protected. Please provide an unencrypted PDF presentation.')
    }
    if (err.name === 'InvalidPDFException') {
      throw new Error('Corrupted or invalid PDF file. Please ensure the file is an intact PDF document.')
    }
    throw new Error(`Failed to load PDF document: ${err.message}`)
  }

  const totalPages = pdfDoc.numPages
  if (typeof totalPages !== 'number' || totalPages <= 0) {
    if (typeof pdfDoc.destroy === 'function') pdfDoc.destroy()
    throw new Error('The selected PDF contains no readable pages (0 pages found).')
  }

  if (totalPages > MAX_PDF_PAGES) {
    if (typeof pdfDoc.destroy === 'function') pdfDoc.destroy()
    throw new Error(
      `PDF contains ${totalPages} pages, exceeding the maximum allowed limit of ${MAX_PDF_PAGES} slides. Please split or reduce the presentation.`
    )
  }

  onProgress?.({
    stage: 'reading',
    percentage: 10,
    totalPages,
    renderedCount: 0,
    uploadedCount: 0,
    message: `PDF loaded: ${totalPages} slide page(s) detected. Starting client-side rendering...`,
    currentOperation: 'Initializing slide render pipeline'
  })

  let totalRendered = 0
  let totalUploaded = 0

  // Process slides in bounded batches to keep memory footprint strictly controlled
  for (let pageStart = 1; pageStart <= totalPages; pageStart += batchSize) {
    // Check cancellation
    if (signal?.aborted) {
      if (typeof pdfDoc.destroy === 'function') pdfDoc.destroy()
      return {
        cancelled: true,
        totalPages,
        renderedCount: totalRendered,
        uploadedCount: totalUploaded,
        message: `Upload cancelled by user. ${totalUploaded} of ${totalPages} slides were saved on the server.`
      }
    }

    const pageEnd = Math.min(pageStart + batchSize - 1, totalPages)
    const currentBatch = []

    // STAGE 2: Render each page in this batch sequentially
    for (let pageNum = pageStart; pageNum <= pageEnd; pageNum++) {
      if (signal?.aborted) {
        if (typeof pdfDoc.destroy === 'function') pdfDoc.destroy()
        return {
          cancelled: true,
          totalPages,
          renderedCount: totalRendered,
          uploadedCount: totalUploaded,
          message: `Upload cancelled by user. ${totalUploaded} of ${totalPages} slides were saved on the server.`
        }
      }

      onProgress?.({
        stage: 'rendering',
        percentage: Math.round(10 + (totalRendered / totalPages) * 40),
        totalPages,
        renderedCount: totalRendered,
        uploadedCount: totalUploaded,
        message: `Rendering slide ${pageNum} of ${totalPages}...`,
        currentOperation: `Rendering page ${pageNum}/${totalPages}`
      })

      const page = await pdfDoc.getPage(pageNum)
      const renderedSlide = await renderPdfPageToBlob(page, pageNum, { canvasFactory })
      currentBatch.push(renderedSlide)
      totalRendered++

      onProgress?.({
        stage: 'rendering',
        percentage: Math.round(10 + (totalRendered / totalPages) * 40),
        totalPages,
        renderedCount: totalRendered,
        uploadedCount: totalUploaded,
        message: `Rendered slide ${pageNum} of ${totalPages}`,
        currentOperation: `Completed rendering page ${pageNum}`
      })
    }

    if (signal?.aborted) {
      if (typeof pdfDoc.destroy === 'function') pdfDoc.destroy()
      return {
        cancelled: true,
        totalPages,
        renderedCount: totalRendered,
        uploadedCount: totalUploaded,
        message: `Upload cancelled by user. ${totalUploaded} of ${totalPages} slides were saved on the server.`
      }
    }

    // STAGE 3: Upload batch
    onProgress?.({
      stage: 'uploading',
      percentage: Math.round(50 + (totalUploaded / totalPages) * 40),
      totalPages,
      renderedCount: totalRendered,
      uploadedCount: totalUploaded,
      message: `Uploading slide batch (${pageStart}–${pageEnd} of ${totalPages})...`,
      currentOperation: `Transmitting batch ${Math.ceil(pageStart / batchSize)}`
    })

    const formData = new FormData()
    formData.append('videoId', cleanVid)

    const slidesMeta = currentBatch.map((s) => ({
      slideNumber: s.slideNumber,
      width: s.width,
      height: s.height,
      text: s.text || ''
    }))
    formData.append('slidesMeta', JSON.stringify(slidesMeta))

    for (const slide of currentBatch) {
      const filename = `slide_${String(slide.slideNumber).padStart(4, '0')}.jpg`
      formData.append('files', slide.blob, filename)
    }

    // Upload through authenticated service
    await customUploader(formData)

    totalUploaded += currentBatch.length

    onProgress?.({
      stage: 'uploading',
      percentage: Math.round(50 + (totalUploaded / totalPages) * 40),
      totalPages,
      renderedCount: totalRendered,
      uploadedCount: totalUploaded,
      message: `Uploaded ${totalUploaded} of ${totalPages} slides`,
      currentOperation: `Transmitted batch up to slide ${pageEnd}`
    })

    // Immediately release batch Blobs from memory
    currentBatch.length = 0
  }

  // Cleanup PDF document
  if (typeof pdfDoc.destroy === 'function') {
    try {
      pdfDoc.destroy()
    } catch (_) {}
  }

  // STAGE 4: Manifest Verification
  onProgress?.({
    stage: 'completed',
    percentage: 95,
    totalPages,
    renderedCount: totalRendered,
    uploadedCount: totalUploaded,
    message: 'Verifying slide manifest with server...',
    currentOperation: 'Validating server slide manifest'
  })

  const manifest = await customManifestFetcher(cleanVid)
  if (!manifest || !Array.isArray(manifest.slides)) {
    throw new Error('Slide upload completed, but server manifest could not be verified.')
  }

  if (manifest.totalSlides < totalUploaded) {
    throw new Error(
      `Manifest verification mismatch: server has ${manifest.totalSlides} slides, but expected ${totalUploaded}.`
    )
  }

  onProgress?.({
    stage: 'completed',
    percentage: 100,
    totalPages,
    renderedCount: totalRendered,
    uploadedCount: totalUploaded,
    message: `All ${manifest.totalSlides} companion slides uploaded and verified successfully!`,
    currentOperation: 'Ready'
  })

  return {
    success: true,
    manifest,
    totalSlides: manifest.totalSlides,
    renderedCount: totalRendered,
    uploadedCount: totalUploaded
  }
}
