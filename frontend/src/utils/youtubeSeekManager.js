/**
 * PHASE 10D-7D: YOUTUBE TIMESTAMP SEEK MANAGER & PENDING QUEUE
 *
 * Lightweight, deterministic pending-seek manager for YouTube IFrame Player API.
 * Ensures timestamp seek commands are never dropped during player initialization
 * or state transitions.
 *
 * Architectural Guarantees:
 * 1. Immediate seek when player is ready.
 * 2. Deterministic pending seek when player is initializing (latest-request precedence).
 * 3. Automatic execution and clearing of pending seek on player readiness.
 * 4. Stale request eviction on videoId change or player teardown.
 * 5. Strict timestamp validation (rejects negative, NaN, Infinity, out-of-range).
 * 6. Zero timers, zero polling, zero memory leaks.
 */

/**
 * Validates and normalizes timestamp inputs.
 * Accepts numerical seconds or formatted timestamp strings (e.g., "02:45", "~02:45", "01:15:30", "165s").
 *
 * @param {number|string} ts
 * @param {number|null} maxDuration
 * @returns {number|null} Normalized non-negative seconds, or null if invalid
 */
export function validateSeekTimestamp(ts, maxDuration = null) {
  if (typeof ts === 'boolean' || ts === null || ts === undefined) {
    return null;
  }

  let sec = null;

  if (typeof ts === 'number') {
    sec = ts;
  } else if (typeof ts === 'string') {
    const clean = ts.trim().replace(/^~/, '').trim();
    if (!clean || /^-/.test(clean)) return null;

    if (clean.includes(':')) {
      const parts = clean.split(':').map(p => parseFloat(p));
      if (parts.some(p => isNaN(p) || !Number.isFinite(p) || p < 0)) return null;

      if (parts.length === 3) {
        sec = parts[0] * 3600 + parts[1] * 60 + parts[2];
      } else if (parts.length === 2) {
        sec = parts[0] * 60 + parts[1];
      } else if (parts.length === 1) {
        sec = parts[0];
      }
    } else {
      const numMatch = clean.match(/^([0-9]+(?:\.[0-9]+)?)(?:s)?$/i);
      if (numMatch) {
        sec = parseFloat(numMatch[1]);
      }
    }
  }

  // Reject NaN, Infinity, negative, or non-finite numbers
  if (sec === null || typeof sec !== 'number' || isNaN(sec) || !Number.isFinite(sec) || sec < 0) {
    return null;
  }

  // Enforce maximum video duration limit if provided
  if (typeof maxDuration === 'number' && Number.isFinite(maxDuration) && maxDuration > 0) {
    if (sec > maxDuration) {
      return null;
    }
  }

  return Math.round(sec * 100) / 100;
}

/**
 * Manages player readiness state and pending seek execution.
 */
export class YouTubeSeekManager {
  constructor(options = {}) {
    this.player = null;
    this.isReady = false;
    this.activeVideoId = options.videoId ? String(options.videoId).trim() : null;
    this.pendingSeek = null;
    this.onSeekExecuted = typeof options.onSeekExecuted === 'function' ? options.onSeekExecuted : null;
  }

  /**
   * Sets or updates the active videoId.
   * Evicts any pending seek if the videoId changes to prevent cross-video state leakage.
   */
  setVideoId(videoId) {
    const cleanVid = videoId ? String(videoId).trim() : null;
    if (this.activeVideoId !== cleanVid) {
      this.pendingSeek = null;
      this.activeVideoId = cleanVid;
      this.isReady = false;
      this.player = null;
    }
  }

