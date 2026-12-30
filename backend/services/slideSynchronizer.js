/**
 * Phase 10B Step 3: Slide-Transcript Synchronization Engine
 *
 * Deterministically aligns user-provided companion lecture slides with timestamped
 * YouTube lecture transcripts.
 *
 * Pedagogical & Accuracy Principles:
 * - Deterministic lexical keyword overlap and sequence consistency.
 * - ZERO AI model calls (0 Gemini/Ollama quota consumed).
 * - Honest timestamp classification:
 *   - 'approximate': Lexically matched to transcript segment start time.
 *   - 'exact': Only when supported by reliable explicit timestamp evidence.
 *   - 'unmatched': Slides with insufficient lexical overlap remain unmatched with NO fabricated timestamps.
 * - Preserves original slide order and numbering (1..N).
 * - Allows multiple slides to correspond to the same topic.
 * - Preserves user isolation and never leaks filesystem paths to frontend.
 */

const fs = require('fs');
const path = require('path');
const slideStorage = require('./slideStorage');

const SYNC_MANIFEST_VERSION = '1.0.0';
const MIN_CONFIDENCE_THRESHOLD = 0.28; // Minimum score required for an approximate match

// Standard English & conversational lecture stopwords
const STOPWORDS = new Set([
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'am', 'an', 'and', 'any', 'are', 'aren',
  'arent', 'as', 'at', 'be', 'because', 'been', 'before', 'being', 'below', 'between', 'both', 'but',
  'by', 'can', 'cannot', 'could', 'did', 'do', 'does', 'doing', 'down', 'during', 'each', 'few', 'for',
  'from', 'further', 'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers', 'herself', 'him',
  'himself', 'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'itself', 'just', 'let', 'me',
  'more', 'most', 'my', 'myself', 'no', 'nor', 'not', 'of', 'off', 'on', 'once', 'only', 'or', 'other',
  'ought', 'our', 'ours', 'ourselves', 'out', 'over', 'own', 'same', 'she', 'should', 'so', 'some',
  'such', 'than', 'that', 'the', 'their', 'theirs', 'them', 'themselves', 'then', 'there', 'these',
  'they', 'this', 'those', 'through', 'to', 'too', 'under', 'until', 'up', 'very', 'was', 'wasnt',
  'we', 'were', 'werent', 'what', 'when', 'where', 'which', 'while', 'who', 'whom', 'why', 'with',
  'wont', 'would', 'you', 'your', 'yours', 'yourself', 'yourselves', 'yeah', 'okay', 'like', 'um',
  'uh', 'right', 'know', 'going', 'talk', 'see', 'look', 'say', 'said', 'today'
]);

const GENERIC_LECTURE_TERMS = new Set([
  'algorithm', 'algorithms', 'example', 'examples', 'problem', 'problems', 'solution', 'solutions',
  'question', 'questions', 'answer', 'answers', 'topic', 'topics', 'chapter', 'chapters',
  'section', 'sections', 'lecture', 'lectures', 'slide', 'slides', 'video', 'videos',
  'introduction', 'overview', 'summary', 'concept', 'concepts', 'method', 'methods',
  'step', 'steps', 'part', 'parts', 'note', 'notes', 'figure', 'diagram', 'table'
]);

/**
 * Normalizes text for keyword tokenization.
 * Lowercases, strips punctuation, and collapses multiple whitespace.
 */
