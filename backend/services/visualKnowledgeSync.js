/**
 * PHASE 10D-5: UNIFIED VISUAL KNOWLEDGE INTEGRATION & LECTURE SYNCHRONIZATION ENGINE
 *
 * Deterministically aligns educational visuals (User Snips, PDF Slides, Video Frames)
 * with generated study note sections.
 *
 * Core Architectural Principles:
 * 1. Zero Gemini calls — 100% deterministic keyword, temporal proximity, and metadata matching.
 * 2. Original visual remains the ground truth at all times.
 * 3. High & medium confidence visuals are placed inside their relevant note sections.
 * 4. Low confidence & ambiguous visuals are safely routed to the lecture-level Unmatched Gallery.
 * 5. Strict false-match protection: generic words (e.g. "graph", "algorithm") alone never force a match.
 * 6. Preserves user isolation and Bearer token security.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const storagePersistence = require('./storagePersistence');

const KNOWLEDGE_MANIFEST_VERSION = 'v1.0.0';
const HIGH_CONFIDENCE_THRESHOLD = 0.70;
const MEDIUM_CONFIDENCE_THRESHOLD = 0.35;

/**
 * Classifies a numerical heuristic matching score into qualitative tiers.
 * 
 * Tiers:
 * - 'high': score >= 0.70 -> "High Match"
 * - 'medium': 0.35 <= score < 0.70 -> "Medium Match"
 * - 'unmatched': score < 0.35 -> "Unmatched"
 */
function classifyMatchingConfidence(score) {
  if (typeof score !== 'number' || isNaN(score) || !Number.isFinite(score)) {
    return {
      tier: 'unmatched',
      label: 'Unmatched',
      score: 0
    };
  }
  const cleanScore = Math.max(0, Math.min(1.0, score));
  if (cleanScore >= HIGH_CONFIDENCE_THRESHOLD) {
    return {
      tier: 'high',
      label: 'High Match',
      score: cleanScore
    };
  }
  if (cleanScore >= MEDIUM_CONFIDENCE_THRESHOLD) {
    return {
      tier: 'medium',
      label: 'Medium Match',
      score: cleanScore
    };
  }
  return {
    tier: 'unmatched',
    label: 'Unmatched',
    score: cleanScore
  };
}

/**
 * Maps a tier or numeric score to a qualitative user-facing label.
 */
function getMatchingConfidenceLabel(tierOrScore) {
  if (typeof tierOrScore === 'number') {
    return classifyMatchingConfidence(tierOrScore).label;
  }
  if (typeof tierOrScore === 'string') {
    const clean = tierOrScore.toLowerCase().replace(/[_-]/g, ' ').trim();
    if (clean.includes('high')) return 'High Match';
    if (clean.includes('med') || clean.includes('relevant')) return 'Medium Match';
    return 'Unmatched';
  }
  return 'Unmatched';
}

// General conversational & formatting stopwords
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
  'uh', 'right', 'know', 'going', 'talk', 'see', 'look', 'say', 'said', 'today', 'also', 'here',
  'this', 'that', 'well', 'now', 'let', 'us', 'get', 'got', 'make', 'made'
]);

// Generic terms that frequently appear across all computer science & lecture topics.
// These terms CANNOT trigger a match by themselves to prevent false associations (e.g. matching any graph to BFS).
const GENERIC_LECTURE_TERMS = new Set([
  'graph', 'graphs', 'algorithm', 'algorithms', 'problem', 'problems', 'example', 'examples',
  'lecture', 'slide', 'slides', 'topic', 'concept', 'concepts', 'introduction', 'overview',
  'step', 'steps', 'data', 'structure', 'structures', 'code', 'function', 'class', 'method',
  'solution', 'analysis', 'time', 'space', 'case', 'part', 'section', 'diagram', 'figure'
]);

/**
 * Normalizes text: lowercases, strips URLs, punctuation, and multiple spaces.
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
 * Extracts unique keyword tokens, filtering stopwords and pure numbers.
 */
function extractKeywords(text, options = {}) {
  const norm = normalizeText(text);
  if (!norm) return new Set();

  const words = norm.split(' ');
  const keywords = new Set();
  const filterGeneric = options.filterGeneric || false;

  for (const word of words) {
    const clean = word.trim();
    if (clean.length >= 3 && !STOPWORDS.has(clean) && !/^\d+$/.test(clean)) {
      if (filterGeneric && GENERIC_LECTURE_TERMS.has(clean)) {
        continue;
      }
      keywords.add(clean);
    }
  }

  return keywords;
}

