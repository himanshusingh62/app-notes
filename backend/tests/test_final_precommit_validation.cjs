/**
 * Final Pre-Commit & Pre-Deploy Verification Suite:
 * 1. Prompt Version & Cache Invalidation (v4.0.0 -> v5.0.0, user isolation preserved)
 * 2. Subject-Wise Quality Validation (Chemistry, Physics, Mathematics, Biology, Computer Science)
 * 3. Visual Quality Validation (PDF Slides, Lecture Snips, OCR/Formulas/Diagrams, REAL FFmpeg MP4 keyframe extraction)
 *
 * Clearly distinguishes mocked AI generation checks from real disk/FFmpeg/HTTP executions.
 * Zero live Gemini or Ollama quota consumed.
 */

const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

// Mock @google/genai BEFORE requiring server.js so zero live Gemini API quota is consumed
const genaiResolved = require.resolve('@google/genai');
let mockGeminiGenerateCalls = 0;
require.cache[genaiResolved] = {
  id: genaiResolved,
  filename: genaiResolved,
  loaded: true,
  exports: {
    GoogleGenAI: class MockGoogleGenAI {
      constructor() {
        this.models = {
          generateContent: async () => {
            mockGeminiGenerateCalls++;
            return {
              text: '# Chemical Kinetics Lecture Notes [00:10]\n\n## Overview\nExplains rate law and Arrhenius equation in academic English.\n\n## Arrhenius Equation & Activation Energy\n[Lecture Content] Reaction rate constant $k = A e^{-E_a / (RT)}$ depends on temperature $T$ and activation energy $E_a$.\n\n## Summary & Key Takeaways\n- Higher $T$ increases $k$.'
            };
          }
        };
        this.interactions = {
          create: async () => {
            throw new Error('Interactions API must stay disabled');
          }
        };
      }
    }
  }
};

const chunkEngine = require(path.join(ROOT, 'backend/services/chunkEngine'));
const codeVerifier = require(path.join(ROOT, 'backend/services/codeVerifier'));
const frameExtractor = require(path.join(ROOT, 'backend/services/frameExtractor'));
const slideStorage = require(path.join(ROOT, 'backend/services/slideStorage'));
const slideSynchronizer = require(path.join(ROOT, 'backend/services/slideSynchronizer'));
const snipStorage = require(path.join(ROOT, 'backend/services/snipStorage'));
const visualAnalyzer = require(path.join(ROOT, 'backend/services/visualAnalyzer'));
const visualKnowledgeSync = require(path.join(ROOT, 'backend/services/visualKnowledgeSync'));
const { processNotesGenerationPipeline, CACHE_BASE_DIR } = require(path.join(ROOT, 'backend/server'));

function resolveFfmpegBin() {
  try {
    const pkg = require('@ffmpeg-installer/ffmpeg');
    if (pkg && pkg.path && fs.existsSync(pkg.path)) return pkg.path;
  } catch (_) {}
  return process.env.FFMPEG_PATH || 'ffmpeg';
}

function createDummyPngBuffer(seed = 0x11) {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    seed, 0x22, 0x33, 0x44
  ]);
}

function createDummyJpegBuffer(seed = 0x22) {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    seed, 0x44, 0x55, 0xff, 0xd9
  ]);
}

