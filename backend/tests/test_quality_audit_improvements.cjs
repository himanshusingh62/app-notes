/**
 * Regression test suite for the Quality Improvement Phase (savenote1.pdf Audit Fixes)
 * Run: node backend/tests/test_quality_audit_improvements.cjs
 */

const fs = require('fs')
const path = require('path')
const assert = require('assert')

const ROOT = path.resolve(__dirname, '../..')
const codeVerifier = require(path.join(ROOT, 'backend/services/codeVerifier.js'))
const chunkEngine = require(path.join(ROOT, 'backend/services/chunkEngine.js'))

const viewerPath = path.join(ROOT, 'frontend/src/components/StudyNotesViewer.jsx')
const cssPath = path.join(ROOT, 'frontend/src/index.css')
const serverPath = path.join(ROOT, 'backend/server.js')
const transcriptPath = path.join(ROOT, 'scratch/transcript_pcKY4hjDrxk.txt')

const viewerSrc = fs.readFileSync(viewerPath, 'utf8')
const cssSrc = fs.readFileSync(cssPath, 'utf8')
const serverSrc = fs.readFileSync(serverPath, 'utf8')

function extractExportedFunction(source, fnName, deps = {}) {
  const regex = new RegExp(`export\\s+function\\s+${fnName}\\s*\\(([^)]*)\\)\\s*\\{([\\s\\S]*?)\\n\\}`)
  const match = source.match(regex)
  if (!match) {
    throw new Error(`Could not locate exported function ${fnName} in StudyNotesViewer.jsx`)
  }
  const params = match[1]
  const body = match[2]
  const depKeys = Object.keys(deps)
  const depVals = Object.values(deps)
  const factory = new Function(...depKeys, `return function(${params}) {${body}\n}`)
  return factory(...depVals)
}

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
    console.log(`  [PASS] ${name}`)
    passed++
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`)
    failed++
  }
}

console.log('\n=== Quality Audit Improvements Regression Suite ===\n')

// 1. Code Accuracy & Execution Verification
test('1.1 validatePythonSyntax detects missing assignment operator (=)', () => {
  const broken = [
    'from collections import deque',
    'def bfs(graph, start):',
    '    visited set()',
    '    queue deque([start])',
    '    result []',
    '    return result'
  ].join('\n')

  const res = codeVerifier.validatePythonSyntax(broken)
  assert.strictEqual(res.valid, false, 'Should reject missing = operators')
  assert.ok(res.errors.some(e => e.includes('missing assignment operator') || e.includes('SyntaxError')), 'Should report missing assignment')
})

test('1.2 validatePythonSyntax accepts valid BFS & DFS Python implementations', () => {
  const validPy = [
    'from collections import deque',
    'def bfs(graph, start):',
    '    visited = set([start])',
    '    queue = deque([start])',
    '    order = []',
    '    while queue:',
    '        v = queue.popleft()',
    '        order.append(v)',
    '        for w in graph.get(v, []):',
    '            if w not in visited:',
    '                visited.add(w)',
    '                queue.append(w)',
    '    return order'
  ].join('\n')

  const res = codeVerifier.validatePythonSyntax(validPy)
  assert.strictEqual(res.valid, true, `Expected valid syntax, got: ${res.errors.join('; ')}`)
})

test('1.3 verifyAndReconcileMarkdownCodeBlocks validates syntax without auto-executing generated Python and labels output unverified', () => {
  const md = [
    '```python',
    'graph = {',
    '    1: [4, 2],',
    '    2: [1, 5, 8, 7, 3],',
    '    3: [4, 10, 9, 2],',
    '    4: [1, 3],',
    '    5: [2, 8, 7, 6],',
    '    6: [5],',
    '    7: [2, 5, 8],',
    '    8: [2, 5, 7],',
    '    9: [3],',
    '    10: [3]',
    '}',
    'def dfs(g, u, visited=None, res=None):',
    '    if visited is None: visited = set()',
    '    if res is None: res = []',
    '    visited.add(u)',
    '    res.append(u)',
    '    for v in g[u]:',
    '        if v not in visited:',
    '            dfs(g, v, visited, res)',
    '    return res',
    '',
    'print("DFS Traversal:", dfs(graph, 1))',
    '',
    '# Verified Output:',
    '# DFS Traversal: [1, 4, 3, 10, 9, 2, 5, 8, 7, 6]',
    '```'
  ].join('\n')

  const execRes = codeVerifier.executeSafePythonSnippet('print("should_not_run")')
  assert.strictEqual(execRes.executed, false, 'Automatic host Python execution must be disabled')
  assert.strictEqual(execRes.reason, 'execution_disabled')

  const { markdown, reports } = codeVerifier.verifyAndReconcileMarkdownCodeBlocks(md)
  assert.strictEqual(reports.length, 1)
  assert.strictEqual(reports[0].syntaxValid, true)
  assert.strictEqual(reports[0].outputStatus, 'unverified', 'Should mark unexecuted output as unverified')
  assert.ok(markdown.includes('# Expected Output (Unverified):'), 'Should label output clearly as unverified')
  assert.ok(!markdown.includes('# Verified Output:'), 'Must not present unexecuted output as Verified')
})