/**
 * Formats seconds into MM:SS or HH:MM:SS.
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
 * Calculates weighted Jaccard lexical overlap between two keyword sets.
 * Gives higher weight to domain-specific terms over generic terms.
 */
function calculateWeightedOverlap(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return { score: 0, matchedTerms: [] };

  const matchedTerms = [];
  let weightedIntersection = 0;
  let totalWeights = 0;

  for (const item of setA) {
    const weight = GENERIC_LECTURE_TERMS.has(item) ? 0.2 : 1.0;
    totalWeights += weight;
    if (setB.has(item)) {
      weightedIntersection += weight;
      matchedTerms.push(item);
    }
  }

  if (totalWeights === 0) return { score: 0, matchedTerms: [] };
  const score = Number((weightedIntersection / totalWeights).toFixed(3));
  return { score, matchedTerms };
}

/**
 * Parses markdown study notes into structured, meaningful note sections.
 * Detects headings (#, ##, ###), captures clean titles, content, and section bounds.
 */
function parseNoteSections(markdownText) {
  if (!markdownText || typeof markdownText !== 'string') return [];

  const lines = markdownText.split('\n');
  const sections = [];
  let currentSection = null;

  let inCodeFence = false;
  let codeFenceChar = null;
  let codeFenceLength = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Check for code fence opening or closing (supports ``` and ~~~ with optional language identifiers)
    const fenceMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);

    if (inCodeFence) {
      if (fenceMatch) {
        const fenceChar = fenceMatch[1][0];
        const fenceLen = fenceMatch[1].length;
        const rest = fenceMatch[2].trim();
        // Closing fence must match opening character, be at least as long, and have no trailing non-space characters
        if (fenceChar === codeFenceChar && fenceLen >= codeFenceLength && rest === '') {
          inCodeFence = false;
          codeFenceChar = null;
          codeFenceLength = 0;
        }
      }
      // Content lines inside a fenced code block can never be section headings
      continue;
    } else if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const infoString = fenceMatch[2];
      // Backtick fences disallow backticks in the info string according to CommonMark
      if (fenceChar !== '`' || !infoString.includes('`')) {
        inCodeFence = true;
        codeFenceChar = fenceChar;
        codeFenceLength = fenceLen;
      }
      // The opening fence line itself is code, never a section heading
      continue;
    }

    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);

    if (headingMatch) {
      if (currentSection) {
        currentSection.endLine = i - 1;
        currentSection.rawContent = lines.slice(currentSection.startLine, i).join('\n');
        currentSection.keywords = extractKeywords(currentSection.rawContent);
        currentSection.specificKeywords = extractKeywords(currentSection.rawContent, { filterGeneric: true });
        sections.push(currentSection);
      }

      const level = headingMatch[1].length;
      const rawTitle = headingMatch[2].trim();
      // Clean title: remove numbering prefixes and decorative emojis
      const cleanTitle = rawTitle
        .replace(/^[\d.]+\s*/, '')
        .replace(/[^\w\s().,-]/g, '')
        .trim();

      const sectionIndex = sections.length;
      currentSection = {
        sectionId: `sec_${sectionIndex}`,
        sectionIndex,
        level,
        heading: line.trim(),
        cleanTitle: cleanTitle || rawTitle,
        startLine: i,
        endLine: lines.length - 1,
        rawContent: '',
        keywords: new Set(),
        specificKeywords: new Set(),
        timeRange: null
      };
    }
  }

  if (currentSection) {
    currentSection.endLine = lines.length - 1;
    currentSection.rawContent = lines.slice(currentSection.startLine).join('\n');
    currentSection.keywords = extractKeywords(currentSection.rawContent);
    currentSection.specificKeywords = extractKeywords(currentSection.rawContent, { filterGeneric: true });
    sections.push(currentSection);
  }

  return sections;
}

/**
 * Associates note sections with estimated lecture time ranges based on transcript segments.
 */
function buildSectionTimeRanges(sections, transcriptSegments) {
  if (!Array.isArray(sections) || sections.length === 0) return sections;
  if (!Array.isArray(transcriptSegments) || transcriptSegments.length === 0) return sections;

  const validSegments = transcriptSegments.filter(s => typeof s.start === 'number');
  if (validSegments.length === 0) return sections;

  const totalDuration = validSegments[validSegments.length - 1].end || validSegments[validSegments.length - 1].start + 60;
  const numSections = sections.length;

  for (let sIdx = 0; sIdx < sections.length; sIdx++) {
    const section = sections[sIdx];
    const secKeywords = section.specificKeywords;

    let bestStart = null;
    let bestEnd = null;
    let maxMatch = 0;

    // Search transcript segments for best topical concentration
    for (const seg of validSegments) {
      const segKeywords = extractKeywords(seg.text, { filterGeneric: true });
      let matches = 0;
      for (const kw of secKeywords) {
        if (segKeywords.has(kw)) matches++;
      }
      if (matches > maxMatch) {
        maxMatch = matches;
        bestStart = seg.start;
        bestEnd = seg.end || seg.start + (seg.duration || 30);
      }
    }

    if (bestStart !== null && maxMatch >= 2) {
      section.timeRange = [
        Math.max(0, bestStart - 15),
        Math.min(totalDuration, (bestEnd || bestStart + 60) + 30)
      ];
    } else {
      // Fallback: proportional timeline interpolation based on section order
      const propStart = (sIdx / numSections) * totalDuration;
      const propEnd = ((sIdx + 1) / numSections) * totalDuration;
      section.timeRange = [Math.round(propStart), Math.round(propEnd)];
    }
  }

  return sections;
}

/**
 * Normalizes any educational visual into the Unified Visual Knowledge Model.
 */
function createUnifiedVisualRecord({
  visualId,
  videoId,
  userId,
  sourceType,
  visualType = 'general_diagram',
  sourceAssetReference = {},
  originalImageReference = null,
  title = null,
  extractedText = null,
  analysisReference = null,
  timestamp = null,
  formattedTimestamp = null,
  timestampRange = null,
  associatedTopic = null,
  associatedNoteSection = null,
  associatedSectionId = null,
  associatedSectionIndex = null,
  matchingConfidence = 'unmatched',
  matchingScore = 0,
  matchingMethod = 'unmatched',
  matchReasons = [],
  uncertainties = []
}) {
  const cleanTs = typeof timestamp === 'number' && !isNaN(timestamp) && timestamp >= 0
    ? Number(timestamp.toFixed(2))
    : null;

  const timeFormatted = formattedTimestamp || (cleanTs !== null ? formatSeconds(cleanTs) : null);

  return {
    visualId: String(visualId || `vis_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`),
    videoId: String(videoId || ''),
    userId: String(userId || ''),
    sourceType: ['user_snip', 'companion_pdf_slide', 'authorized_local_video_frame', 'transcript_generated_visual'].includes(sourceType)
      ? sourceType
      : 'user_snip',
    visualType: analysisReference?.visualType || visualType || 'general_diagram',
    sourceAssetReference: sourceAssetReference || {},
    originalImageReference: originalImageReference || sourceAssetReference.filename || null,
    title: title || analysisReference?.title || 'Educational Visual',
    extractedText: extractedText || analysisReference?.extractedText || null,
    analysisReference: analysisReference || null,
    timestamp: cleanTs,
    formattedTimestamp: timeFormatted,
    timestampRange: timestampRange || (cleanTs !== null ? [Math.max(0, cleanTs - 10), cleanTs + 10] : null),
    associatedTopic: associatedTopic || null,
    associatedNoteSection: associatedNoteSection || null,
    associatedSectionId: associatedSectionId || null,
    associatedSectionIndex: typeof associatedSectionIndex === 'number' ? associatedSectionIndex : null,
    matchingConfidence: matchingConfidence || 'unmatched',
    matchingScore: typeof matchingScore === 'number' ? matchingScore : 0,
    matchingMethod: matchingMethod || 'unmatched',
    matchReasons: Array.isArray(matchReasons) ? matchReasons : [],
    uncertainties: Array.isArray(uncertainties) ? uncertainties : (analysisReference?.uncertainties || []),
    verifiedStatus: cleanTs !== null ? 'verified' : 'unverified'
  };
}

/**
 * Deterministically evaluates candidate note sections for a visual record.
 * Employs temporal proximity, transcript overlap, topic similarity, and false-match protection.
 */
function matchVisualToNoteSections(visualRecord, sections = [], transcriptSegments = []) {
  if (!Array.isArray(sections) || sections.length === 0) {
    return {
      bestSection: null,
      matchingScore: 0,
      matchingConfidence: 'unmatched',
      matchingMethod: 'unmatched',
      matchReasons: ['No study note sections available for matching']
    };
  }

  // Extract visual keywords (title, description, extractedText, AI summary, formulas, code, labels)
  const analysis = visualRecord.analysisReference || {};
  const formulaKeywords = Array.isArray(analysis.formulas)
    ? analysis.formulas.join(' ')
    : (Array.isArray(analysis.detectedFormulas) ? analysis.detectedFormulas.join(' ') : '');
  const codeText = analysis.codeContent?.code || analysis.codeSnippet?.code || '';
  const combinedVisualText = [
    visualRecord.title || '',
    visualRecord.extractedText || '',
    visualRecord.associatedTopic || '',
    analysis.summary || analysis.visualDescription || '',
    analysis.diagramDescription || '',
    formulaKeywords,
    codeText,
    Array.isArray(analysis.detectedLabels) ? analysis.detectedLabels.join(' ') : ''
  ].join(' ');

  const visualSpecificKeywords = extractKeywords(combinedVisualText, { filterGeneric: true });
  const visualAllKeywords = extractKeywords(combinedVisualText, { filterGeneric: false });

  let bestSection = null;
  let bestScore = 0;
  let bestReasons = [];
  let bestMethod = 'unmatched';

  for (const section of sections) {
    let score = 0;
    const reasons = [];

    // 1. Timestamp Proximity Signal
    if (typeof visualRecord.timestamp === 'number' && section.timeRange) {
      const [startSec, endSec] = section.timeRange;
      if (visualRecord.timestamp >= startSec && visualRecord.timestamp <= endSec) {
        score += 0.50;
        reasons.push(`Lecture timestamp ~${visualRecord.formattedTimestamp} falls within section time range [${formatSeconds(startSec)} - ${formatSeconds(endSec)}]`);
      } else {
        const dist = Math.min(Math.abs(visualRecord.timestamp - startSec), Math.abs(visualRecord.timestamp - endSec));
        if (dist <= 60) {
          score += 0.25;
          reasons.push(`Lecture timestamp ~${visualRecord.formattedTimestamp} is within ${Math.round(dist)}s of section boundary`);
        } else if (dist > 180) {
          // Significant temporal distance penalty: visual is far from this section's timeline
          score -= 0.20;
        }
      }
    }

    // 2. Section Heading & Content Specific Overlap Signal
    const { score: specificOverlap, matchedTerms: specificMatches } = calculateWeightedOverlap(
      visualSpecificKeywords,
      section.specificKeywords
    );

    if (specificMatches.length >= 2) {
      score += 0.35 + Math.min(0.25, specificOverlap * 0.5);
      reasons.push(`Matched specific educational terms: ${specificMatches.slice(0, 4).join(', ')}`);
    } else if (specificMatches.length === 1 && score > 0.2) {
      score += 0.15;
      reasons.push(`Matched key term: ${specificMatches[0]}`);
    }

    // 3. Clean Heading Direct Topic Alignment
    const headingWords = extractKeywords(section.cleanTitle, { filterGeneric: true });
    let headingMatches = 0;
    for (const hw of headingWords) {
      if (visualSpecificKeywords.has(hw)) headingMatches++;
    }

    if (headingMatches >= 1) {
      score += 0.20 * headingMatches;
      reasons.push(`Direct topic alignment with section heading "${section.cleanTitle}"`);
    }

    // 4. False-Match Protection Filter
    // If the ONLY matched words are generic lecture terms (e.g. "graph"), reject match score
    if (specificMatches.length === 0 && headingMatches === 0) {
      const { matchedTerms: allMatches } = calculateWeightedOverlap(visualAllKeywords, section.keywords);
      const onlyGeneric = allMatches.length > 0 && allMatches.every(term => GENERIC_LECTURE_TERMS.has(term));
      if (onlyGeneric) {
        score = 0;
        reasons.push('Rejected association: matches only generic terms (e.g. "graph", "algorithm") without specific topic evidence');
      }
    }

    const normalizedScore = Math.max(0, Math.min(1.0, Number(score.toFixed(3))));

    if (normalizedScore > bestScore || (bestScore === 0 && reasons.some(r => r.startsWith('Rejected')))) {
      if (normalizedScore > bestScore) {
        bestScore = normalizedScore;
        bestSection = section;
        if (score >= 0.50 && visualRecord.timestamp !== null) {
          bestMethod = 'timestamp_proximity';
        } else if (specificMatches.length >= 2) {
          bestMethod = 'transcript_relevance';
        } else {
          bestMethod = 'lexical_overlap';
        }
      }
      bestReasons = reasons;
    }
  }

  // Determine Confidence Classification
  const classification = classifyMatchingConfidence(bestScore);
  const matchingConfidence = classification.tier;

  if (matchingConfidence === 'unmatched') {
    bestSection = null;
    if (bestReasons.length === 0) {
      bestReasons.push('Matching score below confidence threshold');
    }
  }

  return {
    bestSection,
    matchingScore: bestScore,
    matchingConfidence,
    matchingMethod: bestSection ? bestMethod : 'unmatched',
    matchReasons: bestReasons
  };
}

/**
 * Synchronizes all educational visual knowledge (User Snips, PDF Slides, Video Frames)
 * with the lecture study notes.
 */
function synchronizeVisualKnowledge({
  notesText,
  videoId,
  userId,
  transcriptSegments = [],
  slideSyncManifest = null,
  slideManifest = null,
  snipsManifest = null,
  visualManifest = null,
  baseCacheDir = path.resolve('backend/cache')
}) {
  const safeVid = String(videoId || 'video').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeUid = String(userId || 'user').replace(/[^a-zA-Z0-9_-]/g, '_');

  const sections = parseNoteSections(notesText);
  buildSectionTimeRanges(sections, transcriptSegments);

  const visualRecords = [];
  const seenVisualHashes = new Set();

  const slideTextByNumber = new Map();
  if (slideManifest && Array.isArray(slideManifest.slides)) {
    for (const rawSlide of slideManifest.slides) {
      if (rawSlide && rawSlide.slideNumber !== undefined && rawSlide.text) {
        slideTextByNumber.set(Number(rawSlide.slideNumber), String(rawSlide.text).trim());
      }
    }
  }

  // 1. Ingest User Snips (Phase 10D-3 & 10D-4)
  if (snipsManifest && Array.isArray(snipsManifest.snips)) {
    for (const snip of snipsManifest.snips) {
      const dedupKey = snip.imageHash ? `hash:${snip.imageHash}` : (snip.filename ? `file:${snip.filename}` : null);
      if (dedupKey && seenVisualHashes.has(dedupKey)) continue;
      if (dedupKey) seenVisualHashes.add(dedupKey);

      const combinedSnipText = [snip.description, snip.analysis?.extractedText]
        .filter((part) => typeof part === 'string' && part.trim())
        .join(' ')
        .trim() || null;

      const vRec = createUnifiedVisualRecord({
        visualId: snip.snipId,
        videoId: safeVid,
        userId: safeUid,
        sourceType: 'user_snip',
        visualType: snip.analysis?.visualType || 'general_diagram',
        sourceAssetReference: {
          snipId: snip.snipId,
          filename: snip.filename
        },
        originalImageReference: snip.filename,
        title: snip.title || 'User Lecture Snip',
        extractedText: combinedSnipText,
        analysisReference: snip.analysis || null,
        timestamp: snip.timestampSeconds,
        formattedTimestamp: snip.formattedTimestamp,
        associatedTopic: snip.title || null,
        uncertainties: snip.analysis?.uncertainties || []
      });
      visualRecords.push(vRec);
    }
  }

  // 2. Ingest Companion PDF Slides (Phase 10B)
  if (slideSyncManifest && Array.isArray(slideSyncManifest.results)) {
    for (const slide of slideSyncManifest.results) {
      const slideRawText = slideTextByNumber.get(Number(slide.slideNumber)) || slide.text || '';
      const combinedSlideText = [slideRawText, slide.transcriptExcerpt]
        .filter((part) => typeof part === 'string' && part.trim())
        .join(' ')
        .trim() || null;

      const vRec = createUnifiedVisualRecord({
        visualId: `slide_${slide.slideNumber}`,
        videoId: safeVid,
        userId: safeUid,
        sourceType: 'companion_pdf_slide',
        visualType: 'general_diagram',
        sourceAssetReference: {
          slideNumber: slide.slideNumber,
          filename: slide.filename
        },
        originalImageReference: slide.filename,
        title: slide.topic || `Companion Slide ${slide.slideNumber}`,
        extractedText: combinedSlideText,
        analysisReference: null,
        timestamp: slide.timestamp,
        formattedTimestamp: slide.formattedTime,
        associatedTopic: slide.topic || null,
        uncertainties: slide.timestampStatus === 'approximate' ? ['Slide aligned approximately via transcript lexical match'] : []
      });
      visualRecords.push(vRec);
    }
  }

  // 3. Ingest Video Frames (Phase 9D)
  if (visualManifest && Array.isArray(visualManifest.items)) {
    for (const frame of visualManifest.items) {
      if (frame.status === 'completed' && frame.analysis?.hasEducationalVisual) {
        const dedupKey = frame.frameHash ? `hash:${frame.frameHash}` : (frame.filename ? `file:${frame.filename}` : null);
        if (dedupKey && seenVisualHashes.has(dedupKey)) continue;
        if (dedupKey) seenVisualHashes.add(dedupKey);

        const resolvedFrameNum = frame.frameIndex || frame.frameNumber || frame.timestamp;
        const vRec = createUnifiedVisualRecord({
          visualId: `frame_${resolvedFrameNum}`,
          videoId: safeVid,
          userId: safeUid,
          sourceType: 'authorized_local_video_frame',
          visualType: frame.analysis.visualType || 'general_diagram',
          sourceAssetReference: {
            frameNumber: frame.frameIndex || frame.frameNumber || null,
            frameIndex: frame.frameIndex || frame.frameNumber || null,
            filename: frame.filename
          },
          originalImageReference: frame.filename,
          title: frame.analysis.title || `Lecture Video Frame`,
          extractedText: frame.analysis.extractedText || null,
          analysisReference: frame.analysis,
          timestamp: frame.timestamp,
          formattedTimestamp: frame.formattedTime,
          associatedTopic: frame.associatedTopic || null,
          uncertainties: frame.analysis.isUncertain ? [frame.analysis.uncertaintyNotes || 'Uncertain frame'] : []
        });
        visualRecords.push(vRec);
      }
    }
  }

  const headingCounts = {};
  for (const s of sections) {
    headingCounts[s.heading] = (headingCounts[s.heading] || 0) + 1;
  }

  const sectionMatches = {};
  const matchedVisuals = [];
  const unmatchedVisuals = [];

  // Match each visual to note sections with single-placement guarantee
  for (const vRec of visualRecords) {
    const match = matchVisualToNoteSections(vRec, sections, transcriptSegments);

    vRec.matchingScore = match.matchingScore;
    vRec.matchingConfidence = match.matchingConfidence;
    vRec.matchingMethod = match.matchingMethod;
    vRec.matchReasons = match.matchReasons;

    if (match.bestSection && (match.matchingConfidence === 'high' || match.matchingConfidence === 'medium')) {
      const section = match.bestSection;
      const heading = section.heading;
      const sectionId = section.sectionId || `sec_${section.sectionIndex}`;

      vRec.associatedNoteSection = heading;
      vRec.associatedSectionId = sectionId;
      vRec.associatedSectionIndex = section.sectionIndex;
      vRec.associatedTopic = section.cleanTitle;

      // Key by sectionId if duplicate heading exists in document to avoid collision,
      // otherwise use heading for clean human-readable manifest output
      const isDuplicate = (headingCounts[heading] || 0) > 1;
      const matchKey = isDuplicate ? sectionId : heading;

      if (!sectionMatches[matchKey]) {
        sectionMatches[matchKey] = [];
      }
      sectionMatches[matchKey].push(vRec);
      matchedVisuals.push(vRec);
    } else {
      vRec.associatedNoteSection = null;
      vRec.associatedSectionId = null;
      vRec.associatedSectionIndex = null;
      unmatchedVisuals.push(vRec);
    }
  }

  const syncManifest = {
    manifestVersion: KNOWLEDGE_MANIFEST_VERSION,
    videoId: safeVid,
    ownerId: safeUid,
    updatedAt: new Date().toISOString(),
    totalVisuals: visualRecords.length,
    matchedCount: matchedVisuals.length,
    unmatchedCount: unmatchedVisuals.length,
    sectionMatches,
    matchedVisuals,
    unmatchedVisuals
  };

  saveVisualKnowledgeManifest(baseCacheDir, safeVid, safeUid, syncManifest);
  return syncManifest;
}

/**
 * Cache directory path resolver for visual knowledge manifests.
 */
function getVisualKnowledgeDirPath(baseDir = storagePersistence.getStorageBaseDir(), videoId, userId) {
  const safeVid = String(videoId || 'video').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeUid = String(userId || 'user').replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = path.join(baseDir, 'visual_knowledge', safeUid, safeVid);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Reads existing visual knowledge manifest from disk with backup recovery.
 */
function getVisualKnowledgeManifest(baseDir = storagePersistence.getStorageBaseDir(), videoId, userId) {
  try {
    const dir = getVisualKnowledgeDirPath(baseDir, videoId, userId);
    const filePath = path.join(dir, 'visual_knowledge_manifest.json');
    const { data: parsed } = storagePersistence.safeReadJsonWithRecovery(filePath);
    return parsed;
  } catch (err) {
    console.warn(`[VisualKnowledge] Failed to load manifest for ${videoId}:`, err.message);
    return null;
  }
}

/**
 * Atomically saves visual knowledge manifest with verified backup (.bak) protection.
 */
function saveVisualKnowledgeManifest(baseDir = storagePersistence.getStorageBaseDir(), videoId, userId, manifest) {
  const dir = getVisualKnowledgeDirPath(baseDir, videoId, userId);
  const filePath = path.join(dir, 'visual_knowledge_manifest.json');
  manifest.updatedAt = new Date().toISOString();
  storagePersistence.safeAtomicWriteWithBackup(filePath, JSON.stringify(manifest, null, 2));
  return manifest;
}

/**
 * Formats a single unified visual knowledge record into a structured study-notes blockquote.
 */
function formatLectureVisualBlock(vRec) {
  if (!vRec || vRec.matchingConfidence === 'unmatched') return '';

  const timeLabel = vRec.formattedTimestamp ? `~${vRec.formattedTimestamp}` : 'reference';
  const confidencePercent = Math.round((vRec.matchingScore || 0) * 100);

  const lines = [];
  lines.push(`\n> [Lecture Visual] ${vRec.visualId} at ${timeLabel} (${vRec.sourceType}, ${vRec.matchingConfidence} match, ${confidencePercent}%):`);
  lines.push(`> **Title:** ${vRec.title || 'Educational Visual'}`);
  lines.push(`> **Visual Type:** ${vRec.visualType || 'general_diagram'}`);
  lines.push(`> **Source:** ${vRec.sourceType === 'user_snip' ? 'User Snip' : vRec.sourceType === 'companion_pdf_slide' ? 'PDF Slide' : 'Video Frame'}`);
  lines.push(`> **Filename:** ${vRec.originalImageReference || vRec.sourceAssetReference.filename || ''}`);

  if (vRec.associatedTopic) {
    lines.push(`> **Topic:** ${vRec.associatedTopic}`);
  }

  if (vRec.matchReasons && vRec.matchReasons.length > 0) {
    lines.push(`> **Matching Evidence:** ${vRec.matchReasons[0]}`);
  }

  // Include Phase 10D-4 & Phase 9D AI Analysis interpretation metadata if available
  if (vRec.analysisReference) {
    const analysis = vRec.analysisReference;
    const summaryText = analysis.summary || analysis.visualDescription;
    if (summaryText) {
      lines.push(`> **AI Interpretation:** ${summaryText}`);
    }
    if (vRec.extractedText) {
      lines.push(`> **Extracted Visual Text:** ${vRec.extractedText.slice(0, 400)}`);
    } else if (analysis.extractedText) {
      lines.push(`> **Extracted Visual Text:** ${analysis.extractedText.slice(0, 400)}`);
    }
    if (analysis.diagramDescription) {
      lines.push(`> **Diagram Structure:** ${analysis.diagramDescription}`);
    }
    if (analysis.mermaidRepresentation) {
      lines.push(`>\n> \`\`\`mermaid\n${analysis.mermaidRepresentation}\n\`\`\``);
    }
    const formulasList = Array.isArray(analysis.formulas) && analysis.formulas.length > 0
      ? analysis.formulas
      : (Array.isArray(analysis.detectedFormulas) ? analysis.detectedFormulas : []);
    if (analysis.latexRepresentation) {
      lines.push(`>\n> $$${analysis.latexRepresentation}$$`);
    } else if (formulasList.length > 0) {
      lines.push(`>\n> $$${formulasList[0]}$$`);
    }
    const codeObj = analysis.codeContent || analysis.codeSnippet;
    if (codeObj && codeObj.code) {
      lines.push(`>\n\`\`\`${codeObj.language || 'text'}\n${codeObj.code}\n\`\`\``);
    }
  } else if (vRec.extractedText) {
    lines.push(`> **Extracted Slide / Visual Text:** ${vRec.extractedText.slice(0, 400)}`);
  }

  if (vRec.uncertainties && vRec.uncertainties.length > 0) {
    lines.push(`> *(Note: Visual uncertainty — ${vRec.uncertainties[0]})*`);
  }

  return lines.join('\n');
}