function normalizeText(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9\s_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts unique keyword tokens from text, filtering stopwords and short strings (< 3 chars).
 */
function extractKeywords(text, options = {}) {
  const norm = normalizeText(text);
  if (!norm) return new Set();

  const filterGeneric = Boolean(options.filterGeneric);
  const words = norm.split(' ');
  const keywords = new Set();

  for (const word of words) {
    const clean = word.trim();
    if (clean.length < 3 || STOPWORDS.has(clean) || /^\d+$/.test(clean)) continue;
    if (filterGeneric && GENERIC_LECTURE_TERMS.has(clean)) continue;
    keywords.add(clean);
  }

  return keywords;
}

/**
 * Formats seconds into human-readable MM:SS or HH:MM:SS format.
 */
function formatSeconds(seconds) {
  if (typeof seconds !== 'number' || isNaN(seconds) || seconds < 0) return null;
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
 * Calculates lexical Jaccard overlap between two keyword sets.
 */
function calculateLexicalOverlap(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }

  // Weight by smaller set to prioritize slide vocabulary coverage
  return intersection / Math.min(setA.size, setB.size);
}

/**
 * Extracts a concise human-readable topic or title from slide text.
 */
function extractSlideTopic(slideText, fallbackIndex = 1) {
  if (!slideText || typeof slideText !== 'string' || !slideText.trim()) {
    return `Lecture Slide ${fallbackIndex}`;
  }

  const lines = slideText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length > 0) {
    // Take first non-empty line as topic, capped at 75 chars
    const candidate = lines[0].replace(/^[-*#•\d.]+\s*/, '').trim();
    if (candidate.length >= 3) {
      return candidate.length > 75 ? `${candidate.slice(0, 72)}...` : candidate;
    }
  }

  return `Lecture Slide ${fallbackIndex}`;
}

/**
 * Builds temporal context windows across transcript segments using a symmetric [-20s, +60s] window
 * so slides shown slightly before or after spoken explanation both align cleanly.
 */
function buildTranscriptWindows(transcriptSegments, backSec = 20, forwardSec = 60) {
  if (!Array.isArray(transcriptSegments) || transcriptSegments.length === 0) {
    return [];
  }

  const windows = [];

  for (let i = 0; i < transcriptSegments.length; i++) {
    const centerSeg = transcriptSegments[i];
    const centerStart = centerSeg.start || 0;
    const windowStart = Math.max(0, centerStart - Math.max(0, Number(backSec) || 0));
    const windowEnd = centerStart + Math.max(10, Number(forwardSec) || 60);

    const segmentIndices = [];
    const windowTexts = [];

    for (let j = i - 1; j >= 0; j--) {
      const prevSeg = transcriptSegments[j];
      const prevStart = prevSeg.start || 0;
      if (prevStart < windowStart) break;
      segmentIndices.unshift(j);
      windowTexts.unshift(prevSeg.text || '');
    }

    segmentIndices.push(i);
    windowTexts.push(centerSeg.text || '');

    for (let j = i + 1; j < transcriptSegments.length; j++) {
      const nextSeg = transcriptSegments[j];
      const nextStart = nextSeg.start || 0;
      if (nextStart > windowEnd) break;
      segmentIndices.push(j);
      windowTexts.push(nextSeg.text || '');
    }

    const combinedText = windowTexts.join(' ');
    const keywords = extractKeywords(combinedText);

    windows.push({
      centerIndex: i,
      segmentIndices,
      start: transcriptSegments[segmentIndices[0]].start ?? centerStart,
      end: transcriptSegments[segmentIndices[segmentIndices.length - 1]].end || windowEnd,
      combinedText,
      keywords
    });
  }

  return windows;
}

/**
 * Synchronizes uploaded companion slides with timestamped transcript segments.
 *
 * @param {object} params
 * @param {object} params.slideManifest - Loaded companion slide manifest
 * @param {Array<object>} params.transcriptSegments - Normalized transcript segments
 * @param {string} params.videoId - YouTube video ID
 * @param {string} params.userId - Authenticated user ID
 * @returns {object} Structured synchronization manifest
 */
function synchronizeSlidesWithTranscript({ slideManifest, transcriptSegments, videoId, userId }) {
  if (!slideManifest || !Array.isArray(slideManifest.slides)) {
    throw new Error('Valid slide manifest is required for synchronization.');
  }

  const safeVid = String(videoId || slideManifest.videoId || '').trim();
  const safeUid = String(userId || slideManifest.ownerId || '').trim();
  const rawSegments = Array.isArray(transcriptSegments) ? transcriptSegments : [];

  // Sort slides by original slideNumber
  const sortedSlides = [...slideManifest.slides].sort((a, b) => (a.slideNumber || 0) - (b.slideNumber || 0));
  const windows = buildTranscriptWindows(rawSegments);

  const results = [];
  let matchedCount = 0;
  let unmatchedCount = 0;
  let lastMatchedTime = 0;

  for (let sIdx = 0; sIdx < sortedSlides.length; sIdx++) {
    const slide = sortedSlides[sIdx];
    const slideNumber = slide.slideNumber || sIdx + 1;
    const filename = slide.filename || `slide_${String(slideNumber).padStart(4, '0')}.jpg`;
    const slideText = slide.text || '';
    const slideKeywords = extractKeywords(slideText, { filterGeneric: true });
    const topic = extractSlideTopic(slideText, slideNumber);

    // If slide has zero extractable text or fewer than 2 domain keywords: fall back to unfiltered once, else unmatched
    const effectiveKeywords = slideKeywords.size >= 2 ? slideKeywords : extractKeywords(slideText);
    if (effectiveKeywords.size < 2 || windows.length === 0) {
      unmatchedCount++;
      results.push({
        slideNumber,
        filename,
        topic,
        matchedSegmentIds: [],
        transcriptExcerpt: null,
        timestamp: null,
        formattedTime: null,
        timestampStatus: 'unmatched',
        confidence: 0,
        matchingEvidence: {
          matchedKeywords: [],
          lexicalScore: 0,
          sequenceBonus: 0,
          totalScore: 0,
          reason: slideKeywords.size < 2
            ? 'Slide contains insufficient extracted text for reliable keyword alignment'
            : 'No transcript segments available for matching'
        }
      });
      continue;
    }

    // Evaluate matching against candidate transcript windows
    let bestWindow = null;
    let bestScore = 0;
    let bestMatchedKeywords = [];
    let bestLexicalScore = 0;
    let bestSequenceBonus = 0;

    for (let wIdx = 0; wIdx < windows.length; wIdx++) {
      const win = windows[wIdx];
      const matched = [];

      for (const kw of effectiveKeywords) {
        if (win.keywords.has(kw)) matched.push(kw);
      }

      if (matched.length === 0) continue;

      // Lexical overlap ratio
      const lexicalScore = matched.length / effectiveKeywords.size;

      // Sequential continuity bonus: lecture slides generally progress forward in time
      let sequenceBonus = 0;
      if (win.start >= lastMatchedTime) {
        sequenceBonus = 0.08; // Mild bonus for chronological forward progression
      } else {
        sequenceBonus = -0.05; // Mild penalty for jumping backward in timeline
      }

      const totalScore = Math.min(1.0, Math.max(0, Number((lexicalScore + sequenceBonus).toFixed(3))));

      if (totalScore > bestScore && matched.length >= 2) {
        bestScore = totalScore;
        bestWindow = win;
        bestMatchedKeywords = matched;
        bestLexicalScore = Number(lexicalScore.toFixed(3));
        bestSequenceBonus = sequenceBonus;
      }
    }

    // Check threshold for match acceptance
    if (bestWindow && bestScore >= MIN_CONFIDENCE_THRESHOLD) {
      matchedCount++;

      // Identify the exact segment within bestWindow that contains the highest concentration of matched keywords
      let bestSegIndex = bestWindow.centerIndex;
      let maxSegKwCount = -1;
      for (const sIdx of bestWindow.segmentIndices) {
        const seg = rawSegments[sIdx];
        if (!seg) continue;
        const segKws = extractKeywords(seg.text);
        let count = 0;
        for (const kw of effectiveKeywords) {
          if (segKws.has(kw)) count++;
        }
        if (count > maxSegKwCount) {
          maxSegKwCount = count;
          bestSegIndex = sIdx;
        }
      }

      const matchedSeg = rawSegments[bestSegIndex] || rawSegments[bestWindow.centerIndex] || {};
      const segStart = typeof matchedSeg.start === 'number' ? matchedSeg.start : bestWindow.start;
      const cleanTs = Number(segStart.toFixed(2));

      // Update chronological anchor
      lastMatchedTime = cleanTs;

      // Format a concise excerpt from the matched transcript segment
      const excerpt = (matchedSeg.text || bestWindow.combinedText.slice(0, 160)).trim();

      // Determine timestamp status: Lexical matching against transcript start time is 'approximate'
      const timestampStatus = 'approximate';

      results.push({
        slideNumber,
        filename,
        topic,
        matchedSegmentIds: bestWindow.segmentIndices,
        transcriptExcerpt: excerpt.length > 200 ? `${excerpt.slice(0, 197)}...` : excerpt,
        timestamp: cleanTs,
        formattedTime: formatSeconds(cleanTs),
        timestampStatus,
        confidence: Number(bestScore.toFixed(2)),
        matchingEvidence: {
          matchedKeywords: bestMatchedKeywords,
          lexicalScore: bestLexicalScore,
          sequenceBonus: bestSequenceBonus,
          totalScore: bestScore,
          reason: `Aligned with ${bestMatchedKeywords.length} distinct lecture keyword(s)`
        }
      });
    } else {
      unmatchedCount++;
      results.push({
        slideNumber,
        filename,
        topic,
        matchedSegmentIds: [],
        transcriptExcerpt: null,
        timestamp: null,
        formattedTime: null,
        timestampStatus: 'unmatched',
        confidence: Number(bestScore.toFixed(2)),
        matchingEvidence: {
          matchedKeywords: bestMatchedKeywords,
          lexicalScore: bestLexicalScore,
          sequenceBonus: bestSequenceBonus,
          totalScore: bestScore,
          reason: 'Lexical overlap below confidence threshold (retained as companion reference)'
        }
      });
    }
  }

  const syncManifest = {
    videoId: safeVid,
    ownerId: safeUid,
    syncVersion: SYNC_MANIFEST_VERSION,
    createdAt: new Date().toISOString(),
    totalSlides: sortedSlides.length,
    matchedSlides: matchedCount,
    unmatchedSlides: unmatchedCount,
    results
  };

  return syncManifest;
}

/**
 * Resolves path to the user's synchronization manifest.
 */
function getSyncManifestPath(baseCacheDir, videoId, userId) {
  const slidesDir = slideStorage.getSlidesCacheDir(baseCacheDir, videoId, userId);
  return path.join(slidesDir, 'sync_manifest.json');
}

/**
 * Reads existing synchronization manifest from disk if available.
 */
function getSlideSyncManifest(baseCacheDir, videoId, userId) {
  try {
    const manifestPath = getSyncManifestPath(baseCacheDir, videoId, userId);
    if (!fs.existsSync(manifestPath)) return null;
    const raw = fs.readFileSync(manifestPath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.warn(`[SlideSync] Failed to read sync manifest for ${videoId}:`, err.message);
    return null;
  }
}

/**
 * Atomically saves synchronization manifest to user-scoped cache directory.
 */
function saveSlideSyncManifest(baseCacheDir, videoId, userId, syncManifest) {
  const slidesDir = slideStorage.getSlidesCacheDir(baseCacheDir, videoId, userId);
  if (!fs.existsSync(slidesDir)) {
    fs.mkdirSync(slidesDir, { recursive: true });
  }

  const manifestPath = path.join(slidesDir, 'sync_manifest.json');
  const tempPath = path.join(slidesDir, `sync_manifest_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.tmp`);

  const jsonStr = JSON.stringify(syncManifest, null, 2);
  fs.writeFileSync(tempPath, jsonStr, 'utf8');

  try {
    fs.renameSync(tempPath, manifestPath);
  } catch (err) {
    // Windows EBUSY / locking fallback
    try {
      fs.copyFileSync(tempPath, manifestPath);
      fs.unlinkSync(tempPath);
    } catch (fallbackErr) {
      fs.writeFileSync(manifestPath, jsonStr, 'utf8');
    }
  }

  return syncManifest;
}

/**
 * Formats a single synchronized slide into a structured markdown block for study notes.
 */
function formatCompanionSlideBlock(slideResult) {
  if (!slideResult || slideResult.timestampStatus === 'unmatched') {
    return '';
  }

  const timeLabel = slideResult.formattedTime ? `~${slideResult.formattedTime}` : 'approximate';
  const confidencePercent = Math.round((slideResult.confidence || 0) * 100);

  const lines = [];
  lines.push(`\n> [Companion Slide] Slide ${slideResult.slideNumber} at ${timeLabel} (${slideResult.timestampStatus}, ${confidencePercent}% match):`);
  lines.push(`> **Topic:** ${slideResult.topic || `Slide ${slideResult.slideNumber}`}`);
  if (slideResult.transcriptExcerpt) {
    lines.push(`> **Lecture Context:** "${slideResult.transcriptExcerpt}"`);
  }
  lines.push(`> **Slide Filename:** ${slideResult.filename}`);
  if (slideResult.matchingEvidence?.matchedKeywords?.length) {
    lines.push(`> **Key Terms:** ${slideResult.matchingEvidence.matchedKeywords.slice(0, 6).join(', ')}`);
  }

  return lines.join('\n');
}

/**
 * Enriches Phase 9B detailed study notes with companion slide blocks.
 * Inserts blocks near relevant sections without altering explanatory lecture text.
 */
function enrichNotesWithCompanionSlides(notesText, syncManifest) {
  if (!notesText || !syncManifest || !Array.isArray(syncManifest.results)) {
    return notesText;
  }

  const matched = syncManifest.results.filter((r) => r.timestampStatus !== 'unmatched');
  if (matched.length === 0) {
    return notesText;
  }

  const slideBlocks = matched.map((r) => formatCompanionSlideBlock(r)).filter((b) => b.trim().length > 0);
  if (slideBlocks.length === 0) {
    return notesText;
  }

  let enriched = notesText;
  let insertIndex = -1;
  const targetHeaders = [
    '## Summary & Key Takeaways',
    '## Key Takeaways',
    '## 💡 3.',
    '## 🎯 5.'
  ];
  for (const hdr of targetHeaders) {
    const idx = enriched.indexOf(hdr);
    if (idx !== -1) {
      insertIndex = idx;
      break;
    }
  }

  const companionSection = `\n\n## Companion Lecture Slides & Visual Alignment\n(Yeh slides user dwara provide ki gayi official lecture presentation se match ki gayi hain. Timestamps approximate hain):\n${slideBlocks.join('\n\n')}\n`;

  if (insertIndex !== -1) {
    enriched = enriched.slice(0, insertIndex) + companionSection + '\n' + enriched.slice(insertIndex);
  } else {
    enriched = enriched + '\n' + companionSection;
  }

  return enriched;
}

module.exports = {
  SYNC_MANIFEST_VERSION,
  MIN_CONFIDENCE_THRESHOLD,
  normalizeText,
  extractKeywords,
  formatSeconds,
  calculateLexicalOverlap,
  extractSlideTopic,
  buildTranscriptWindows,
  synchronizeSlidesWithTranscript,
  getSyncManifestPath,
  getSlideSyncManifest,
  saveSlideSyncManifest,
  formatCompanionSlideBlock,
  enrichNotesWithCompanionSlides
};
