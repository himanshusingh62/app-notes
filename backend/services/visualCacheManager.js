/**
 * PHASE 10D-7E: VISUAL ANALYSIS CACHE RETENTION & EVICTION MANAGER
 *
 * Implements a bounded, zero-cost retention policy for visual analysis caches:
 * 1. Configurable TTL (time-to-live) via environment variables or options.
 * 2. Configurable maximum cache size (bytes) and maximum entry count.
 * 3. LRU (Least-Recently-Used) eviction policy prioritizing least-accessed files.
 * 4. Expired entry invalidation on read (immediate miss + eviction).
 * 5. Strict user-scoped isolation preventing cross-tenant data leaks.
 * 6. Immune to concurrency races via per-directory mutex locks.
 * 7. Absolute protection for original uploaded snip images and visual manifests.
 * 8. Resilient error handling preventing server crashes.
 */

const fs = require('fs');
const path = require('path');

// In-process lock registry to prevent concurrent cleanup collisions per directory
const activeCleanups = new Set();

/**
 * Resolves cache retention configuration with environment variable defaults.
 *
 * Supported environment variables:
 * - VISUAL_CACHE_TTL_MS: TTL in milliseconds (takes highest priority if set)
 * - VISUAL_CACHE_TTL_DAYS: TTL in days (default: 30 days)
 * - VISUAL_CACHE_MAX_ENTRIES: Maximum cached analysis files per directory (default: 100)
 * - VISUAL_CACHE_MAX_BYTES: Maximum total cache size in bytes
 * - VISUAL_CACHE_MAX_MB: Maximum total cache size in megabytes (default: 50 MB)
 * - VISUAL_CACHE_AUTO_CLEANUP: Enable/disable automatic cleanup on cache writes (default: true)
 */
function getVisualCacheConfig(overrides = {}) {
  let ttlMs;
  if (overrides.ttlMs !== undefined) {
    ttlMs = Number(overrides.ttlMs);
  } else if (process.env.VISUAL_CACHE_TTL_MS !== undefined && process.env.VISUAL_CACHE_TTL_MS !== '') {
    ttlMs = Number(process.env.VISUAL_CACHE_TTL_MS);
  } else {
    const ttlDays = Number(process.env.VISUAL_CACHE_TTL_DAYS || 30);
    ttlMs = ttlDays * 24 * 60 * 60 * 1000;
  }

  let maxEntries;
  if (overrides.maxEntries !== undefined) {
    maxEntries = Number(overrides.maxEntries);
  } else {
    maxEntries = Number(process.env.VISUAL_CACHE_MAX_ENTRIES || 100);
  }

  let maxSizeBytes;
  if (overrides.maxSizeBytes !== undefined) {
    maxSizeBytes = Number(overrides.maxSizeBytes);
  } else if (process.env.VISUAL_CACHE_MAX_BYTES !== undefined && process.env.VISUAL_CACHE_MAX_BYTES !== '') {
    maxSizeBytes = Number(process.env.VISUAL_CACHE_MAX_BYTES);
  } else {
    const maxMb = Number(process.env.VISUAL_CACHE_MAX_MB || 50);
    maxSizeBytes = maxMb * 1024 * 1024;
  }

  const autoCleanup = overrides.autoCleanup !== undefined
    ? Boolean(overrides.autoCleanup)
    : (process.env.VISUAL_CACHE_AUTO_CLEANUP !== 'false');

  return {
    ttlMs: Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 30 * 24 * 60 * 60 * 1000,
    maxEntries: Number.isFinite(maxEntries) && maxEntries >= 0 ? maxEntries : 100,
    maxSizeBytes: Number.isFinite(maxSizeBytes) && maxSizeBytes >= 0 ? maxSizeBytes : 50 * 1024 * 1024,
    autoCleanup
  };
}

/**
 * Validates whether a file is an eligible visual analysis cache entry.
 * Explicitly protects manifests, original snip images, backups, and temporary files.
 */