/**
 * Enriches study notes text by placing relevant visuals into their specific matching sections.
 * Guarantees zero text loss, prevents duplicate-heading collisions, and maintains clean markdown formatting.
 */
function enrichNotesWithUnifiedVisuals(notesText, visualKnowledgeManifest) {
  if (!notesText || typeof notesText !== 'string' || !visualKnowledgeManifest || !visualKnowledgeManifest.sectionMatches) {
    return notesText;
  }

  const sectionMatches = visualKnowledgeManifest.sectionMatches;
  const sections = parseNoteSections(notesText);

  if (sections.length === 0) return notesText;

  const lines = notesText.split('\n');
  const assignedVisualIds = new Set();

  // Helper to retrieve visuals targeting this specific section
  function getVisualsForSection(section) {
    // 1. Direct lookup by unique sectionId (e.g. 'sec_0', 'sec_1')
    if (section.sectionId && Array.isArray(sectionMatches[section.sectionId]) && sectionMatches[section.sectionId].length > 0) {
      return sectionMatches[section.sectionId];
    }

    // 2. Direct lookup by numeric or string sectionIndex (e.g. 1 or '1')
    if (typeof section.sectionIndex === 'number') {
      if (Array.isArray(sectionMatches[section.sectionIndex]) && sectionMatches[section.sectionIndex].length > 0) {
        return sectionMatches[section.sectionIndex];
      }
      const strIdx = String(section.sectionIndex);
      if (Array.isArray(sectionMatches[strIdx]) && sectionMatches[strIdx].length > 0) {
        return sectionMatches[strIdx];
      }
    }

    // 3. Lookup by heading text (e.g. '## Worked Example')
    if (section.heading && Array.isArray(sectionMatches[section.heading]) && sectionMatches[section.heading].length > 0) {
      const candidates = sectionMatches[section.heading];

      // Check if candidate visuals carry section identity metadata
      const hasSectionIdentity = candidates.some(
        v => v && (v.associatedSectionId || typeof v.associatedSectionIndex === 'number')
      );

      if (hasSectionIdentity) {
        return candidates.filter(v => {
          if (!v) return false;
          if (v.associatedSectionId) return v.associatedSectionId === section.sectionId;
          if (typeof v.associatedSectionIndex === 'number') return v.associatedSectionIndex === section.sectionIndex;
          return false;
        });
      }

      // Legacy fallback (no sectionId/sectionIndex on visual records):
      // Assign only visuals that have not yet been placed to prevent duplicate insertions across identical headings
      return candidates.filter(v => {
        if (!v) return false;
        if (v.visualId && assignedVisualIds.has(v.visualId)) return false;
        return true;
      });
    }

    return [];
  }

  // Process in reverse section order so line insertions do not invalidate prior line indices
  for (let sIdx = sections.length - 1; sIdx >= 0; sIdx--) {
    const section = sections[sIdx];
    const visuals = getVisualsForSection(section);

    if (Array.isArray(visuals) && visuals.length > 0) {
      const validVisuals = visuals.filter(v => {
        if (!v || v.matchingConfidence === 'unmatched') return false;
        if (v.visualId && assignedVisualIds.has(v.visualId)) return false;
        return true;
      });

      if (validVisuals.length > 0) {
        const visualBlocks = validVisuals
          .map(v => formatLectureVisualBlock(v))
          .filter(b => b.trim().length > 0)
          .join('\n\n');

        if (visualBlocks) {
          // Track assigned visuals to prevent duplicate insertions
          for (const v of validVisuals) {
            if (v.visualId) assignedVisualIds.add(v.visualId);
          }

          // Insert directly after the section heading line
          lines.splice(section.startLine + 1, 0, visualBlocks + '\n');
        }
      }
    }
  }

  return lines.join('\n');
}

module.exports = {
  KNOWLEDGE_MANIFEST_VERSION,
  HIGH_CONFIDENCE_THRESHOLD,
  MEDIUM_CONFIDENCE_THRESHOLD,
  STOPWORDS,
  GENERIC_LECTURE_TERMS,
  normalizeText,
  extractKeywords,
  formatSeconds,
  calculateWeightedOverlap,
  parseNoteSections,
  buildSectionTimeRanges,
  createUnifiedVisualRecord,
  matchVisualToNoteSections,
  synchronizeVisualKnowledge,
  getVisualKnowledgeDirPath,
  getVisualKnowledgeManifest,
  saveVisualKnowledgeManifest,
  formatLectureVisualBlock,
  enrichNotesWithUnifiedVisuals,
  classifyMatchingConfidence,
  getMatchingConfidenceLabel
};
