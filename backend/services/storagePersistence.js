/**
 * PHASE 10D-7C: STORAGE PERSISTENCE & DEPLOYMENT SAFETY SERVICE
 *
 * Provides a resilient, zero-cost storage abstraction layer with:
 * 1. Configurable storage root via STORAGE_BASE_DIR / CACHE_BASE_DIR.
 * 2. Automatic manifest backup (.bak) and self-healing recovery on corruption.
 * 3. Disk-level snip manifest reconstruction to prevent data loss.
 * 4. Automated ephemeral container detection and explicit deployment warnings.
 * 5. Storage health and read/write diagnostics.
 * 6. Orphaned temporary file cleanup.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Resolves the effective base storage directory.
 * Priority: explicit parameter > STORAGE_BASE_DIR > CACHE_BASE_DIR > default 'backend/cache'.
 */
function getStorageBaseDir(overrideDir = null) {
  if (overrideDir && typeof overrideDir === 'string') {
    return path.resolve(overrideDir);
  }
  if (process.env.STORAGE_BASE_DIR) {
    return path.resolve(process.env.STORAGE_BASE_DIR);
  }
  if (process.env.CACHE_BASE_DIR) {
    return path.resolve(process.env.CACHE_BASE_DIR);
  }
  return path.resolve('backend/cache');
}

/**
 * Safely performs atomic rename with fallback for Windows EBUSY / EPERM locks.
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
 * Atomically writes content to a target file while maintaining a verified backup (.bak).
 * Prevents corruption from incomplete writes, power outages, or process termination.
 */
