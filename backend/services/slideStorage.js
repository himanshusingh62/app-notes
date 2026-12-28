const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ============================================================================
// CONFIGURATION & RESOURCE LIMITS
// ============================================================================
const SLIDE_MANIFEST_VERSION = '1.0.0';
const MAX_IMAGE_SIZE_BYTES = 10 * 1024 * 1024;    // 10 MB per individual slide image
const MAX_SLIDES_PER_LECTURE = 250;               // Maximum 250 slides per lecture deck
const MAX_TOTAL_UPLOAD_BYTES = 150 * 1024 * 1024; // 150 MB total upload batch ceiling
const ALLOWED_SLIDE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

/**
 * Validates YouTube or video ID format.
 * Must be 1 to 128 characters consisting strictly of alphanumeric, underscore, or hyphen.
 */
function validateVideoId(videoId) {
  if (!videoId || typeof videoId !== 'string') return false;
  const trimmed = videoId.trim();
  return /^[a-zA-Z0-9_-]{1,128}$/.test(trimmed);
}

/**
 * Validates slide filename format.
 * Strictly accepts filenames matching slide_0001.jpg or slide_0001.png etc.
 */
function validateSlideFilename(filename) {
  if (!filename || typeof filename !== 'string') return false;
  const trimmed = filename.trim();
  // Prevent any directory traversal or path separators
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return false;
  return /^slide_[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i.test(trimmed);
}

/**
 * Formats a standardized server-side slide filename based on slideNumber and extension.
 * E.g., slideNumber 1, '.jpg' -> 'slide_0001.jpg'
 */
function formatSlideFilename(slideNumber, ext = '.jpg') {
  const num = parseInt(slideNumber, 10);
  const cleanExt = ext.toLowerCase().startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  const finalExt = cleanExt === '.jpeg' ? '.jpg' : cleanExt;
  return `slide_${String(num).padStart(4, '0')}${finalExt}`;
}

/**
 * Validates image buffer by verifying file size and inspecting container magic bytes.
 * Protects against disguised executables or corrupt files.
 *
 * @param {Buffer} buffer
 * @returns {{ valid: boolean, mimeType?: string, extension?: string, sizeBytes?: number, error?: string }}
 */
function validateImageBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    return { valid: false, error: 'Input is not a valid binary buffer.' };
  }

  if (buffer.length < 12) {
    return { valid: false, error: 'Image file is too small or truncated (< 12 bytes).' };
  }

  if (buffer.length > MAX_IMAGE_SIZE_BYTES) {
    return {
      valid: false,
      error: `Slide image exceeds the maximum permitted size of ${MAX_IMAGE_SIZE_BYTES / (1024 * 1024)} MB (received ${(buffer.length / (1024 * 1024)).toFixed(2)} MB).`
    };
  }

  // 1. JPEG Magic Bytes: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { valid: true, mimeType: 'image/jpeg', extension: '.jpg', sizeBytes: buffer.length };
  }

  // 2. PNG Magic Bytes: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { valid: true, mimeType: 'image/png', extension: '.png', sizeBytes: buffer.length };
  }

  // 3. WebP Magic Bytes: RIFF (bytes 0-3) ... WEBP (bytes 8-11)
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return { valid: true, mimeType: 'image/webp', extension: '.webp', sizeBytes: buffer.length };
  }

  return {
    valid: false,
    error: 'File header signature does not match a supported image format (JPEG, PNG, or WebP).'
  };
}

/**
 * Resolves user-scoped slide directory path.
 * Guaranteed pattern: <baseDir>/slides/<userId>/<videoId>/
 */