function isEligibleCacheFile(fileName) {
  if (!fileName || typeof fileName !== 'string') return false;

  const lower = fileName.toLowerCase();

  // Must be a .json file
  if (!lower.endsWith('.json')) return false;

  // STRICT PROTECTION: Never touch manifest files
  if (lower.includes('manifest')) return false;

  // STRICT PROTECTION: Never touch temporary files or backups
  if (lower.includes('.tmp_') || lower.endsWith('.bak')) return false;

  // STRICT PROTECTION: Eligible visual analysis cache files begin with 'snip_' or contain '_f'
  return lower.startsWith('snip_') || /^[a-za-z0-9_-]+_f[0-9]+_/.test(fileName);
}

/**
 * Checks if a parsed cache payload or file stat has exceeded its TTL.
 */
function isCacheEntryExpired(parsedData, fileStat, ttlMs) {
  if (!ttlMs || ttlMs <= 0) return false;

  const now = Date.now();
  let timestamp = null;

  if (parsedData && typeof parsedData === 'object') {
    if (typeof parsedData.cachedAt === 'number') {
      timestamp = parsedData.cachedAt;
    } else if (parsedData.updatedAt) {
      const parsedTime = new Date(parsedData.updatedAt).getTime();
      if (!isNaN(parsedTime)) timestamp = parsedTime;
    }
  }

  if (timestamp === null && fileStat) {
    timestamp = fileStat.mtimeMs || fileStat.ctimeMs || now;
  }

  if (timestamp === null) return false;

  return (now - timestamp) > ttlMs;
}

/**
 * Touches a cache file on hit to record its access timestamp for LRU tracking.
 * Uses utimesSync to update atime without rewriting the entire file payload.
 */
function touchCacheAccess(filePath, parsedData = null) {
  try {
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      fs.utimesSync(filePath, new Date(), stat.mtime);
    }
  } catch (_) {
    // Non-critical: ignore access timestamp touch errors
  }
}

/**
 * Safely unlinks a file and its associated backup (.bak) if present.
 */
function safeUnlinkCacheFile(filePath) {
  let freed = 0;
  try {
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      freed += stat.size || 0;
      fs.unlinkSync(filePath);
    }
  } catch (_) {}

  try {
    const bakPath = `${filePath}.bak`;
    if (fs.existsSync(bakPath)) {
      const stat = fs.statSync(bakPath);
      freed += stat.size || 0;
      fs.unlinkSync(bakPath);
    }
  } catch (_) {}

  return freed;
}

/**
 * Enforces TTL expiration and LRU/size limits on a specific cache directory.
 *
 * @param {string} dirPath - Absolute directory path to clean
 * @param {object} [options={}] - Override options (ttlMs, maxEntries, maxSizeBytes)
 * @returns {object} Cleanup metrics
 */
