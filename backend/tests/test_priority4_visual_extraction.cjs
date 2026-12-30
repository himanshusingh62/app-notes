const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const frameExtractor = require('../services/frameExtractor');
const visualCacheManager = require('../services/visualCacheManager');
const visualAnalyzer = require('../services/visualAnalyzer');
const snipStorage = require('../services/snipStorage');

function createDummyPngBuffer(seedByte = 0x01) {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    seedByte, 0x02, 0x03, 0x04
  ]);
}

async function runTests() {
  let passed = 0;
  let failed = 0;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'appnotes_p4_'));

  async function test(name, fn) {
    try {
      await fn();
      console.log(`PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL: ${name} -> ${err.message}`);
      failed++;
    }
  }

  try {
    await test('1. validateVideoFile blocks prefix-spoofed directory traversal with path.sep check', () => {
      const allowedDir = path.join(tmpRoot, 'uploads');
      const siblingDir = path.join(tmpRoot, 'uploads_evil');
      fs.mkdirSync(allowedDir, { recursive: true });
      fs.mkdirSync(siblingDir, { recursive: true });

      const evilFile = path.join(siblingDir, 'leak.mp4');
      fs.writeFileSync(evilFile, Buffer.from('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom'));

      const validation = frameExtractor.validateVideoFile(evilFile, { allowedBaseDir: allowedDir });
      assert.strictEqual(validation.valid, false);
      assert(validation.error.includes('Path traversal'), `Unexpected error: ${validation.error}`);
    });

    await test('2. detectSceneChangeTimestamps falls back to uniform sampling safely when FFmpeg yields no cuts', () => {
      const missingPath = path.join(tmpRoot, 'nonexistent_video.mp4');
      const timestamps = frameExtractor.detectSceneChangeTimestamps(missingPath, 100, { sampleInterval: 40, maxFrames: 10 });
      assert(Array.isArray(timestamps) && timestamps.length >= 2, 'Should fall back to uniform sampling timestamps');
      assert.strictEqual(timestamps[0], 2);
    });

    await test('3. visualCacheManager isEligibleCacheFile recognizes uppercase video IDs and protects manifests', () => {
      assert.strictEqual(visualCacheManager.isEligibleCacheFile('PCKY4HJDRXK_f00001000_abcd_gemini.json'), true);
      assert.strictEqual(visualCacheManager.isEligibleCacheFile('snip_hash_model.json'), true);
      assert.strictEqual(visualCacheManager.isEligibleCacheFile('visual_manifest.json'), false);
      assert.strictEqual(visualCacheManager.isEligibleCacheFile('snip_abc.json.tmp_123'), false);
    });

    await test('4. visualAnalyzer sanitizeExtractedText preserves inequalities and Java generics while stripping HTML/script', () => {
      const raw = 'If a < b and ArrayList<Integer> size < 10 then <script>alert(1)</script><b>done</b>';
      const cleaned = visualAnalyzer.sanitizeExtractedText(raw);
      assert(cleaned.includes('a < b'), 'Math comparison < must be preserved');
      assert(cleaned.includes('ArrayList<Integer>'), 'Generic type <Integer> must be preserved');
      assert(!cleaned.includes('<script>'), 'Script tag must be stripped');
      assert(!cleaned.includes('<b>'), 'HTML formatting tag must be stripped');
    });

    await test('5. parseVisualAnalysisResponse does not hallucinate educational visuals on malformed error text', () => {
      const errOut = visualAnalyzer.parseVisualAnalysisResponse('Error: upstream service temporarily unavailable');
      assert.strictEqual(errOut.hasEducationalVisual, false);
      assert.strictEqual(errOut.isUncertain, true);
    });

    await test('6. analyzeVideoFramesMultimodal reads userId-scoped disk cache & resolves hydrated .path frames', async () => {
      const vid = 'vid_p4_visual_test';
      const uid = 'user_p4_alpha';
      const cacheDir = path.join(tmpRoot, 'cache');
      const frameFile = path.join(tmpRoot, 'hydrated_frame.jpg');
      fs.writeFileSync(frameFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));

      let executorCalls = 0;
      const mockExecutor = async () => {
        executorCalls++;
        return JSON.stringify({
          hasEducationalVisual: true,
          visualType: 'diagram',
          title: 'BFS Tree Slide',
          visualDescription: 'Breadth-first spanning tree diagram.',
          extractedText: 'Queue = [1, 2]',
          detectedFormulas: ['O(V + E)'],
          confidence: 'high',
          isUncertain: false
        });
      };

      const frames = [{
        frameIndex: 1,
        timestamp: 12,
        formattedTime: '00:12',
        filename: 'frame_00012_00.jpg',
        path: frameFile,
        framePath: 'cache/frames/nonexistent_placeholder.jpg',
        frameHash: '1122334455667788'
      }];

      const firstRun = await visualAnalyzer.analyzeVideoFramesMultimodal({
        videoId: vid,
        frames,
        modelExecutor: mockExecutor,
        activeModelId: 'gemini-3.8-flash',
        options: { cacheDir, userId: uid, pacingMs: 0 }
      });

      assert.strictEqual(executorCalls, 1, 'First run should call vision executor once');
      assert.strictEqual(firstRun.analyzedCount, 1);

      // Remove frame from manifest items to force disk-cache path lookup specifically
      const manifestPath = path.join(cacheDir, 'visual', uid, vid, 'visual_manifest.json');
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      m.items = [];
      fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2));

      const secondRun = await visualAnalyzer.analyzeVideoFramesMultimodal({
        videoId: vid,
        frames,
        modelExecutor: mockExecutor,
        activeModelId: 'gemini-3.8-flash',
        options: { cacheDir, userId: uid, pacingMs: 0 }
      });

      assert.strictEqual(executorCalls, 1, 'Second run must hit userId-scoped disk cache without calling executor again');
      assert.strictEqual(secondRun.cacheHits, 1);
      assert.strictEqual(secondRun.items[0].cached, true);
    });

    await test('7. snipStorage.saveSnip deduplicates identical image bytes at identical timestamp', () => {
      const snipBase = path.join(tmpRoot, 'snips_base');
      const png = createDummyPngBuffer(0x42);

      const first = snipStorage.saveSnip(snipBase, 'vid_snip_dedup', 'user_snip', {
        title: 'Graph Cut',
        timestampSeconds: 45
      }, png);
      assert.strictEqual(first.manifest.totalSnips, 1);

      const second = snipStorage.saveSnip(snipBase, 'vid_snip_dedup', 'user_snip', {
        title: 'Graph Cut Duplicate',
        timestampSeconds: 45
      }, png);
      assert.strictEqual(second.deduplicated, true);
      assert.strictEqual(second.snip.snipId, first.snip.snipId);
      assert.strictEqual(second.manifest.totalSnips, 1, 'Should not create duplicate snip entry for identical hash & timestamp');
    });

    console.log(`\nPriority 4 Results: ${passed} passed, ${failed} failed.`);
    if (failed > 0) process.exit(1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runTests();
