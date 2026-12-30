const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

// Resolve FFmpeg & FFprobe binary paths with fallback to environment or system PATH
let ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';
let ffprobePath = process.env.FFPROBE_PATH || 'ffprobe';

try {
  const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
  if (ffmpegInstaller && ffmpegInstaller.path && fs.existsSync(ffmpegInstaller.path)) {
    ffmpegPath = ffmpegInstaller.path;
  }
} catch (_) {}

try {
  const ffprobeInstaller = require('@ffprobe-installer/ffprobe');
  if (ffprobeInstaller && ffprobeInstaller.path && fs.existsSync(ffprobeInstaller.path)) {
    ffprobePath = ffprobeInstaller.path;
  }
} catch (_) {}

const DEFAULT_SAMPLE_INTERVAL = 45; // seconds
const DEFAULT_MAX_FRAMES = 120;
const DEFAULT_TARGET_WIDTH = 1280;
const DEFAULT_DEDUP_THRESHOLD = 5; // bits difference out of 64
const MAX_FILE_SIZE_BYTES = 500 * 1024 * 1024; // 500 MB
const ALLOWED_EXTENSIONS = new Set(['.mp4', '.webm', '.mov', '.m4v']);

// Active extraction jobs registry for safe cancellation
const activeJobs = new Map();

/**
 * Validates a video file for security, format, and physical integrity.
 */
function validateVideoFile(filePath, options = {}) {
  const maxBytes = options.maxSizeBytes || MAX_FILE_SIZE_BYTES;

  if (!filePath || typeof filePath !== 'string') {
    return { valid: false, error: 'Video file path must be a non-empty string.' };
  }

  // Path traversal check (enforce exact directory boundary with path.sep)
  const resolved = path.resolve(filePath);
  if (options.allowedBaseDir) {
    const resolvedBase = path.resolve(options.allowedBaseDir);
    if (resolved !== resolvedBase && !resolved.startsWith(resolvedBase + path.sep)) {
      return { valid: false, error: 'Path traversal detected. File is outside authorized directory.' };
    }
  }

  if (!fs.existsSync(resolved)) {
    return { valid: false, error: `Video file does not exist: ${path.basename(resolved)}` };
  }

  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    return { valid: false, error: 'Specified path is not a regular file.' };
  }

  if (stat.size === 0) {
    return { valid: false, error: 'Video file is empty (0 bytes).' };
  }

  if (stat.size > maxBytes) {
    return {
      valid: false,
      error: `Video file size (${(stat.size / 1024 / 1024).toFixed(1)} MB) exceeds maximum limit (${(maxBytes / 1024 / 1024).toFixed(0)} MB).`
    };
  }

  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return { valid: false, error: `Unsupported video format "${ext}". Supported formats: ${Array.from(ALLOWED_EXTENSIONS).join(', ')}` };
  }

  // Inspect magic bytes for container integrity
  const fd = fs.openSync(resolved, 'r');
  const buffer = Buffer.alloc(16);
  fs.readSync(fd, buffer, 0, 16, 0);
  fs.closeSync(fd);

  let signatureValid = false;
  if (ext === '.mp4' || ext === '.m4v' || ext === '.mov') {
    // MP4/MOV container: bytes 4-8 usually contain 'ftyp' or 'moov'
    const headerStr = buffer.toString('binary', 4, 12);
    if (headerStr.includes('ftyp') || headerStr.includes('moov') || buffer.slice(0, 4).toString('binary') === 'moov') {
      signatureValid = true;
    }
  } else if (ext === '.webm') {
    // EBML header starts with 0x1A 0x45 0xDF 0xA3
    if (buffer[0] === 0x1A && buffer[1] === 0x45 && buffer[2] === 0xDF && buffer[3] === 0xA3) {
      signatureValid = true;
    }
  }

  if (!signatureValid) {
    return { valid: false, error: `File signature does not match expected ${ext.toUpperCase()} container.` };
  }

  return { valid: true, resolvedPath: resolved, sizeBytes: stat.size, extension: ext };
}

/**
 * Probes video stream metadata (duration, width, height, codec, fps) using FFprobe.
 */
