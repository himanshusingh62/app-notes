const assert = require('assert');
const fs = require('fs');
const path = require('path');

const chunkEngine = require('../services/chunkEngine');

function runTests() {
  let passed = 0;
  let failed = 0;

  function test(name, fn) {
    try {
      fn();
      console.log(`PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL: ${name} -> ${err.message}`);
      failed++;
    }
  }

  test('1. formatTimestampLabel handles MM:SS and HH:MM:SS boundaries', () => {
    assert.strictEqual(chunkEngine.formatTimestampLabel(0), '[00:00]');
    assert.strictEqual(chunkEngine.formatTimestampLabel(75), '[01:15]');
    assert.strictEqual(chunkEngine.formatTimestampLabel(3665), '[1:01:05]');
  });

  test('2. formatChunkWithTimestamps inserts periodic timestamp anchors without losing text', () => {
    const segs = [
      { text: 'Welcome to graph theory.', start: 0, duration: 5 },
      { text: 'Here we define vertices.', start: 12, duration: 8 },
      { text: 'Now let us run BFS from node A.', start: 40, duration: 10 },
      { text: 'Queue stores unvisited neighbors.', start: 45, duration: 6 },
      { text: 'Complexity is linear in vertices plus edges.', start: 85, duration: 10 }
    ];
    const formatted = chunkEngine.formatChunkWithTimestamps(segs, 35);
    assert(formatted.includes('[00:00] Welcome to graph theory.'), 'Should anchor start segment');
    assert(!formatted.includes('[00:12]'), 'Should not over-anchor within 35s interval');
    assert(formatted.includes('[00:40] Now let us run BFS from node A.'), 'Should anchor once >= 35s elapsed');
    assert(formatted.includes('[01:25] Complexity is linear'), 'Should anchor again after next interval');
  });

  test('3. createIntelligentChunks preserves chunk.text bounds and adds promptText anchors', () => {
    const segments = [
      { text: 'First we initialize the visited array to false.', start: 10, duration: 5 },
      { text: 'Then we push the start vertex into the queue.', start: 50, duration: 6 },
      { text: 'Each neighbor is explored level by level.', start: 95, duration: 5 }
    ];
    const rawText = segments.map(s => s.text).join(' ');
    const chunks = chunkEngine.createIntelligentChunks(rawText, { segments });

    assert.strictEqual(chunks.length, 1);
    assert.strictEqual(chunks[0].text, rawText, 'chunk.text must preserve exact un-anchored text');
    assert(chunks[0].promptText.includes('[00:10]'), 'promptText should include first timestamp marker');
    assert(chunks[0].promptText.includes('[00:50]'), 'promptText should include spaced timestamp marker');
    assert.strictEqual(chunks[0].hasTimestamps, true);
    assert.strictEqual(chunks[0].timeStart, 10);
    assert.strictEqual(chunks[0].timeEnd, 100);
  });

  test('4. Non-overlapping gap fallback resolves nearest segment rather than spanning entire video', () => {
    const gapTranscript =
      'Alpha start sentence. ' +
      ' '.repeat(6000) +
      'Middle gap text without segment match. ' +
      ' '.repeat(6000) +
      'Omega ending sentence.';
    const segments = [
      { text: 'Alpha start sentence.', start: 5, duration: 4 },
      { text: 'Omega ending sentence.', start: 1200, duration: 5 }
    ];

    const chunks = chunkEngine.createIntelligentChunks(gapTranscript, {
      segments,
      chunkSize: 5000,
      overlap: 500
    });

    assert(chunks.length >= 2, 'Expected multiple chunks');
    // Middle chunk around offset 5000..10000 is closer to start (0..21) than end (~12040), so fallback picks nearest segment
    const middleChunk = chunks[1];
    assert.strictEqual(middleChunk.hasTimestamps, true);
    assert(middleChunk.segments.length >= 1, 'Fallback should retain nearest segment');
    assert(middleChunk.timeDuration < 50, `Expected localized fallback duration, got ${middleChunk.timeDuration}`);
  });

  test('5. buildChunkExtractionPrompt interpolates previousTopicContext and timestamp instruction', () => {
    const promptWithContext = chunkEngine.buildChunkExtractionPrompt(
      '[05:00] Continuing from the stack setup, DFS pops the top node.',
      1,
      3,
      'Graph Representation, Adjacency Matrix',
      'english',
      'Graph Traversals'
    );
    assert(promptWithContext.includes('CONTINUITY FROM PREVIOUS CHAPTER:'));
    assert(promptWithContext.includes('Graph Representation, Adjacency Matrix'));
    assert(promptWithContext.includes('TIMESTAMP ANCHORS:'));

    const promptWithoutContext = chunkEngine.buildChunkExtractionPrompt(
      '[00:00] Introduction to graphs.',
      0,
      3,
      '',
      'english',
      'Graph Traversals'
    );
    assert(!promptWithoutContext.includes('CONTINUITY FROM PREVIOUS CHAPTER:'));
  });

  test('6. Frontend preserves minor transcript edits and supports clickable timestamps', () => {
    const viewerSrc = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/StudyNotesViewer.jsx'), 'utf8');
    const ytNotesSrc = fs.readFileSync(path.join(__dirname, '../../frontend/src/pages/YouTubeNotes.jsx'), 'utf8');

    assert(viewerSrc.includes('export function parseTimestampToSeconds'), 'StudyNotesViewer should export parseTimestampToSeconds');
    assert(viewerSrc.includes('data-seek-sec='), 'StudyNotesViewer should render clickable data-seek-sec timestamp controls');
    assert(viewerSrc.includes('clickableTimestamps: typeof onSeekTo === \'function\''), 'renderInlineContent should toggle clickable timestamps when onSeekTo is supplied');
    assert(!ytNotesSrc.includes('setTranscript(e.target.value)\n                  setTranscriptSegments([])'), 'Minor transcript textarea edits must not unconditionally wipe transcriptSegments');
  });

  console.log(`\nPriority 2 Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

runTests();