function getSlidesCacheDir(baseDir = path.resolve('backend/cache'), videoId, userId) {
  if (!userId) {
    throw new Error('userId is mandatory for scoping slide storage.');
  }
  const safeVid = String(videoId || 'video').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeUid = String(userId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = path.join(baseDir, 'slides', safeUid, safeVid);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Safely performs atomic rename with Windows EBUSY/EPERM fallback.
 */
function safeAtomicRename(tempPath, targetPath) {
  try {
    fs.renameSync(tempPath, targetPath);
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EBUSY' || process.platform === 'win32') {
      try {
        if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
        fs.renameSync(tempPath, targetPath);
      } catch (_) {
        fs.copyFileSync(tempPath, targetPath);
        try { fs.unlinkSync(tempPath); } catch (_) {}
      }
    } else {
      throw err;
    }
  }
}

/**
 * Loads slide manifest for the authenticated user and video.
 * Enforces ownership verification: returns null if ownerId does not match userId.
 */
function getSlideManifest(baseDir = path.resolve('backend/cache'), videoId, userId) {
  if (!userId || !videoId) return null;
  try {
    const dir = getSlidesCacheDir(baseDir, videoId, userId);
    const manifestPath = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return null;

    const raw = fs.readFileSync(manifestPath, 'utf8');
    const parsed = JSON.parse(raw);

    // Verify ownership strictly
    if (!parsed || parsed.ownerId !== userId) {
      return null;
    }

    return parsed;
  } catch (_) {
    return null;
  }
}

/**
 * Atomically writes slide manifest to disk.
 * Explicitly sets ownerId from authenticated userId.
 */
function saveSlideManifest(baseDir = path.resolve('backend/cache'), videoId, manifest, userId) {
  if (!userId || !videoId || !manifest) {
    throw new Error('videoId, userId, and manifest object are required.');
  }

  const dir = getSlidesCacheDir(baseDir, videoId, userId);
  const manifestPath = path.join(dir, 'manifest.json');
  const tempPath = `${manifestPath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  // Enforce derived ownership and timestamps
  manifest.ownerId = userId;
  manifest.videoId = String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_');
  manifest.manifestVersion = SLIDE_MANIFEST_VERSION;
  manifest.updatedAt = new Date().toISOString();
  if (!manifest.createdAt) {
    manifest.createdAt = manifest.updatedAt;
  }

  // Ensure slides array is properly sorted by slideNumber
  if (Array.isArray(manifest.slides)) {
    manifest.slides.sort((a, b) => (a.slideNumber || 0) - (b.slideNumber || 0));
    manifest.totalSlides = manifest.slides.length;
  } else {
    manifest.slides = [];
    manifest.totalSlides = 0;
  }

  fs.writeFileSync(tempPath, JSON.stringify(manifest, null, 2), 'utf8');
  safeAtomicRename(tempPath, manifestPath);
  return manifest;
}

/**
 * Saves a single slide image and atomically updates the manifest.
 *
 * @param {string} baseDir
 * @param {string} videoId
 * @param {string} userId
 * @param {object} slideMeta - { slideNumber, width, height, text }
 * @param {Buffer} imageBuffer
 * @returns {{ slideEntry: object, manifest: object }}
 */
function saveSingleSlide(baseDir = path.resolve('backend/cache'), videoId, userId, slideMeta, imageBuffer) {
  const slideNumber = parseInt(slideMeta.slideNumber, 10);
  if (isNaN(slideNumber) || slideNumber < 1 || slideNumber > MAX_SLIDES_PER_LECTURE) {
    throw new Error(`Invalid slideNumber (${slideMeta.slideNumber}). Must be an integer between 1 and ${MAX_SLIDES_PER_LECTURE}.`);
  }

  const validation = validateImageBuffer(imageBuffer);
  if (!validation.valid) {
    throw new Error(`Slide image validation failed: ${validation.error}`);
  }

  const filename = formatSlideFilename(slideNumber, validation.extension);
  const slidesDir = getSlidesCacheDir(baseDir, videoId, userId);
  const finalPath = path.join(slidesDir, filename);
  const tempPath = `${finalPath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  // Write image file atomically
  fs.writeFileSync(tempPath, imageBuffer);
  safeAtomicRename(tempPath, finalPath);

  // Load or initialize manifest
  let manifest = getSlideManifest(baseDir, videoId, userId);
  if (!manifest) {
    manifest = {
      videoId: String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'),
      ownerId: userId,
      totalSlides: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      manifestVersion: SLIDE_MANIFEST_VERSION,
      slides: []
    };
  }

  const slideEntry = {
    slideNumber,
    filename,
    mimeType: validation.mimeType,
    width: parseInt(slideMeta.width, 10) || 1920,
    height: parseInt(slideMeta.height, 10) || 1080,
    text: typeof slideMeta.text === 'string' ? slideMeta.text.trim() : '',
    status: 'uploaded',
    sizeBytes: validation.sizeBytes
  };

  // Upsert into manifest slides array (replace existing slideNumber if re-uploaded, else append)
  const existingIdx = manifest.slides.findIndex(s => s.slideNumber === slideNumber);
  if (existingIdx !== -1) {
    manifest.slides[existingIdx] = slideEntry;
  } else {
    manifest.slides.push(slideEntry);
  }

  const updatedManifest = saveSlideManifest(baseDir, videoId, manifest, userId);
  return { slideEntry, manifest: updatedManifest };
}

/**
 * Saves a batch of slides atomically.
 * If any slide fails validation, aborts before updating the manifest to maintain atomic integrity.
 *
 * @param {string} baseDir
 * @param {string} videoId
 * @param {string} userId
 * @param {Array<{ slideNumber: number, width?: number, height?: number, text?: string, buffer: Buffer }>} slidesBatch
 */
function saveSlideBatch(baseDir = path.resolve('backend/cache'), videoId, userId, slidesBatch) {
  if (!Array.isArray(slidesBatch) || slidesBatch.length === 0) {
    throw new Error('Slide batch must be a non-empty array.');
  }

  if (slidesBatch.length > MAX_SLIDES_PER_LECTURE) {
    throw new Error(`Batch contains ${slidesBatch.length} slides, exceeding maximum limit of ${MAX_SLIDES_PER_LECTURE}.`);
  }

  let totalBytes = 0;
  for (const s of slidesBatch) {
    if (!s.buffer || !Buffer.isBuffer(s.buffer)) {
      throw new Error(`Slide ${s.slideNumber || 'unknown'} is missing a valid image buffer.`);
    }
    totalBytes += s.buffer.length;
  }

  if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
    throw new Error(`Total batch size exceeds ${(MAX_TOTAL_UPLOAD_BYTES / (1024 * 1024)).toFixed(0)} MB ceiling.`);
  }

  const slidesDir = getSlidesCacheDir(baseDir, videoId, userId);
  let manifest = getSlideManifest(baseDir, videoId, userId) || {
    videoId: String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'),
    ownerId: userId,
    totalSlides: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    manifestVersion: SLIDE_MANIFEST_VERSION,
    slides: []
  };

  const writtenTempFiles = [];
  const processedEntries = [];

  try {
    for (const item of slidesBatch) {
      const slideNum = parseInt(item.slideNumber, 10);
      if (isNaN(slideNum) || slideNum < 1 || slideNum > MAX_SLIDES_PER_LECTURE) {
        throw new Error(`Invalid slideNumber (${item.slideNumber}).`);
      }

      const val = validateImageBuffer(item.buffer);
      if (!val.valid) {
        throw new Error(`Slide ${slideNum} validation failed: ${val.error}`);
      }

      const filename = formatSlideFilename(slideNum, val.extension);
      const targetPath = path.join(slidesDir, filename);
      const tempPath = `${targetPath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

      fs.writeFileSync(tempPath, item.buffer);
      writtenTempFiles.push({ tempPath, targetPath });

      processedEntries.push({
        slideNumber: slideNum,
        filename,
        mimeType: val.mimeType,
        width: parseInt(item.width, 10) || 1920,
        height: parseInt(item.height, 10) || 1080,
        text: typeof item.text === 'string' ? item.text.trim() : '',
        status: 'uploaded',
        sizeBytes: val.sizeBytes
      });
    }

    // Atomically commit all files
    for (const f of writtenTempFiles) {
      safeAtomicRename(f.tempPath, f.targetPath);
    }

    // Commit manifest updates
    for (const entry of processedEntries) {
      const existingIdx = manifest.slides.findIndex(s => s.slideNumber === entry.slideNumber);
      if (existingIdx !== -1) {
        manifest.slides[existingIdx] = entry;
      } else {
        manifest.slides.push(entry);
      }
    }

    const updatedManifest = saveSlideManifest(baseDir, videoId, manifest, userId);
    return { uploadedCount: processedEntries.length, manifest: updatedManifest };
  } catch (err) {
    // Clean up temporary files on failure
    for (const f of writtenTempFiles) {
      if (fs.existsSync(f.tempPath)) {
        try { fs.unlinkSync(f.tempPath); } catch (_) {}
      }
    }
    throw err;
  }
}

/**
 * Clears slide cache for the authenticated user and video.
 */
function clearSlideCache(baseDir = path.resolve('backend/cache'), videoId, userId) {
  if (!userId || !videoId) return false;
  try {
    const safeVid = String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeUid = String(userId).replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(baseDir, 'slides', safeUid, safeVid);

    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    }
    return false;
  } catch (err) {
    console.error(`[SlideStorage] Failed to clear slide cache for ${videoId}:`, err.message);
    return false;
  }
}

module.exports = {
  SLIDE_MANIFEST_VERSION,
  MAX_IMAGE_SIZE_BYTES,
  MAX_SLIDES_PER_LECTURE,
  MAX_TOTAL_UPLOAD_BYTES,
  ALLOWED_SLIDE_MIME_TYPES,
  ALLOWED_EXTENSIONS,
  validateVideoId,
  validateSlideFilename,
  formatSlideFilename,
  validateImageBuffer,
  getSlidesCacheDir,
  getSlideManifest,
  saveSlideManifest,
  saveSingleSlide,
  saveSlideBatch,
  clearSlideCache
};