test('1.4 verifyAndReconcileMarkdownCodeBlocks never confirms unexecuted/unsafe snippets as Verified Output', () => {
  const unsafeMd = [
    '```python',
    'import os',
    'print(os.getcwd())',
    '# Verified Output:',
    '# /fake/path',
    '```'
  ].join('\n')

  const { markdown, reports } = codeVerifier.verifyAndReconcileMarkdownCodeBlocks(unsafeMd)
  assert.strictEqual(reports[0].outputStatus, 'unverified')
  assert.ok(markdown.includes('# Expected Output (Unverified):'), 'Unverified code must be downgraded from Verified Output')
  assert.ok(!markdown.includes('# Verified Output:'), 'Should not retain false Verified Output header')
})

test('1.5 CodeBlockCard distinguishes Verified vs Unverified Output in UI', () => {
  assert.ok(viewerSrc.includes('Terminal Verified Output (Executed)'), 'CodeBlockCard should label verified output')
  assert.ok(viewerSrc.includes('Terminal Expected Output (Unverified'), 'CodeBlockCard should warn when output is unverified')
})

test('1.6 validatePythonSyntax dedents Python blocks nested inside Markdown lists', () => {
  const indentedPy = [
    '    from collections import deque',
    '    def bfs_step(x):',
    '        return [x]',
    '    print(bfs_step(1))'
  ].join('\n')
  const res = codeVerifier.validatePythonSyntax(indentedPy)
  assert.strictEqual(res.valid, true, `Indented list Python code should dedent cleanly: ${res.errors.join('; ')}`)
})

// 2. Graph Visualization & Mermaid Helpers
test('2.1 sanitizeMermaidCode converts bare undirected graph edges to circular nodes 1((1)) and preserves dotted Cross/Back edges', () => {
  const sanitizeMermaidCode = extractExportedFunction(viewerSrc, 'sanitizeMermaidCode')
  const raw = [
    '%% title: BFS Spanning Tree (Cross Edges Shown Dotted)',
    'graph TD',
    '  1 --- 4',
    '  1 --- 2',
    '  2 -.-|Cross Edge| 3',
    '  5 -.-|Cross Edge| 8',
    '  %% leaked timestamp [04:12]'
  ].join('\n')

  const cleaned = sanitizeMermaidCode(raw)
  assert.ok(cleaned.includes('1((1)) --- 4((4))'), 'Should render vertex 1 and 4 as circular nodes')
  assert.ok(cleaned.includes('2((2)) -.-|Cross Edge| 3((3))'), 'Should keep dotted Cross Edge between circular nodes')
  assert.ok(!cleaned.includes('[04:12]'), 'Should strip leaked video timestamps from diagrams')
  assert.ok(!/%%\s*title:/i.test(cleaned), 'Should strip %% title: pragma after extraction')
})

test('2.2 sanitizeMermaidCode does not alter explicit flowchart boxes or quoted subgraphs', () => {
  const sanitizeMermaidCode = extractExportedFunction(viewerSrc, 'sanitizeMermaidCode')
  const flowchart = [
    'flowchart TD',
    '  subgraph Queue Operations: Init',
    '    A[Initialize visited = set()] --> B{Is Queue Empty?}',
    '    B -->|Yes| C[Stop Traversal]',
    '  end'
  ].join('\n')

  const cleaned = sanitizeMermaidCode(flowchart)
  assert.ok(cleaned.includes('subgraph "Queue Operations: Init"'), 'Should quote subgraph title with special characters')
  assert.ok(cleaned.includes('A[Initialize visited = set()] --> B{Is Queue Empty?}'), 'Flowchart boxes must remain intact')
})