  /**
   * Registers player readiness.
   * Executes and clears any pending seek targeting this video instance.
   */
  setPlayerReady(playerInstance, videoId = null) {
    if (!playerInstance || typeof playerInstance.seekTo !== 'function') {
      return { executed: false, error: 'Invalid player instance' };
    }

    if (videoId) {
      const cleanVid = String(videoId).trim();
      if (this.activeVideoId !== cleanVid) {
        this.setVideoId(cleanVid);
      }
    }

    this.player = playerInstance;
    this.isReady = true;

    // Check if a pending seek was queued for this video
    if (this.pendingSeek) {
      const pending = this.pendingSeek;
      this.pendingSeek = null; // Clear pending before execution to prevent double-execution

      if (!pending.videoId || pending.videoId === this.activeVideoId) {
        const success = this._executeSeek(pending.seconds);
        if (success && this.onSeekExecuted) {
          try {
            this.onSeekExecuted(pending.seconds, pending.videoId);
          } catch (_) {}
        }
        return { executed: success, seconds: pending.seconds, fromPending: true };
      }
    }

    return { executed: false };
  }

  /**
   * Seeks to a specified timestamp immediately if player is ready,
   * or stores the latest valid request as pending until player readiness.
   */
  seekTo(timestamp, videoId = null) {
    const validSec = validateSeekTimestamp(timestamp);
    if (validSec === null) {
      return { success: false, reason: 'invalid_timestamp' };
    }

    const targetVid = videoId ? String(videoId).trim() : this.activeVideoId;
    if (videoId && this.activeVideoId && this.activeVideoId !== targetVid) {
      return { success: false, reason: 'video_mismatch' };
    }

    // Verify against video duration if available
    if (this.player && typeof this.player.getDuration === 'function') {
      try {
        const dur = this.player.getDuration();
        if (typeof dur === 'number' && Number.isFinite(dur) && dur > 0 && validSec > dur) {
          return { success: false, reason: 'out_of_range', maxDuration: dur };
        }
      } catch (_) {}
    }

    // If player is ready, execute seek immediately
    if (this.isReady && this.player && typeof this.player.seekTo === 'function') {
      const success = this._executeSeek(validSec);
      if (success) {
        this.pendingSeek = null;
        if (this.onSeekExecuted) {
          try {
            this.onSeekExecuted(validSec, targetVid);
          } catch (_) {}
        }
        return { success: true, executed: true, seconds: validSec };
      }
    }

    // Player not ready: store latest valid request deterministically
    this.pendingSeek = {
      seconds: validSec,
      videoId: targetVid,
      requestedAt: Date.now()
    };

    return { success: true, executed: false, pending: true, seconds: validSec };
  }

  /**
   * Internal helper to safely invoke the YouTube IFrame seekTo API.
   */
  _executeSeek(seconds) {
    if (!this.player || typeof this.player.seekTo !== 'function') return false;
    try {
      this.player.seekTo(seconds, true);
      return true;
    } catch (err) {
      console.warn('[YouTubeSeekManager] seekTo invocation failed:', err.message);
      return false;
    }
  }

  /**
   * Returns the current playback position in seconds if player is ready.
   */
  getCurrentTime() {
    if (this.player && typeof this.player.getCurrentTime === 'function') {
      try {
        const t = this.player.getCurrentTime();
        if (typeof t === 'number' && Number.isFinite(t) && t >= 0) return t;
      } catch (_) {}
    }
    return null;
  }

  /**
   * Retrieves the current pending seek request if any.
   */
  getPendingSeek() {
    return this.pendingSeek ? { ...this.pendingSeek } : null;
  }

  /**
   * Clears the pending seek request.
   */
  clearPendingSeek() {
    this.pendingSeek = null;
  }

  /**
   * Resets all internal player references and pending state.
   */
  reset() {
    this.player = null;
    this.isReady = false;
    this.pendingSeek = null;
    this.activeVideoId = null;
  }

  /**
   * Safely destroys the underlying player instance and resets state.
   */
  destroy() {
    if (this.player && typeof this.player.destroy === 'function') {
      try {
        this.player.destroy();
      } catch (_) {}
    }
    this.reset();
  }
}

/**
 * Factory helper for creating YouTubeSeekManager instances.
 */
export function createYouTubeSeekManager(options = {}) {
  return new YouTubeSeekManager(options);
}