function probeVideoMetadata(filePath) {
  try {
    const stdout = cp.execFileSync(
      ffprobePath,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { encoding: 'utf8', timeout: 15000, maxBuffer: 10 * 1024 * 1024 }
    );

    const info = JSON.parse(stdout);
    const videoStream = (info.streams || []).find(s => s.codec_type === 'video');

    if (!videoStream) {
      throw new Error('No valid video stream found in media container.');
    }

    const duration = parseFloat(info.format?.duration || videoStream.duration || 0);
    const width = parseInt(videoStream.width, 10) || 0;
    const height = parseInt(videoStream.height, 10) || 0;
    const codec = videoStream.codec_name || 'unknown';

    return {
      duration: isNaN(duration) ? 0 : Number(duration.toFixed(3)),
      width,
      height,
      codec,
      formatName: info.format?.format_name || 'unknown',
      sizeBytes: parseInt(info.format?.size, 10) || 0
    };
  } catch (err) {
    throw new Error(`FFprobe inspection failed: ${err.message}`);
  }
}

/**
 * Computes deterministic sampling timestamps across video duration.
 * - Samples at start (e.g. 2s) to capture title/introduction
 * - Samples adaptively every sampleInterval seconds (default 45s)
 * - Samples near end (duration - 2s)
 * - Capped at maxFrames to protect resources
 */
function calculateSamplingTimestamps(duration, options = {}) {
  const interval = Math.max(0.5, options.sampleInterval || DEFAULT_SAMPLE_INTERVAL);
  const maxFrames = Math.max(1, options.maxFrames || DEFAULT_MAX_FRAMES);

  if (duration <= 0) return [0];

  const timestamps = [];
  const startOffset = Math.min(2.0, duration * 0.1);
  timestamps.push(Number(startOffset.toFixed(2)));

  let curTime = interval;
  while (curTime < duration - 1.0 && timestamps.length < maxFrames - 1) {
    if (curTime > startOffset + 1.0) {
      timestamps.push(Number(curTime.toFixed(2)));
    }
    curTime += interval;
  }

  // Ensure end frame is captured if duration allows and not too close to last timestamp
  const endOffset = Number(Math.max(startOffset + 0.5, duration - 1.0).toFixed(2));
  if (endOffset > timestamps[timestamps.length - 1] + 0.5 && timestamps.length < maxFrames) {
    timestamps.push(endOffset);
  }

  return timestamps;
}

/**
 * Optionally detects visual scene transitions via FFmpeg `select='gt(scene, threshold)'`
 * and falls back gracefully to deterministic uniform sampling if FFmpeg fails or detects 0 cuts.
 */
function detectSceneChangeTimestamps(videoPath, duration, options = {}) {
  const threshold = Number.isFinite(Number(options.sceneThreshold)) ? Number(options.sceneThreshold) : 0.22;
  const maxFrames = Math.max(1, options.maxFrames || DEFAULT_MAX_FRAMES);
  const sampleInterval = Math.max(5, options.sampleInterval || DEFAULT_SAMPLE_INTERVAL);

  try {
    const res = cp.spawnSync(
      ffmpegPath,
      [
        '-v', 'info',
        '-i', videoPath,
        '-vf', `select='gt(scene,${threshold})',showinfo`,
        '-f', 'null',
        '-'
      ],
      { encoding: 'utf8', timeout: 45000, maxBuffer: 10 * 1024 * 1024 }
    );

    const logText = `${res.stdout || ''}\n${res.stderr || ''}`;
    const detected = [];
    const ptsRegex = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
    let match;
    while ((match = ptsRegex.exec(logText)) !== null) {
      const t = Number(parseFloat(match[1]).toFixed(2));
      if (Number.isFinite(t) && t >= 0 && (duration <= 0 || t <= duration)) {
        if (detected.length === 0 || (t - detected[detected.length - 1]) >= 4.0) {
          detected.push(t);
        }
      }
      if (detected.length >= maxFrames) break;
    }

    if (detected.length >= 2) {
      return detected.slice(0, maxFrames);
    }
  } catch (err) {
    console.warn('[FrameExtractor] Scene detection unavailable, falling back to uniform sampling:', err.message);
  }

  return calculateSamplingTimestamps(duration, { sampleInterval, maxFrames });
}