test('2.3 extractMermaidTitle extracts explicit title or meaningful BFS/DFS context fallback', () => {
  const extractMermaidTitle = extractExportedFunction(viewerSrc, 'extractMermaidTitle')
  assert.strictEqual(
    extractMermaidTitle('%% title: DFS Spanning Tree with Back Edges\ngraph TD\n  1 -.->|Back Edge| 2'),
    'DFS Spanning Tree with Back Edges'
  )
  assert.strictEqual(
    extractMermaidTitle('graph TD\n  1 --- 4\n  2 -.-|Cross Edge| 3'),
    'BFS Spanning Tree (Tree & Cross Edges)'
  )
  assert.strictEqual(
    extractMermaidTitle('flowchart LR\n  A[Start] --> B[End]', '3. Algorithm Flowchart [05:10]:'),
    '3. Algorithm Flowchart'
  )
})

test('2.4 validateMermaidBlocks catches leaked UI timestamps and empty blocks', () => {
  const bad = '```mermaid\ngraph TD\n  A["04:12"] --> B[Play]\n```'
  const res = codeVerifier.validateMermaidBlocks(bad)
  assert.strictEqual(res.valid, false)
  assert.strictEqual(res.issues[0].type, 'MERMAID_UI_TIMESTAMP_LEAK')
})

test('2.5 MermaidDiagramCard guards against blank or error SVGs', () => {
  assert.ok(viewerSrc.includes("!svg.includes('aria-roledescription=\"error\"')"), 'Should reject Mermaid error SVGs before caching')
  assert.ok(viewerSrc.includes("svg.includes('<svg')"), 'Should verify <svg markup is present before rendering')
})

// 3. Mathematical, OCR & Markdown Formatting Fixes
test('3.1 normalizeNotesMarkdown fixes [emptyset] -> [] and *Label**: stray asterisks while protecting code fences', () => {
  const normalizeNotesMarkdown = extractExportedFunction(viewerSrc, 'normalizeNotesMarkdown')
  const sample = [
    '* BFS Policy**: Visit all neighbors.',
    'Initial Step*: Push vertex $v_0$ and queue = [∅].',
    'Step 2: stack = [\\emptyset].',
    '',
    '```python',
    'empty_marker = "[∅]" # code fence preserved',
    '```'
  ].join('\n')

  const normalized = normalizeNotesMarkdown(sample)
  assert.ok(!/[^\s*]\*:/.test(normalized), `Should not leave single stray *:: ${normalized}`)
  assert.ok(normalized.includes('**BFS Policy**:'), 'Should normalize * BFS Policy**: cleanly into **BFS Policy**:')
  assert.ok(normalized.includes('**Initial Step**:'), 'Should normalize Initial Step*: cleanly into **Initial Step**:')
  assert.ok(!normalized.includes('[\\emptyset]'), 'Should normalize [\\emptyset] outside code fences')
  assert.ok(normalized.includes('queue = []'), 'Empty queue [∅] should normalize to []')
  assert.ok(normalized.includes('empty_marker = "[∅]"'), 'Code fences must be preserved untouched')
})

test('3.2 renderInlineContent masks inline $math$ before formatSimpleMarkdown so **bold $1$ text** has zero stray **', () => {
  assert.ok(viewerSrc.includes('INLINEMATH_'), 'renderInlineContent should mask inline math before applying bold formatting')
  const reactPath = path.join(ROOT, 'frontend/node_modules/react')
  const formatSimpleMarkdown = extractExportedFunction(viewerSrc, 'formatSimpleMarkdown', {
    React: require(reactPath),
    formatTimestampLinks: (t) => [t]
  })

  // Test the exact masked-token input produced by renderInlineContent
  const result = formatSimpleMarkdown('Before visiting neighbor, **the exploration of vertex \uE000INLINEMATH_0\uE001 is suspended immediately**.')
  const serialized = JSON.stringify(result)
  assert.ok(!serialized.includes('**'), `Should not leave literal ** around bold inline math: ${serialized}`)
  assert.ok(serialized.includes('strong'), 'Should wrap bold text containing inline math placeholder in <strong>')
})

test('3.3 validateMathematicalNotation validates variables, unbalanced math, and dense-graph linear misstatements', () => {
  const okMd = 'Starting from vertex $v_0$, explore adjacent nodes $w \\in S$ over edge set $E$. List complexity is $O(V + E)$.'
  const okRes = codeVerifier.validateMathematicalNotation(okMd)
  assert.strictEqual(okRes.valid, true)
  assert.strictEqual(okRes.warnings.length, 0)

  const flawedMd = 'When analyzing dense graphs where $E \\approx V^2$, stating $O(N)$ highlights linear proportionality.\n\n$$O(V + E)'
  const flawedRes = codeVerifier.validateMathematicalNotation(flawedMd)
  assert.strictEqual(flawedRes.valid, false, 'Unclosed $$ must be flagged as invalid')
  assert.ok(flawedRes.warnings.some(w => w.type === 'COMPLEXITY_MISSTATEMENT'), 'Dense graph O(N) confusion must emit warning')
})

