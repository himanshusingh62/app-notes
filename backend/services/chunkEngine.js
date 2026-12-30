const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const codeVerifier = require('./codeVerifier');

// --- SYSTEM CONSTANTS & CONFIGURATION ---
const PROMPT_VERSION = 'v5.0.0';
const DEFAULT_GEMINI_CHUNK_SIZE = 45000;      // ~11,000 - 13,000 tokens for Gemini
const DEFAULT_GEMINI_CHUNK_OVERLAP = 2500;    // ~600 tokens overlap
const DEFAULT_OLLAMA_SUBCHUNK_SIZE = 5500;    // Conservative size: ~1,400 - 1,800 tokens input
const DEFAULT_OLLAMA_SUBCHUNK_OVERLAP = 600;  // Safe boundary overlap (~150 tokens)
const OLLAMA_NUM_CTX = 4096;                  // Guard for 4GB RTX 2050 VRAM

/**
 * Normalizes an array of transcript segments into a standard structured representation.
 * Preserves the original text, start offset (seconds), duration (seconds), and calculates
 * end offset (start + duration) safely with 3-decimal precision.
 *
 * @param {Array<object>} rawSegments - Raw segments from YouTubeTranscript or custom sources
 * @returns {Array<{ text: string, start: number, duration: number, end: number }>}
 */
function normalizeTranscriptSegments(rawSegments) {
  if (!Array.isArray(rawSegments) || rawSegments.length === 0) {
    return [];
  }

  const normalized = [];
  let runningTime = 0;

  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (!seg) continue;

    const text = typeof seg.text === 'string'
      ? seg.text.trim()
      : (typeof seg === 'string' ? seg.trim() : '');
    if (!text) continue;

    // Extract start / offset
    let rawStart = seg.start !== undefined ? seg.start : seg.offset;
    let start = parseFloat(rawStart);

    // Extract duration
    let rawDuration = seg.duration !== undefined
      ? seg.duration
      : (seg.dur !== undefined ? seg.dur : undefined);
    let duration = parseFloat(rawDuration);

    // If start is missing or invalid: fallback to continuous running timeline
    if (isNaN(start) || start < 0) {
      start = runningTime;
    }

    // If duration is missing, NaN, or negative:
    if (isNaN(duration) || duration < 0) {
      // Look ahead to next segment's start if available
      const nextSeg = rawSegments[i + 1];
      const nextStart = nextSeg ? parseFloat(nextSeg.start !== undefined ? nextSeg.start : nextSeg.offset) : NaN;
      if (!isNaN(nextStart) && nextStart > start) {
        duration = nextStart - start;
      } else {
        // Conservative duration estimate based on word count (~0.35s per word, minimum 0.5s)
        const words = text.split(/\s+/).filter(Boolean).length;
        duration = Math.max(0.5, words * 0.35);
      }
    }

    const cleanStart = Number(start.toFixed(3));
    const cleanDuration = Number(duration.toFixed(3));
    const cleanEnd = Number((cleanStart + cleanDuration).toFixed(3));

    normalized.push({
      text,
      start: cleanStart,
      duration: cleanDuration,
      end: cleanEnd
    });

    runningTime = cleanEnd;
  }

  return normalized;
}

/**
 * Safely parses any transcript input (plain string, JSON string, structured array, or container object).
 * Polymorphically supports both legacy string transcripts and modern structured segment arrays.
 *
 * @param {string|Array<object>|object} input
 * @returns {{
 *   text: string,
 *   segments: Array<{ text: string, start: number, duration: number, end: number }>,
 *   hasTimestamps: boolean,
 *   totalDuration: number,
 *   temporalHash: string
 * }}
 */
function parseTranscriptInput(input) {
  if (!input) {
    return {
      text: '',
      segments: [],
      hasTimestamps: false,
      totalDuration: 0,
      temporalHash: crypto.createHash('sha256').update('').digest('hex')
    };
  }

  // 1. Array of segments passed directly
  if (Array.isArray(input)) {
    const normalized = normalizeTranscriptSegments(input);
    const fullText = normalized.map(s => s.text).join(' ');
    const totalDuration = normalized.length > 0 ? normalized[normalized.length - 1].end : 0;
    const temporalHash = crypto.createHash('sha256')
      .update(JSON.stringify(normalized.map(s => [s.text, s.start, s.end])))
      .digest('hex');
    return {
      text: fullText,
      segments: normalized,
      hasTimestamps: normalized.length > 0 && normalized.some(s => s.duration > 0 || s.start > 0),
      totalDuration,
      temporalHash
    };
  }

  // 2. Object with segments or text
  if (typeof input === 'object') {
    if (Array.isArray(input.segments)) {
      return parseTranscriptInput(input.segments);
    }
    if (typeof input.text === 'string' || typeof input.transcript === 'string') {
      return parseTranscriptInput(input.text || input.transcript);
    }
  }

  // 3. String input: could be a JSON string of segments, or plain text
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parseTranscriptInput(parsed);
        }
      } catch (_) {
        // Fall back to plain text
      }
    }

    // Legacy plain text string
    const temporalHash = crypto.createHash('sha256').update(trimmed).digest('hex');
    return {
      text: trimmed,
      segments: [],
      hasTimestamps: false,
      totalDuration: 0,
      temporalHash
    };
  }

  return {
    text: '',
    segments: [],
    hasTimestamps: false,
    totalDuration: 0,
    temporalHash: crypto.createHash('sha256').update('').digest('hex')
  };
}

function formatTimestampLabel(secondsInput) {
  const safeSeconds = Math.max(0, Math.floor(Number(secondsInput) || 0));
  const hrs = Math.floor(safeSeconds / 3600);
  const mins = Math.floor((safeSeconds % 3600) / 60);
  const secs = safeSeconds % 60;
  if (hrs > 0) {
    return `[${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}]`;
  }
  return `[${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}]`;
}

/**
 * Formats transcript segments into timestamp-anchored text (e.g. [04:15] ...)
 * without altering raw segment character boundaries on `chunk.text`.
 */
function formatChunkWithTimestamps(segments, intervalSec = 35) {
  if (!Array.isArray(segments) || segments.length === 0) return '';
  const step = Math.max(10, Number(intervalSec) || 35);
  const pieces = [];
  let lastMarkerTime = -Infinity;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const segText = typeof seg?.text === 'string' ? seg.text.trim() : '';
    if (!segText) continue;
    const startSec = Number.isFinite(Number(seg.start)) ? Math.max(0, Number(seg.start)) : 0;

    if (pieces.length === 0 || (startSec - lastMarkerTime) >= step) {
      pieces.push(`${formatTimestampLabel(startSec)} ${segText}`);
      lastMarkerTime = startSec;
    } else {
      pieces.push(segText);
    }
  }

  return pieces.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Creates intelligent sequential chunks with semantic boundary detection and controlled overlap.
 * Guarantees 100% transcript coverage from index 0 to transcript.length with zero dropped segments.
 *
 * Supports both legacy plain-text transcripts and modern structured timestamped segments.
 * When structured segments are provided, automatically calculates timeStart, timeEnd, and
 * preserves the constituent transcript segments for each chunk.
 *
 * @param {string|Array<object>|object} transcript - Full transcript text or structured segments
 * @param {object} [options]
 * @param {number} [options.chunkSize] - Target characters per chunk
 * @param {number} [options.overlap] - Characters overlap between consecutive chunks
 * @param {Array<object>} [options.segments] - Optional pre-parsed structured segments
 * @returns {Array<{
 *   index: number,
 *   total: number,
 *   start: number,
 *   end: number,
 *   text: string,
 *   promptText?: string,
 *   length: number,
 *   isLast: boolean,
 *   timeStart: number|null,
 *   timeEnd: number|null,
 *   timeDuration: number|null,
 *   hasTimestamps: boolean,
 *   segments: Array<object>
 * }>}
 */
function createIntelligentChunks(transcript, options = {}) {
  const opts = options || {};
  let text = '';
  let segments = [];
  let hasTimestamps = false;

  // Resolve input polymorphically
  if (Array.isArray(transcript)) {
    const parsed = parseTranscriptInput(transcript);
    text = parsed.text;
    segments = parsed.segments;
    hasTimestamps = parsed.hasTimestamps;
  } else if (typeof transcript === 'object' && transcript !== null) {
    const parsed = parseTranscriptInput(transcript);
    text = parsed.text;
    segments = parsed.segments;
    hasTimestamps = parsed.hasTimestamps;
  } else if (typeof transcript === 'string') {
    text = transcript.trim();
    if (Array.isArray(opts.segments) && opts.segments.length > 0) {
      segments = normalizeTranscriptSegments(opts.segments);
      hasTimestamps = segments.length > 0 && segments.some(s => s.duration > 0 || s.start > 0);
    }
  }

  const totalLength = text.length;
  if (totalLength === 0) {
    return [];
  }

  // Pre-calculate character bounds for each segment within text for precise time mapping
  const mappedSegments = [];
  if (segments.length > 0) {
    let curSearchPos = 0;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      let foundIdx = text.indexOf(seg.text, curSearchPos);
      if (foundIdx === -1) {
        foundIdx = curSearchPos; // safe fallback
      }
      const endIdx = foundIdx + seg.text.length;
      mappedSegments.push({
        ...seg,
        charStart: foundIdx,
        charEnd: endIdx
      });
      curSearchPos = endIdx;
    }
  }

  const helperAttachTime = (startChar, endChar) => {
    if (!hasTimestamps || mappedSegments.length === 0) {
      return {
        timeStart: null,
        timeEnd: null,
        timeDuration: null,
        hasTimestamps: false,
        segments: []
      };
    }

    // Overlapping segments: segment starts before chunk ends and ends after chunk starts
    const overlapping = mappedSegments.filter(s => s.charEnd > startChar && s.charStart < endChar);
    if (overlapping.length > 0) {
      const timeStart = overlapping[0].start;
      const timeEnd = overlapping[overlapping.length - 1].end;
      const timeDuration = Number((timeEnd - timeStart).toFixed(3));
      return {
        timeStart,
        timeEnd,
        timeDuration,
        hasTimestamps: true,
        segments: overlapping.map(s => ({
          text: s.text,
          start: s.start,
          duration: s.duration,
          end: s.end
        }))
      };
    }

    // Edge-case fallback: locate nearest segment to the [startChar, endChar] window
    const targetMid = (startChar + endChar) / 2;
    let lo = 0;
    let hi = mappedSegments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const midCenter = (mappedSegments[mid].charStart + mappedSegments[mid].charEnd) / 2;
      if (midCenter < targetMid) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    let nearest = mappedSegments[lo];
    if (lo > 0) {
      const prev = mappedSegments[lo - 1];
      const prevDist = Math.abs(((prev.charStart + prev.charEnd) / 2) - targetMid);
      const currDist = Math.abs(((nearest.charStart + nearest.charEnd) / 2) - targetMid);
      if (prevDist < currDist) {
        nearest = prev;
      }
    }
    const cleanNearest = {
      text: nearest.text,
      start: nearest.start,
      duration: nearest.duration,
      end: nearest.end
    };
    return {
      timeStart: cleanNearest.start,
      timeEnd: cleanNearest.end,
      timeDuration: Number((cleanNearest.end - cleanNearest.start).toFixed(3)),
      hasTimestamps: true,
      segments: [cleanNearest]
    };
  };

  const chunkSize = Math.max(opts.chunkSize || DEFAULT_GEMINI_CHUNK_SIZE, 5000);
  const overlap = Math.max(Math.min(opts.overlap !== undefined ? opts.overlap : DEFAULT_GEMINI_CHUNK_OVERLAP, Math.floor(chunkSize * 0.4)), 500);

  // If text fits comfortably in a single chunk, return 1 chunk
  if (totalLength <= (chunkSize + overlap)) {
    const timeMeta = helperAttachTime(0, totalLength);
    const anchoredPromptText = timeMeta.hasTimestamps && timeMeta.segments.length > 0
      ? (formatChunkWithTimestamps(timeMeta.segments, opts.timestampIntervalSec || 35) || text)
      : text;
    return [{
      index: 0,
      total: 1,
      start: 0,
      end: totalLength,
      text: text,
      promptText: anchoredPromptText,
      length: totalLength,
      isLast: true,
      timeStart: timeMeta.timeStart,
      timeEnd: timeMeta.timeEnd,
      timeDuration: timeMeta.timeDuration,
      hasTimestamps: timeMeta.hasTimestamps,
      segments: timeMeta.segments
    }];
  }

  const rawChunks = [];
  let currentStart = 0;

  while (currentStart < totalLength) {
    let idealEnd = currentStart + chunkSize;

    if (idealEnd >= totalLength) {
      // Reached the end: consume all remaining text to totalLength
      rawChunks.push({
        start: currentStart,
        end: totalLength,
        text: text.slice(currentStart, totalLength)
      });
      break;
    }

    // Look for natural boundary near idealEnd (within search window)
    const searchWindowStart = Math.max(currentStart + Math.floor(chunkSize * 0.65), idealEnd - 4000);
    const searchSlice = text.slice(searchWindowStart, Math.min(idealEnd + 1500, totalLength));

    let splitOffset = -1;

    // 1. Check for paragraph break (\n\n)
    const paraIndex = searchSlice.lastIndexOf('\n\n');
    if (paraIndex !== -1) {
      splitOffset = searchWindowStart + paraIndex + 2;
    } else {
      // 2. Check for sentence terminators (. , ? , ! followed by space or newline)
      const sentenceRegex = /[.?!।]\s/g;
      let match;
      let lastSentenceIndex = -1;
      while ((match = sentenceRegex.exec(searchSlice)) !== null) {
        lastSentenceIndex = match.index;
      }

      if (lastSentenceIndex !== -1) {
        splitOffset = searchWindowStart + lastSentenceIndex + 2;
      } else {
        // 3. Fallback: single newline or whitespace
        const spaceIndex = searchSlice.lastIndexOf(' ');
        if (spaceIndex !== -1) {
          splitOffset = searchWindowStart + spaceIndex + 1;
        } else {
          // Absolute fallback: cut at idealEnd
          splitOffset = idealEnd;
        }
      }
    }

    // Ensure actualEnd strictly never exceeds totalLength and advances past currentStart
    const actualEnd = Math.min(Math.max(splitOffset, currentStart + 1000), totalLength);

    rawChunks.push({
      start: currentStart,
      end: actualEnd,
      text: text.slice(currentStart, actualEnd)
    });

    if (actualEnd >= totalLength) {
      break;
    }

    // Advance currentStart with controlled overlap, ensuring strictly positive forward progress
    const nextStart = actualEnd - overlap;
    currentStart = Math.min(Math.max(nextStart, currentStart + 1000), totalLength);
  }

  const total = rawChunks.length;
  return rawChunks.map((chunk, idx) => {
    const timeMeta = helperAttachTime(chunk.start, chunk.end);
    const anchoredPromptText = timeMeta.hasTimestamps && timeMeta.segments.length > 0
      ? (formatChunkWithTimestamps(timeMeta.segments, opts.timestampIntervalSec || 35) || chunk.text)
      : chunk.text;
    return {
      index: idx,
      total: total,
      start: chunk.start,
      end: chunk.end,
      text: chunk.text,
      promptText: anchoredPromptText,
      length: chunk.text.length,
      isLast: idx === total - 1,
      timeStart: timeMeta.timeStart,
      timeEnd: timeMeta.timeEnd,
      timeDuration: timeMeta.timeDuration,
      hasTimestamps: timeMeta.hasTimestamps,
      segments: timeMeta.segments
    };
  });
}