async function runTests() {
  let passed = 0;
  let failed = 0;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'appnotes_final_verify_'));

  async function test(name, modeTag, fn) {
    try {
      await fn();
      console.log(`PASS [${modeTag}]: ${name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL [${modeTag}]: ${name} -> ${err.message}`);
      failed++;
    }
  }

  try {
    // ========================================================================
    // 1. PROMPT VERSION & CACHE INVALIDATION
    // ========================================================================
    await test('1.1 Prompt versions are bumped beyond v4.0.0 across text & visual pipelines', 'REAL', () => {
      assert.strictEqual(chunkEngine.PROMPT_VERSION, 'v5.0.0');
      assert.strictEqual(visualAnalyzer.VISION_PROMPT_VERSION, 'v1.1.0');
      assert.strictEqual(visualAnalyzer.VISUAL_PROMPT_VERSION, 'v2.1.0');
    });

    await test('1.2 Legacy v4.0.0 cache & manifest are invalidated cleanly while preserving user isolation', 'MOCKED_AI+REAL_DISK', async () => {
      const vid = 'vid_v4_stale_test';
      const userA = 'usr_final_a';
      const userB = 'usr_final_b';
      const transcript = 'Welcome to Chemical Kinetics. Today we study the Arrhenius equation k equals A e to the minus Ea over RT and order of reaction.';
      const scopeA = `${userA}__${vid}__english`;
      const scopeB = `${userB}__${vid}__english`;

      const dirA = path.join(CACHE_BASE_DIR, 'chunks', scopeA);
      const dirB = path.join(CACHE_BASE_DIR, 'chunks', scopeB);
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });

      try {
        const legacyKeyA = chunkEngine.generateChunkCacheKey({
          videoId: vid,
          chunkIndex: 0,
          chunkContent: transcript,
          modelId: 'single_pass',
          chunkSize: chunkEngine.DEFAULT_GEMINI_CHUNK_SIZE,
          overlap: chunkEngine.DEFAULT_GEMINI_CHUNK_OVERLAP,
          promptVersion: 'v4.0.0',
          language: 'english'
        });

        chunkEngine.saveChunkCache(CACHE_BASE_DIR, scopeA, legacyKeyA, {
          index: 0,
          total: 1,
          language: 'english',
          provider: 'Gemini',
          model: 'gemini-3.8-flash',
          promptVersion: 'v4.0.0',
          summary: '# Legacy Stale Notes With Python Code\n```python\nclass Arrhenius:\n  pass\n```',
          status: 'completed'
        });

        const normalizedInput = chunkEngine.parseTranscriptInput([{ text: transcript, start: 10, duration: 20 }]);
        const transcriptHash = normalizedInput.hasTimestamps
          ? require('crypto').createHash('sha256').update(normalizedInput.text + '_temporal_' + normalizedInput.temporalHash).digest('hex')
          : require('crypto').createHash('sha256').update(normalizedInput.text).digest('hex');
        chunkEngine.saveVideoManifest(CACHE_BASE_DIR, scopeA, {
          videoId: vid,
          userId: userA,
          transcriptHash,
          language: 'english',
          promptVersion: 'v4.0.0',
          status: 'completed',
          completedChunks: [0]
        });

        // User B also has a fresh v5.0.0 cache that must stay completely untouched
        const keyB = chunkEngine.generateChunkCacheKey({
          videoId: vid,
          chunkIndex: 0,
          chunkContent: transcript,
          modelId: 'single_pass',
          chunkSize: chunkEngine.DEFAULT_GEMINI_CHUNK_SIZE,
          overlap: chunkEngine.DEFAULT_GEMINI_CHUNK_OVERLAP,
          promptVersion: chunkEngine.PROMPT_VERSION,
          language: 'english'
        });
        chunkEngine.saveChunkCache(CACHE_BASE_DIR, scopeB, keyB, {
          index: 0,
          total: 1,
          language: 'english',
          provider: 'Gemini',
          model: 'gemini-3.8-flash',
          promptVersion: chunkEngine.PROMPT_VERSION,
          summary: '# User B Isolated Fresh Notes',
          status: 'completed'
        });

        // Direct getChunkCache with enforced PROMPT_VERSION rejects v4.0.0 payload
        assert.strictEqual(
          chunkEngine.getChunkCache(CACHE_BASE_DIR, scopeA, legacyKeyA, chunkEngine.PROMPT_VERSION),
          null,
          'getChunkCache must reject entries written under v4.0.0 when v5.0.0 is expected'
        );

        const callsBefore = mockGeminiGenerateCalls;
        const result = await processNotesGenerationPipeline({
          transcript,
          segments: [{ text: transcript, start: 10, duration: 20 }],
          videoId: vid,
          videoTitle: 'Chemical Kinetics Lecture',
          language: 'english',
          userId: userA
        });

        assert(mockGeminiGenerateCalls > callsBefore, 'Pipeline must bypass v4.0.0 cache and regenerate under v5.0.0');
        assert(!result.notes.includes('class Arrhenius'), 'Must not serve legacy v4.0.0 cached notes');
        const updatedManifest = chunkEngine.getVideoManifest(CACHE_BASE_DIR, scopeA);
        assert.strictEqual(updatedManifest.promptVersion, 'v5.0.0', 'Manifest must record updated v5.0.0 prompt version');

        // Confirm User B isolated cache remained untouched
        const userBCached = chunkEngine.getChunkCache(CACHE_BASE_DIR, scopeB, keyB, chunkEngine.PROMPT_VERSION);
        assert(userBCached && userBCached.summary.includes('User B Isolated Fresh Notes'), 'User B cache must stay intact');
      } finally {
        fs.rmSync(dirA, { recursive: true, force: true });
        fs.rmSync(dirB, { recursive: true, force: true });
      }
    });

    // ========================================================================
    // 2. SUBJECT-WISE QUALITY VALIDATION (5 SUBJECTS)
    // ========================================================================
    const SUBJECT_FIXTURES = [
      {
        expectedDomain: 'chemistry',
        allowCode: false,
        title: 'Organic Chemistry - Esterification & Equilibrium',
        transcript: '[00:10] Acetic acid CH3COOH reacts with ethanol C2H5OH in presence of H2SO4 catalyst to give ethyl acetate and water. Activation energy and Le Chatelier principle shift equilibrium yield.',
        goodNotes: '# Esterification & Chemical Equilibrium [00:10]\n\n## Reaction Equation\nAcetic acid reacts with ethanol under acid catalysis to form an ester and water.\n\n$$\\text{CH}_3\\text{COOH} + \\text{C}_2\\text{H}_5\\text{OH} \\rightleftharpoons \\text{CH}_3\\text{COOC}_2\\text{H}_5 + \\text{H}_2\\text{O}$$\n\n## Summary & Key Takeaways\nRemoving water shifts equilibrium toward ester formation.',
        contaminatedCode: '```python\nclass EsterReaction:\n    pass\n```',
        language: 'english'
      },
      {
        expectedDomain: 'physics',
        allowCode: false,
        title: 'Simple Harmonic Motion and Pendulum',
        transcript: '[00:15] In physics mechanics, restoring force F equals minus kx for a spring mass oscillating with angular frequency omega equals sqrt(k/m). Time period T equals 2 pi sqrt(L/g).',
        goodNotes: '# Simple Harmonic Motion (Hinglish) [00:15]\n\n## Restoring Force & Angular Frequency\nSpring mass system me restoring force displacement ke proportional aur opposite hota hai.\n\n$$F = -kx, \\qquad T = 2\\pi\\sqrt{\\frac{m}{k}}$$\n\n## Summary & Key Takeaways\nMechanical energy conserved rehti hai jab damping zero ho.',
        contaminatedCode: '```java\npublic class SpringSim { public static void main(String[] a) {} }\n```',
        language: 'hinglish'
      },
      {
        expectedDomain: 'mathematics',
        allowCode: false,
        title: 'Multivariable Calculus & Divergence Theorem',
        transcript: '[00:05] Consider vector calculus surface integral over closed boundary S and triple integral of divergence del dot F dV. We prove linearity and compute Jacobian determinant.',
        goodNotes: '# Divergence Theorem [00:05]\n\n## Theorem Statement & Integral Proof\nFor a smooth vector field $\\mathbf{F}$ over closed region $V$ bounded by surface $S$:\n\n$$\\iint_S \\mathbf{F}\\cdot d\\mathbf{S} = \\iiint_V (\\nabla \\cdot \\mathbf{F})\\, dV$$\n\n## Summary & Key Takeaways\nFlux outward equals volume integral of divergence.',
        contaminatedCode: '```python\ndef divergence(vx, vy):\n    return vx + vy\n```',
        language: 'english'
      },
      {
        expectedDomain: 'biology',
        allowCode: false,
        title: 'Cell Biology - Calvin Cycle and ATP Synthesis',
        transcript: '[00:20] Inside the chloroplast stroma, RuBisCO enzyme catalyzes carbon fixation of CO2 with RuBP, consuming ATP and NADPH during photosynthesis light-independent reactions.',
        goodNotes: '# Photosynthesis & Calvin Cycle [00:20]\n\n## Carbon Fixation Stage\nInside the chloroplast stroma, RuBisCO fixes atmospheric CO2 onto RuBP to produce 3-phosphoglycerate.\n\n```mermaid\nflowchart LR\n  A["Carbon Fixation (RuBisCO)"] --> B["Reduction (ATP & NADPH)"] --> C["RuBP Regeneration"]\n```\n\n## Summary & Key Takeaways\nRequires ATP and NADPH from the light reactions.',
        contaminatedCode: '```javascript\nfunction calvinCycle(co2) { return co2 * 3; }\n```',
        language: 'english'
      },
      {
        expectedDomain: 'computer_science',
        allowCode: true,
        title: 'Dijkstra Shortest Path Algorithm in Python',
        transcript: '[00:12] In graph algorithms, Dijkstra maintains a min-heap priority queue and distance array dist initialized to infinity, relaxing directed weighted edges when dist[u] + w < dist[v]. Complexity is O((V+E) log V).',
        goodNotes: '# Dijkstra Shortest Path [00:12]\n\n## Relaxation & Priority Queue\nMaintains distance array initialized to $\\infty$ and relaxes edges using a min-heap.\n\n$$\\text{dist}[v] = \\min(\\text{dist}[v],\\ \\text{dist}[u] + w(u, v))$$\n\n```python\nimport heapq\ndef dijkstra(adj, src):\n    dist = {src: 0}\n    pq = [(0, src)]\n    while pq:\n        d, u = heapq.heappop(pq)\n        if d > dist.get(u, float("inf")):\n            continue\n        for v, w in adj.get(u, []):\n            if d + w < dist.get(v, float("inf")):\n                dist[v] = d + w\n                heapq.heappush(pq, (dist[v], v))\n    return dist\n# Expected Output (Unverified):\n# {0: 0}\n```\n\n## Summary & Key Takeaways\nRuns in $\\mathcal{O}((V+E)\\log V)$ with binary min-heap.',
        contaminatedCode: null,
        language: 'english'
      }
    ];

    for (const fx of SUBJECT_FIXTURES) {
      await test(`2. Subject validation (${fx.expectedDomain} / ${fx.language}): guidance, zero hallucination, code gate & syntax`, 'REAL', () => {
        const profile = chunkEngine.analyzeSourceSubjectProfile({ title: fx.title, text: fx.transcript });
        assert.strictEqual(profile.domain, fx.expectedDomain, `Expected ${fx.expectedDomain}, got ${profile.domain}`);
        assert.strictEqual(profile.allowProgrammingCode, fx.allowCode);

        const prompt = chunkEngine.buildChunkExtractionPrompt(fx.transcript, 0, 1, '', fx.language, fx.title, { subjectProfile: profile });
        assert(prompt.includes('ZERO FABRICATION'), 'Prompt must prohibit fabricated lecture facts');
        if (fx.language === 'hinglish') {
          assert(prompt.includes('conversational Hinglish'), 'Hinglish extraction prompt rule must enforce conversational Hinglish');
          const synthPrompt = chunkEngine.buildMasterSynthesisPrompt('Summary', fx.title, 'hinglish', { subjectProfile: profile });
          assert(synthPrompt.includes('Roman-script Hinglish'), 'Hinglish synthesis prompt rule must preserve Roman-script Hinglish');
        } else {
          assert(prompt.includes('academic English'), 'English prompt rule must preserve output language');
        }

        const cleanCheck = chunkEngine.validateSubjectContentAppropriateness(fx.goodNotes, profile);
        assert.strictEqual(cleanCheck.appropriate, true, `Clean ${fx.expectedDomain} notes flagged unexpectedly: ${JSON.stringify(cleanCheck)}`);

        const audit = chunkEngine.auditLectureNotesCompleteness(fx.goodNotes, [], { subjectProfile: profile });
        assert.strictEqual(audit.isAcceptable, true, `Expected acceptable completeness audit for ${fx.expectedDomain}: ${JSON.stringify(audit.issues)}`);

        if (!fx.allowCode && fx.contaminatedCode) {
          const badNotes = `${fx.goodNotes}\n\n${fx.contaminatedCode}`;
          const badCheck = chunkEngine.validateSubjectContentAppropriateness(badNotes, profile);
          assert.strictEqual(badCheck.appropriate, false, `Irrelevant code in ${fx.expectedDomain} must be caught`);
        }

        if (fx.allowCode) {
          const verified = codeVerifier.verifyAndReconcileMarkdownCodeBlocks(fx.goodNotes);
          assert.strictEqual(verified.reports[0].syntaxValid, true, 'CS Python implementation must pass syntax validation');
        }
      });
    }

    // ========================================================================
    // 3. VISUAL QUALITY VALIDATION (SLIDES + SNIPS + REAL FFMPEG EXTRACTION)
    // ========================================================================
    await test('3.1 REAL FFmpeg multi-scene MP4 creation, probeVideoMetadata, sceneDetect keyframe extraction & dHash verification', 'REAL_FFMPEG', async () => {
      const ffmpegBin = resolveFfmpegBin();
      const videoFile = path.join(tmpRoot, 'authorized_sample_lecture.mp4');

      // Generate an authentic 6-second MP4 with 3 sharp visual scene changes (distinct spatial gradient frames)
      const gen = cp.spawnSync(
        ffmpegBin,
        [
          '-y',
          '-f', 'lavfi', '-i', 'testsrc=s=320x240:d=2',
          '-f', 'lavfi', '-i', 'smptebars=s=320x240:d=2',
          '-f', 'lavfi', '-i', 'rgbtestsrc=s=320x240:d=2',
          '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[outv]',
          '-map', '[outv]',
          '-c:v', 'mpeg4',
          '-pix_fmt', 'yuv420p',
          videoFile
        ],
        { encoding: 'utf8', timeout: 30000 }
      );
      assert.strictEqual(gen.status, 0, `FFmpeg test video synthesis failed: ${gen.stderr}`);
      assert(fs.existsSync(videoFile) && fs.statSync(videoFile).size > 1000, 'Synthesized sample MP4 must exist on disk');

      const validation = frameExtractor.validateVideoFile(videoFile, { allowedBaseDir: tmpRoot });
      assert.strictEqual(validation.valid, true, `MP4 container validation failed: ${validation.error}`);

      const meta = frameExtractor.probeVideoMetadata(videoFile);
      assert(meta.duration >= 5.5 && meta.width === 320 && meta.height === 240, `Unexpected probed video metadata: ${JSON.stringify(meta)}`);

      const extractCache = path.join(tmpRoot, 'extract_cache');
      const manifest = await frameExtractor.extractVideoFrames(videoFile, 'vid_real_ffmpeg_01', {
        cacheDir: extractCache,
        userId: 'usr_real_ffmpeg',
        sampleInterval: 2,
        maxFrames: 10,
        dedupThreshold: 1,
        sceneDetect: true
      });

      assert.strictEqual(manifest.status, 'completed');
      assert(manifest.frames.length >= 2, `Expected >=2 extracted JPEG frames on disk, got ${manifest.frames.length}`);
      for (const f of manifest.frames) {
        const absImg = path.join(extractCache, 'frames', 'usr_real_ffmpeg', 'vid_real_ffmpeg_01', f.filename);
        assert(fs.existsSync(absImg), `Missing extracted JPEG file: ${absImg}`);
        const header = fs.readFileSync(absImg).slice(0, 3);
        assert.strictEqual(header[0], 0xff);
        assert.strictEqual(header[1], 0xd8);
        assert.strictEqual(header[2], 0xff);
      }
    });

    await test('3.2 Uploaded PDF slides + lecture snips synchronize by topic & timestamp and preserve OCR text, formulas & Mermaid diagrams', 'REAL_DISK+MOCKED_OCR', () => {
      const storageRoot = path.join(tmpRoot, 'visual_storage');
      const vid = 'vid_visual_e2e';
      const uid = 'usr_visual_e2e';

      // 1. Store actual JPEG slides cleanly
      const slideRes = slideStorage.saveSlideBatch(storageRoot, vid, uid, [
        {
          slideNumber: 1,
          text: 'Dijkstra Priority Queue Relaxation Formula dist[v] = min(dist[v], dist[u] + w)',
          buffer: createDummyJpegBuffer(0x31)
        },
        {
          slideNumber: 2,
          text: 'Bellman Ford Negative Cycle Relaxation',
          buffer: createDummyJpegBuffer(0x32)
        }
      ]);
      const slideManifest = slideRes.manifest;

      // 2. Store actual PNG lecture snip & attach OCR/formula/diagram analysis
      const snipSaved = snipStorage.saveSnip(storageRoot, vid, uid, {
        title: 'Dijkstra Priority Queue Board',
        description: 'Instructor whiteboard trace at step 2',
        timestampSeconds: 95
      }, createDummyPngBuffer(0x41));

      snipStorage.updateSnipAnalysis(storageRoot, vid, uid, snipSaved.snip.snipId, {
        visualType: 'diagram',
        title: 'Dijkstra Weighted Graph Trace',
        summary: 'Priority queue pops minimum vertex u with distance dist[u].',
        extractedText: 'Dijkstra relaxation dist[v] < infinity priority queue heap',
        formulas: ['d[v] = \\min(d[v], d[u] + w(u,v))'],
        latexRepresentation: 'd[v] = \\min(d[v], d[u] + w(u,v))',
        mermaidRepresentation: 'graph TD\n  A((A)) -->|4| B((B))'
      });
      const snipsManifest = snipStorage.getSnipManifest(storageRoot, vid, uid);

      // 3. Synchronize slides with timestamped transcript segments
      const transcriptSegments = [
        { text: 'Welcome to shortest path algorithms.', start: 10, duration: 15 },
        { text: 'First look at Dijkstra priority queue relaxation formula dist v min weight.', start: 85, duration: 25 },
        { text: 'Next we analyze Bellman Ford negative cycle edge relaxation.', start: 210, duration: 25 }
      ];
      const slideSyncManifest = slideSynchronizer.synchronizeSlidesWithTranscript({
        slideManifest,
        transcriptSegments,
        videoId: vid,
        userId: uid
      });

      assert.strictEqual(slideSyncManifest.matchedSlides, 2, 'Both domain slides must match speech timeline');
      assert.strictEqual(slideSyncManifest.results[0].formattedTime, '01:25');
      assert.strictEqual(slideSyncManifest.results[1].formattedTime, '03:30');

      // 4. Unified Visual Knowledge Sync against Study Notes
      const notes = [
        '# Shortest Path Algorithms',
        '',
        '## Dijkstra Priority Queue & Relaxation',
        'Uses a min-heap priority queue to relax outgoing weighted edges greedily.',
        '',
        '## Bellman-Ford Negative Cycle Handling',
        'Relaxes all edges V - 1 times and detects negative weight cycles.'
      ].join('\n');

      const vkManifest = visualKnowledgeSync.synchronizeVisualKnowledge({
        notesText: notes,
        videoId: vid,
        userId: uid,
        transcriptSegments,
        slideManifest,
        slideSyncManifest,
        snipsManifest,
        baseCacheDir: storageRoot
      });

      assert.strictEqual(vkManifest.totalVisuals, 3);
      assert(vkManifest.matchedCount >= 2, `Expected >=2 section-matched visuals, got ${vkManifest.matchedCount}`);

      const enriched = visualKnowledgeSync.enrichNotesWithUnifiedVisuals(notes, vkManifest);
      assert(enriched.includes('01:25') || enriched.includes('01:35'), 'Enriched notes must preserve visual timestamps');
      assert(enriched.includes('d[v] = \\min(d[v], d[u] + w(u,v))'), 'Enriched notes must preserve LaTeX formulas from OCR');
      assert(enriched.includes('graph TD\n  A((A)) -->|4| B((B))'), 'Enriched notes must preserve Mermaid diagram syntax');
      assert(enriched.includes('Dijkstra relaxation dist[v] < infinity'), 'Enriched notes must preserve OCR text including < comparisons');
    });

    console.log(`\nFINAL PRE-COMMIT VERIFICATION RESULTS: ${passed} passed, ${failed} failed.`);
    if (failed > 0) process.exit(1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runTests();