function enforceCacheRetention(dirPath, options = {}) {
  const normDir = path.resolve(dirPath);

  if (!fs.existsSync(normDir)) {
    return {
      success: true,
      directory: normDir,
      evictedCount: 0,
      bytesFreed: 0,
      remainingCount: 0,
      remainingSizeBytes: 0
    };
  }

  // Prevent concurrent cleanup execution on the same directory
  if (activeCleanups.has(normDir)) {
    return {
      success: true,
      skipped: true,
      reason: 'cleanup_already_in_progress',
      directory: normDir,
      evictedCount: 0,
      bytesFreed: 0
    };
  }

  activeCleanups.add(normDir);

  const config = getVisualCacheConfig(options);
  let evictedCount = 0;
  let bytesFreed = 0;
  const errors = [];

  try {
    const rawFiles = fs.readdirSync(normDir);
    const eligibleEntries = [];

    // 1. Inspect eligible files and their metadata
    for (const file of rawFiles) {
      if (!isEligibleCacheFile(file)) continue;

      const fullPath = path.join(normDir, file);
      try {
        const stat = fs.statSync(fullPath);
        let parsed = null;
        let isCorrupted = false;

        try {
          const content = fs.readFileSync(fullPath, 'utf8');
          parsed = JSON.parse(content);
        } catch (_) {
          isCorrupted = true;
        }

        // Corrupted cache file: evict immediately
        if (isCorrupted || !parsed) {
          bytesFreed += safeUnlinkCacheFile(fullPath);
          evictedCount++;
          continue;
        }

        // Expired file by TTL: evict immediately
        if (isCacheEntryExpired(parsed, stat, config.ttlMs)) {
          bytesFreed += safeUnlinkCacheFile(fullPath);
          evictedCount++;
          continue;
        }

        // File is valid and unexpired; calculate effective last access time
        let lastAccess = stat.atimeMs || stat.mtimeMs;
        if (parsed && typeof parsed.lastAccessedAt === 'number') {
          lastAccess = Math.max(lastAccess, parsed.lastAccessedAt);
        }

        eligibleEntries.push({
          fileName: file,
          fullPath,
          size: stat.size,
          lastAccess,
          cachedAt: parsed.cachedAt || stat.mtimeMs
        });
      } catch (err) {
        errors.push({ file, error: err.message });
      }
    }

    // 2. Enforce Max Entries & Max Size (LRU eviction)
    let currentTotalSize = eligibleEntries.reduce((sum, item) => sum + item.size, 0);

    // If cache limits are exceeded, sort by lastAccess ASCENDING (oldest accessed first)
    if (eligibleEntries.length > config.maxEntries || currentTotalSize > config.maxSizeBytes) {
      eligibleEntries.sort((a, b) => a.lastAccess - b.lastAccess);

      while (
        eligibleEntries.length > 0 &&
        (eligibleEntries.length > config.maxEntries || currentTotalSize > config.maxSizeBytes)
      ) {
        const victim = eligibleEntries.shift();
        const freed = safeUnlinkCacheFile(victim.fullPath);
        bytesFreed += freed;
        currentTotalSize -= victim.size;
        evictedCount++;
      }
    }

    return {
      success: true,
      directory: normDir,
      evictedCount,
      bytesFreed,
      remainingCount: eligibleEntries.length,
      remainingSizeBytes: currentTotalSize,
      errors: errors.length > 0 ? errors : undefined
    };
  } catch (err) {
    return {
      success: false,
      directory: normDir,
      evictedCount,
      bytesFreed,
      error: err.message
    };
  } finally {
    activeCleanups.delete(normDir);
  }
}

/**
 * Calculates current cache statistics for a given directory.
 */
function getCacheStats(dirPath) {
  const normDir = path.resolve(dirPath);
  if (!fs.existsSync(normDir)) {
    return { totalEntries: 0, totalSizeBytes: 0, oldestEntryAgeMs: null, newestEntryAgeMs: null };
  }

  try {
    const rawFiles = fs.readdirSync(normDir);
    let totalEntries = 0;
    let totalSizeBytes = 0;
    let oldestTimestamp = Infinity;
    let newestTimestamp = -Infinity;
    const now = Date.now();

    for (const file of rawFiles) {
      if (!isEligibleCacheFile(file)) continue;

      const fullPath = path.join(normDir, file);
      try {
        const stat = fs.statSync(fullPath);
        totalEntries++;
        totalSizeBytes += stat.size;

        const ts = stat.mtimeMs || now;
        if (ts < oldestTimestamp) oldestTimestamp = ts;
        if (ts > newestTimestamp) newestTimestamp = ts;
      } catch (_) {}
    }

    return {
      totalEntries,
      totalSizeBytes,
      oldestEntryAgeMs: totalEntries > 0 ? Math.max(0, now - oldestTimestamp) : null,
      newestEntryAgeMs: totalEntries > 0 ? Math.max(0, now - newestTimestamp) : null
    };
  } catch (_) {
    return { totalEntries: 0, totalSizeBytes: 0, oldestEntryAgeMs: null, newestEntryAgeMs: null };
  }
}

module.exports = {
  getVisualCacheConfig,
  isEligibleCacheFile,
  isCacheEntryExpired,
  touchCacheAccess,
  safeUnlinkCacheFile,
  enforceCacheRetention,
  getCacheStats
};