/**
 * Creates conservative, safe sub-chunks for Local Ollama (gemma3:1b).
 * Respects the strict num_ctx: 4096 ceiling on an RTX 2050 (4GB VRAM).
 * 
 * Target size: 7,000 characters (~1,800-2,200 tokens input).
 * Leaves ~1,800 tokens for system prompt + response generation safely within 4,096 tokens.
 *
 * @param {string} parentChunkText
 * @param {object} [options]
 * @returns {Array<{ subIndex: number, totalSubs: number, text: string }>}
 */
function createOllamaSubChunks(parentChunkText, options = {}) {
  const text = (parentChunkText || '').trim();
  const subSize = options.subSize || DEFAULT_OLLAMA_SUBCHUNK_SIZE;
  const subOverlap = options.subOverlap || DEFAULT_OLLAMA_SUBCHUNK_OVERLAP;

  if (text.length <= (subSize + subOverlap)) {
    return [{
      subIndex: 0,
      totalSubs: 1,
      text: text
    }];
  }

  const subChunks = [];
  let start = 0;

  while (start < text.length) {
    let idealEnd = start + subSize;

    if (idealEnd >= text.length) {
      subChunks.push({
        subIndex: subChunks.length,
        text: text.slice(start)
      });
      break;
    }

    // Find sentence or whitespace boundary
    const searchSlice = text.slice(Math.max(start + (subSize * 0.7), idealEnd - 1000), idealEnd + 500);
    const periodIndex = searchSlice.lastIndexOf('. ');
    const spaceIndex = searchSlice.lastIndexOf(' ');

    let cut = idealEnd;
    if (periodIndex !== -1) {
      cut = Math.max(start + (subSize * 0.7), idealEnd - 1000) + periodIndex + 2;
    } else if (spaceIndex !== -1) {
      cut = Math.max(start + (subSize * 0.7), idealEnd - 1000) + spaceIndex + 1;
    }

    subChunks.push({
      subIndex: subChunks.length,
      text: text.slice(start, cut)
    });

    start = Math.max(cut - subOverlap, start + 500);
  }

  const totalSubs = subChunks.length;
  return subChunks.map((s, idx) => ({
    subIndex: idx,
    totalSubs: totalSubs,
    text: s.text
  }));
}

/**
 * Generates a safe, deterministic SHA-256 cache key for a chunk,
 * incorporating processing configuration (chunk size, overlap, model, prompt version, settings, and temporal boundaries).
 */
function generateChunkCacheKey({
  videoId,
  chunkIndex,
  chunkContent,
  modelId,
  promptVersion = PROMPT_VERSION,
  chunkSize = DEFAULT_GEMINI_CHUNK_SIZE,
  overlap = DEFAULT_GEMINI_CHUNK_OVERLAP,
  timeStart,
  timeEnd,
  temporalHash,
  language = 'english',
  options = {}
}) {
  const contentHash = crypto.createHash('sha256').update(chunkContent || '').digest('hex').slice(0, 16);
  
  // Normalize configuration payload for hashing
  const configObj = {
    chunkSize: Number(chunkSize),
    overlap: Number(overlap),
    modelId: String(modelId || 'default').toLowerCase(),
    promptVersion: String(promptVersion || PROMPT_VERSION),
    language: String(language || options.language || 'english').toLowerCase(),
    temperature: options.temperature !== undefined ? options.temperature : 0.2,
    customSettings: options.customSettings || null
  };

  // If temporal boundaries or temporalHash are present, incorporate them into the hash
  // to ensure identical text with different timestamps produces distinct cache keys.
  if (timeStart !== undefined && timeStart !== null && timeEnd !== undefined && timeEnd !== null) {
    configObj.timeStart = Number(Number(timeStart).toFixed(2));
    configObj.timeEnd = Number(Number(timeEnd).toFixed(2));
  }
  if (temporalHash) {
    configObj.temporalHash = String(temporalHash).slice(0, 16);
  }

  const configPayload = JSON.stringify(configObj);
  const configHash = crypto.createHash('sha256').update(configPayload).digest('hex').slice(0, 8);

  const safeVideoId = String(videoId || 'video').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeModelId = String(modelId || 'model').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeVer = String(promptVersion || PROMPT_VERSION).replace(/[^a-zA-Z0-9_-]/g, '_');

  return `${safeVideoId}_chk${String(chunkIndex).padStart(3, '0')}_${contentHash}_${safeModelId}_${safeVer}_cfg${configHash}`;
}

/**
 * Cache directory path resolver
 */
function getCacheDirPath(baseDir = path.join(__dirname, '../cache')) {
  const chunksDir = path.join(baseDir, 'chunks');
  if (!fs.existsSync(chunksDir)) {
    fs.mkdirSync(chunksDir, { recursive: true });
  }
  return chunksDir;
}

/**
 * Loads a chunk summary from disk cache if present and valid.
 * Guarantees incomplete, failed, or malformed entries are never accepted.
 */
function getChunkCache(baseDir, videoId, cacheKey, expectedPromptVersion = null) {
  try {
    const chunksDir = getCacheDirPath(baseDir);
    const videoDir = path.join(chunksDir, String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'));
    const filePath = path.join(videoDir, `${cacheKey}.json`);

    if (!fs.existsSync(filePath)) {
      return null;
    }

    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);

    // Strict validation: must be 'completed', have valid summary string, match cacheKey,
    // and match expectedPromptVersion when enforced
    if (
      parsed &&
      parsed.status === 'completed' &&
      typeof parsed.summary === 'string' &&
      parsed.summary.trim().length > 0 &&
      parsed.cacheKey === cacheKey &&
      (!expectedPromptVersion || !parsed.promptVersion || parsed.promptVersion === expectedPromptVersion)
    ) {
      return parsed;
    }
    return null;
  } catch (err) {
    console.warn(`[ChunkEngine] Cache read error for ${cacheKey}:`, err.message);
    return null;
  }
}

/**
 * Atomically writes a completed chunk summary to disk cache.
 * Incomplete or failed chunks are rejected.
 */
