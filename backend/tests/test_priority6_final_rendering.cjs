const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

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

  test('1. StudyNotesViewer fixes fallback frame naming using frame_000SS_00.jpg pattern', () => {
    const src = fs.readFileSync(path.join(ROOT, 'frontend/src/components/StudyNotesViewer.jsx'), 'utf8');
    assert(src.includes('const sec = parseTimestampToSeconds(parsedVisual.timestamp)'), 'Fallback frame URL should parse timestamp into seconds');
    assert(src.includes('frame_${paddedSec}_00.jpg'), 'Fallback frame URL should match frameExtractor zero-padded frame_000SS_00.jpg naming');
  });

  test('2. StudyNotesViewer renders matched visualKnowledgeManifest and slideSyncManifest visuals without duplicate IDs', () => {
    const src = fs.readFileSync(path.join(ROOT, 'frontend/src/components/StudyNotesViewer.jsx'), 'utf8');
    assert(src.includes('inlineEmbeddedVisualKeys'), 'Should collect inline embedded visual/slide IDs to avoid duplicates');
    assert(src.includes('visualByHeadingKey'), 'Should map matched section visuals to heading tokens');
    assert(src.includes('unplacedMatchedSlides'), 'Should surface remaining synchronized companion slides when not inline');
    assert(src.includes('matchedInlineVisuals.map'), 'Should render section-matched visuals beneath corresponding headings');
  });

  test('3. ReadNote restores visualKnowledgeManifest alongside visualManifest and slideSyncManifest', () => {
    const src = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/ReadNote.jsx'), 'utf8');
    assert(src.includes('getVisualKnowledgeManifest'), 'ReadNote should import and fetch getVisualKnowledgeManifest');
    assert(src.includes('visualKnowledgeManifest={visualKnowledgeManifest}'), 'ReadNote should pass visualKnowledgeManifest to StudyNotesViewer');
  });

  test('4. YouTubeNotes stores and subtly surfaces completenessAudit quality warnings', () => {
    const src = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/YouTubeNotes.jsx'), 'utf8');
    assert(src.includes('completenessAudit: rawPayload?.completenessAudit || null'), 'finalizeGeneratedNotes should record completenessAudit metadata');
    assert(src.includes('Quality Check Notice'), 'YouTubeNotes should render a subtle non-blocking Quality Check Notice when audit items exist');
  });

  console.log(`\nPriority 6 Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

runTests();