// 4. Lecture Fidelity & Prompts (BFS/DFS Transcript Alignment, English & Hinglish, Summary Table)
test('4.1 ChunkEngine & Server prompts enforce Lecture Fidelity, BFS/DFS table summary, and accuracy rules', () => {
  assert.strictEqual(chunkEngine.PROMPT_VERSION, 'v5.0.0', 'PROMPT_VERSION must reflect v5.0.0 prompt & cache bump')

  const enLang = chunkEngine.getLanguageInstructions('English')
  const hiLang = chunkEngine.getLanguageInstructions('Hinglish')
  const enCombined = `${enLang.extractionRules}\n${enLang.synthesisLanguageRule}\n${enLang.intermediateLanguageRule}`
  const hiCombined = `${hiLang.extractionRules}\n${hiLang.synthesisLanguageRule}\n${hiLang.intermediateLanguageRule}`
  assert.ok(enCombined.includes('1((1))') && hiCombined.includes('1((1))'), 'Both languages should enforce circular network graph syntax')
  assert.ok(enCombined.includes('Cross Edge') && hiCombined.includes('Back Edge'), 'Both languages should enforce dotted Cross/Back edges')
  assert.ok(enCombined.includes('[Lecture Content]') && enCombined.includes('[AI Supplementary Explanation]'), 'Prompt must distinguish lecture vs supplementary AI content')
  assert.ok(enCombined.includes('V^2') && enCombined.includes('V+E'), 'Prompt must distinguish sparse vs dense graph complexity accurately')

  const enSynth = chunkEngine.buildMasterSynthesisPrompt({
    videoTitle: 'BFS & DFS',
    chunkExtractions: [{ chunkIndex: 0, startTime: '00:00', endTime: '10:00', extractedNotes: 'BFS uses queue, DFS uses stack' }],
    language: 'English'
  })
  const hiSynth = chunkEngine.buildMasterSynthesisPrompt({
    videoTitle: 'BFS & DFS',
    chunkExtractions: [{ chunkIndex: 0, startTime: '00:00', endTime: '10:00', extractedNotes: 'BFS uses queue, DFS uses stack' }],
    language: 'Hinglish'
  })
  assert.ok(enSynth.includes('Summary & Key Takeaways') && enSynth.includes('Markdown comparison table'), 'English synthesis prompt must require concise comparison table')
  assert.ok(hiSynth.includes('Summary & Key Takeaways') && hiSynth.includes('Markdown comparison table'), 'Hinglish synthesis prompt must require concise comparison table')
  assert.ok(enSynth.includes('[Lecture Content]') && enSynth.includes('[AI Supplementary Explanation]'), 'Synthesis prompt must require clear distinction between lecture & AI content')

  assert.ok(serverSrc.includes('verifyAndReconcileMarkdownCodeBlocks'), 'server.js must invoke codeVerifier before auditLectureNotesCompleteness')
  assert.ok(serverSrc.includes('Markdown comparison table'), 'Single-chunk master prompt must also require summary comparison table')
})

test('4.2 Primary regression lecture transcript (pcKY4hjDrxk) exists and has expected BFS/DFS traversal ground truth', () => {
  assert.ok(fs.existsSync(transcriptPath), 'pcKY4hjDrxk transcript fixture should exist')
  const transcript = fs.readFileSync(transcriptPath, 'utf8')
  assert.ok(/Cross Edge|cross edges/i.test(transcript), 'Transcript discusses Cross Edges')
  assert.ok(/Back Edge|back edges/i.test(transcript), 'Transcript discusses Back Edges')
  assert.ok(/pre-?order/i.test(transcript), 'Transcript includes DFS spanning tree pre-order check')
})

// 5. CSS Print & Dotted Edge Rules
test('5.1 index.css styles dotted Cross/Back edges and keeps compact dry-run table code expressions unbroken', () => {
  assert.ok(cssSrc.includes('.edge-pattern-dotted'), 'index.css must explicitly style dotted Mermaid edges')
  assert.ok(cssSrc.includes('stroke-dasharray: 6, 4 !important'), 'Dotted Cross/Back edges must keep stroke-dasharray in screen & print')
  assert.ok(cssSrc.includes('.table-card-container td code'), 'index.css should prevent mid-array line wraps in table cells')
})

console.log(`\nResults: ${passed} passed, ${failed} failed\n`)
if (failed > 0) process.exit(1)
