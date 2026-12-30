/**
 * PHASE 10D-3: LECTURE SNIP STORAGE SERVICE
 * 
 * Secure, atomic, user-scoped storage for lecture visual snips and bookmarks.
 * Follows the proven slideStorage.js architecture with zero paid dependencies.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const storagePersistence = require('./storagePersistence');

const SNIP_MANIFEST_VERSION = 'v1.0.0';
const MAX_IMAGE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB per image
const MAX_SNIPS_PER_LECTURE = 100;
const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

/**
 * Validates YouTube videoId to prevent path traversal or directory injection.
 */
function validateVideoId(videoId) {
  if (!videoId || typeof videoId !== 'string') return false;
  return /^[a-zA-Z0-9_-]{1,128}$/.test(videoId.trim());
}

/**
 * Validates snipId to ensure safe file and manifest lookups.
 */
function validateSnipId(snipId) {
  if (!snipId || typeof snipId !== 'string') return false;
  return /^[a-zA-Z0-9_-]{1,64}$/.test(snipId.trim());
}

/**
 * Validates image buffer using magic bytes (file signature verification).
 * Rejects executable scripts or non-image payloads disguised with image extensions.
 */
function validateImageBuffer(buffer) {
  if (!buffer || !Buffer.isBuffer(buffer)) {
    return { valid: false, error: 'No image buffer provided.' };
  }

  if (buffer.length < 12) {
    return { valid: false, error: 'Image file is too small or truncated (< 12 bytes).' };
  }

  if (buffer.length > MAX_IMAGE_SIZE_BYTES) {
    return {
      valid: false,
      error: `Snip image exceeds maximum permitted size of ${MAX_IMAGE_SIZE_BYTES / (1024 * 1024)} MB (received ${(buffer.length / (1024 * 1024)).toFixed(2)} MB).`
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
 * Formats numerical seconds into MM:SS or HH:MM:SS string.
 */
function formatSeconds(totalSec) {
  if (typeof totalSec !== 'number' || isNaN(totalSec) || totalSec < 0) return null;
  const s = Math.floor(totalSec);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Resolves user-scoped snip cache directory path:
 * <baseDir>/snips/<userId>/<videoId>/
 */
function getSnipsCacheDir(baseDir = storagePersistence.getStorageBaseDir(), videoId, userId) {
  if (!userId) {
    throw new Error('userId is mandatory for scoping snip storage.');
  }
  const safeVid = String(videoId || 'video').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeUid = String(userId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = path.join(baseDir, 'snips', safeUid, safeVid);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Safely performs atomic rename with Windows EBUSY/EPERM fallback.
 */
function safeAtomicRename(tempPath, targetPath) {
  return storagePersistence.safeAtomicRename(tempPath, targetPath);
}

/**
 * Reads user-scoped snip manifest with automated backup and disk reconstruction recovery.
 */
function getSnipManifest(baseDir = storagePersistence.getStorageBaseDir(), videoId, userId) {
  try {
    const dir = getSnipsCacheDir(baseDir, videoId, userId);
    const manifestPath = path.join(dir, 'manifest.json');
    const { data: parsed } = storagePersistence.safeReadJsonWithRecovery(manifestPath, {
      reconstructor: () => storagePersistence.reconstructSnipManifestFromDisk(dir, videoId, userId)
    });
    if (!parsed || !Array.isArray(parsed.snips)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

/**
 * Atomically writes snip manifest with verified backup (.bak) protection.
 */
function saveSnipManifest(baseDir = storagePersistence.getStorageBaseDir(), videoId, manifest, userId) {
  const dir = getSnipsCacheDir(baseDir, videoId, userId);
  const manifestPath = path.join(dir, 'manifest.json');

  manifest.videoId = String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_');
  manifest.ownerId = userId;
  manifest.updatedAt = new Date().toISOString();
  manifest.manifestVersion = SNIP_MANIFEST_VERSION;

  if (Array.isArray(manifest.snips)) {
    // Sort snips chronologically by timestampSeconds (or creation time if no timestamp)
    manifest.snips.sort((a, b) => {
      const tsA = typeof a.timestampSeconds === 'number' ? a.timestampSeconds : Infinity;
      const tsB = typeof b.timestampSeconds === 'number' ? b.timestampSeconds : Infinity;
      if (tsA !== tsB) return tsA - tsB;
      return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
    });
    manifest.totalSnips = manifest.snips.length;
  } else {
    manifest.snips = [];
    manifest.totalSnips = 0;
  }

  storagePersistence.safeAtomicWriteWithBackup(manifestPath, JSON.stringify(manifest, null, 2));
  return manifest;
}

/**
 * Saves a single lecture visual snip atomically and appends to manifest.
 *
 * @param {string} baseDir
 * @param {string} videoId
 * @param {string} userId
 * @param {object} snipMeta - { title, description, timestampSeconds, formattedTimestamp }
 * @param {Buffer} imageBuffer
 * @returns {{ snip: object, manifest: object }}
 */
function saveSnip(baseDir = storagePersistence.getStorageBaseDir(), videoId, userId, snipMeta = {}, imageBuffer) {
  if (!validateVideoId(videoId)) {
    throw new Error('Invalid videoId. Must be 1-128 alphanumeric, underscore, or hyphen characters.');
  }

  const validation = validateImageBuffer(imageBuffer);
  if (!validation.valid) {
    throw new Error(`Snip image validation failed: ${validation.error}`);
  }

  const imageHash = crypto.createHash('sha256').update(imageBuffer).digest('hex');

  // Parse timestamps before writing to enable identical hash+timestamp deduplication
  let timestampSeconds = null;
  if (typeof snipMeta.timestampSeconds === 'number' && !isNaN(snipMeta.timestampSeconds) && snipMeta.timestampSeconds >= 0) {
    timestampSeconds = Math.round(snipMeta.timestampSeconds * 10) / 10;
  } else if (typeof snipMeta.timestampSeconds === 'string') {
    const parsedSec = parseFloat(snipMeta.timestampSeconds);
    if (!isNaN(parsedSec) && parsedSec >= 0) timestampSeconds = Math.round(parsedSec * 10) / 10;
  }

  // Enforce lecture snip quota & deduplicate exact duplicate image at same timestamp
  let manifest = getSnipManifest(baseDir, videoId, userId);
  if (!manifest) {
    manifest = {
      videoId: String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'),
      ownerId: userId,
      totalSnips: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      manifestVersion: SNIP_MANIFEST_VERSION,
      snips: []
    };
  }

  if (!snipMeta.allowDuplicate) {
    const existingDuplicate = manifest.snips.find(
      (s) => s.imageHash === imageHash && (s.timestampSeconds ?? null) === timestampSeconds
    );
    if (existingDuplicate) {
      return { snip: existingDuplicate, manifest, deduplicated: true };
    }
  }

  if (manifest.snips.length >= MAX_SNIPS_PER_LECTURE) {
    throw new Error(`Maximum snips limit (${MAX_SNIPS_PER_LECTURE}) reached for this lecture.`);
  }

  // Generate unique snipId
  const snipId = `snip_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const filename = `${snipId}${validation.extension}`;
  const dir = getSnipsCacheDir(baseDir, videoId, userId);
  const finalPath = path.join(dir, filename);
  const tempPath = `${finalPath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  // Write image file atomically
  fs.writeFileSync(tempPath, imageBuffer);
  safeAtomicRename(tempPath, finalPath);

  const formattedTimestamp = snipMeta.formattedTimestamp || (timestampSeconds !== null ? formatSeconds(timestampSeconds) : null);

  const title = typeof snipMeta.title === 'string' && snipMeta.title.trim()
    ? snipMeta.title.trim().slice(0, 120)
    : 'Lecture Snip';

  const description = typeof snipMeta.description === 'string' && snipMeta.description.trim()
    ? snipMeta.description.trim().slice(0, 500)
    : '';

  const snipEntry = {
    snipId,
    videoId: String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'),
    userId,
    title,
    description,
    timestampSeconds,
    formattedTimestamp,
    filename,
    imageHash,
    mimeType: validation.mimeType,
    sizeBytes: validation.sizeBytes,
    createdAt: new Date().toISOString()
  };

  manifest.snips.push(snipEntry);
  const updatedManifest = saveSnipManifest(baseDir, videoId, manifest, userId);

  return { snip: snipEntry, manifest: updatedManifest };
}

/**
 * Deletes a single snip and its image file.
 *
 * @param {string} baseDir
 * @param {string} videoId
 * @param {string} userId
 * @param {string} snipId
 * @returns {{ deletedSnip: object, manifest: object }}
 */
function deleteSnip(baseDir = storagePersistence.getStorageBaseDir(), videoId, userId, snipId) {
  if (!validateVideoId(videoId)) {
    throw new Error('Invalid videoId.');
  }
  if (!validateSnipId(snipId)) {
    throw new Error('Invalid snipId.');
  }

  const manifest = getSnipManifest(baseDir, videoId, userId);
  if (!manifest || !Array.isArray(manifest.snips)) {
    throw new Error('No snips found for this lecture.');
  }

  const snipIdx = manifest.snips.findIndex(s => s.snipId === snipId);
  if (snipIdx === -1) {
    throw new Error(`Snip with ID "${snipId}" not found.`);
  }

  const [deletedSnip] = manifest.snips.splice(snipIdx, 1);

  // Delete image file from disk
  const dir = getSnipsCacheDir(baseDir, videoId, userId);
  const imagePath = path.join(dir, deletedSnip.filename);
  if (fs.existsSync(imagePath)) {
    try {
      fs.unlinkSync(imagePath);
    } catch (_) {}
  }

  const updatedManifest = saveSnipManifest(baseDir, videoId, manifest, userId);
  return { deletedSnip, manifest: updatedManifest };
}

/**
 * Updates a snip entry in the manifest with structured AI visual analysis.
 *
 * @param {string} baseDir
 * @param {string} videoId
 * @param {string} userId
 * @param {string} snipId
 * @param {object} analysis
 * @returns {object|null} Updated manifest
 */
function updateSnipAnalysis(baseDir = storagePersistence.getStorageBaseDir(), videoId, userId, snipId, analysis) {
  if (!validateVideoId(videoId) || !validateSnipId(snipId)) {
    return null;
  }
  const manifest = getSnipManifest(baseDir, videoId, userId);
  if (!manifest || !Array.isArray(manifest.snips)) return null;

  const snip = manifest.snips.find(s => s.snipId === snipId);
  if (!snip) return null;

  snip.analysis = analysis;
  snip.analyzedAt = new Date().toISOString();

  return saveSnipManifest(baseDir, videoId, manifest, userId);
}

/**
 * Clears all snips for a given video and user.
 */
function clearSnipCache(baseDir = storagePersistence.getStorageBaseDir(), videoId, userId) {
  const dir = getSnipsCacheDir(baseDir, videoId, userId);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }
  return false;
}

module.exports = {
  SNIP_MANIFEST_VERSION,
  MAX_IMAGE_SIZE_BYTES,
  MAX_SNIPS_PER_LECTURE,
  ALLOWED_EXTENSIONS,
  ALLOWED_MIME_TYPES,
  validateVideoId,
  validateSnipId,
  validateImageBuffer,
  formatSeconds,
  getSnipsCacheDir,
  getSnipManifest,
  saveSnipManifest,
  saveSnip,
  deleteSnip,
  updateSnipAnalysis,
  clearSnipCache
};