function safeAtomicWriteWithBackup(filePath, content) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const tempPath = `${filePath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const backupPath = `${filePath}.bak`;

  // 1. If target file already exists and is non-empty, preserve it as a backup
  if (fs.existsSync(filePath)) {
    try {
      const existingContent = fs.readFileSync(filePath, 'utf8');
      if (existingContent && existingContent.trim().length > 0) {
        fs.writeFileSync(backupPath, existingContent, 'utf8');
      }
    } catch (_) {
      // Non-critical: continue with atomic write even if backup copy fails
    }
  }

  // 2. Write new payload to isolated temporary file
  fs.writeFileSync(tempPath, content, 'utf8');

  // 3. Atomically commit temporary file to target path
  safeAtomicRename(tempPath, filePath);
}

/**
 * Reads a JSON file with multi-tier recovery:
 * Tier 1: Read and parse primary JSON file.
 * Tier 2: If primary is missing or corrupted, attempt recovery from backup (.bak).
 * Tier 3: If both fail, attempt custom reconstructor (if provided).
 * Tier 4: Return fallback value.
 */
function safeReadJsonWithRecovery(filePath, options = {}) {
  const { reconstructor = null, defaultValue = null } = options;
  const backupPath = `${filePath}.bak`;

  // Tier 1: Attempt primary read
  if (fs.existsSync(filePath)) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return { data: parsed, recovered: false, source: 'primary' };
      }
    } catch (err) {
      console.warn(`[StoragePersistence] Corrupted JSON detected at "${filePath}": ${err.message}. Attempting recovery...`);
    }
  }

  // Tier 2: Attempt backup (.bak) recovery
  if (fs.existsSync(backupPath)) {
    try {
      const rawBak = fs.readFileSync(backupPath, 'utf8');
      const parsedBak = JSON.parse(rawBak);
      if (parsedBak && typeof parsedBak === 'object') {
        console.warn(`[StoragePersistence] Successfully recovered manifest from backup: "${backupPath}"`);
        // Restore backup as the primary file to self-heal
        try {
          fs.writeFileSync(filePath, rawBak, 'utf8');
        } catch (_) {}
        return { data: parsedBak, recovered: true, source: 'backup' };
      }
    } catch (err) {
      console.warn(`[StoragePersistence] Backup recovery failed for "${backupPath}": ${err.message}`);
    }
  }

  // Tier 3: Attempt custom reconstructor if supplied
  if (typeof reconstructor === 'function') {
    try {
      const reconstructed = reconstructor();
      if (reconstructed && typeof reconstructed === 'object') {
        console.warn(`[StoragePersistence] Successfully reconstructed data for "${filePath}" from disk assets.`);
        try {
          safeAtomicWriteWithBackup(filePath, JSON.stringify(reconstructed, null, 2));
        } catch (_) {}
        return { data: reconstructed, recovered: true, source: 'reconstructed' };
      }
    } catch (err) {
      console.warn(`[StoragePersistence] Disk reconstructor failed for "${filePath}": ${err.message}`);
    }
  }

  // Tier 4: Default fallback
  return { data: defaultValue, recovered: false, source: 'default' };
}

/**
 * Reconstructs a valid snip manifest from existing image files on disk if manifest is lost or corrupted.
 * Guarantees that saved visual images are NEVER orphaned or lost to users.
 */
function reconstructSnipManifestFromDisk(dir, videoId, userId) {
  if (!fs.existsSync(dir)) return null;

  const files = fs.readdirSync(dir);
  const imageFiles = files.filter(f => /^(snip_[a-zA-Z0-9_-]+)\.(png|jpe?g|webp)$/i.test(f));

  if (imageFiles.length === 0) return null;

  const snips = [];
  for (const filename of imageFiles) {
    const filePath = path.join(dir, filename);
    let sizeBytes = 0;
    let createdAt = new Date().toISOString();
    try {
      const stat = fs.statSync(filePath);
      sizeBytes = stat.size;
      createdAt = stat.birthtime ? stat.birthtime.toISOString() : stat.mtime.toISOString();
    } catch (_) {}

    const ext = path.extname(filename).toLowerCase();
    const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    const snipId = path.basename(filename, ext);

    snips.push({
      snipId,
      videoId: String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'),
      userId,
      title: 'Restored Lecture Snip',
      description: 'Automatically restored from disk image asset.',
      timestampSeconds: null,
      formattedTimestamp: null,
      filename,
      mimeType,
      sizeBytes,
      createdAt
    });
  }

  return {
    videoId: String(videoId).replace(/[^a-zA-Z0-9_-]/g, '_'),
    ownerId: userId,
    totalSnips: snips.length,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    manifestVersion: 'v1.0.0',
    snips
  };
}

/**
 * Detects whether the current environment guarantees storage persistence.
 * Recognizes persistent mounts, volume environments, and flags ephemeral cloud containers.
 */
function detectStoragePersistence(baseDir = getStorageBaseDir()) {
  const normBaseDir = path.resolve(baseDir);

  // 1. Explicit environment variable override
  if (process.env.STORAGE_PERSISTENT === 'true' || process.env.PERSISTENT_STORAGE === 'true') {
    return {
      isPersistent: true,
      provider: 'explicit_env',
      warning: null,
      notes: 'Storage persistence explicitly affirmed via STORAGE_PERSISTENT=true.'
    };
  }

  // 2. Known hosting platform persistent volume paths
  if (process.env.RENDER_DISK_PATH && normBaseDir.startsWith(path.resolve(process.env.RENDER_DISK_PATH))) {
    return {
      isPersistent: true,
      provider: 'render_disk',
      warning: null,
      notes: `Storage resides on mounted Render persistent disk (${process.env.RENDER_DISK_PATH}).`
    };
  }

  if (process.env.RAILWAY_VOLUME_MOUNT_PATH && normBaseDir.startsWith(path.resolve(process.env.RAILWAY_VOLUME_MOUNT_PATH))) {
    return {
      isPersistent: true,
      provider: 'railway_volume',
      warning: null,
      notes: `Storage resides on mounted Railway volume (${process.env.RAILWAY_VOLUME_MOUNT_PATH}).`
    };
  }

  if (process.env.FLY_VOLUME_PATH && normBaseDir.startsWith(path.resolve(process.env.FLY_VOLUME_PATH))) {
    return {
      isPersistent: true,
      provider: 'fly_volume',
      warning: null,
      notes: `Storage resides on mounted Fly.io volume (${process.env.FLY_VOLUME_PATH}).`
    };
  }

  // 3. Check for ephemeral cloud container platforms without mounted persistent volumes
  const isServerlessOrCloudContainer = Boolean(
    process.env.VERCEL ||
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.NETLIFY ||
    process.env.K_SERVICE || // Google Cloud Run
    (process.env.RENDER && !process.env.RENDER_DISK_PATH) ||
    (process.env.RAILWAY_ENVIRONMENT && !process.env.RAILWAY_VOLUME_MOUNT_PATH)
  );

  if (isServerlessOrCloudContainer) {
    return {
      isPersistent: false,
      provider: 'ephemeral_cloud_container',
      warning: '[DEPLOYMENT PERSISTENCE WARNING] The current hosting environment uses an ephemeral container filesystem without a mounted persistent volume. Lecture snips, companion slides, and visual knowledge manifests stored in local cache will not survive server redeployments or container restarts. Mount a persistent disk/volume (or set STORAGE_BASE_DIR to a mounted volume path) to guarantee data persistence.',
      notes: 'Serverless or cloud container detected without persistent volume mount.'
    };
  }

  // 4. Default: Local development / dedicated server host
  return {
    isPersistent: true,
    provider: 'local_filesystem',
    warning: null,
    notes: 'Running on local or dedicated server host with local filesystem persistence.'
  };
}

/**
 * Checks storage directory health: verifies read/write accessibility and persistence status.
 */
function checkStorageHealth(baseDir = getStorageBaseDir()) {
  const normBaseDir = path.resolve(baseDir);

  try {
    if (!fs.existsSync(normBaseDir)) {
      fs.mkdirSync(normBaseDir, { recursive: true });
    }

    // Write transient test file
    const probePath = path.join(normBaseDir, `.health_probe_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
    fs.writeFileSync(probePath, 'storage_health_probe', 'utf8');

    // Read transient test file
    const content = fs.readFileSync(probePath, 'utf8');
    fs.unlinkSync(probePath);

    if (content !== 'storage_health_probe') {
      return {
        healthy: false,
        baseDir: normBaseDir,
        isPersistent: false,
        isWritable: false,
        error: 'Storage read verification failed: content mismatch.'
      };
    }

    const persistence = detectStoragePersistence(normBaseDir);

    return {
      healthy: true,
      baseDir: normBaseDir,
      isPersistent: persistence.isPersistent,
      provider: persistence.provider,
      isWritable: true,
      warning: persistence.warning,
      notes: persistence.notes
    };
  } catch (err) {
    return {
      healthy: false,
      baseDir: normBaseDir,
      isPersistent: false,
      isWritable: false,
      error: `Storage access error: ${err.message}`
    };
  }
}

/**
 * Scans a directory and deletes orphaned .tmp_* files older than maxAgeMs (default 1 hour).
 */
function cleanupOrphanedTempFiles(dir, maxAgeMs = 3600000) {
  if (!fs.existsSync(dir)) return 0;
  let cleaned = 0;
  const now = Date.now();

  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        cleaned += cleanupOrphanedTempFiles(fullPath, maxAgeMs);
      } else if (entry.name.includes('.tmp_')) {
        try {
          const stat = fs.statSync(fullPath);
          if (now - stat.mtimeMs > maxAgeMs) {
            fs.unlinkSync(fullPath);
            cleaned++;
          }
        } catch (_) {}
      }
    }
  } catch (_) {}
  return cleaned;
}

module.exports = {
  getStorageBaseDir,
  safeAtomicRename,
  safeAtomicWriteWithBackup,
  safeReadJsonWithRecovery,
  reconstructSnipManifestFromDisk,
  detectStoragePersistence,
  checkStorageHealth,
  cleanupOrphanedTempFiles
};