/**
 * Computes a 64-bit difference hash (dHash) from a JPEG frame using FFmpeg 9x8 grayscale downscale.
 * Produces a 16-character hexadecimal string.
 */
function computeFrameHash(framePath) {
  try {
    const buf = cp.execFileSync(
      ffmpegPath,
      ['-y', '-v', 'quiet', '-i', framePath, '-s', '9x8', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'],
      { timeout: 5000, maxBuffer: 1024 }
    );

    if (buf.length < 72) {
      return '0000000000000000';
    }

    let hashHex = '';
    for (let y = 0; y < 8; y++) {
      let row = 0;
      for (let x = 0; x < 8; x++) {
        if (buf[y * 9 + x] > buf[y * 9 + x + 1]) {
          row |= (1 << (7 - x));
        }
      }
      hashHex += row.toString(16).padStart(2, '0');
    }

    return hashHex;
  } catch (err) {
    console.warn(`[FrameExtractor] Failed to compute dHash for ${framePath}:`, err.message);
    return crypto.createHash('md5').update(fs.readFileSync(framePath)).digest('hex').slice(0, 16);
  }
}

/**
 * Calculates bitwise Hamming distance between two 16-character hex hashes (64 bits).
 */
function calculateHammingDistance(hex1, hex2) {
  if (!hex1 || !hex2 || hex1.length !== hex2.length) return 64;
  let dist = 0;
  for (let i = 0; i < hex1.length; i += 2) {
    const b1 = parseInt(hex1.substr(i, 2), 16);
    const b2 = parseInt(hex2.substr(i, 2), 16);
    let xor = b1 ^ b2;
    while (xor > 0) {
      dist += xor & 1;
      xor >>= 1;
    }
  }
  return dist;
}

/**
 * Evaluates whether a candidate frame hash is a perceptual duplicate of recent frames.
 */
function isDuplicateFrame(candidateHash, previousFrames = [], threshold = DEFAULT_DEDUP_THRESHOLD) {
  if (!candidateHash || previousFrames.length === 0) return false;

  // Compare against last 3 extracted frames to detect static slides / repetitive visual states
  const recent = previousFrames.slice(-3);
  for (const prev of recent) {
    if (prev.frameHash) {
      const dist = calculateHammingDistance(candidateHash, prev.frameHash);
      if (dist <= threshold) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extracts a single visual frame at specified timestamp using FFmpeg with atomic temporary file writes.
 */
function extractSingleFrame(videoPath, timestamp, outputPath, options = {}) {
  const targetWidth = options.targetWidth || DEFAULT_TARGET_WIDTH;
  const tempPath = `${outputPath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.jpg`;

  try {
    const scaleFilter = `scale=min(${targetWidth}\\,iw):-2`;

    cp.execFileSync(
      ffmpegPath,
      [
        '-y',
        '-v', 'error',
        '-ss', String(timestamp),
        '-i', videoPath,
        '-vframes', '1',
        '-vf', scaleFilter,
        '-f', 'image2',
        '-q:v', '3', // High quality JPEG
        tempPath
      ],
      { timeout: 15000 }
    );

    if (!fs.existsSync(tempPath) || fs.statSync(tempPath).size === 0) {
      throw new Error(`FFmpeg did not produce a valid frame at ${timestamp}s.`);
    }

    // Atomically rename temporary file to destination
    fs.renameSync(tempPath, outputPath);
    return true;
  } catch (err) {
    if (fs.existsSync(tempPath)) {
      try { fs.unlinkSync(tempPath); } catch (_) {}
    }
    throw err;
  }
}

/**
 * Asynchronous, cancellable single-frame extraction via child_process.spawn.
 * Registers child handle on jobState.currentProcess so cancelExtraction terminates FFmpeg immediately.
 */
function extractSingleFrameAsync(videoPath, timestamp, outputPath, options = {}, jobState = null) {
  return new Promise((resolve, reject) => {
    if (jobState?.isCancelled) {
      return reject(new Error('Frame extraction cancelled by user.'));
    }

    const targetWidth = options.targetWidth || DEFAULT_TARGET_WIDTH;
    const tempPath = `${outputPath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.jpg`;
    const scaleFilter = `scale=min(${targetWidth}\\,iw):-2`;

    const child = cp.spawn(
      ffmpegPath,
      [
        '-y',
        '-v', 'error',
        '-ss', String(timestamp),
        '-i', videoPath,
        '-vframes', '1',
        '-vf', scaleFilter,
        '-f', 'image2',
        '-q:v', '3',
        tempPath
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
    );

    if (jobState) {
      jobState.currentProcess = child;
    }

    let stderrText = '';
    child.stderr?.on('data', (chunk) => {
      if (stderrText.length < 2048) stderrText += String(chunk);
    });

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      if (fs.existsSync(tempPath)) {
        try { fs.unlinkSync(tempPath); } catch (_) {}
      }
      reject(new Error(`FFmpeg frame extraction timed out at ${timestamp}s.`));
    }, 15000);

    child.on('error', (err) => {
      clearTimeout(timer);
      if (jobState && jobState.currentProcess === child) jobState.currentProcess = null;
      if (fs.existsSync(tempPath)) {
        try { fs.unlinkSync(tempPath); } catch (_) {}
      }
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (jobState && jobState.currentProcess === child) jobState.currentProcess = null;

      if (jobState?.isCancelled) {
        if (fs.existsSync(tempPath)) {
          try { fs.unlinkSync(tempPath); } catch (_) {}
        }
        return reject(new Error('Frame extraction cancelled by user.'));
      }

      if (code !== 0 || !fs.existsSync(tempPath) || fs.statSync(tempPath).size === 0) {
        if (fs.existsSync(tempPath)) {
          try { fs.unlinkSync(tempPath); } catch (_) {}
        }
        return reject(new Error(stderrText.trim() || `FFmpeg exited with code ${code} at ${timestamp}s.`));
      }

      try {
        fs.renameSync(tempPath, outputPath);
        resolve(true);
      } catch (renameErr) {
        if (fs.existsSync(tempPath)) {
          try { fs.unlinkSync(tempPath); } catch (_) {}
        }
        reject(renameErr);
      }
    });
  });
}

/**
 * Cache directory path resolver for video frames. Scopes by userId when provided.
 */
function getFramesCacheDir(baseDir = path.resolve('backend/cache'), videoId, userId = null) {
  const safeVid = String(videoId || 'video').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeUid = userId ? String(userId).replace(/[^a-zA-Z0-9_-]/g, '_') : null;
  const dir = safeUid ? path.join(baseDir, 'frames', safeUid, safeVid) : path.join(baseDir, 'frames', safeVid);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Loads video frame extraction manifest. Scopes by userId when provided.
 */
function getVideoFrameManifest(baseDir = path.resolve('backend/cache'), videoId, userId = null) {
  try {
    const dir = getFramesCacheDir(baseDir, videoId, userId);
    const manifestPath = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return null;

    const raw = fs.readFileSync(manifestPath, 'utf8');
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

/**
 * Atomically writes video frame manifest. Scopes by userId when provided.
 */
function saveVideoFrameManifest(baseDir = path.resolve('backend/cache'), videoId, manifest, userId = null) {
  const dir = getFramesCacheDir(baseDir, videoId, userId);
  const manifestPath = path.join(dir, 'manifest.json');
  const tempPath = `${manifestPath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  if (userId && manifest) {
    manifest.ownerId = userId;
  }

  fs.writeFileSync(tempPath, JSON.stringify(manifest, null, 2), 'utf8');
  try {
    fs.renameSync(tempPath, manifestPath);
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EBUSY' || process.platform === 'win32') {
      try {
        if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
        fs.renameSync(tempPath, manifestPath);
      } catch (_) {
        fs.copyFileSync(tempPath, manifestPath);
        try { fs.unlinkSync(tempPath); } catch (_) {}
      }
    } else {
      throw err;
    }
  }
}

/**
 * Formats seconds into human-readable MM:SS or HH:MM:SS.
 */
function formatTimestampSeconds(seconds) {
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Cancels an in-progress frame extraction job (matches exact jobId or userId_videoId prefix).
 */
function cancelExtraction(jobIdOrPrefix) {
  if (!jobIdOrPrefix) return false;
  let cancelled = false;

  const exact = activeJobs.get(jobIdOrPrefix);
  if (exact) {
    exact.isCancelled = true;
    if (exact.currentProcess) {
      try { exact.currentProcess.kill('SIGTERM'); } catch (_) {}
    }
    activeJobs.delete(jobIdOrPrefix);
    cancelled = true;
  }

  for (const [id, job] of activeJobs.entries()) {
    if (id === jobIdOrPrefix || id.startsWith(`${jobIdOrPrefix}_`)) {
      job.isCancelled = true;
      if (job.currentProcess) {
        try { job.currentProcess.kill('SIGTERM'); } catch (_) {}
      }
      activeJobs.delete(id);
      cancelled = true;
    }
  }

  return cancelled;
}

/**
 * Main Video Frame Extraction Workflow
 * Extracts frames from an authorized local video file with adaptive sampling, deduplication, and resume support.
 */
async function extractVideoFrames(videoPath, videoId, options = {}, progressCallback = null) {
  const validation = validateVideoFile(videoPath, options);
  if (!validation.valid) {
    throw new Error(`Video validation failed: ${validation.error}`);
  }

  const safeVid = String(videoId || path.basename(videoPath, path.extname(videoPath))).replace(/[^a-zA-Z0-9_-]/g, '_');
  const baseCacheDir = options.cacheDir || path.resolve('backend/cache');
  const userId = options.userId || null;
  const safeUid = userId ? String(userId).replace(/[^a-zA-Z0-9_-]/g, '_') : null;
  const framesDir = getFramesCacheDir(baseCacheDir, safeVid, userId);

  // Probe metadata
  const metadata = probeVideoMetadata(validation.resolvedPath);
  const sampleInterval = options.sampleInterval || DEFAULT_SAMPLE_INTERVAL;
  const maxFrames = options.maxFrames || DEFAULT_MAX_FRAMES;
  const dedupThreshold = options.dedupThreshold !== undefined ? options.dedupThreshold : DEFAULT_DEDUP_THRESHOLD;

  // Calculate target timestamps (supports optional FFmpeg scene-change keyframes with uniform fallback)
  const targetTimestamps = options.sceneDetect
    ? detectSceneChangeTimestamps(validation.resolvedPath, metadata.duration, {
        sampleInterval,
        maxFrames,
        sceneThreshold: options.sceneThreshold
      })
    : calculateSamplingTimestamps(metadata.duration, { sampleInterval, maxFrames });

  // Register active job for cancellation
  const jobId = `${userId ? userId + '_' : ''}${safeVid}_${Date.now()}`;
  const jobState = { isCancelled: false, currentProcess: null };
  activeJobs.set(jobId, jobState);

  // Inspect existing manifest for resumption
  let manifest = getVideoFrameManifest(baseCacheDir, safeVid, userId);
  const existingFrames = manifest && Array.isArray(manifest.frames) ? manifest.frames : [];
  const completedTimestamps = new Set(existingFrames.map(f => Number(f.timestamp.toFixed(2))));

  if (!manifest) {
    manifest = {
      videoId: safeVid,
      ownerId: userId || null,
      videoFileName: path.basename(validation.resolvedPath),
      videoDuration: metadata.duration,
      videoWidth: metadata.width,
      videoHeight: metadata.height,
      videoCodec: metadata.codec,
      status: 'in_progress',
      sampleInterval,
      maxFrames,
      dedupThreshold,
      totalFramesExtracted: 0,
      duplicatesSkipped: 0,
      frames: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    saveVideoFrameManifest(baseCacheDir, safeVid, manifest, userId);
  } else {
    manifest.status = 'in_progress';
    manifest.ownerId = userId || manifest.ownerId || null;
    manifest.updatedAt = new Date().toISOString();
    saveVideoFrameManifest(baseCacheDir, safeVid, manifest, userId);
  }

  const frames = [...existingFrames];
  let duplicatesSkipped = manifest.duplicatesSkipped || 0;

  try {
    for (let i = 0; i < targetTimestamps.length; i++) {
      if (jobState.isCancelled) {
        manifest.status = 'interrupted';
        manifest.updatedAt = new Date().toISOString();
        saveVideoFrameManifest(baseCacheDir, safeVid, manifest, userId);
        throw new Error('Frame extraction cancelled by user.');
      }

      const ts = targetTimestamps[i];

      // Check if already completed in resume scenario
      if (completedTimestamps.has(ts)) {
        continue;
      }

      // Check max frames cap
      if (frames.length >= maxFrames) {
        break;
      }

      const frameIndex = frames.length + 1;
      const formattedTs = String(Math.floor(ts)).padStart(5, '0');
      const filename = `frame_${formattedTs}_${String(Math.round((ts % 1) * 100)).padStart(2, '0')}.jpg`;
      const frameOutputPath = path.join(framesDir, filename);

      // Extract single frame asynchronously so cancellation can terminate FFmpeg cleanly
      await extractSingleFrameAsync(validation.resolvedPath, ts, frameOutputPath, options, jobState);

      // Compute perceptual hash
      const frameHash = computeFrameHash(frameOutputPath);

      // Check deduplication against recent frames
      if (isDuplicateFrame(frameHash, frames, dedupThreshold)) {
        duplicatesSkipped++;
        // Delete redundant image to conserve disk space
        try { fs.unlinkSync(frameOutputPath); } catch (_) {}
      } else {
        const stat = fs.statSync(frameOutputPath);
        const frameMeta = {
          frameIndex,
          timestamp: ts,
          formattedTime: formatTimestampSeconds(ts),
          filename,
          framePath: safeUid ? `cache/frames/${safeUid}/${safeVid}/${filename}` : `cache/frames/${safeVid}/${filename}`,
          frameHash,
          width: Math.min(options.targetWidth || DEFAULT_TARGET_WIDTH, metadata.width),
          height: metadata.height ? Math.round(metadata.height * (Math.min(options.targetWidth || DEFAULT_TARGET_WIDTH, metadata.width) / metadata.width)) : 720,
          sizeBytes: stat.size
        };

        frames.push(frameMeta);
      }

      // Update manifest periodically
      manifest.totalFramesExtracted = frames.length;
      manifest.duplicatesSkipped = duplicatesSkipped;
      manifest.frames = frames;
      manifest.updatedAt = new Date().toISOString();
      saveVideoFrameManifest(baseCacheDir, safeVid, manifest, userId);

      if (typeof progressCallback === 'function') {
        const percent = Math.round(((i + 1) / targetTimestamps.length) * 100);
        progressCallback({
          processedCount: i + 1,
          totalCount: targetTimestamps.length,
          framesExtracted: frames.length,
          duplicatesSkipped,
          currentTimestamp: ts,
          progressPercentage: percent
        });
      }
    }

    manifest.status = 'completed';
    manifest.completedAt = new Date().toISOString();
    manifest.updatedAt = new Date().toISOString();
    saveVideoFrameManifest(baseCacheDir, safeVid, manifest, userId);

    return manifest;
  } catch (err) {
    if (!jobState.isCancelled) {
      manifest.status = 'failed';
      manifest.error = err.message;
      manifest.updatedAt = new Date().toISOString();
      saveVideoFrameManifest(baseCacheDir, safeVid, manifest, userId);
    }
    throw err;
  } finally {
    activeJobs.delete(jobId);
  }
}

/**
 * Clears frame cache for a specific video ID. Scopes by userId when provided.
 */
function clearVideoFrameCache(baseDir = path.resolve('backend/cache'), videoId, userId = null) {
  try {
    const dir = getFramesCacheDir(baseDir, videoId, userId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    }
    return false;
  } catch (err) {
    console.warn(`[FrameExtractor] Failed to clear frame cache for ${videoId}:`, err.message);
    return false;
  }
}

module.exports = {
  DEFAULT_SAMPLE_INTERVAL,
  DEFAULT_MAX_FRAMES,
  DEFAULT_TARGET_WIDTH,
  DEFAULT_DEDUP_THRESHOLD,
  MAX_FILE_SIZE_BYTES,
  ALLOWED_EXTENSIONS,
  validateVideoFile,
  probeVideoMetadata,
  calculateSamplingTimestamps,
  detectSceneChangeTimestamps,
  computeFrameHash,
  calculateHammingDistance,
  isDuplicateFrame,
  extractSingleFrame,
  extractSingleFrameAsync,
  getFramesCacheDir,
  getVideoFrameManifest,
  saveVideoFrameManifest,
  cancelExtraction,
  extractVideoFrames,
  clearVideoFrameCache
};
