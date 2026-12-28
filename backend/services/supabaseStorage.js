/**
 * SUPABASE PERSISTENT MEDIA STORAGE SERVICE
 *
 * Manages private, user-scoped persistent storage in Supabase Storage for:
 * - Companion slides (images + manifest.json + sync_manifest.json)
 * - Lecture snips (images + manifest.json)
 * - Persistent visual assets (frames + visual analysis + visual knowledge manifests)
 *
 * Object Path Contract: <userId>/<videoId>/<category>/<filename>
 * Enforces RLS ownership by forwarding the authenticated user's Bearer JWT.
 */

const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const slideStorage = require('./slideStorage');
const snipStorage = require('./snipStorage');
const visualAnalyzer = require('./visualAnalyzer');

const DEFAULT_BUCKET = 'lecture-media';
const ALLOWED_CATEGORIES = new Set(['slides', 'snips', 'frames', 'visual', 'visual_knowledge', 'transcripts']);
const MIN_SIGNED_URL_SECONDS = 15;
const MAX_SIGNED_URL_SECONDS = 300;
const SAFE_SEGMENT_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_JSON_FILENAME_REGEX = /^[a-zA-Z0-9_-]+\.json$/i;

let customClientFactory = null;

function getSupabaseConfig() {
  const rawUrl = String(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();
  const supabaseUrl = rawUrl
    .replace(/\/rest\/v1\/?$/i, '')
    .replace(/\/auth\/v1\/?$/i, '')
    .replace(/\/+$/, '');
  const supabaseKey = String(
    process.env.SUPABASE_ANON_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    ''
  )
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();
  const bucket = (process.env.SUPABASE_STORAGE_BUCKET || DEFAULT_BUCKET).trim() || DEFAULT_BUCKET;
  return { supabaseUrl, supabaseKey, bucket };
}

function setStorageClientFactory(factoryFn) {
  customClientFactory = typeof factoryFn === 'function' ? factoryFn : null;
}

function resetStorageClientFactory() {
  customClientFactory = null;
}

/**
 * Returns a Supabase client authenticated as the requesting user (enforcing RLS).
 */
function getStorageClientForToken(accessToken) {
  if (!accessToken || typeof accessToken !== 'string') {
    throw createStorageHttpError('Authentication token is required for persistent media storage.', 401, 'UNAUTHORIZED');
  }

  if (customClientFactory) {
    return customClientFactory(accessToken);
  }

  const { supabaseUrl, supabaseKey } = getSupabaseConfig();
  if (!supabaseUrl || !supabaseKey) {
    throw createStorageHttpError(
      'Supabase storage is not configured. Set SUPABASE_URL and SUPABASE_ANON_KEY.',
      503,
      'STORAGE_MISCONFIGURED'
    );
  }
  return createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`
      }
    }
  });
}

/**
 * Detects ephemeral cloud environments where local disk cannot persist media.
 */
function isProductionEphemeralEnv() {
  return Boolean(
    process.env.NODE_ENV === 'production' ||
    process.env.VERCEL ||
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.NETLIFY ||
    process.env.K_SERVICE ||
    (process.env.RENDER && !process.env.RENDER_DISK_PATH) ||
    (process.env.RAILWAY_ENVIRONMENT && !process.env.RAILWAY_VOLUME_MOUNT_PATH)
  );
}

/**
 * Resolves active media storage mode ('supabase' | 'local').
 * Never allows silent fallback to ephemeral local disk in production.
 */
function resolveStorageMode() {
  const configured = (process.env.MEDIA_STORAGE_PROVIDER || '').trim().toLowerCase();
  const isProdOrEphemeral = isProductionEphemeralEnv();

  if (configured === 'local') {
    if (isProdOrEphemeral) {
      throw createStorageHttpError(
        'Configuration Error: Local ephemeral disk storage cannot be used in production. Set MEDIA_STORAGE_PROVIDER=supabase.',
        500,
        'EPHEMERAL_STORAGE_DISALLOWED'
      );
    }
    return 'local';
  }

  if (configured === 'supabase' || process.env.SUPABASE_STORAGE_ENABLED === 'true') {
    return 'supabase';
  }

  return isProdOrEphemeral ? 'supabase' : 'local';
}

function isSupabaseStorageActive() {
  return resolveStorageMode() === 'supabase';
}

/**
 * Validates and builds the strict private bucket object path:
 * <userId>/<videoId>/<category>/<filename>
 */
function buildObjectPath(userId, videoId, category, filename) {
  const uid = String(userId || '').trim();
  const vid = String(videoId || '').trim();
  const cat = String(category || '').trim();
  const file = String(filename || '').trim();

  if (!SAFE_SEGMENT_REGEX.test(uid)) {
    throw createValidationError('Invalid userId for storage path.');
  }
  if (!SAFE_SEGMENT_REGEX.test(vid)) {
    throw createValidationError('Invalid videoId format.');
  }
  if (!ALLOWED_CATEGORIES.has(cat)) {
    throw createValidationError(`Invalid storage category: ${cat}`);
  }
  if (!file || file.includes('..') || file.includes('/') || file.includes('\\') || file.includes('\0')) {
    throw createValidationError('Invalid filename: path traversal characters are forbidden.');
  }

  const isJson = SAFE_JSON_FILENAME_REGEX.test(file);
  if (!isJson) {
    if (cat === 'slides' && !slideStorage.validateSlideFilename(file)) {
      throw createValidationError('Invalid slide filename pattern.');
    }
    if (cat === 'snips' && !/^snip_[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i.test(file)) {
      throw createValidationError('Invalid snip filename pattern.');
    }
    if (cat === 'frames' && !/^frame_[a-zA-Z0-9_-]+\.(?:jpg|jpeg)$/i.test(file)) {
      throw createValidationError('Invalid frame filename pattern.');
    }
    if ((cat === 'visual' || cat === 'visual_knowledge' || cat === 'transcripts') && !isJson) {
      throw createValidationError('Metadata and transcript categories only permit JSON files.');
    }
  }

  return `${uid}/${vid}/${cat}/${path.basename(file)}`;
}

function createStorageHttpError(message, status, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  Object.defineProperty(err, '__isClassifiedStorageError', {
    value: true,
    enumerable: false
  });
  return err;
}

function createValidationError(message) {
  return createStorageHttpError(message, 400, 'VALIDATION_ERROR');
}

/**
 * Normalizes Supabase Storage SDK errors into safe, informative HTTP errors.
 */
function classifyStorageError(err, context = 'Storage operation') {
  if (!err) return null;
  if (err.__isClassifiedStorageError === true) return err;

  const msg = String(err.message || err.error || 'Unknown storage error');
  const lower = msg.toLowerCase();
  const statusCodeNum = Number(err.statusCode || 0);
  const httpStatusNum = Number(err.status || 0);
  const statusNum = statusCodeNum || httpStatusNum || 0;
  const sdkCodeLower = String(err.code || '').trim().toLowerCase();

  // 1. Permission / authentication errors (401/403)
  if (
    httpStatusNum === 401 ||
    statusCodeNum === 401 ||
    httpStatusNum === 403 ||
    statusCodeNum === 403 ||
    lower.includes('row-level security') ||
    lower.includes('unauthorized') ||
    lower.includes('permission') ||
    lower.includes('access denied') ||
    lower.includes('forbidden') ||
    lower.includes('jwt')
  ) {
    const isExplicit403 = httpStatusNum === 403 || statusCodeNum === 403;
    const isExplicit401 = httpStatusNum === 401 || statusCodeNum === 401;
    const deniedStatus =
      isExplicit403 ? 403 : (isExplicit401 || lower.includes('unauthorized') || lower.includes('jwt')) ? 401 : 403;
    return createStorageHttpError(
      'Storage access denied by user security policy or expired session.',
      deniedStatus,
      'ACCESS_DENIED'
    );
  }

  // 2. Bucket/configuration errors (503) — checked before NOT_FOUND so "Bucket not found" is never masked as a cache miss
  if (
    sdkCodeLower.includes('bucket') ||
    (lower.includes('bucket') && (
      lower.includes('not') ||
      lower.includes('missing') ||
      lower.includes('exist') ||
      statusNum === 404
    ))
  ) {
    return createStorageHttpError(
      'Persistent media bucket is not configured in Supabase Storage.',
      503,
      'BUCKET_MISSING'
    );
  }

  // 3. Quota / object size limits (507)
  if (
    httpStatusNum === 413 ||
    statusCodeNum === 413 ||
    httpStatusNum === 507 ||
    statusCodeNum === 507 ||
    lower.includes('payload too large') ||
    lower.includes('maximum allowed size') ||
    lower.includes('quota') ||
    lower.includes('storage limit') ||
    lower.includes('exceeded')
  ) {
    return createStorageHttpError(
      'Supabase Storage free-tier quota or object size limit reached. Delete unused slides or snips to free space.',
      507,
      'QUOTA_EXCEEDED'
    );
  }

  // 4. Missing storage objects (404) — normalizes StorageApiError(status=400, statusCode='404', code=..., 'Object not found')
  if (
    httpStatusNum === 404 ||
    statusCodeNum === 404 ||
    sdkCodeLower === 'nosuchkey' ||
    sdkCodeLower === 'not_found' ||
    sdkCodeLower === 'object_not_found' ||
    lower.includes('object not found') ||
    lower.includes('not found') ||
    lower.includes('does not exist')
  ) {
    return createStorageHttpError(
      `${context}: requested media object was not found.`,
      404,
      'NOT_FOUND'
    );
  }

  // 5. Fallback upstream/unknown storage failure (503)
  return createStorageHttpError(`${context} failed: ${msg}`, 503, 'STORAGE_UNAVAILABLE');
}

async function uploadBuffer(accessToken, userId, videoId, category, filename, buffer, contentType) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw createValidationError('Valid non-empty binary buffer is required.');
  }

  const objectPath = buildObjectPath(userId, videoId, category, filename);
  const { bucket } = getSupabaseConfig();
  const client = getStorageClientForToken(accessToken);

  const { error } = await client.storage.from(bucket).upload(objectPath, buffer, {
    contentType: contentType || 'application/octet-stream',
    upsert: true,
    cacheControl: '3600'
  });

  if (error) {
    throw classifyStorageError(error, 'Upload');
  }

  return { bucket, objectPath, sizeBytes: buffer.length };
}

async function downloadBuffer(accessToken, userId, videoId, category, filename) {
  const objectPath = buildObjectPath(userId, videoId, category, filename);
  const { bucket } = getSupabaseConfig();
  const client = getStorageClientForToken(accessToken);

  const { data, error } = await client.storage.from(bucket).download(objectPath);

  if (error) {
    const classified = classifyStorageError(error, 'Download');
    if (classified.code === 'NOT_FOUND') return null;
    throw classified;
  }

  if (!data) return null;

  const buffer = Buffer.isBuffer(data)
    ? data
    : Buffer.from(typeof data.arrayBuffer === 'function' ? await data.arrayBuffer() : data);

  return {
    buffer,
    contentType: data.type || inferMimeFromFilename(filename),
    objectPath
  };
}

async function deleteObjects(accessToken, objectPaths) {
  if (!Array.isArray(objectPaths) || objectPaths.length === 0) return { removed: 0 };
  const { bucket } = getSupabaseConfig();
  const client = getStorageClientForToken(accessToken);

  const { error } = await client.storage.from(bucket).remove(objectPaths);
  if (error) {
    const classified = classifyStorageError(error, 'Delete');
    if (classified.code === 'NOT_FOUND') return { removed: 0 };
    throw classified;
  }

  return { removed: objectPaths.length };
}

async function listCategoryFiles(accessToken, userId, videoId, category) {
  const uid = String(userId || '').trim();
  const vid = String(videoId || '').trim();
  if (!SAFE_SEGMENT_REGEX.test(uid) || !SAFE_SEGMENT_REGEX.test(vid) || !ALLOWED_CATEGORIES.has(category)) {
    throw createValidationError('Invalid userId, videoId, or storage category for listing.');
  }

  const folderPath = `${uid}/${vid}/${category}`;
  const { bucket } = getSupabaseConfig();
  const client = getStorageClientForToken(accessToken);

  const { data, error } = await client.storage.from(bucket).list(folderPath, {
    limit: 500,
    sortBy: { column: 'name', order: 'asc' }
  });

  if (error) {
    const classified = classifyStorageError(error, 'List');
    if (classified.code === 'NOT_FOUND') return [];
    throw classified;
  }

  return Array.isArray(data) ? data : [];
}

async function createSignedAccessUrl(accessToken, userId, videoId, category, filename, expiresInSeconds = 60) {
  const ttl = Math.min(MAX_SIGNED_URL_SECONDS, Math.max(MIN_SIGNED_URL_SECONDS, Number(expiresInSeconds) || 60));
  const objectPath = buildObjectPath(userId, videoId, category, filename);
  const { bucket } = getSupabaseConfig();
  const client = getStorageClientForToken(accessToken);

  const { data, error } = await client.storage.from(bucket).createSignedUrl(objectPath, ttl);
  if (error) {
    throw classifyStorageError(error, 'Create signed URL');
  }
  if (!data || !data.signedUrl) {
    throw classifyStorageError(new Error('Signed URL unavailable'), 'Create signed URL');
  }

  return {
    signedUrl: data.signedUrl,
    expiresInSeconds: ttl,
    objectPath
  };
}

async function uploadJson(accessToken, userId, videoId, category, filename, obj) {
  const buf = Buffer.from(JSON.stringify(obj, null, 2), 'utf8');
  return uploadBuffer(accessToken, userId, videoId, category, filename, buf, 'application/json');
}

async function downloadJson(accessToken, userId, videoId, category, filename) {
  const result = await downloadBuffer(accessToken, userId, videoId, category, filename);
  if (!result || !result.buffer) return null;
  try {
    return JSON.parse(result.buffer.toString('utf8'));
  } catch (_) {
    return null;
  }
}

function inferMimeFromFilename(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.json') return 'application/json';
  return 'image/jpeg';
}

// ============================================================================
// DOMAIN OPERATIONS: SLIDES, SNIPS, FRAMES & VISUAL MANIFESTS
// ============================================================================

async function getSlideManifestRemote(accessToken, videoId, userId) {
  if (!userId || !slideStorage.validateVideoId(videoId)) return null;
  const parsed = await downloadJson(accessToken, userId, videoId, 'slides', 'manifest.json');
  if (!parsed || parsed.ownerId !== userId) return null;
  return parsed;
}

async function saveSlideManifestRemote(accessToken, videoId, manifest, userId) {
  manifest.ownerId = userId;
  manifest.videoId = String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_');
  manifest.manifestVersion = slideStorage.SLIDE_MANIFEST_VERSION;
  manifest.updatedAt = new Date().toISOString();
  if (!manifest.createdAt) manifest.createdAt = manifest.updatedAt;

  if (Array.isArray(manifest.slides)) {
    manifest.slides.sort((a, b) => (a.slideNumber || 0) - (b.slideNumber || 0));
    manifest.totalSlides = manifest.slides.length;
  } else {
    manifest.slides = [];
    manifest.totalSlides = 0;
  }

  await uploadJson(accessToken, userId, videoId, 'slides', 'manifest.json', manifest);
  return manifest;
}

async function saveSingleSlideRemote(accessToken, videoId, userId, slideMeta, imageBuffer) {
  const slideNumber = parseInt(slideMeta.slideNumber, 10);
  if (isNaN(slideNumber) || slideNumber < 1 || slideNumber > slideStorage.MAX_SLIDES_PER_LECTURE) {
    throw createValidationError(
      `Invalid slideNumber (${slideMeta.slideNumber}). Must be an integer between 1 and ${slideStorage.MAX_SLIDES_PER_LECTURE}.`
    );
  }

  const validation = slideStorage.validateImageBuffer(imageBuffer);
  if (!validation.valid) {
    throw createValidationError(`Slide image validation failed: ${validation.error}`);
  }

  const filename = slideStorage.formatSlideFilename(slideNumber, validation.extension);
  const { objectPath } = await uploadBuffer(accessToken, userId, videoId, 'slides', filename, imageBuffer, validation.mimeType);

  let manifest = (await getSlideManifestRemote(accessToken, videoId, userId)) || {
    videoId: String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'),
    ownerId: userId,
    totalSlides: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    manifestVersion: slideStorage.SLIDE_MANIFEST_VERSION,
    slides: []
  };

  const slideEntry = {
    slideNumber,
    filename,
    storagePath: objectPath,
    mimeType: validation.mimeType,
    width: parseInt(slideMeta.width, 10) || 1920,
    height: parseInt(slideMeta.height, 10) || 1080,
    text: typeof slideMeta.text === 'string' ? slideMeta.text.trim() : '',
    status: 'uploaded',
    sizeBytes: validation.sizeBytes
  };

  const existingIdx = manifest.slides.findIndex(s => s.slideNumber === slideNumber);
  if (existingIdx !== -1) manifest.slides[existingIdx] = slideEntry;
  else manifest.slides.push(slideEntry);

  const updatedManifest = await saveSlideManifestRemote(accessToken, videoId, manifest, userId);
  return { slideEntry, manifest: updatedManifest };
}

async function saveSlideBatchRemote(accessToken, videoId, userId, slidesBatch) {
  if (!Array.isArray(slidesBatch) || slidesBatch.length === 0) {
    throw createValidationError('Slide batch must be a non-empty array.');
  }
  if (slidesBatch.length > slideStorage.MAX_SLIDES_PER_LECTURE) {
    throw createValidationError(`Batch exceeds maximum limit of ${slideStorage.MAX_SLIDES_PER_LECTURE} slides.`);
  }

  let totalBytes = 0;
  const validatedItems = [];
  for (const item of slidesBatch) {
    if (!item.buffer || !Buffer.isBuffer(item.buffer)) {
      throw createValidationError(`Slide ${item.slideNumber || 'unknown'} is missing a valid image buffer.`);
    }
    totalBytes += item.buffer.length;
    const slideNum = parseInt(item.slideNumber, 10);
    if (isNaN(slideNum) || slideNum < 1 || slideNum > slideStorage.MAX_SLIDES_PER_LECTURE) {
      throw createValidationError(`Invalid slideNumber (${item.slideNumber}).`);
    }
    const val = slideStorage.validateImageBuffer(item.buffer);
    if (!val.valid) {
      throw createValidationError(`Slide ${slideNum} validation failed: ${val.error}`);
    }
    validatedItems.push({ item, slideNum, val });
  }

  if (totalBytes > slideStorage.MAX_TOTAL_UPLOAD_BYTES) {
    throw createValidationError(
      `Total batch size exceeds ${(slideStorage.MAX_TOTAL_UPLOAD_BYTES / (1024 * 1024)).toFixed(0)} MB ceiling.`
    );
  }

  let manifest = (await getSlideManifestRemote(accessToken, videoId, userId)) || {
    videoId: String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'),
    ownerId: userId,
    totalSlides: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    manifestVersion: slideStorage.SLIDE_MANIFEST_VERSION,
    slides: []
  };

  for (const { item, slideNum, val } of validatedItems) {
    const filename = slideStorage.formatSlideFilename(slideNum, val.extension);
    const { objectPath } = await uploadBuffer(accessToken, userId, videoId, 'slides', filename, item.buffer, val.mimeType);
    const entry = {
      slideNumber: slideNum,
      filename,
      storagePath: objectPath,
      mimeType: val.mimeType,
      width: parseInt(item.width, 10) || 1920,
      height: parseInt(item.height, 10) || 1080,
      text: typeof item.text === 'string' ? item.text.trim() : '',
      status: 'uploaded',
      sizeBytes: val.sizeBytes
    };
    const existingIdx = manifest.slides.findIndex(s => s.slideNumber === slideNum);
    if (existingIdx !== -1) manifest.slides[existingIdx] = entry;
    else manifest.slides.push(entry);
  }

  const updatedManifest = await saveSlideManifestRemote(accessToken, videoId, manifest, userId);
  return { uploadedCount: validatedItems.length, manifest: updatedManifest };
}

async function clearSlideCacheRemote(accessToken, videoId, userId) {
  if (!userId || !slideStorage.validateVideoId(videoId)) return false;
  const files = await listCategoryFiles(accessToken, userId, videoId, 'slides');
  if (files.length === 0) return false;
  const paths = files.filter(f => f && f.name).map(f => `${userId}/${videoId}/slides/${f.name}`);
  if (paths.length === 0) return false;
  await deleteObjects(accessToken, paths);
  return true;
}

async function getSlideSyncManifestRemote(accessToken, videoId, userId) {
  if (!userId || !slideStorage.validateVideoId(videoId)) return null;
  const parsed = await downloadJson(accessToken, userId, videoId, 'slides', 'sync_manifest.json');
  if (!parsed || (parsed.ownerId && parsed.ownerId !== userId)) return null;
  return parsed;
}

async function saveSlideSyncManifestRemote(accessToken, videoId, userId, syncManifest) {
  syncManifest.ownerId = userId;
  syncManifest.videoId = String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_');
  await uploadJson(accessToken, userId, videoId, 'slides', 'sync_manifest.json', syncManifest);
  return syncManifest;
}

async function getSnipManifestRemote(accessToken, videoId, userId) {
  if (!userId || !snipStorage.validateVideoId(videoId)) return null;
  const parsed = await downloadJson(accessToken, userId, videoId, 'snips', 'manifest.json');
  if (!parsed || !Array.isArray(parsed.snips) || (parsed.ownerId && parsed.ownerId !== userId)) {
    return null;
  }
  return parsed;
}

async function saveSnipManifestRemote(accessToken, videoId, manifest, userId) {
  manifest.videoId = String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_');
  manifest.ownerId = userId;
  manifest.updatedAt = new Date().toISOString();
  manifest.manifestVersion = snipStorage.SNIP_MANIFEST_VERSION;

  if (Array.isArray(manifest.snips)) {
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

  await uploadJson(accessToken, userId, videoId, 'snips', 'manifest.json', manifest);
  return manifest;
}

async function saveSnipRemote(accessToken, videoId, userId, snipMeta = {}, imageBuffer) {
  if (!snipStorage.validateVideoId(videoId)) {
    throw createValidationError('Invalid videoId. Must be 1-128 alphanumeric, underscore, or hyphen characters.');
  }

  const validation = snipStorage.validateImageBuffer(imageBuffer);
  if (!validation.valid) {
    throw createValidationError(`Snip image validation failed: ${validation.error}`);
  }

  let manifest = (await getSnipManifestRemote(accessToken, videoId, userId)) || {
    videoId: String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'),
    ownerId: userId,
    totalSnips: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    manifestVersion: snipStorage.SNIP_MANIFEST_VERSION,
    snips: []
  };

  let timestampSeconds = null;
  if (typeof snipMeta.timestampSeconds === 'number' && !isNaN(snipMeta.timestampSeconds) && snipMeta.timestampSeconds >= 0) {
    timestampSeconds = Math.round(snipMeta.timestampSeconds * 10) / 10;
  } else if (typeof snipMeta.timestampSeconds === 'string') {
    const parsedSec = parseFloat(snipMeta.timestampSeconds);
    if (!isNaN(parsedSec) && parsedSec >= 0) timestampSeconds = Math.round(parsedSec * 10) / 10;
  }

  // Prevent uncontrolled duplicate uploads (same content hash at identical timestamp)
  const imageHash = visualAnalyzer.hashImageBuffer(imageBuffer);
  const duplicate = manifest.snips.find(
    s => s.imageHash === imageHash &&
      ((s.timestampSeconds === null && timestampSeconds === null) ||
       (typeof s.timestampSeconds === 'number' && typeof timestampSeconds === 'number' && Math.abs(s.timestampSeconds - timestampSeconds) < 0.5))
  );
  if (duplicate) {
    return { snip: duplicate, manifest, deduplicated: true };
  }

  if (manifest.snips.length >= snipStorage.MAX_SNIPS_PER_LECTURE) {
    throw createValidationError(`Maximum snips limit (${snipStorage.MAX_SNIPS_PER_LECTURE}) reached for this lecture.`);
  }

  const snipId = `snip_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const filename = `${snipId}${validation.extension}`;
  const { objectPath } = await uploadBuffer(accessToken, userId, videoId, 'snips', filename, imageBuffer, validation.mimeType);

  const formattedTimestamp = snipMeta.formattedTimestamp || (timestampSeconds !== null ? snipStorage.formatSeconds(timestampSeconds) : null);
  const title = typeof snipMeta.title === 'string' && snipMeta.title.trim() ? snipMeta.title.trim().slice(0, 120) : 'Lecture Snip';
  const description = typeof snipMeta.description === 'string' && snipMeta.description.trim() ? snipMeta.description.trim().slice(0, 500) : '';

  const snipEntry = {
    snipId,
    videoId: String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'),
    userId,
    title,
    description,
    timestampSeconds,
    formattedTimestamp,
    filename,
    storagePath: objectPath,
    imageHash,
    mimeType: validation.mimeType,
    sizeBytes: validation.sizeBytes,
    createdAt: new Date().toISOString()
  };

  manifest.snips.push(snipEntry);
  const updatedManifest = await saveSnipManifestRemote(accessToken, videoId, manifest, userId);
  return { snip: snipEntry, manifest: updatedManifest };
}

async function deleteSnipRemote(accessToken, videoId, userId, snipId) {
  if (!snipStorage.validateVideoId(videoId)) throw createValidationError('Invalid videoId.');
  if (!snipStorage.validateSnipId(snipId)) throw createValidationError('Invalid snipId.');

  const manifest = await getSnipManifestRemote(accessToken, videoId, userId);
  if (!manifest || !Array.isArray(manifest.snips)) {
    const err = new Error('No snips found for this lecture.');
    err.status = 404;
    throw err;
  }

  const snipIdx = manifest.snips.findIndex(s => s.snipId === snipId);
  if (snipIdx === -1) {
    const err = new Error(`Snip with ID "${snipId}" not found.`);
    err.status = 404;
    throw err;
  }

  const [deletedSnip] = manifest.snips.splice(snipIdx, 1);
  if (deletedSnip.filename) {
    const objPath = buildObjectPath(userId, videoId, 'snips', deletedSnip.filename);
    await deleteObjects(accessToken, [objPath]);
  }

  const updatedManifest = await saveSnipManifestRemote(accessToken, videoId, manifest, userId);
  return { deletedSnip, manifest: updatedManifest };
}

async function updateSnipAnalysisRemote(accessToken, videoId, userId, snipId, analysis) {
  if (!snipStorage.validateVideoId(videoId) || !snipStorage.validateSnipId(snipId)) return null;
  const manifest = await getSnipManifestRemote(accessToken, videoId, userId);
  if (!manifest || !Array.isArray(manifest.snips)) return null;

  const snip = manifest.snips.find(s => s.snipId === snipId);
  if (!snip) return null;

  snip.analysis = analysis;
  snip.analyzedAt = new Date().toISOString();
  return saveSnipManifestRemote(accessToken, videoId, manifest, userId);
}

async function getVideoFrameManifestRemote(accessToken, videoId, userId) {
  if (!userId || !SAFE_SEGMENT_REGEX.test(String(videoId || ''))) return null;
  const parsed = await downloadJson(accessToken, userId, videoId, 'frames', 'manifest.json');
  if (!parsed || (parsed.ownerId && parsed.ownerId !== userId)) return null;
  return parsed;
}

async function saveVideoFrameManifestRemote(accessToken, videoId, manifest, userId) {
  if (manifest) manifest.ownerId = userId;
  await uploadJson(accessToken, userId, videoId, 'frames', 'manifest.json', manifest);
  return manifest;
}

async function clearVideoFrameCacheRemote(accessToken, videoId, userId) {
  const files = await listCategoryFiles(accessToken, userId, videoId, 'frames');
  if (files.length === 0) return false;
  const paths = files.filter(f => f && f.name).map(f => `${userId}/${videoId}/frames/${f.name}`);
  if (paths.length === 0) return false;
  await deleteObjects(accessToken, paths);
  return true;
}

async function getVisualManifestRemote(accessToken, videoId, userId) {
  if (!userId || !SAFE_SEGMENT_REGEX.test(String(videoId || ''))) return null;
  const parsed = await downloadJson(accessToken, userId, videoId, 'visual', 'visual_manifest.json');
  if (!parsed || (parsed.ownerId && parsed.ownerId !== userId)) return null;
  return parsed;
}

async function saveVisualManifestRemote(accessToken, videoId, manifest, userId) {
  if (manifest) manifest.ownerId = userId;
  await uploadJson(accessToken, userId, videoId, 'visual', 'visual_manifest.json', manifest);
  return manifest;
}

async function clearVisualCacheRemote(accessToken, videoId, userId) {
  const files = await listCategoryFiles(accessToken, userId, videoId, 'visual');
  if (files.length === 0) return false;
  const paths = files.filter(f => f && f.name).map(f => `${userId}/${videoId}/visual/${f.name}`);
  if (paths.length === 0) return false;
  await deleteObjects(accessToken, paths);
  return true;
}

async function getVisualKnowledgeManifestRemote(accessToken, videoId, userId) {
  if (!userId || !SAFE_SEGMENT_REGEX.test(String(videoId || ''))) return null;
  const parsed = await downloadJson(accessToken, userId, videoId, 'visual_knowledge', 'visual_knowledge_manifest.json');
  if (!parsed || (parsed.ownerId && parsed.ownerId !== userId)) return null;
  return parsed;
}

async function saveVisualKnowledgeManifestRemote(accessToken, videoId, userId, manifest) {
  if (manifest) {
    manifest.ownerId = userId;
    manifest.updatedAt = new Date().toISOString();
  }
  await uploadJson(accessToken, userId, videoId, 'visual_knowledge', 'visual_knowledge_manifest.json', manifest);
  return manifest;
}

async function getTranscriptCacheRemote(accessToken, videoId, userId) {
  if (!userId || !SAFE_SEGMENT_REGEX.test(String(userId)) || !SAFE_SEGMENT_REGEX.test(String(videoId || ''))) {
    return null;
  }
  const parsed = await downloadJson(accessToken, userId, videoId, 'transcripts', 'transcript.json');
  if (!parsed || (parsed.ownerId && parsed.ownerId !== userId)) return null;
  return parsed;
}

async function saveTranscriptCacheRemote(accessToken, videoId, userId, record) {
  if (!record || typeof record !== 'object') {
    throw createValidationError('Valid transcript record is required.');
  }
  const payload = {
    ...record,
    ownerId: userId,
    videoId,
    updatedAt: new Date().toISOString()
  };
  await uploadJson(accessToken, userId, videoId, 'transcripts', 'transcript.json', payload);
  return payload;
}

async function checkSupabaseStorageHealth(accessToken) {
  const { bucket } = getSupabaseConfig();
  try {
    const client = getStorageClientForToken(accessToken);
    // Probe listing empty or user-scoped root without exposing other users
    const { error } = await client.storage.from(bucket).list('health_probe', { limit: 1 });
    if (error) {
      const classified = classifyStorageError(error, 'Storage health probe');
      return {
        healthy: false,
        storageEngine: `Supabase Storage (Private Bucket: ${bucket})`,
        mode: 'supabase',
        bucket,
        isPersistent: true,
        error: classified.message
      };
    }
    return {
      healthy: true,
      storageEngine: `Supabase Storage (Private Bucket: ${bucket})`,
      mode: 'supabase',
      bucket,
      isPersistent: true,
      notes: 'Persistent private Supabase Storage active with RLS user isolation.'
    };
  } catch (err) {
    return {
      healthy: false,
      storageEngine: `Supabase Storage (Private Bucket: ${bucket})`,
      mode: 'supabase',
      bucket,
      isPersistent: true,
      error: err.message
    };
  }
}

module.exports = {
  DEFAULT_BUCKET,
  ALLOWED_CATEGORIES,
  getSupabaseConfig,
  setStorageClientFactory,
  resetStorageClientFactory,
  getStorageClientForToken,
  isProductionEphemeralEnv,
  resolveStorageMode,
  isSupabaseStorageActive,
  buildObjectPath,
  classifyStorageError,
  uploadBuffer,
  downloadBuffer,
  deleteObjects,
  listCategoryFiles,
  createSignedAccessUrl,
  uploadJson,
  downloadJson,
  getSlideManifestRemote,
  saveSlideManifestRemote,
  saveSingleSlideRemote,
  saveSlideBatchRemote,
  clearSlideCacheRemote,
  getSlideSyncManifestRemote,
  saveSlideSyncManifestRemote,
  getSnipManifestRemote,
  saveSnipManifestRemote,
  saveSnipRemote,
  deleteSnipRemote,
  updateSnipAnalysisRemote,
  getVideoFrameManifestRemote,
  saveVideoFrameManifestRemote,
  clearVideoFrameCacheRemote,
  getVisualManifestRemote,
  saveVisualManifestRemote,
  clearVisualCacheRemote,
  getVisualKnowledgeManifestRemote,
  saveVisualKnowledgeManifestRemote,
  getTranscriptCacheRemote,
  saveTranscriptCacheRemote,
  checkSupabaseStorageHealth
};