function saveChunkCache(baseDir, videoId, cacheKey, payload) {
  try {
    // Safety guard: only persist completed successful summaries
    if (!payload || payload.status !== 'completed' || !payload.summary || typeof payload.summary !== 'string') {
      console.warn(`[ChunkEngine] Rejected invalid cache write attempt for ${cacheKey} (status must be completed)`);
      return false;
    }

    const chunksDir = getCacheDirPath(baseDir);
    const videoDir = path.join(chunksDir, String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'));

    if (!fs.existsSync(videoDir)) {
      fs.mkdirSync(videoDir, { recursive: true });
    }

    const filePath = path.join(videoDir, `${cacheKey}.json`);
    const tempPath = `${filePath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const dataToSave = {
      ...payload,
      cacheKey,
      savedAt: new Date().toISOString(),
      promptVersion: payload.promptVersion || PROMPT_VERSION,
      status: 'completed'
    };

    // Atomic write prevents half-written corrupt cache files
    fs.writeFileSync(tempPath, JSON.stringify(dataToSave, null, 2), 'utf-8');
    fs.renameSync(tempPath, filePath);

    return true;
  } catch (err) {
    console.error(`[ChunkEngine] Cache write error for ${cacheKey}:`, err.message);
    return false;
  }
}

/**
 * Loads video session manifest to support resumable processing.
 * Safely handles missing, empty, or corrupted manifest files.
 */
function getVideoManifest(baseDir, videoId) {
  try {
    const chunksDir = getCacheDirPath(baseDir);
    const videoDir = path.join(chunksDir, String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'));
    const manifestPath = path.join(videoDir, 'manifest.json');

    if (!fs.existsSync(manifestPath)) {
      return null;
    }

    const raw = fs.readFileSync(manifestPath, 'utf-8');
    if (!raw || !raw.trim()) {
      console.warn(`[ChunkEngine] Manifest file is empty for ${videoId}`);
      return null;
    }

    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      console.warn(`[ChunkEngine] Manifest file is malformed for ${videoId}`);
      return null;
    }

    return parsed;
  } catch (err) {
    console.warn(`[ChunkEngine] Error reading video manifest for ${videoId}:`, err.message);
    return null;
  }
}

/**
 * Atomically updates video session manifest to prevent partial write corruption.
 */
function saveVideoManifest(baseDir, videoId, manifestData) {
  try {
    const chunksDir = getCacheDirPath(baseDir);
    const videoDir = path.join(chunksDir, String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'));

    if (!fs.existsSync(videoDir)) {
      fs.mkdirSync(videoDir, { recursive: true });
    }

    const manifestPath = path.join(videoDir, 'manifest.json');
    const tempPath = `${manifestPath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    fs.writeFileSync(tempPath, JSON.stringify({
      ...manifestData,
      updatedAt: new Date().toISOString()
    }, null, 2), 'utf-8');

    fs.renameSync(tempPath, manifestPath);
    return true;
  } catch (err) {
    console.error(`[ChunkEngine] Failed to save video manifest for ${videoId}:`, err.message);
    return false;
  }
}

/**
 * Safely clears or invalidates cached chunks and manifest for a given videoId
 * (Used when transcript content changes for the same video ID).
 */
function clearVideoCache(baseDir, videoId, userId = null) {
  try {
    const chunksDir = getCacheDirPath(baseDir);
    const safeVid = String(videoId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!safeVid) return false;

    let cleared = false;
    if (userId) {
      const prefix = `${String(userId).replace(/[^a-zA-Z0-9_-]/g, '_')}__${safeVid}`;
      const entries = fs.existsSync(chunksDir) ? fs.readdirSync(chunksDir) : [];
      for (const entry of entries) {
        if (entry === prefix || entry.startsWith(`${prefix}__`)) {
          fs.rmSync(path.join(chunksDir, entry), { recursive: true, force: true });
          cleared = true;
        }
      }
      return cleared;
    }

    const videoDir = path.join(chunksDir, safeVid);
    if (fs.existsSync(videoDir)) {
      fs.rmSync(videoDir, { recursive: true, force: true });
      cleared = true;
    }
    const entries = fs.existsSync(chunksDir) ? fs.readdirSync(chunksDir) : [];
    for (const entry of entries) {
      if (
        entry.startsWith(`${safeVid}__`) ||
        entry.endsWith(`__${safeVid}`) ||
        entry.includes(`__${safeVid}__`)
      ) {
        fs.rmSync(path.join(chunksDir, entry), { recursive: true, force: true });
        cleared = true;
      }
    }
    return cleared;
  } catch (err) {
    console.warn(`[ChunkEngine] Error clearing cache for ${videoId}:`, err.message);
    return false;
  }
}

function parseRetryDelayMs(message) {
  if (!message || typeof message !== 'string') return null;

  // Matches duration strings like "14h59m41s", "2m30s", "500ms", "retry in 42.5s", "retryDelay":"53981s", "30s"
  const hmsMatch = message.match(/\b(?:(\d+)h\s*)?(\d+)m\s*([\d.]+)s\b/i);
  if (hmsMatch) {
    const hrs = Number(hmsMatch[1]) || 0;
    const mins = Number(hmsMatch[2]) || 0;
    const secs = Number(hmsMatch[3]) || 0;
    const totalMs = (hrs * 3600 + mins * 60 + secs) * 1000;
    return Number.isFinite(totalMs) && totalMs > 0 ? Math.ceil(totalMs) : null;
  }

  const msMatch = message.match(/retry(?:Delay)?[\\"\s:=]+(\d+(?:\.\d+)?)\s*ms\b/i)
    || message.match(/^\s*(\d+(?:\.\d+)?)\s*ms\s*$/i);
  if (msMatch && msMatch[1]) {
    const val = parseFloat(msMatch[1]);
    return Number.isFinite(val) && val > 0 ? Math.ceil(val) : null;
  }

  const secMatch = message.match(/retry\s+in\s+([\d.]+)\s*s\b/i)
    || message.match(/retryDelay[\\"\s:=]+([\d.]+)\s*s\b/i)
    || message.match(/^\s*([\d.]+)\s*s\s*$/i);
  if (secMatch && secMatch[1]) {
    const val = parseFloat(secMatch[1]);
    return Number.isFinite(val) && val > 0 ? Math.ceil(val * 1000) : null;
  }

  return null;
}

/**
 * Parses and classifies API errors precisely.
 * Distinguishes 503 temporary overload, burst rate limits (429), daily quota exhaustion (429),
 * permanent model/permission errors (400/401/403/404), and request timeouts.
 */
function classifyApiError(error) {
  const errObj = (error && typeof error === 'object') ? error : {};
  const rawStatus = Number(errObj.status || errObj.statusCode || errObj?.response?.status || errObj.httpStatus || 0);
  const message = String(errObj.message || error || '');
  const code = String(errObj.code || errObj.name || '');

  const parsedStatusMatch = message.match(/"code"\s*:\s*(400|401|403|404|429|503)\b/) || message.match(/\bHTTP\s+(400|401|403|404|429|503)\b/i);
  const httpStatus = rawStatus || (parsedStatusMatch ? Number(parsedStatusMatch[1]) : 0);
  const hasKnownHttpStatus = httpStatus === 400 || httpStatus === 401 || httpStatus === 403 || httpStatus === 404 || httpStatus === 429 || httpStatus === 503;

  // 0. Request Timeout / Client Abort (check before generic message inspection)
  const isTimeout = code === 'AbortError' ||
    errObj.isTimeout === true ||
    /timed?\s*out/i.test(message) ||
    message.includes('TIMEOUT') ||
    /abort(?:ed)?/i.test(code) ||
    /request\s+aborted/i.test(message);

  if (isTimeout) {
    return {
      type: 'REQUEST_TIMEOUT',
      httpStatus: httpStatus || 504,
      retryable: true,
      suggestedWaitMs: 1500,
      reason: 'Request timed out waiting for AI response.'
    };
  }

  // 1. Check for 429 Quota / Rate Limits (explicit HTTP 429 takes strict precedence over substring noise)
  const is429 = httpStatus === 429 ||
    (!hasKnownHttpStatus && (
      /\b429\b/.test(message) ||
      message.includes('RESOURCE_EXHAUSTED') ||
      /\bquota\b/i.test(message)
    ));

  if (is429) {
    const retryDelayMs = parseRetryDelayMs(message);

    // Daily exhaustion if explicit per-day metric matches OR retryDelay is >= 120 seconds (2+ minutes)
    const hasDailySignal = message.includes('RequestsPerDay') ||
      message.includes('PerDayPerModel') ||
      message.includes('GenerateRequestsPerDay') ||
      /\bdaily\b/i.test(message) ||
      message.includes('Daily quota') ||
      (retryDelayMs !== null && retryDelayMs >= 120000);

    const isDaily = Boolean(hasDailySignal);
    const rpmRetryable = !isDaily && (retryDelayMs === null || retryDelayMs <= 20000);

    return {
      type: isDaily ? 'DAILY_QUOTA_EXHAUSTED' : 'RATE_LIMIT_429',
      httpStatus: 429,
      isDailyExhausted: isDaily,
      retryable: rpmRetryable,
      retryDelayMs,
      suggestedWaitMs: retryDelayMs !== null ? retryDelayMs : (isDaily ? null : 5000),
      reason: isDaily
        ? 'Daily free-tier request quota exhausted for this model.'
        : 'Per-minute token or request rate limit reached.'
    };
  }

  // 2. Permission / Auth / Billing Disabled (401 / 403 — permanent, never retryable)
  const isPermissionError = httpStatus === 401 ||
    httpStatus === 403 ||
    (!hasKnownHttpStatus && (
      message.includes('PERMISSION_DENIED') ||
      message.includes('API_KEY_INVALID') ||
      /api key not valid/i.test(message)
    ));

  if (isPermissionError) {
    return {
      type: 'PERMISSION_DENIED',
      httpStatus: httpStatus || 403,
      retryable: false,
      suggestedWaitMs: 0,
      reason: 'API key permission denied or invalid for this model.'
    };
  }

  // 3. Model unsupported or deprecated (404 — permanent, never retryable)
  const isModelMissing = httpStatus === 404 ||
    (httpStatus === 0 && (
      /\b404\b/.test(message) ||
      /\bnot found\b/i.test(message) ||
      /no longer available/i.test(message)
    ));

  if (isModelMissing) {
    return {
      type: 'MODEL_UNSUPPORTED',
      httpStatus: httpStatus || 404,
      retryable: false,
      suggestedWaitMs: 0,
      reason: 'Model ID is not supported or deprecated for this API key.'
    };
  }

  // 4. Invalid Request Parameters (400 — permanent, never retryable)
  const isInvalidArg = httpStatus === 400 ||
    (!hasKnownHttpStatus && message.includes('INVALID_ARGUMENT'));
  if (isInvalidArg) {
    return {
      type: 'INVALID_ARGUMENT',
      httpStatus: 400,
      retryable: false,
      suggestedWaitMs: 0,
      reason: 'Model rejected request parameters as invalid.'
    };
  }

  // 5. Check for 503 (Service Unavailable / Spikes in demand)
  const is503 = httpStatus === 503 ||
    (httpStatus === 0 && (
      /\b503\b/.test(message) ||
      message.includes('UNAVAILABLE') ||
      message.includes('high demand') ||
      message.includes('overloaded')
    ));

  if (is503) {
    return {
      type: 'TEMPORARY_503',
      httpStatus: 503,
      retryable: true,
      suggestedWaitMs: 3000,
      reason: 'Gemini model is currently experiencing high demand.'
    };
  }

  return {
    type: 'GENERAL_ERROR',
    httpStatus: httpStatus || 500,
    retryable: false,
    suggestedWaitMs: 0,
    reason: message || 'Unknown error occurred.'
  };
}

/**
 * Samples representative slices across the entire transcript so keywords appearing
 * at the beginning, middle, or end of long (>30,000 char) transcripts are captured cleanly.
 */
function sampleRepresentativeTranscriptText(safeText, maxTotalChars = 30000) {
  if (!safeText || typeof safeText !== 'string') return '';
  if (safeText.length <= maxTotalChars) return safeText;

  const sliceCount = 5;
  const sliceLen = Math.floor(maxTotalChars / sliceCount);
  const maxStart = safeText.length - sliceLen;
  const parts = [];

  for (let i = 0; i < sliceCount; i++) {
    const start = i === sliceCount - 1
      ? maxStart
      : Math.floor((i * maxStart) / (sliceCount - 1));
    parts.push(safeText.slice(start, start + sliceLen));
  }
  return parts.join('\n');
}

/**
 * Analyzes source title and lecture text to determine the academic subject domain
 * and whether executable programming code is genuinely appropriate.
 */
function analyzeSourceSubjectProfile({ title = '', text = '' } = {}) {
  const safeTitle = typeof title === 'string' ? title : '';
  const safeText = typeof text === 'string' ? text : '';
  const sampledText = sampleRepresentativeTranscriptText(safeText, 30000);
  const sample = `${safeTitle}\n${sampledText}`.toLowerCase();

  const countMatches = (patterns) => {
    let score = 0;
    for (const pat of patterns) {
      if (pat.test(sample)) score++;
    }
    return score;
  };

  const chemistryScore = countMatches([
    /\bchemistr(?:y|ies)\b/,
    /\bbiomolecule(?:s)?\b/,
    /\bcarbohydrate(?:s)?\b/,
    /\b(?:glucose|fructose|sucrose|maltose|lactose|galactose|starch|cellulose|glycogen)\b/,
    /\b(?:pentose|hexose|ribose|deoxyribose|furanose|pyranose|haworth|anomer)\b/,
    /\b(?:nucleotide(?:s)?|nucleoside(?:s)?|phosphodiester|glycosidic|nucleic acid(?:s)?)\b/,
    /\b(?:adenine|guanine|cytosine|thymine|uracil|double helix|base pair(?:ing)?)\b/,
    /\b(?:amino acid(?:s)?|peptide|polypeptide|zwitterion|denaturation|protein(?:s)?)\b/,
    /\b(?:enzyme(?:s)?|vitamin(?:s)?|hormone(?:s)?)\b/,
    /\b(?:chemical bond(?:ing)?|covalent bond|ionic bond|hydrogen bond|vsepr|hybridi[sz]ation)\b/,
    /\b(?:lewis structure|molecular orbital|dipole moment|resonance|electronegativity|valence)\b/,
    /\b(?:enthalpy|gibbs|equilibrium|le chatelier|redox|molarity|molality|stoichiometry|iupac|isomer)\b/,
    /\b(?:aldehyde|ketone|carboxylic acid|ester|amine|alkane|alkene|alkyne|polymer)\b/
  ]);

  const biologyScore = countMatches([
    /\bbiology\b/,
    /\b(?:cell membrane|organelle|mitochondria|chloroplast|ribosome|endoplasmic)\b/,
    /\b(?:mitosis|meiosis|photosynthesis|calvin cycle|krebs cycle|glycolysis|\batp\b)\b/,
    /\b(?:transcription|translation|operon|genetics|mendel|chromosome|allele|genotype|phenotype)\b/,
    /\b(?:nephron|alveoli|synapse|neuron|endocrine|physiological|physiology)\b/,
    /\b(?:ecosystem|biodiversity|taxonomy|xylem|phloem|transpiration|botany|zoology)\b/
  ]);

  const physicsScore = countMatches([
    /\bphysics\b/,
    /\b(?:kinematics|projectile motion|newton'?s law|momentum|impulse|friction|torque)\b/,
    /\b(?:angular momentum|moment of inertia|gravitation|kepler)\b/,
    /\b(?:thermodynamics|carnot|electrostatics|coulomb|gauss'?s? law|electric field)\b/,
    /\b(?:capacitance|capacitor|kirchhoff|ohm'?s? law|magnetic flux|faraday|lenz|inductance)\b/,
    /\b(?:wave optics|ray optics|refraction|snell'?s? law|diffraction|interference|photoelectric)\b/,
    /\b(?:de broglie|semiconductor|p-n junction|diode|transistor|alternating current)\b/
  ]);

  const mathematicsScore = countMatches([
    /\bmathematics\b|\bmaths?\b/,
    /\b(?:calculus|derivative|differentiation|integral|integration|antiderivative)\b/,
    /\b(?:differential equation|eigenvalue|eigenvector|vector space|linear transformation)\b/,
    /\b(?:matrices|determinant|cramer'?s? rule|gaussian elimination)\b/,
    /\b(?:probability|bayes'? theorem|permutation|combination|binomial theorem)\b/,
    /\b(?:trigonometry|logarithm|differentiability|rolle'?s? theorem|taylor series)\b/,
    /\b(?:complex number|argand|parabola|ellipse|hyperbola|laplace transform|fourier)\b/
  ]);

  const historyScore = countMatches([
    /\bhistor(?:y|ical|ian|ians)\b/,
    /\b(?:ancient|medieval|modern)\s+(?:india|world|europe|china|history)\b/,
    /\b(?:dynasty|empire|kingdom|sultanate|mughal|maurya|gupta|harappan|indus valley|mesopotamia)\b/,
    /\b(?:treaty|war|battle|rebellion|revolution|independence|colonial(?:ism)?|imperialism|renaissance)\b/,
    /\b(?:constitutional|nationalist|civil disobedience|non[- ]cooperation|cold war|world war)\b/,
    /\b(?:chronolog(?:y|ical)|timeline|century|\bbce\b|\bce\b|causes and consequences|archaeolog(?:y|ical))\b/
  ]);

  const geographyScore = countMatches([
    /\bgeograph(?:y|ical|er)\b/,
    /\b(?:plate tectonics|continental drift|earthquake|volcano|tsunami|lithosphere|mantle)\b/,
    /\b(?:monsoon|cyclone|anticyclone|atmosphere|troposphere|climate|biome|precipitation|isobar|isotherm)\b/,
    /\b(?:topography|glacier|watershed|river basin|alluvial|delta|erosion|weathering|landform)\b/,
    /\b(?:latitude|longitude|equator|tropic of cancer|hemisphere|cartography|map projection|contour line)\b/,
    /\b(?:soil profile|population density|urbanization|mineral belt|ocean current)\b/
  ]);

  // Strict CS / programming signals (avoid ambiguous English/science words like "rust", "swift", "class", "function", "heap")
  const programmingSyntaxSignals = countMatches([
    /\bpublic\s+static\s+void\b|\bsystem\.out\.print(?:ln)?\b/,
    /\bdef\s+[a-z_]\w*\s*\([^)]*\)\s*:/,
    /\b(?:arraylist|hashmap|linkedlist|collections\.deque|deque\(\)|import\s+java\.)\b/,
    /\b(?:source code|compiler|debugging|syntax error)\b/
  ]);

  const programmingLangKeywords = countMatches([
    /\bjava\b/,
    /\bpython\b(?!.*\b(?:snake|serpent|species)\b)/,
    /\bc\+\+\b|\bjavascript\b|\btypescript\b|\bkotlin\b|\bsql\b/,
    /\b(?:rust\s+(?:programming|language|code|compiler|crate|cargo)|cargo\s+build)\b/,
    /\b(?:swift\s+(?:programming|language|code|ui|xcode)|swiftui)\b/,
    /(?<!\bno\s)(?<!\bwithout\s)(?<!\bnot\s)\b(?:coding|programming|programmer)\b/
  ]);

  const explicitProgrammingLangSignals = programmingSyntaxSignals + programmingLangKeywords;

  const csAlgorithmSignals = countMatches([
    /\b(?:breadth[- ]first|depth[- ]first|\bbfs\b|\bdfs\b|dijkstra|bellman[- ]ford|kruskal|prim'?s?)\b/,
    /\b(?:data structure(?:s)?|linked list|binary tree|binary search tree|binary heap|min[- ]heap|max[- ]heap|heap sort|trie)\b/,
    /\b(?:adjacency list|adjacency matrix|spanning tree|cross edge|back edge|visited array)\b/,
    /\b(?:time complexity|space complexity|asymptotic|big[- ]?o|recursion|dynamic programming)\b/,
    /\b(?:object[- ]oriented|polymorphism|encapsulation|inheritance|multithreading)\b/
  ]);

  const programmingScore = explicitProgrammingLangSignals * 2 + csAlgorithmSignals;
  const maxNonCsScore = Math.max(
    chemistryScore,
    biologyScore,
    physicsScore,
    mathematicsScore,
    historyScore,
    geographyScore
  );

  let domain = 'general';
  const domainScores = [
    ['chemistry', chemistryScore],
    ['biology', biologyScore],
    ['physics', physicsScore],
    ['mathematics', mathematicsScore],
    ['computer_science', programmingScore],
    ['history', historyScore],
    ['geography', geographyScore]
  ].sort((a, b) => b[1] - a[1]);

  const topScore = domainScores[0][1];
  if (topScore > 0) {
    domain = domainScores[0][0];
  }

  // Detect mixed-subject lectures when secondary disciplines have clear multi-signal presence
  const detectedDomains = topScore > 0
    ? domainScores
        .filter(([name, score]) => name === domain || (score >= 2 && score >= Math.ceil(topScore * 0.4)))
        .map(([name]) => name)
    : ['general'];
  const secondaryDomains = detectedDomains.slice(1);
  const isMixedSubject = secondaryDomains.length > 0;

  // Programming code is allowed ONLY when programming/CS implementation is genuinely part of the source;
  // passing language mentions (e.g. a Chemistry/Physics analogy) must not override a stronger non-CS domain.
  const allowProgrammingCode =
    (domain === 'computer_science' && programmingScore >= 2) ||
    programmingSyntaxSignals > 0 ||
    (programmingScore >= 3 && programmingScore > maxNonCsScore);

  return {
    domain,
    detectedDomains,
    secondaryDomains,
    isMixedSubject,
    allowProgrammingCode,
    isProgramming: allowProgrammingCode,
    isStemScienceOrMath: domain === 'chemistry' || domain === 'biology' || domain === 'physics' || domain === 'mathematics',
    scores: {
      chemistry: chemistryScore,
      biology: biologyScore,
      physics: physicsScore,
      mathematics: mathematicsScore,
      computer_science: programmingScore,
      programming: programmingScore,
      history: historyScore,
      geography: geographyScore
    }
  };
}

/**
 * Generates strict, subject-aware guidance so prompts match the actual lecture discipline(s)
 * and never force programming code, diagrams, or single-subject templates where irrelevant.
 */
function buildSubjectGuidanceBlock(subjectProfile = null) {
  const profile = subjectProfile || {
    domain: 'general',
    detectedDomains: ['general'],
    secondaryDomains: [],
    isMixedSubject: false,
    allowProgrammingCode: false
  };
  const detected = Array.isArray(profile.detectedDomains) && profile.detectedDomains.length > 0
    ? profile.detectedDomains
    : [profile.domain || 'general'];

  const strictCodeBan = profile.allowProgrammingCode
    ? `CODE ELIGIBILITY (SOURCE CONTAINS PROGRAMMING/CS):
- Include programming code ONLY in topics where the teacher explicitly demonstrates code or algorithmic implementation.
- Use ONLY the programming language taught by the instructor (do NOT add random unrelated languages or software classes into non-coding concepts).
- Never force code, diagrams, or [AI-Generated Example] blocks where none are taught or helpful.`
    : `STRICT NON-PROGRAMMING SUBJECT POLICY (ZERO IRRELEVANT CODE):
- Detected Lecture Subject Domain: ${detected.map((d) => d.toUpperCase()).join(' + ')}. Programming is NOT taught in this source lecture.
- STRICTLY PROHIBITED: Do NOT generate Java, Python, C++, JavaScript, SQL, pseudocode classes, simulations, or software implementations (even inside [AI Supplementary Explanation] or [AI-Generated Example]).
- NEVER force an [AI-Generated Example], diagram, graph, table, or code where not relevant to the teacher's explanation. Add [AI Supplementary Explanation] ONLY when genuinely needed, grounded in the actual lecture transcript and available visual evidence.`;

  const domainPreferences = {
    chemistry: `CHEMISTRY SUBJECT PREFERENCES:
- Focus on chemical equations, balanced reactions, reaction mechanisms, functional groups, molecular structures, stereochemistry (e.g., D/L, $\\alpha$/$\\beta$ anomers), and LaTeX notation ($\\text{C}_5\\text{H}_{10}\\text{O}_5$).
- Use molecular comparisons and structural/reaction diagrams ONLY where genuinely relevant to explain bonding, pathways, or compounds taught in the lecture. Zero unrelated Python/Java code.`,
    biology: `BIOLOGY SUBJECT PREFERENCES:
- Focus on accurate biological terminology, labelled structures, physiological/metabolic pathways, biological cycles, and functional comparisons.
- Include labelled cycle/process diagrams ONLY where structural relationships or cycles are actually taught.`,
    physics: `PHYSICS SUBJECT PREFERENCES:
- Focus on physical laws, exact LaTeX formulas, step-by-step derivations, SI units, vector/coordinate meanings, worked numerical solutions, and graphs or ray/circuit/force diagrams where taught.`,
    mathematics: `MATHEMATICS SUBJECT PREFERENCES:
- Focus on precise definitions, formal proofs, theorems, equations, boundary/domain conditions, function/curve behavior graphs (when curve sketching or function plots are discussed), and worked algebraic/numerical examples.`,
    computer_science: `COMPUTER SCIENCE / PROGRAMMING PREFERENCES:
- Focus on algorithmic logic, dry-run state traces, complexity bounds, relevant lecture-taught programming code, and verified/traced expected outputs.
- Use flowcharts or graph/tree diagrams ONLY when explaining control flow, architectures, or data structures taught in the lecture.`,
    history: `HISTORY SUBJECT PREFERENCES:
- Focus on chronological timelines, verified dates/periods, historical events, key figures/movements/treaties, and clear cause-and-consequence relationships grounded in the lecture.
- Prefer chronological timeline tables or structured cause/consequence comparisons when helpful; never force science graphs or programming code.`,
    geography: `GEOGRAPHY SUBJECT PREFERENCES:
- Focus on spatial patterns/map regions, physical and human geographical processes (e.g., tectonics, monsoon, landforms, climate, demographics), cross-section/cycle explanations, and graphs/tables when data or cycles are taught. Never inject programming code.`,
    general: `SUBJECT-FAITHFUL CONTENT PREFERENCES:
- Keep all explanations, terminology, and optional visuals strictly faithful to the lecture's own discipline. Rely on the actual transcript and available visual evidence without forcing code, diagrams, or unrelated templates.`
  };

  const primaryBlock = domainPreferences[profile.domain] || domainPreferences.general;
  const secondaryBlocks = (profile.secondaryDomains || [])
    .filter((d) => d !== profile.domain && domainPreferences[d])
    .map((d) => domainPreferences[d]);

  const mixedNotice = profile.isMixedSubject
    ? `\nMIXED-SUBJECT LECTURE GUIDANCE:\n- This lecture spans multiple disciplines (${detected.join(' + ')}). Do NOT force a single-subject template; apply each subject's conventions naturally to the parts of the lecture where that topic belongs, keeping non-programming topics free of unrelated code.\n`
    : '';

  return `${strictCodeBan}${mixedNotice}\n${[primaryBlock, ...secondaryBlocks].join('\n\n')}`;
}

/**
 * Resolves linguistic and language instructions based on the requested language ('english' vs 'hinglish')
 * and optional subjectProfile for domain-appropriate notation, diagrams, and code rules.
 */
function getLanguageInstructions(language = 'english', options = {}) {
  const normLang = String(language || 'english').toLowerCase().trim();
  const isHinglish = normLang === 'hinglish';
  const subjectProfile = options?.subjectProfile || null;
  const domain = subjectProfile?.domain || null;
  const allowProgrammingCode = subjectProfile ? Boolean(subjectProfile.allowProgrammingCode) : null;

  const mathAndNotationRule = (allowProgrammingCode === false)
    ? `6. SCIENTIFIC & MATHEMATICAL NOTATION: Format standalone equations and chemical/physical reactions in clean LaTeX blocks ($$...$$ on its own line) and inline expressions/formulas in $...$. Preserve exact instructor notation, symbols, units, stoichiometry, charges, and reaction conditions. Show intermediate derivation steps taught by the instructor without forcing software or CS complexity notation.`
    : `6. MATHEMATICAL FORMULAS & COMPLEXITY: Format standalone equations in clean LaTeX blocks ($$...$$ on its own line) and inline expressions in $...$. Preserve exact instructor notation ($v_0$, $w$, $u$, $S$, $E$, $Q$, $N$, chemical/scientific symbols). When algorithmic complexity or stack/queue states are taught in CS lectures, represent empty stacks/queues strictly as \`[]\` or $\\emptyset$ (never write \`[∅]\`) and distinguish $\\mathcal{O}(V+E)$ (Adjacency List), sparse $\\mathcal{O}(V)$, and dense/matrix $\\mathcal{O}(V^2)$ accurately without falsely claiming dense graphs run in linear $O(V)$ time.`;

  const codeRule = (allowProgrammingCode === false)
    ? `7. NO IRRELEVANT CODE BLOCKS: Because this is a non-programming ${domain || 'academic'} lecture, DO NOT generate Java, Python, C++, JavaScript, or programming simulation code anywhere in the notes, [AI Supplementary Explanation], or [AI-Generated Example]. Use subject-authentic chemical equations, molecular structures, biological processes, mathematical derivations, or worked numericals instead.`
    : `7. CODE IMPLEMENTATIONS (ONLY WHEN EXPLICITLY TAUGHT): Generate programming code blocks ONLY when programming is explicitly taught in the lecture, the source contains relevant code examples, or the topic genuinely requires executable code. Strictly DO NOT invent Java, Python, or programming simulations for Chemistry, Biology, Physics, Mathematics, or non-programming subjects. When code IS explicitly taught, provide complete, syntactically correct code blocks with language tags (e.g., \`\`\`java, \`\`\`python), explicit assignment operators (\`=\`), matching adjacency lists where graph traversals are taught, and step-traced output comments (\`// Expected Output:\` or \`# Expected Output:\`) without truncating (\`// ...\`).`;

  const diagramRule = (allowProgrammingCode === false)
    ? `8. DIAGRAMS & VISUALS (ONLY WHEN RELEVANT): Include a Mermaid diagram (\`\`\`mermaid\\n%% title: <Descriptive Title>\\nflowchart TD\\n...\\n\`\`\`) ONLY when structural, reaction, spatial, chronological, or biological process relationships are genuinely helpful and supported by the lecture transcript or available visual evidence (skip diagrams completely if not relevant). Never invent unsupported graphs or include timestamps/UI labels in diagrams.`
    : `8. DIAGRAMS & TOPOLOGIES (ONLY WHEN RELEVANT): Use valid Mermaid syntax (\`\`\`mermaid\\n%% title: <Descriptive Title>\\ngraph TD\\n...\\n\`\`\`) ONLY when structural, algorithmic, or domain process relationships are explicitly supported by the transcript or visual evidence (do NOT force diagrams on purely descriptive sections). When graph/tree traversal algorithms are taught, use circular nodes (\`1((1))\`) and undirected edges (\`---\`) for undirected graphs/trees (reserve boxes \`[...]\` and \`-->\` for directed graphs/flowcharts), and for BFS/DFS Spanning Trees show dotted Cross Edges (\`-.-|Cross Edge|\`) and dotted Back Edges (\`-.->|Back Edge|\`) distinct from solid tree edges (\`---\`). Never include video timestamps or UI labels in diagrams, and never claim an AI diagram is the teacher's drawing.`;

  const tablesRule = (allowProgrammingCode === false)
    ? `9. TABLES & COMPARISONS (ONLY WHEN RELEVANT): Use clean Markdown tables ONLY when comparing concepts, compounds, reactions, historical events/timelines, geographical regions, biological structures, or derivation/numerical cases taught in the lecture (do NOT invent forced tables). Ensure well-formed \`**bold**\` Markdown without stray asterisks (\`*:\`).`
    : `9. TABLES & STRUCTURED TRACES (ONLY WHEN RELEVANT): Use clean Markdown tables for lecture dry runs, algorithm comparisons, or multi-case comparisons taught in the source (do NOT force tables where nothing is compared). Wrap short state/sequence expressions in backticks where helpful and ensure well-formed \`**bold**\` Markdown without stray asterisks (\`*:\`).`;

  if (isHinglish) {
    return {
      language: 'hinglish',
      isHinglish: true,
      subjectProfile,
      extractionRules: `NATURAL CLASSROOM WRITING & LINGUISTIC RULES (HINGLISH):
1. LINGUISTIC STYLE: Explain all concepts in natural, conversational Hinglish using ONLY the Roman English alphabet (strictly NO Devanagari, Urdu, or Arabic script). Use natural, simple classroom Hindi phrasing (e.g. "Is concept ko samajhne ke liye...", "Ye structure / reaction aise kaam karta hai...").
2. TECHNICAL ACCURACY: Keep ALL domain technical terms, chemical/biological names, physical quantities, theorems, programming terms (only in CS lectures), variables, formulas, and equations in 100% standard English.${allowProgrammingCode === false ? '' : ' (e.g., for CS lectures: "Breadth-First Search", "Depth-First Search", "Queue", "Stack", "Adjacency List", "Visited Array", "Time Complexity", "Spanning Tree").'}
3. NATURAL CLASSROOM STYLE: Avoid robotic literal translations, unnatural sentences, or pure English phrasing outside of technical terms. Write with the directness and clarity of a top student's classroom notes. Avoid repetitive AI transitional clichés. Dive straight into the core intuition and mechanism.
4. COHESIVE PARAGRAPHS: Write in cohesive, well-developed explanatory paragraphs (2–4 sentences per concept). Integrate the instructor's classroom intuition, board work, and mental models directly into the prose.
5. BULLET POINTS: Use bullet points ONLY for genuine lists, multi-step processes/reactions, property enumerations, or boundary conditions. DO NOT turn continuous explanations into fragmented bullet lists.
${mathAndNotationRule}
${codeRule}
${diagramRule}
${tablesRule}`,
      synthesisLanguageRule: `7. LANGUAGE & PEDAGOGY:
   - Maintain natural, engaging Roman-script Hinglish (strictly NO Devanagari, Urdu, or Arabic script).
   - Keep all domain terminology, formulas, and lecture-relevant implementations in 100% standard English.`,
      overviewInstruction: `A concise, student-friendly introductory section in Roman-script Hinglish explaining the foundational context, motivation, prerequisites, and what the entire lecture covers.`,
      intermediateLanguageRule: `4. MAINTAIN LABELS & SCRIPT:
   - Retain [Lecture Content], [AI Supplementary Explanation], and [AI-Generated Example] tags (do NOT force supplementary explanations or examples where none are needed).
   - Write in Roman-script Hinglish only (NO Devanagari). Technical terms in English.
   - Do NOT include decorative emojis in headings.`
    };
  }

  return {
    language: 'english',
    isHinglish: false,
    subjectProfile,
    extractionRules: `NATURAL CLASSROOM WRITING & LINGUISTIC RULES (ENGLISH):
1. LINGUISTIC STYLE: Write the entire study notes in clear, authoritative, university-grade academic English.
2. TECHNICAL ACCURACY: Preserve all subject-specific technical terms, chemical/biological nomenclature, physical laws, mathematical theorems, variables, formulas, and (only when taught) programming identifiers with full academic rigor.${allowProgrammingCode === false ? '' : ' (e.g., for CS lectures: "Breadth-First Search", "Depth-First Search", "Queue", "Stack", "Adjacency List", "Visited Array", "Time Complexity", "Spanning Tree").'}
3. NATURAL PEDAGOGICAL EXPLANATION: Explain complex concepts with clarity and pedagogical depth, as in a definitive digital textbook. Provide thorough, complete explanations rather than brief summaries. Avoid robotic phrasing or repetitive AI transitional clichés. Dive straight into the core intuition and mechanism.
4. COHESIVE PARAGRAPHS: Write in cohesive, well-developed explanatory paragraphs (2–4 sentences per concept). Integrate the instructor's classroom intuition, board work, and mental models directly into the prose.
5. BULLET POINTS: Use bullet points ONLY for genuine lists, multi-step processes/reactions, property enumerations, or boundary conditions. DO NOT turn continuous explanations into fragmented bullet lists.
${mathAndNotationRule}
${codeRule}
${diagramRule}
${tablesRule}`,
    synthesisLanguageRule: `7. LANGUAGE & PEDAGOGY:
   - Write entirely in clear, authoritative, university-grade academic English.
   - Retain 100% of all domain terminology, formulas, equations, and lecture-relevant implementations.`,
    overviewInstruction: `A concise, student-friendly introductory section in clear English explaining the foundational context, motivation, prerequisites, and what the entire lecture covers.`,
    intermediateLanguageRule: `4. MAINTAIN LABELS & SCRIPT:
   - Retain [Lecture Content], [AI Supplementary Explanation], and [AI-Generated Example] tags (do NOT force supplementary explanations or examples where none are needed).
   - Write in clear, authoritative English. Technical terms preserved in English.
   - Do NOT include decorative emojis in headings.`
  };
}

/**
 * Builds the Deep Chapter Dossier Extraction prompt (Phase 9B Deep Lecture Reconstruction).
 * Demands detailed educational documentation instead of brief summary bullets.
 * Instructs the AI to reconstruct every substantive topic taught by the instructor.
 */
function buildChunkExtractionPrompt(chunkText, chunkIndex, totalChunks, previousTopicContext = '', language = 'english', videoTitle = '', options = {}) {
  const subjectProfile = (options && options.subjectProfile)
    || analyzeSourceSubjectProfile({ title: videoTitle, text: chunkText });
  const langConfig = getLanguageInstructions(language, { subjectProfile });
  const subjectBlock = buildSubjectGuidanceBlock(subjectProfile);

  const fidelityLine = subjectProfile.allowProgrammingCode
    ? '- Prioritize actual teacher explanations, board work, dry runs, exact traversal/execution sequences, and classroom ordering based on the transcript and any available visual evidence. When graph/adjacency dry runs are taught, keep neighbor ordering consistent.'
    : '- Prioritize actual teacher explanations, board/slide work, timelines, geographical processes, chemical/molecular structures, equations, derivations, biological cycles, and classroom sequence based strictly on the transcript and any available visual evidence.';

  const examplesLine = subjectProfile.allowProgrammingCode
    ? '[EXAMPLES]: List all practical examples, numerical problems, worked problems, or lecture-taught code snippets (one per line, or "None"; do not invent code if none was taught)'
    : '[EXAMPLES]: List all worked examples, historical/geographical cases, chemical reactions, structural demonstrations, or numerical problems taught in the lecture (one per line, or "None"; never invent programming code)';

  const subtopicAssets = subjectProfile.allowProgrammingCode
    ? '(Explain the concept thoroughly in natural paragraphs grounded in the transcript/visuals. Include formulas, tables, diagrams, or lecture-taught code blocks ONLY where relevant — never force unused artifacts).'
    : '(Explain the concept thoroughly in natural paragraphs grounded in the transcript/visuals. Include subject-appropriate formulas, timelines, geographical processes, structural/process diagrams, tables, or worked examples ONLY where relevant — zero unrelated programming code).';

  return `You are an elite academic educator and master student creating a comprehensive Chapter Dossier for Chapter ${chunkIndex + 1} of ${totalChunks} of an academic lecture${videoTitle ? ` ("${videoTitle}")` : ''}.

CRITICAL INSTRUCTION: DO NOT PRODUCE A CONDENSED SUMMARY OR HIGH-LEVEL OUTLINE.
Your objective is full educational reconstruction: explain everything the instructor teaches so a student can master the lecture concepts directly from these study notes.

${subjectBlock}

${langConfig.extractionRules}

LECTURE FIDELITY & SOURCE ATTRIBUTION:
${fidelityLine}
- Ordinary lecture content is the default baseline. Label material directly from the transcript as [Lecture Content] where provenance distinction is necessary.
- If and ONLY if an incomplete lecture point genuinely needs brief background clarification, keep it concise (at most 1–2 paragraphs), clearly label it as [AI Supplementary Explanation], and stay 100% inside the lecture's own subject (never introduce programming code into non-programming subjects).
- NEVER force an example into every supplementary explanation or topic. Include [AI-Generated Example] ONLY when strictly helpful and faithful to the subject (e.g., chemical structure/equation for Chemistry, biological pathway for Biology, worked numerical/derivation for Physics/Math).
- ZERO FABRICATION: Never claim an AI-generated example or diagram was demonstrated by the teacher. Never invent missing lecture facts.
- TIMESTAMP ANCHORS: Whenever [MM:SS] or [HH:MM:SS] markers appear in the transcript below, preserve accurate [MM:SS] citations next to major section/subtopic headings or key examples so students can jump back to the exact lecture moment.${previousTopicContext && String(previousTopicContext).trim() ? `\n\nCONTINUITY FROM PREVIOUS CHAPTER:\nThe immediately preceding chapter covered: ${String(previousTopicContext).trim()}.\nConnect continuing derivations, reactions, proofs, or algorithms smoothly without skipping foundational definitions or repeating earlier chapters verbatim.` : ''}

STRUCTURE & FORMAT OF OUTPUT:
Provide your response with two clearly labeled parts:

=== INVENTORY ===
[TOPICS]: List all substantive subtopic names covered in this chapter (comma-separated in English)
[DEFINITIONS]: List all key terms defined with precise meaning (one per line: Term: Definition)
[FORMULAS]: List all chemical/mathematical formulas, equations, or rules (one per line, or "None")
${examplesLine}

=== SECTION_NOTES ===
## Chapter ${chunkIndex + 1}: [Specific Chapter Title in English]

For each distinct topic or concept taught in this chapter:

### [Specific Subtopic Title in English]
${subtopicAssets}

YouTube Transcript Section:
${chunkText}`;
}

/**
 * Builds the Master Synthesis Prompt for Stage 2 (Phase 9B Deep Lecture Reconstruction).
 * Enforces non-destructive stitching, topic preservation, and eliminates lossy summarization.
 */
function buildMasterSynthesisPrompt(combinedChunkSummaries, videoTitle = 'Lecture Study Notes', language = 'english', options = {}) {
  let effectiveTitle = videoTitle;
  let effectiveSummaries = combinedChunkSummaries;
  let suppliedProfile = options && options.subjectProfile ? options.subjectProfile : null;
  if (combinedChunkSummaries && typeof combinedChunkSummaries === 'object' && !Array.isArray(combinedChunkSummaries)) {
    effectiveTitle = combinedChunkSummaries.videoTitle || videoTitle;
    if (!suppliedProfile && combinedChunkSummaries.subjectProfile) {
      suppliedProfile = combinedChunkSummaries.subjectProfile;
    }
    effectiveSummaries = JSON.stringify(combinedChunkSummaries.chunkExtractions || combinedChunkSummaries);
  }

  const subjectProfile = suppliedProfile
    || analyzeSourceSubjectProfile({ title: effectiveTitle, text: effectiveSummaries });
  const langConfig = getLanguageInstructions(language, { subjectProfile });
  const subjectBlock = buildSubjectGuidanceBlock(subjectProfile);

  const assetLine = subjectProfile.allowProgrammingCode
    ? '- Complete code implementations ONLY where programming was taught in the lecture (with language tags and expected output traces, never truncated).'
    : `- Subject-authentic molecular structures, balanced chemical equations, biological diagrams, derivations, and worked numericals (strictly NO invented Java/Python/C++ code in this ${subjectProfile.domain} lecture).`;

  const bodyAssetsNote = subjectProfile.allowProgrammingCode
    ? '(Stitch together ALL chapter subtopics sequentially in chronological order. Preserve all subtopics, detailed paragraphs, formulas, diagrams, tables, examples, and lecture-taught code blocks).'
    : '(Stitch together ALL chapter subtopics sequentially in chronological order. Preserve all subtopics, detailed paragraphs, chemical/mathematical formulas, diagrams, tables, and worked examples without adding programming code).';

  const summaryTableGuidance = subjectProfile.domain === 'computer_science' && !subjectProfile.isMixedSubject
    ? 'When multiple algorithms or strategies are compared in the lecture (such as BFS vs. DFS), replace repetitive prose with a concise Markdown comparison table covering Data Structures, Tree Traversal Equivalents, Edge Classifications (e.g., Cross Edges vs. Back Edges), Backtracking / Expansion Behavior, and Time & Space Complexity ($\\mathcal{O}(V+E)$ vs. $\\mathcal{O}(V)$ sparse vs. $\\mathcal{O}(V^2)$ matrix/dense), followed by brief non-repetitive exam revision takeaways.'
    : 'When multiple concepts, compounds, reactions, biological processes, physical laws, theorems, historical events/timelines, geographical regions, or mixed-discipline frameworks are compared in the lecture, include a concise Markdown comparison table tailored strictly to the taught subject(s) (do NOT invent a forced table if nothing is compared and do NOT insert unrelated CS complexity or programming tables), followed by brief high-yield exam revision takeaways.';

  return `You are a master academic editor and educator compiling definitive, university-grade study notes by assembling sequentially extracted lecture chapter dossiers.

${subjectBlock}

CRITICAL NON-DESTRUCTIVE SYNTHESIS RULES:
1. NON-DESTRUCTIVE COMPILATION:
   DO NOT CONDENSE OR SUMMARIZE AWAY TECHNICAL EXPLANATIONS. Retain 100% of the academic depth, proofs, equations, derivations, diagrams, tables, and lecture-grounded worked examples.
2. PRESERVE EVERY SUBSTANTIVE TOPIC IN LECTURE SEQUENCE:
   - Retain every substantive topic and subtopic heading in the original chronological sequence taught by the instructor.
   - Preserve detailed 2-4 sentence explanatory paragraphs. Do NOT reduce comprehensive paragraphs into 1-line bullet points.
3. PRESERVE ALL TECHNICAL ACADEMIC ASSETS:
   ${assetLine}
   - All LaTeX formulas/equations ($$...$$ for display block, $...$ for inline) with intermediate derivations intact.
   - All valid Mermaid diagrams (\`\`\`mermaid) and Markdown comparison/trace tables.
   - All definition terms and memory anchors.
4. NATURAL TRANSITIONS & BOUNDARY DEDUPLICATION:
   - Smoothly merge duplicate boundary chatter and redundant chunk introductions/conclusions caused by sliding window overlap.
   - Remove duplicate greetings and repetitive section restarts without losing technical substance.
5. CLEAN DOCUMENT STRUCTURE:
   - Structure notes into 3 core sections: Title (#), Overview, Lecture Topics, and Summary.
   - Avoid creating duplicate glossary, formula, and summary sections when their information is already thoroughly covered in the lecture body. Consolidate high-yield revision points into "Summary & Key Takeaways".
   - Do NOT include decorative emojis or icons in any headings.
6. SOURCE ATTRIBUTION & ZERO FABRICATION:
   - Maintain [Lecture Content], [AI Supplementary Explanation], [AI-Generated Example], [Visual Evidence], and [Companion Slide] labels.
   - Do NOT force an example into every supplementary explanation or synthesize irrelevant programming code for non-programming topics.
   - ZERO FABRICATION: Retain strict origin tags; never present an AI-generated example or diagram as a teacher demonstration.
${langConfig.synthesisLanguageRule}

SOURCE CHAPTER DOSSIERS:
${effectiveSummaries}

STRUCTURE OF MASTER STUDY GUIDE:
# ${effectiveTitle}

## Overview
${langConfig.overviewInstruction}

## Lecture Topics & Detailed Notes
${bodyAssetsNote}

### [Subtopic 1 Title in English]
...

### [Subtopic 2 Title in English]
...
(Include every single subtopic from the dossiers without omission).

## Summary & Key Takeaways
${summaryTableGuidance} Avoid duplicating explanations already covered in the lecture body.`;
}

/**
 * Builds the Intermediate Module Reducer prompt (Phase 9B Non-Destructive Consolidation).
 * Consolidates chapter dossiers without deleting technical explanations, formulas, code, or examples.
 */
function buildIntermediateModulePrompt(moduleSummaries, partIndex, totalParts, language = 'english', videoTitle = '', options = {}) {
  const subjectProfile = (options && options.subjectProfile)
    || analyzeSourceSubjectProfile({ title: videoTitle, text: moduleSummaries });
  const langConfig = getLanguageInstructions(language, { subjectProfile });
  const subjectBlock = buildSubjectGuidanceBlock(subjectProfile);

  const codePreserveLine = subjectProfile.allowProgrammingCode
    ? '- Keep all lecture-taught code blocks with expected outputs (do not invent unrelated code).'
    : '- Strictly DO NOT generate or introduce Java, Python, or programming code into this non-programming subject.';

  return `You are an academic textbook editor compiling Module ${partIndex} of ${totalParts} of lecture dossiers for a definitive master study guide.

${subjectBlock}

CRITICAL INSTRUCTION: NON-DESTRUCTIVE CONSOLIDATION.
DO NOT shorten, condense, or omit technical explanations. Your goal is to eliminate duplicate boundary chatter while preserving 100% of the academic depth, equations, diagrams, and examples.

PRESERVATION RULES:
1. PRESERVE ALL SUBSTANTIVE SUBTOPICS:
   - Keep every subtopic heading and its full detailed explanatory paragraphs.
   - Do NOT convert comprehensive paragraphs into terse bullet points.
2. PRESERVE ALL EQUATIONS, DIAGRAMS & TABLES:
   ${codePreserveLine}
   - Keep all LaTeX equations ($$...$$ and $...$).
   - Keep all Mermaid diagrams and Markdown tables.
3. REMOVE ONLY BOUNDARY OVERLAP CHATTER:
   - Merge repeated introductory/transitional statements caused by sliding chunk overlap.
${langConfig.intermediateLanguageRule}

SOURCE CHAPTER DOSSIERS:
${moduleSummaries}`;
}

/**
 * Hierarchical Tree-based Reduction for large transcripts.
 * Groups chapter summaries into sequential batches and reduces them in levels
 * until the combined length comfortably fits within the model context limit.
 * Preserves chronological sequence, topic relationships, and handles failures safely.
 */
async function reduceSummariesHierarchically(chunkResults, executorFn, options = {}) {
  const maxInputChars = options.maxInputChars || 50000;
  const batchSize = Math.max(2, options.batchSize || 3);
  const maxLevels = options.maxLevels || 2;

  // Initial combined summaries in exact chronological order
  let currentItems = chunkResults.map((r, i) => ({
    label: `Chapter ${i + 1}`,
    text: r.sectionNotes || r.summary || ''
  }));

  let combined = currentItems.map(item => `### ${item.label}\n${item.text}`).join('\n\n---\n\n');

  // Direct synthesis when chunks <= 3 AND combined summary length <= maxInputChars (50,000)
  // Hierarchical reduction triggers when chunks > 3 OR combined summary length > maxInputChars
  if (combined.length <= maxInputChars && chunkResults.length <= 3) {
    return {
      combinedSummaries: combined,
      reductionPerformed: false,
      levelsCount: 0
    };
  }

  // Explicitly identify and report the exact reduction trigger(s)
  const triggers = [];
  if (chunkResults.length > 3) {
    triggers.push(`chunk count (${chunkResults.length} chunks > 3 chunk direct limit)`);
  }
  if (combined.length > maxInputChars) {
    triggers.push(`character count (${combined.length} chars > ${maxInputChars} chars limit)`);
  }
  const triggerReason = triggers.join(' and ');

  console.log(`[Hierarchical Reduction] Triggered by ${triggerReason}. Input size: ${combined.length} chars across ${chunkResults.length} chunks. Starting tree reduction...`);

  let currentLevel = 0;

  while ((combined.length > maxInputChars || currentItems.length > 3) && currentLevel < maxLevels && currentItems.length > 2) {
    currentLevel++;
    console.log(`[Hierarchical Reduction] Executing Level ${currentLevel} reduction (items: ${currentItems.length}, batch size: ${batchSize})...`);

    const nextItems = [];
    const totalBatches = Math.ceil(currentItems.length / batchSize);

    for (let b = 0; b < currentItems.length; b += batchSize) {
      const batch = currentItems.slice(b, b + batchSize);
      const batchPartIdx = Math.floor(b / batchSize) + 1;
      const batchNotes = batch.map(it => `### ${it.label}\n${it.text}`).join('\n\n');

      let reducedText;
      try {
        reducedText = await executorFn(batchNotes, batchPartIdx, totalBatches);
        if (!reducedText || typeof reducedText !== 'string' || reducedText.trim().length < 50) {
          console.warn(`[Hierarchical Reduction] Level ${currentLevel} Part ${batchPartIdx} returned empty/short response. Falling back to unreduced batch notes.`);
          reducedText = batchNotes;
        }
      } catch (err) {
        console.warn(`[Hierarchical Reduction] Level ${currentLevel} Part ${batchPartIdx} failed: ${err.message}. Gracefully using unreduced batch notes.`);
        reducedText = batchNotes;
      }

      nextItems.push({
        label: `Module ${batchPartIdx} (Covering ${batch[0].label} to ${batch[batch.length - 1].label})`,
        text: reducedText.trim()
      });
    }

    currentItems = nextItems;
    combined = currentItems.map(item => `### ${item.label}\n${item.text}`).join('\n\n---\n\n');
    console.log(`[Hierarchical Reduction] Level ${currentLevel} complete. New combined length: ${combined.length} chars across ${currentItems.length} modules.`);
  }

  return {
    combinedSummaries: combined,
    reductionPerformed: true,
    levelsCount: currentLevel
  };
}

/**
 * Safely constructs structured study notes directly from completed chunk section notes
 * in case AI synthesis fails completely or returns empty/malformed response.
 * Guarantees zero dropped topics and zero crashes.
 */
function generateFallbackConsolidatedNotes(chunkResults, videoTitle = 'Lecture Study Notes') {
  const sections = [];
  const allDefinitions = [];
  const allFormulas = [];
  const allExamples = [];

  for (let i = 0; i < chunkResults.length; i++) {
    const chunk = chunkResults[i];
    sections.push(`### Chapter ${i + 1}: Lecture Section ${i + 1}\n${chunk.sectionNotes || chunk.summary || ''}`);

    if (chunk.inventory) {
      if (Array.isArray(chunk.inventory.definitions)) {
        allDefinitions.push(...chunk.inventory.definitions);
      }
      if (Array.isArray(chunk.inventory.formulas)) {
        allFormulas.push(...chunk.inventory.formulas);
      }
      if (Array.isArray(chunk.inventory.examples)) {
        allExamples.push(...chunk.inventory.examples);
      }
    }
  }

  const defsList = allDefinitions.length > 0
    ? allDefinitions.map(d => `- **${d.split(':')[0].trim()}**: ${d.split(':').slice(1).join(':').trim() || 'Defined in lecture.'}`).join('\n')
    : '- Core definitions and key terms are detailed in the topic explanations above.';

  const formulasList = allFormulas.length > 0
    ? allFormulas.map(f => `- ${f}`).join('\n')
    : '';

  const examplesList = allExamples.length > 0
    ? allExamples.map(e => `- ${e}`).join('\n')
    : '';

  return `# ${videoTitle}

## Overview
Comprehensive study notes covering all lecture chapters in chronological sequence. Detailed topic explanations, derivations, and examples are organized below.

## Lecture Topics & Detailed Notes
${sections.join('\n\n')}

## Summary & Key Takeaways
### Core Definitions
${defsList}
${formulasList ? `\n### Formula & Complexity Reference\n${formulasList}` : ''}
${examplesList ? `\n### Practical Walkthroughs & Examples\n${examplesList}` : ''}
- All concepts and algorithms from the lecture have been consolidated chronologically. Regularly review definitions and complexity formulas for exam and interview preparation.`;
}

/**
 * Splits a comma-separated string while respecting parentheses, brackets, and braces.
 * Ensures commas inside parentheses (e.g. "Degree of a Node (In-degree, Out-degree)")
 * are not treated as topic delimiters.
 */
function splitByTopLevelCommas(inputStr) {
  if (!inputStr || typeof inputStr !== 'string') return [];

  const tokens = [];
  let currentToken = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < inputStr.length; i++) {
    const char = inputStr[i];

    if (char === '(') parenDepth++;
    else if (char === ')') {
      if (parenDepth > 0) parenDepth--;
    } else if (char === '[') bracketDepth++;
    else if (char === ']') {
      if (bracketDepth > 0) bracketDepth--;
    } else if (char === '{') braceDepth++;
    else if (char === '}') {
      if (braceDepth > 0) braceDepth--;
    }

    if (char === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const trimmed = currentToken.trim();
      if (trimmed) tokens.push(trimmed);
      currentToken = '';
    } else {
      currentToken += char;
    }
  }

  const lastTrimmed = currentToken.trim();
  if (lastTrimmed) tokens.push(lastTrimmed);

  return tokens;
}

/**
 * Returns true only when an extracted inventory item is an actual "none"/"N/A" placeholder
 * rather than a valid technical term containing the substring "none" (e.g. "Nonelectrolyte").
 */
function isNonePlaceholder(item) {
  if (!item || typeof item !== 'string') return true;
  const normalized = item
    .replace(/^[*_`\[\s\-•.]+|[*_`\]\s.]+$/g, '')
    .trim()
    .toLowerCase();
  if (!normalized) return true;

  const placeholderRegex = /^(?:none|n\/?a|nil|nothing|null|not\s+(?:applicable|mentioned|taught|present|available|specified)|no\s+(?:definitions?|formulas?|examples?|topics?))(?:\s+(?:mentioned|taught|present|applicable|found|explicitly|given|available|here))?$/;
  if (placeholderRegex.test(normalized)) return true;

  // Also check if a "Label: None" item has an empty/none body
  const colonIdx = normalized.indexOf(':');
  if (colonIdx !== -1) {
    const body = normalized.slice(colonIdx + 1).replace(/^[*_`\[\s\-•.]+|[*_`\]\s.]+$/g, '').trim();
    if (!body || placeholderRegex.test(body)) return true;
  }

  return false;
}

/**
 * Extracts structured inventory metadata from a chunk extraction output.
 */
function extractInventoryFromSummary(rawText) {
  const result = {
    topics: [],
    definitions: [],
    formulas: [],
    examples: [],
    sectionNotes: ''
  };

  if (!rawText) return result;

  const inventoryMatch = rawText.match(/===\s*INVENTORY\s*===([\s\S]*?)(?====\s*SECTION_NOTES\s*===|$)/i);
  const notesMatch = rawText.match(/===\s*SECTION_NOTES\s*===([\s\S]*)$/i);

  if (notesMatch) {
    result.sectionNotes = notesMatch[1].trim();
  } else if (inventoryMatch) {
    // Strip leaked === INVENTORY === metadata when === SECTION_NOTES === marker was omitted
    const afterInventory = rawText.slice(inventoryMatch.index + inventoryMatch[0].length).trim();
    if (afterInventory) {
      result.sectionNotes = afterInventory;
    } else {
      const headingInBody = rawText.search(/\n#{1,3}\s+/);
      result.sectionNotes = headingInBody !== -1 ? rawText.slice(headingInBody).trim() : '';
    }
  } else {
    result.sectionNotes = rawText.trim();
  }

  if (inventoryMatch) {
    let invText = inventoryMatch[1];
    // If === SECTION_NOTES === was omitted and markdown headings follow inventory tags, bound invText before the heading
    if (!notesMatch) {
      const headingIdx = invText.search(/\n#{1,3}\s+/);
      if (headingIdx !== -1) {
        if (!result.sectionNotes) {
          result.sectionNotes = invText.slice(headingIdx).trim();
        }
        invText = invText.slice(0, headingIdx);
      }
    }

    // Extract topics (supports both comma-separated and multi-line bulleted lists)
    const topicsMatch = invText.match(/\[TOPICS\]:\s*([\s\S]*?)(?=\n\s*\[(?:DEFINITIONS|FORMULAS|EXAMPLES)\]:|$)/i);
    if (topicsMatch) {
      const rawTopics = [];
      for (const line of topicsMatch[1].split('\n')) {
        const cleanedLine = line.replace(/^[•\-\*]|\d+\.\s*/, '').trim();
        if (!cleanedLine) continue;
        for (const tok of splitByTopLevelCommas(cleanedLine)) {
          if (!isNonePlaceholder(tok)) {
            rawTopics.push(tok);
          }
        }
      }
      result.topics = rawTopics;
    }

    const parseInvLines = (blockText) =>
      blockText
        .split('\n')
        .map(line => line.replace(/^[•\-\*]\s*/, '').trim())
        .filter(line => !isNonePlaceholder(line));

    // Extract definitions
    const defsMatch = invText.match(/\[DEFINITIONS\]:\s*([\s\S]*?)(?=\[FORMULAS\]:|\[EXAMPLES\]:|$)/i);
    if (defsMatch) {
      result.definitions = parseInvLines(defsMatch[1]);
    }

    // Extract formulas
    const formulasMatch = invText.match(/\[FORMULAS\]:\s*([\s\S]*?)(?=\[EXAMPLES\]:|$)/i);
    if (formulasMatch) {
      result.formulas = parseInvLines(formulasMatch[1]);
    }

    // Extract examples
    const examplesMatch = invText.match(/\[EXAMPLES\]:\s*([\s\S]*?)$/i);
    if (examplesMatch) {
      result.examples = parseInvLines(examplesMatch[1]);
    }
  }

  return result;
}

/**
 * Calculates deterministic mathematical character coverage across transcript chunks.
 * Verifies that the union of chunk intervals [start, end] covers [0, totalLength] with zero gaps.
 */
function calculateCharacterCoverage(transcript, chunks) {
  const text = (transcript || '').trim();
  const totalLength = text.length;
  if (totalLength === 0) {
    return {
      totalLength: 0,
      coveredLength: 0,
      coveragePercent: 100,
      hasGaps: false,
      zeroDropped: true,
      intervals: []
    };
  }

  if (!chunks || chunks.length === 0) {
    return {
      totalLength,
      coveredLength: 0,
      coveragePercent: 0,
      hasGaps: true,
      zeroDropped: false,
      intervals: []
    };
  }

  // Sort intervals by start index
  const intervals = chunks.map(c => ({ start: c.start, end: c.end })).sort((a, b) => a.start - b.start);

  let mergedEnd = 0;
  let hasGaps = false;
  const gapDetails = [];

  for (let i = 0; i < intervals.length; i++) {
    const int = intervals[i];
    if (int.start > mergedEnd) {
      hasGaps = true;
      gapDetails.push({ gapStart: mergedEnd, gapEnd: int.start });
    }
    mergedEnd = Math.max(mergedEnd, int.end);
  }

  const coveredLength = Math.min(mergedEnd, totalLength);
  const coveragePercent = totalLength > 0 ? Math.round((coveredLength / totalLength) * 100) : 100;
  const zeroDropped = !hasGaps && intervals[0].start === 0 && mergedEnd >= totalLength;

  return {
    totalLength,
    coveredLength,
    coveragePercent: Math.min(100, coveragePercent),
    hasGaps,
    gapDetails,
    zeroDropped,
    intervals
  };
}

/**
 * Normalizes mathematical formulas to canonical comparison form,
 * expanding LaTeX fractions, Greek symbols, multiplication operators, and formatting variations.
 */
function normalizeFormulaForMatch(formulaStr) {
  if (!formulaStr) return '';
  return String(formulaStr)
    .toLowerCase()
    // LaTeX fractions: \frac{a}{b} -> a/b
    .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '$1/$2')
    // Greek letters & symbols
    .replace(/\\lambda/g, 'lambda')
    .replace(/λ/g, 'lambda')
    .replace(/\\hbar/g, 'hbar')
    .replace(/ħ/g, 'hbar')
    .replace(/\\psi/g, 'psi')
    .replace(/ψ/g, 'psi')
    .replace(/\\omega/g, 'omega')
    .replace(/ω/g, 'omega')
    // Common fractions & multiplication
    .replace(/1\/2/g, '0.5')
    .replace(/[*·×]/g, '')
    // LaTeX math delimiters and syntax markers
    .replace(/[$_{}\\]/g, '')
    // Strip whitespace and non-math characters
    .replace(/[^a-z0-9=+\-/.]/g, '');
}

/**
 * Normalizes a topic string for comparison and matching.
 * Handles known linguistic variations, common typos (e.g. "adjecency"),
 * and morphological equivalents (e.g. "rotting oranges" <-> "rotten oranges"),
 * while strictly preserving semantic distinctions between genuinely different concepts
 * (e.g. "Directed" vs "Undirected", "In-degree" vs "Out-degree", "BFS" vs "DFS").
 */
function normalizeTopicForMatch(topicStr) {
  if (!topicStr || typeof topicStr !== 'string') return '';

  return topicStr
    .toLowerCase()
    .trim()
    // 1. Normalize specific spelling typos
    .replace(/\badjecency\b/g, 'adjacency')
    // 2. Normalize morphological equivalents for known lecture concepts without merging distinct concepts
    .replace(/\brotten\s+oranges?\b/g, 'rotting orange')
    .replace(/\brotting\s+oranges?\b/g, 'rotting orange')
    // 3. Normalize whitespace and strip enclosing punctuation/parentheses for matching
    .replace(/[()[\]{}"'`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Helper to check if a topic is already covered substantively in the notes text.
 */
function isTopicCoveredInNotes(notesText, topicName) {
  if (!notesText || !topicName) return false;
  const textLower = notesText.toLowerCase();
  const cleanTopic = topicName.toLowerCase().trim();
  const normTopic = normalizeTopicForMatch(topicName);
  const normText = normalizeTopicForMatch(notesText);

  const directIdx = textLower.indexOf(cleanTopic);
  const normIdx = normTopic.length > 3 ? normText.indexOf(normTopic) : -1;
  if (directIdx !== -1 || normIdx !== -1) {
    const targetText = directIdx !== -1 ? textLower : normText;
    const idx = directIdx !== -1 ? directIdx : normIdx;
    const searchLen = directIdx !== -1 ? cleanTopic.length : normTopic.length;
    const slice = targetText.slice(Math.max(0, idx - 40), Math.min(targetText.length, idx + searchLen + 80));
    if (slice.length > searchLen + 20 ||
        /[.:\n\-]/.test(slice) ||
        /(explain|concept|samajh|use|method|rule|formula|law|defined|state|chapter|section)/i.test(slice)) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts a genuine explanatory paragraph or definition for a topic from a chunk.
 * Explicitly rejects empty placeholder headings (Key Concepts, Definitions, Explanation).
 * Returns null if no substantive content (>= 25 meaningful characters) can be recovered.
 */
function extractSubstantiveTopicExplanation(chunk, topicName) {
  if (!chunk || !topicName) return null;
  const cleanTopic = topicName.toLowerCase().trim();
  const normTopic = normalizeTopicForMatch(topicName);
  const baseTopic = topicName.includes('(') ? topicName.split('(')[0].trim().toLowerCase() : cleanTopic;
  const normBaseTopic = normalizeTopicForMatch(baseTopic);

  // Helper to check if text is a placeholder/heading with no real content
  const isPlaceholderOrEmpty = (str) => {
    if (!str) return true;
    const stripped = str
      .replace(/###\s*Section[^\n]*/gi, '')
      .replace(/[-*•]\s*\*\*Key Concepts:\*\*/gi, '')
      .replace(/[-*•]\s*\*\*Definitions:\*\*/gi, '')
      .replace(/[-*•]\s*\*\*Formulas & Rules:\*\*/gi, '')
      .replace(/[-*•]\s*\*\*Practical Examples:\*\*/gi, '')
      .replace(/[-*•]\s*\*\*Explanation:\*\*/gi, '')
      .replace(/[-*•:#_`\s]/g, '')
      .trim();
    return stripped.length < 25; // less than 25 alphanumeric chars = empty/placeholder
  };

  // A. Check chunk definitions first
  let foundDef = '';
  if (chunk.inventory && Array.isArray(chunk.inventory.definitions)) {
    for (const def of chunk.inventory.definitions) {
      const defLower = def.toLowerCase();
      const normDef = normalizeTopicForMatch(def);
      if (defLower.includes(cleanTopic) || normDef.includes(normTopic) || (baseTopic.length > 3 && (defLower.includes(baseTopic) || normDef.includes(normBaseTopic)))) {
        const colonIdx = def.indexOf(':');
        const defBody = colonIdx !== -1 ? def.slice(colonIdx + 1).trim() : def.trim();
        if (defBody.length >= 25 && !isNonePlaceholder(defBody)) {
          foundDef = def.trim();
          break;
        }
      }
    }
  }

  // B. Check chunk sectionNotes / summary for explanatory paragraph / bullet
  let foundParagraph = '';
  const textToSearch = chunk.sectionNotes || chunk.summary || '';
  if (textToSearch) {
    const paragraphs = textToSearch.split(/\n(?=(?:###|[-*•]\s*\*\*|\d+\.))/);

    let bestScore = 0;
    for (const para of paragraphs) {
      const paraLower = para.toLowerCase();
      const normPara = normalizeTopicForMatch(para);

      if (paraLower.includes(cleanTopic) || (normTopic.length > 3 && normPara.includes(normTopic)) || (baseTopic.length > 3 && (paraLower.includes(baseTopic) || normPara.includes(normBaseTopic)))) {
        // Strip standalone placeholder headings out of the paragraph
        const cleanedPara = para
          .replace(/^#{1,6}\s+[^\n]*\n?/gm, '')
          .replace(/^[-*•]\s*\*\*Key Concepts:\*\*\s*\n?/gim, '')
          .replace(/^[-*•]\s*\*\*Definitions:\*\*\s*\n?/gim, '')
          .replace(/^[-*•]\s*\*\*Formulas & Rules:\*\*\s*\n?/gim, '')
          .replace(/^[-*•]\s*\*\*Practical Examples:\*\*\s*\n?/gim, '')
          .trim();

        if (!isPlaceholderOrEmpty(cleanedPara)) {
          const score = cleanedPara.length;
          if (score > bestScore) {
            bestScore = score;
            foundParagraph = cleanedPara;
          }
        }
      }
    }
  }

  // C. Combine definition and paragraph into cohesive explanation
  if (foundDef && foundParagraph && !foundParagraph.toLowerCase().includes(foundDef.toLowerCase().slice(0, 30))) {
    return `- **Definition:** ${foundDef}\n- **Explanation:** ${foundParagraph}`;
  } else if (foundParagraph) {
    return `- **Explanation:** ${foundParagraph}`;
  } else if (foundDef) {
    return `- **Definition:** ${foundDef}`;
  }

  return null;
}

/**
 * Helper to extract context excerpt around a match in text
 */
function extractEvidenceSnippet(text, searchStr, radius = 50) {
  if (!text || !searchStr) return '';
  const idx = text.toLowerCase().indexOf(searchStr.toLowerCase());
  if (idx === -1) return '';
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + searchStr.length + radius);
  let snippet = text.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) snippet = '...' + snippet;
  if (end < text.length) snippet = snippet + '...';
  return snippet;
}

/**
 * Audits educational topic and formula coverage of the final synthesized notes
 * against all chunk inventories.
 *
 * Categorizes each topic into:
 * - 'matched': Topic is present with substantive explanatory context
 * - 'partially_matched': Topic is mentioned in passing or partial stem match
 * - 'missing': Topic is not covered in the notes
 *
 * Tracks formulas separately with LaTeX/Greek normalization.
 * Provides evidence snippets for each match.
 */
function verifyTopicCoverage(allInventories, synthesizedNotesText) {
  const textRaw = synthesizedNotesText || '';
  const textLower = textRaw.toLowerCase();
  const textFormulaNormalized = normalizeFormulaForMatch(textRaw);
  const textNormalized = normalizeTopicForMatch(textRaw);

  // 1. Collect and deduplicate unique topics across all chunks using normalized canonical keys
  const topicMap = new Map();
  const formulaMap = new Map();

  for (const inv of allInventories) {
    if (Array.isArray(inv.topics)) {
      for (const t of inv.topics) {
        const clean = t.trim();
        if (clean.length > 2) {
          const normKey = normalizeTopicForMatch(clean);
          if (!topicMap.has(normKey)) {
            topicMap.set(normKey, clean);
          }
        }
      }
    }
    if (Array.isArray(inv.formulas)) {
      for (const f of inv.formulas) {
        const clean = f.trim();
        if (clean.length > 2 && !isNonePlaceholder(clean)) {
          const normFormulaKey = normalizeFormulaForMatch(clean);
          if (!formulaMap.has(normFormulaKey)) {
            formulaMap.set(normFormulaKey, clean);
          }
        }
      }
    }
  }

  const uniqueTopics = Array.from(topicMap.values());
  const uniqueFormulas = Array.from(formulaMap.values());

  // 2. Classify topics with evidence
  const matchedTopics = [];
  const partiallyMatchedTopics = [];
  const missingTopics = [];

  for (const topic of uniqueTopics) {
    const cleanTopic = topic.toLowerCase();
    const normTopic = normalizeTopicForMatch(topic);

    let matchIdx = textLower.indexOf(cleanTopic);
    let matchedViaNorm = false;

    if (matchIdx === -1 && normTopic.length > 3) {
      matchIdx = textNormalized.indexOf(normTopic);
      if (matchIdx !== -1) {
        matchedViaNorm = true;
      }
    }

    if (matchIdx !== -1) {
      const snippet = extractEvidenceSnippet(textRaw, topic, 60) || extractEvidenceSnippet(textRaw, topic.split(/\s+/)[0], 60) || `Match found for: ${topic}`;
      const targetText = matchedViaNorm ? textNormalized : textLower;
      const searchLen = matchedViaNorm ? normTopic.length : cleanTopic.length;
      const surroundingSlice = targetText.slice(Math.max(0, matchIdx - 60), Math.min(targetText.length, matchIdx + searchLen + 80));
      const hasExplanatoryContext = surroundingSlice.length > searchLen + 20 ||
        /[.:\n\-]/.test(surroundingSlice) ||
        /(explain|concept|samajh|use|method|rule|formula|law|defined|state|chapter|section)/i.test(surroundingSlice);

      if (hasExplanatoryContext) {
        matchedTopics.push({
          topic,
          classification: 'matched',
          evidence: snippet
        });
      } else {
        partiallyMatchedTopics.push({
          topic,
          classification: 'partially_matched',
          evidence: snippet
        });
      }
      continue;
    }

    // Check multi-token stem / proximity match (with normalized words)
    const words = normTopic.split(/\s+/).filter(w => w.length > 3);
    if (words.length > 1) {
      const allWordsPresent = words.every(w => {
        const stem = w.endsWith('s') ? w.slice(0, -1) : w;
        return textNormalized.includes(stem) || textLower.includes(stem);
      });
      if (allWordsPresent) {
        const snippet = extractEvidenceSnippet(textRaw, words[0], 60) || `Multi-term context verified for: ${topic}`;
        partiallyMatchedTopics.push({
          topic,
          classification: 'partially_matched',
          evidence: snippet
        });
        continue;
      }
    }

    // Missing
    missingTopics.push({
      topic,
      classification: 'missing',
      reason: 'Topic concept or terminology not found in synthesized notes'
    });
  }

  // 3. Classify formulas with evidence
  const matchedFormulas = [];
  const missingFormulas = [];

  for (const formula of uniqueFormulas) {
    const norm = normalizeFormulaForMatch(formula);
    if (norm.length > 2 && textFormulaNormalized.includes(norm)) {
      const directIndex = textLower.indexOf(formula.toLowerCase().trim());
      const evidence = directIndex !== -1
        ? extractEvidenceSnippet(textRaw, formula, 40)
        : `Normalized match in notes: ${formula}`;
      matchedFormulas.push({
        formula,
        classification: 'matched',
        evidence
      });
      continue;
    }

    if (textLower.includes(formula.toLowerCase().trim())) {
      matchedFormulas.push({
        formula,
        classification: 'matched',
        evidence: extractEvidenceSnippet(textRaw, formula, 40)
      });
      continue;
    }

    missingFormulas.push({
      formula,
      classification: 'missing',
      reason: 'Formula equation or syntax rule not found in synthesized notes'
    });
  }

  // 4. Calculate rigorous, unclamped coverage metrics
  const totalTopics = uniqueTopics.length;
  const topicScore = matchedTopics.length * 1.0 + partiallyMatchedTopics.length * 0.5;
  const topicCoveragePercent = totalTopics > 0 ? Math.round((topicScore / totalTopics) * 100) : 100;

  const totalFormulas = uniqueFormulas.length;
  const formulaCoveragePercent = totalFormulas > 0 ? Math.round((matchedFormulas.length / totalFormulas) * 100) : 100;

  const totalTracked = totalTopics + totalFormulas;
  const overallScore = topicScore + matchedFormulas.length;
  const coveragePercent = totalTracked > 0 ? Math.round((overallScore / totalTracked) * 100) : 100;

  return {
    coveragePercent,
    topicCoveragePercent,
    formulaCoveragePercent,
    totalTopics,
    matchedTopicsCount: matchedTopics.length,
    partiallyMatchedCount: partiallyMatchedTopics.length,
    missingTopicsCount: missingTopics.length,
    matchedTopics,
    partiallyMatchedTopics,
    missingTopics,
    totalFormulas,
    matchedFormulasCount: matchedFormulas.length,
    missingFormulasCount: missingFormulas.length,
    matchedFormulas,
    missingFormulas,
    verified: missingTopics.length === 0 && missingFormulas.length === 0
  };
}

/**
 * Recovers missing topics or formulas identified during the coverage audit.
 * Extracts genuine explanatory paragraphs and definitions directly from the completed chunk cache
 * and appends a structured supplementary concepts module into the notes.
 * Guarantees:
 * - Never extracts empty headings as topic explanations.
 * - Ignores placeholder headings with no content.
 * - Extracts actual explanatory paragraphs from chunk summaries.
 * - If genuine content cannot be recovered, does not generate an empty supplementary section.
 * - Avoids adding supplementary explanations for concepts already adequately covered.
 */
function recoverMissingTopics(synthesizedNotes, missingTopics = [], missingFormulas = [], chunkResults = [], options = {}) {
  if ((!missingTopics || missingTopics.length === 0) && (!missingFormulas || missingFormulas.length === 0)) {
    return {
      recoveredNotes: synthesizedNotes,
      recoveredCount: 0,
      recoveredItems: []
    };
  }

  const recoveredSections = [];
  const recoveredItems = [];

  // 1. Recover missing topics from relevant chunk sectionNotes
  for (const item of missingTopics) {
    const topicName = typeof item === 'string' ? item : item.topic;
    if (!topicName) continue;

    // Skip if already covered in synthesized notes (prevents duplicate supplementary entries)
    if (isTopicCoveredInNotes(synthesizedNotes, topicName)) {
      continue;
    }

    const normTopic = normalizeTopicForMatch(topicName);

    for (const chunk of chunkResults) {
      if (chunk.inventory && Array.isArray(chunk.inventory.topics)) {
        const found = chunk.inventory.topics.some(t => {
          const tClean = t.toLowerCase().trim();
          return tClean === topicName.toLowerCase().trim() || normalizeTopicForMatch(tClean) === normTopic;
        });

        if (found) {
          const explanation = extractSubstantiveTopicExplanation(chunk, topicName);
          if (explanation) {
            recoveredSections.push(`### Supplementary Concept: ${topicName}\n${explanation}`);
            recoveredItems.push({ type: 'topic', name: topicName, sourceChunk: chunk.index });
            break;
          }
        }
      }
    }
  }

  // 2. Recover missing formulas from relevant chunk sectionNotes
  for (const item of missingFormulas) {
    const formulaStr = typeof item === 'string' ? item : item.formula;
    if (!formulaStr) continue;

    const normFormula = normalizeFormulaForMatch(formulaStr);
    const textFormulaNormalized = normalizeFormulaForMatch(synthesizedNotes);

    // Skip if already in notes
    if (textFormulaNormalized.includes(normFormula)) {
      continue;
    }

    for (const chunk of chunkResults) {
      if (chunk.inventory && Array.isArray(chunk.inventory.formulas)) {
        const found = chunk.inventory.formulas.some(f => normalizeFormulaForMatch(f) === normFormula);
        if (found) {
          recoveredSections.push(`- **${formulaStr}**: Formula extracted from Chapter ${chunk.index + 1} of lecture notes.`);
          recoveredItems.push({ type: 'formula', name: formulaStr, sourceChunk: chunk.index });
          break;
        }
      }
    }
  }

  if (recoveredSections.length === 0) {
    return {
      recoveredNotes: synthesizedNotes,
      recoveredCount: 0,
      recoveredItems: []
    };
  }

  // Inject recovered topics into notes cleanly before "Summary & Key Takeaways" or at the end
  let updatedNotes = synthesizedNotes;
  let insertIndex = -1;
  const targetHeaders = [
    '## Summary & Key Takeaways',
    '## Key Takeaways',
    '## 🎯 6.',
    '## 🎯 5.'
  ];
  for (const hdr of targetHeaders) {
    const idx = updatedNotes.indexOf(hdr);
    if (idx !== -1) {
      insertIndex = idx;
      break;
    }
  }

  const isHinglish = String(options?.language || 'english').toLowerCase().trim() === 'hinglish';
  const recoveryIntro = isHinglish
    ? '(Yeh section un topics ko preserve karne ke liye add kiya gaya hai jo source lecture me present the):'
    : '(Added to preserve concepts and formulas covered in the source lecture):';
  const recoveryBlock = `\n\n## Supplementary Topic Explanations (Recovered Topics & Formulas)\n${recoveryIntro}\n\n${recoveredSections.join('\n\n')}\n`;

  if (insertIndex !== -1) {
    updatedNotes = updatedNotes.slice(0, insertIndex) + recoveryBlock + '\n' + updatedNotes.slice(insertIndex);
  } else {
    updatedNotes = updatedNotes + '\n' + recoveryBlock;
  }

  return {
    recoveredNotes: updatedNotes,
    recoveredCount: recoveredItems.length,
    recoveredItems
  };
}

/**
 * Flags unexpected programming code fences in non-programming subject lectures
 * so irrelevant code leakage can be surfaced cleanly by completeness audits.
 */
function validateSubjectContentAppropriateness(notesText, subjectProfile = null) {
  const warnings = [];
  if (!notesText || typeof notesText !== 'string' || !subjectProfile || subjectProfile.allowProgrammingCode) {
    return { appropriate: true, warnings };
  }

  const codeFenceRegex = /```(java|python|py|cpp|c\+\+|c|javascript|js|typescript|ts|rust|go|golang|ruby|php|sql)\s*\n([\s\S]*?)```/gi;
  let match;
  while ((match = codeFenceRegex.exec(notesText)) !== null) {
    warnings.push({
      type: 'IRRELEVANT_PROGRAMMING_CODE',
      language: match[1].toLowerCase(),
      message: `Unexpected ${match[1]} code block detected in a non-programming ${subjectProfile.domain} lecture.`
    });
  }

  return {
    appropriate: warnings.length === 0,
    warnings
  };
}

/**
 * Deterministically repairs structural Markdown defects (odd ``` code fences, odd $$ math
 * delimiters, or leaked leading === INVENTORY === metadata) without consuming extra AI quota.
 */
function repairStructuralMarkdownArtifacts(notesText) {
  if (!notesText || typeof notesText !== 'string') {
    return { markdown: '', repaired: false, repairsApplied: [] };
  }

  let updated = notesText.trim();
  const repairsApplied = [];

  // 1. Strip accidental leading === INVENTORY === block if === SECTION_NOTES === marker was omitted
  if (/^===\s*INVENTORY\s*===/i.test(updated)) {
    const notesIdx = updated.search(/===\s*SECTION_NOTES\s*===/i);
    if (notesIdx !== -1) {
      updated = updated.slice(notesIdx).replace(/^===\s*SECTION_NOTES\s*===\s*/i, '').trim();
      repairsApplied.push('STRIPPED_INVENTORY_HEADER');
    } else {
      const headingIdx = updated.search(/\n#{1,3}\s+/);
      if (headingIdx !== -1) {
        updated = updated.slice(headingIdx).trim();
        repairsApplied.push('STRIPPED_INVENTORY_HEADER');
      }
    }
  }

  // 2. Close unclosed fenced code block at EOF
  const fenceMatches = updated.match(/```/g) || [];
  if (fenceMatches.length % 2 !== 0) {
    updated = `${updated}\n\`\`\``;
    repairsApplied.push('CLOSED_UNCLOSED_CODE_FENCE');
  }

  // 3. Close unclosed display $$ math delimiter outside fenced code blocks
  const nonCodeParts = updated.split(/(```[\s\S]*?```)/g);
  let totalDisplayDollars = 0;
  for (let i = 0; i < nonCodeParts.length; i += 2) {
    const m = nonCodeParts[i].match(/\$\$/g);
    if (m) totalDisplayDollars += m.length;
  }
  if (totalDisplayDollars % 2 !== 0) {
    updated = `${updated}\n$$`;
    repairsApplied.push('CLOSED_UNCLOSED_MATH_BLOCK');
  }

  return {
    markdown: updated,
    repaired: repairsApplied.length > 0,
    repairsApplied
  };
}

/**
 * Phase 9B Lecture Notes Completeness Auditor
 * Evaluates the structural, pedagogical, and syntactical completeness of lecture notes.
 * Checks for:
 * 1. Empty headings (headings with < 20 characters before next heading or EOF)
 * 2. Duplicate topic headings
 * 3. Incomplete / unclosed code blocks or truncation placeholders (e.g., // ...)
 * 4. KaTeX formula integrity (unclosed $$ delimiters)
 * 5. Missing substantive topics from chapter inventories
 * 6. Content origin labels ([Lecture Content], [AI Supplementary Explanation], [AI-Generated Example])
 * 7. Chronological chapter ordering
 */
function auditLectureNotesCompleteness(notesText, allInventories = [], options = {}) {
  const issues = [];
  const warnings = [];
  const notes = notesText || '';

  // 1. Check for empty or near-empty headings (ignoring lines inside fenced code blocks!)
  const lines = notes.split('\n');
  const headingRegex = /^(#{1,6})\s+(.+)$/;
  const headings = [];
  let inCodeFence = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmedLine = lines[i].trim();
    if (/^```/.test(trimmedLine)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    const match = lines[i].match(headingRegex);
    if (match) {
      headings.push({
        lineIndex: i,
        level: match[1].length,
        title: match[2].trim()
      });
    }
  }

  const emptyHeadings = [];
  for (let h = 0; h < headings.length; h++) {
    const startLine = headings[h].lineIndex + 1;
    const endLine = h + 1 < headings.length ? headings[h + 1].lineIndex : lines.length;
    const contentBetween = lines.slice(startLine, endLine).join('\n').trim();
    const followedBySubheading = h + 1 < headings.length && headings[h + 1].level > headings[h].level;
    if (contentBetween.length < 20 && !followedBySubheading) {
      emptyHeadings.push({
        title: headings[h].title,
        charCount: contentBetween.length,
        line: headings[h].lineIndex + 1
      });
    }
  }

  if (emptyHeadings.length > 0) {
    issues.push({
      type: 'EMPTY_HEADINGS',
      message: `Found ${emptyHeadings.length} empty or near-empty heading(s) (< 20 chars of explanation).`,
      details: emptyHeadings
    });
  }

  // 2. Check for duplicate topic headings
  const seenHeadings = new Map();
  const duplicateHeadings = [];
  for (const h of headings) {
    // Only check subtopic headings (level >= 2)
    const normTitle = h.title.toLowerCase().replace(/^[0-9\.\s\-–]+/, '').trim();
    if (normTitle.length > 3) {
      if (seenHeadings.has(normTitle)) {
        duplicateHeadings.push({
          title: h.title,
          previousLine: seenHeadings.get(normTitle),
          currentLine: h.lineIndex + 1
        });
      } else {
        seenHeadings.set(normTitle, h.lineIndex + 1);
      }
    }
  }

  if (duplicateHeadings.length > 0) {
    warnings.push({
      type: 'DUPLICATE_HEADINGS',
      message: `Found ${duplicateHeadings.length} potential duplicate heading(s).`,
      details: duplicateHeadings
    });
  }

  // 3. Incomplete code blocks or placeholders
  const codeBlockCount = (notes.match(/```/g) || []).length;
  if (codeBlockCount % 2 !== 0) {
    issues.push({
      type: 'UNCLOSED_CODE_BLOCK',
      message: 'Found unclosed code block (odd number of ``` fences).'
    });
  }

  // Check for placeholder truncations inside code blocks
  const codeRegex = /```[\w]*\n([\s\S]*?)```/g;
  let codeMatch;
  const placeholderPatterns = [
    /\/\/\s*\.\.\./,
    /\/\*\s*\.\.\.\s*\*\//,
    /#\s*\.\.\./,
    /\/\/\s*to be continued/i,
    /\/\/\s*rest of code/i,
    /\/\/\s*implement here/i
  ];
  const truncatedCodeBlocks = [];
  while ((codeMatch = codeRegex.exec(notes)) !== null) {
    const codeBody = codeMatch[1];
    for (const pat of placeholderPatterns) {
      if (pat.test(codeBody)) {
        truncatedCodeBlocks.push({
          pattern: pat.toString(),
          snippet: codeBody.slice(0, 100)
        });
        break;
      }
    }
  }

  if (truncatedCodeBlocks.length > 0) {
    issues.push({
      type: 'CODE_TRUNCATION_PLACEHOLDER',
      message: `Found ${truncatedCodeBlocks.length} code block(s) containing placeholder truncations (e.g. '// ...').`,
      details: truncatedCodeBlocks
    });
  }

  // 3b. Validate Python code blocks for syntax/assignment omissions
  const pythonSyntaxErrors = [];
  const pyRegex = /```(?:python|py)\s*\n([\s\S]*?)```/gi;
  let pyMatch;
  while ((pyMatch = pyRegex.exec(notes)) !== null) {
    const pyCheck = codeVerifier.validatePythonSyntax(pyMatch[1]);
    if (!pyCheck.valid) {
      pythonSyntaxErrors.push(...pyCheck.errors);
    }
  }
  if (pythonSyntaxErrors.length > 0) {
    issues.push({
      type: 'PYTHON_SYNTAX_ERROR',
      message: `Found ${pythonSyntaxErrors.length} Python syntax or missing-operator issue(s).`,
      details: pythonSyntaxErrors
    });
  }

  // 4. KaTeX formula integrity (check unclosed $$ delimiters and notation quality)
  const mathBlockCount = (notes.match(/\$\$/g) || []).length;
  if (mathBlockCount % 2 !== 0) {
    issues.push({
      type: 'UNCLOSED_FORMULA_BLOCK',
      message: 'Found unclosed LaTeX math block (odd number of $$ delimiters).'
    });
  }

  const mathCheck = codeVerifier.validateMathematicalNotation(notes);
  for (const w of mathCheck.warnings) {
    warnings.push(w);
  }

  const mermaidCheck = codeVerifier.validateMermaidBlocks(notes);
  if (!mermaidCheck.valid) {
    for (const mIssue of mermaidCheck.issues) {
      if (mIssue.type === 'EMPTY_MERMAID_BLOCK') {
        issues.push(mIssue);
      } else {
        warnings.push(mIssue);
      }
    }
  }

  if (options && options.subjectProfile) {
    const subjectCheck = validateSubjectContentAppropriateness(notes, options.subjectProfile);
    for (const sWarn of subjectCheck.warnings) {
      warnings.push(sWarn);
    }
  }

  // 5. Missing substantive topics from chapter inventories
  const flattenedTopics = [];
  if (Array.isArray(allInventories)) {
    for (const inv of allInventories) {
      if (inv && Array.isArray(inv.topics)) {
        for (const t of inv.topics) {
          if (t && typeof t === 'string' && t.trim().length > 2) {
            flattenedTopics.push(t.trim());
          }
        }
      }
    }
  }

  const missingTopics = [];
  for (const topic of flattenedTopics) {
    if (!isTopicCoveredInNotes(notes, topic)) {
      missingTopics.push(topic);
    }
  }

  if (missingTopics.length > 0) {
    warnings.push({
      type: 'MISSING_TOPICS',
      message: `${missingTopics.length} topic(s) from chunk inventories appear uncovered in final notes.`,
      details: missingTopics
    });
  }

  // 6. Chronological chapter ordering check
  const chapterNumberRegex = /(?:Chapter|Module|\#\#\s*)\s*(\d+)/gi;
  let chMatch;
  const chapterIndices = [];
  while ((chMatch = chapterNumberRegex.exec(notes)) !== null) {
    const num = parseInt(chMatch[1], 10);
    if (!isNaN(num) && num > 0 && num < 100) {
      chapterIndices.push({ num, index: chMatch.index });
    }
  }

  let isChronological = true;
  for (let i = 1; i < chapterIndices.length; i++) {
    if (chapterIndices[i].num < chapterIndices[i - 1].num && (chapterIndices[i - 1].num - chapterIndices[i].num) > 1) {
      isChronological = false;
      warnings.push({
        type: 'NON_CHRONOLOGICAL_CHAPTERS',
        message: `Detected possible non-chronological chapter sequence: Chapter ${chapterIndices[i - 1].num} followed by Chapter ${chapterIndices[i].num}.`
      });
      break;
    }
  }

  // 7. Check for origin labels
  const originLabels = {
    hasLectureContent: /\[Lecture Content\]/i.test(notes),
    hasAiSupplementary: /\[AI Supplementary Explanation\]/i.test(notes),
    hasAiExample: /\[AI-Generated Example\]/i.test(notes)
  };

  const isAcceptable = issues.length === 0;

  return {
    isAcceptable,
    issues,
    warnings,
    stats: {
      totalHeadings: headings.length,
      emptyHeadingsCount: emptyHeadings.length,
      duplicateHeadingsCount: duplicateHeadings.length,
      unclosedCodeBlocks: codeBlockCount % 2 !== 0,
      truncatedCodeBlocksCount: truncatedCodeBlocks.length,
      unclosedMathBlocks: mathBlockCount % 2 !== 0,
      pythonSyntaxErrorsCount: pythonSyntaxErrors.length,
      mathWarningsCount: mathCheck.warnings.length,
      mermaidIssuesCount: mermaidCheck.issues.length,
      totalInventoryTopics: flattenedTopics.length,
      missingTopicsCount: missingTopics.length,
      originLabels,
      isChronological
    }
  };
}

module.exports = {
  PROMPT_VERSION,
  DEFAULT_GEMINI_CHUNK_SIZE,
  DEFAULT_GEMINI_CHUNK_OVERLAP,
  DEFAULT_OLLAMA_SUBCHUNK_SIZE,
  DEFAULT_OLLAMA_SUBCHUNK_OVERLAP,
  OLLAMA_NUM_CTX,
  normalizeTranscriptSegments,
  parseTranscriptInput,
  formatTimestampLabel,
  formatChunkWithTimestamps,
  createIntelligentChunks,
  createOllamaSubChunks,
  generateChunkCacheKey,
  getCacheDirPath,
  getChunkCache,
  saveChunkCache,
  getVideoManifest,
  saveVideoManifest,
  clearVideoCache,
  calculateCharacterCoverage,
  parseRetryDelayMs,
  classifyApiError,
  analyzeSourceSubjectProfile,
  buildSubjectGuidanceBlock,
  validateSubjectContentAppropriateness,
  getLanguageInstructions,
  buildChunkExtractionPrompt,
  buildMasterSynthesisPrompt,
  buildIntermediateModulePrompt,
  extractInventoryFromSummary,
  reduceSummariesHierarchically,
  generateFallbackConsolidatedNotes,
  normalizeFormulaForMatch,
  normalizeTopicForMatch,
  splitByTopLevelCommas,
  isTopicCoveredInNotes,
  verifyTopicCoverage,
  recoverMissingTopics,
  repairStructuralMarkdownArtifacts,
  auditLectureNotesCompleteness
};
