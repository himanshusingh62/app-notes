const assert = require('assert');
const fs = require('fs');
const path = require('path');

const codeVerifier = require('../services/codeVerifier');

const viewerPath = path.resolve(__dirname, '../../frontend/src/components/StudyNotesViewer.jsx');
const viewerSrc = fs.readFileSync(viewerPath, 'utf8');

function extractExportedFunction(source, fnName, deps = {}) {
  const regex = new RegExp(`export\\s+function\\s+${fnName}\\s*\\(([^)]*)\\)\\s*\\{([\\s\\S]*?)\\n\\}`);
  const match = source.match(regex);
  if (!match) throw new Error(`Could not find export function ${fnName}`);
  const factory = new Function(...Object.keys(deps), `return function(${match[1]}) {${match[2]}\n}`);
  return factory(...Object.values(deps));
}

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

  test('1. normalizeNotesMarkdown preserves indentation inside top-level Python blocks while outdenting list-indented fences', () => {
    const normalizeNotesMarkdown = extractExportedFunction(viewerSrc, 'normalizeNotesMarkdown');
    const md = [
      '```python',
      'def bfs(graph, start):',
      '    queue = [start]',
      '    return queue',
      '```',
      '',
      '- Step item:',
      '  ```python',
      '  x = 42',
      '  ```'
    ].join('\n');

    const normalized = normalizeNotesMarkdown(md);
    assert(normalized.includes('def bfs(graph, start):\n    queue = [start]\n    return queue'), 'Top-level 4-space Python indentation must be preserved');
    assert(normalized.includes('```python\nx = 42\n```'), 'List-indented code fence should be outdented cleanly');
  });

  test('2. normalizeNotesMarkdown refuses to unwrap outer markdown fence when inner fences are unbalanced', () => {
    const normalizeNotesMarkdown = extractExportedFunction(viewerSrc, 'normalizeNotesMarkdown');
    const trickyMd = [
      '```markdown',
      '# Heading Here',
      'Some explanatory prose that is definitely longer than forty characters.',
      '```python',
      'x = 1',
      '```'
    ].join('\n');
    const out = normalizeNotesMarkdown(trickyMd);
    assert(out.startsWith('```markdown'), 'Must not unwrap outer fence if inner python fence would become malformed');
  });

  test('3. formatSimpleMarkdown escapes raw HTML tags safely while keeping badges, inline code, and escaped currency', () => {
    const formatSimpleMarkdown = extractExportedFunction(viewerSrc, 'formatSimpleMarkdown');
    const html = formatSimpleMarkdown('Use `ArrayList<Integer>` when a < b and price is \\$50 <img src=x onerror=alert(1)> [Lecture Content]');
    assert(html.includes('&lt;Integer&gt;'), 'Inline generics inside code must be HTML escaped');
    assert(html.includes('a &lt; b'), 'Comparison operators must be HTML escaped');
    assert(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'Raw HTML tags must be escaped');
    assert(html.includes('$50'), 'Escaped currency \\$50 should render as $50');
    assert(html.includes('Lecture Content</span>'), 'Provenance badge HTML must still render');
  });

  test('4. renderInlineContent currency guard avoids turning spaced dollar ranges into KaTeX math', () => {
    assert(
      viewerSrc.includes('(?<!\\\\)\\$(?!\\s)([^\\$\\n]*?[^\\s\\\\])(?<!\\\\)\\$'),
      'renderInlineContent should guard against escaped $ and spaced currency ranges like "$5 to $10"'
    );
    const regex = /(?<!\\)\$(?!\s)([^\$\n]*?[^\s\\])(?<!\\)\$/g;
    const currencyMatches = 'Costs $5 to $10 total and \\$20 to \\$30.'.match(regex);
    assert.strictEqual(currencyMatches, null, 'Currency ranges should not match as inline KaTeX formulas');
    const validMath = '**bold $1$ text** and $x + y$'.match(regex);
    assert.strictEqual(validMath.length, 2, 'Valid inline formulas ($1$ and $x + y$) must still match');
  });

  test('5. codeVerifier validatePythonSyntax handles multi-line docstrings without false bracket/colon errors', () => {
    const py = [
      'def solve_graph(adj):',
      '    """',
      '    Multi-line docstring with colons: [interval notation)',
      '    if missing colon inside docstring (unclosed [ bracket',
      '    """',
      '    visited = set()',
      '    return visited'
    ].join('\n');
    const res = codeVerifier.validatePythonSyntax(py);
    assert.strictEqual(res.valid, true, `Expected valid Python, got errors: ${res.errors.join('; ')}`);
  });

  test('6. verifyAndReconcileMarkdownCodeBlocks downgrades Verified Output on non-Python code fences', () => {
    const javaMd = [
      '```java',
      'System.out.println("Hello");',
      '// Verified Output:',
      '// Hello',
      '```'
    ].join('\n');
    const res = codeVerifier.verifyAndReconcileMarkdownCodeBlocks(javaMd);
    assert(res.markdown.includes('// Expected Output (Unverified):'), 'Java output must be downgraded to Unverified');
    assert(!res.markdown.includes('// Verified Output:'), 'Fake Verified Output must be removed');
    assert.strictEqual(res.reports[0].outputStatus, 'unverified');
  });

  test('7. sanitizeMermaidCode preserves single-character flowchart node boxes like A[x] and D{x}', () => {
    const sanitizeMermaidCode = extractExportedFunction(viewerSrc, 'sanitizeMermaidCode');
    const fc = 'flowchart TD\n  A[x] --> D{x}';
    const cleaned = sanitizeMermaidCode(fc);
    assert(cleaned.includes('A[x] --> D{x}'), 'Single-char flowchart node labels must stay intact');
  });

  console.log(`\nPriority 3 Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

runTests();
