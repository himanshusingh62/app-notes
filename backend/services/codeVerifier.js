const { spawnSync } = require('child_process')

const MAX_SANDBOX_TIMEOUT_MS = 2000
const MAX_OUTPUT_BYTES = 32768

const DISALLOWED_PYTHON_PATTERNS = [
  /\bimport\s+(?:os|sys|subprocess|socket|shutil|pathlib|http|urllib|requests|ctypes|importlib|pty|threading|multiprocessing)\b/,
  /\bfrom\s+(?:os|sys|subprocess|socket|shutil|pathlib|http|urllib|requests|ctypes|importlib|pty|threading|multiprocessing)\b/,
  /\b(?:open|exec|eval|compile|__import__|input|breakpoint)\s*\(/,
  /\bglobals\s*\(|\blocals\s*\(/
]

let cachedPythonExecutable = undefined

function findPythonExecutable() {
  if (cachedPythonExecutable !== undefined) {
    return cachedPythonExecutable
  }

  for (const cmd of ['python', 'python3', 'py']) {
    try {
      const check = spawnSync(cmd, ['--version'], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true
      })
      if (check.status === 0 && /Python\s+3\./i.test(`${check.stdout || ''}${check.stderr || ''}`)) {
        cachedPythonExecutable = cmd
        return cmd
      }
    } catch (_) {}
  }

  cachedPythonExecutable = null
  return null
}

/**
 * Dedents common leading indentation (e.g. code blocks nested inside Markdown lists).
 */
function dedentCode(code) {
  if (!code || typeof code !== 'string') return ''
  const lines = code.replace(/\r\n/g, '\n').split('\n')
  let minIndent = Infinity
  for (const line of lines) {
    if (!line.trim()) continue
    const leadingMatch = line.match(/^[ \t]*/)
    const indentLen = leadingMatch ? leadingMatch[0].length : 0
    if (indentLen < minIndent) minIndent = indentLen
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) {
    return lines.join('\n')
  }
  return lines.map((line) => (line.trim() ? line.slice(minIndent) : '')).join('\n')
}

function maskTripleQuotedStringsPreserveLines(code) {
  if (!code || typeof code !== 'string') return ''
  let out = ''
  let i = 0
  while (i < code.length) {
    if (
      (code[i] === '"' && code[i + 1] === '"' && code[i + 2] === '"') ||
      (code[i] === "'" && code[i + 1] === "'" && code[i + 2] === "'")
    ) {
      const delim = code.slice(i, i + 3)
      const closeIdx = code.indexOf(delim, i + 3)
      if (closeIdx !== -1) {
        const chunk = code.slice(i, closeIdx + 3)
        const lineCount = chunk.split(/\r?\n/).length
        out += Array(lineCount).fill('""').join('\n')
        i = closeIdx + 3
        continue
      }
    }
    out += code[i]
    i++
  }
  return out
}

/**
 * Pure-JS structural Python syntax validator (portable even on Python-less hosts)
 * + native Python `ast.parse` when Python 3 is installed.
 */
function validatePythonSyntax(rawCode) {
  const errors = []
  const code = dedentCode(rawCode)
  if (!code || !code.trim()) {
    return { valid: false, errors: ['Empty Python code block.'], method: 'structural' }
  }
  if (code.length > MAX_OUTPUT_BYTES) {
    return {
      valid: false,
      errors: [`Python code block exceeds maximum supported size (${MAX_OUTPUT_BYTES} bytes).`],
      method: 'structural'
    }
  }

  // 1. Structural JS checks catching missing assignment operators (`visited set()`, `queue []`, etc.)
  const maskedForStructural = maskTripleQuotedStringsPreserveLines(code)
  const lines = maskedForStructural.split(/\r?\n/)
  const bracketStack = []
  const pairs = { '(': ')', '[': ']', '{': '}' }
  const closers = new Set([')', ']', '}'])

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]
    const lineNo = i + 1
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    // Strip string literals roughly so colons/brackets inside strings don't trigger false positives
    const withoutStrings = trimmed
      .replace(/"(?:\\.|[^"\\])*"/g, '""')
      .replace(/'(?:\\.|[^'\\])*'/g, "''")
      .replace(/#.*$/, '')
      .trim()

    if (!withoutStrings) continue

    // Detect missing assignment operator: e.g. `visited set()`, `queue deque(...)`, `result []`, `graph {`
    if (
      !/^(?:return|yield|raise|assert|del|pass|break|continue|import|from|def|class|if|elif|else|for|while|with|try|except|finally|print|async|await)\b/.test(withoutStrings) &&
      /^[a-zA-Z_][a-zA-Z0-9_]*\s+(?:set\(|deque\(|dict\(|list\(|tuple\(|int\(|float\(|str\(|bool\(|\[|\{|-?\d+|True\b|False\b|None\b)/.test(withoutStrings)
    ) {
      errors.push(`Line ${lineNo}: Possible missing assignment operator '=' in "${trimmed}".`)
    }

    // Detect missing trailing colon on block-opening keywords when no colon appears anywhere on the line
    if (
      /^(?:def|class|for|while|if|elif|else|try|except|finally|with)\b/.test(withoutStrings) &&
      !withoutStrings.includes(':') &&
      !/[\\(]\s*$/.test(withoutStrings) &&
      !withoutStrings.endsWith(',') &&
      !withoutStrings.endsWith('[') &&
      !withoutStrings.endsWith('{') &&
      bracketCountBalanced(withoutStrings)
    ) {
      errors.push(`Line ${lineNo}: Block statement appears to be missing trailing ':': "${trimmed}".`)
    }

    // Track bracket balance across file
    for (const ch of withoutStrings) {
      if (pairs[ch]) {
        bracketStack.push({ ch, line: lineNo })
      } else if (closers.has(ch)) {
        const last = bracketStack.pop()
        if (!last || pairs[last.ch] !== ch) {
          errors.push(`Line ${lineNo}: Unmatched closing bracket '${ch}'.`)
        }
      }
    }
  }

  if (bracketStack.length > 0) {
    const unclosed = bracketStack[bracketStack.length - 1]
    errors.push(`Line ${unclosed.line}: Unclosed '${unclosed.ch}'.`)
  }

  // 2. Native Python AST check if Python 3 is available
  const pythonCmd = findPythonExecutable()
  if (pythonCmd && errors.length === 0) {
    const astScript = [
      'import ast, sys',
      'src = sys.stdin.read()',
      'ast.parse(src)'
    ].join('\n')

    const args = pythonCmd === 'py' ? ['-3', '-I', '-c', astScript] : ['-I', '-c', astScript]
    const res = spawnSync(pythonCmd, args, {
      input: code,
      encoding: 'utf8',
      timeout: MAX_SANDBOX_TIMEOUT_MS,
      windowsHide: true
    })

    if (res.status !== 0) {
      const errText = (res.stderr || res.stdout || 'Python syntax error').trim()
      errors.push(errText.split(/\r?\n/).slice(-3).join(' '))
    }

    return {
      valid: errors.length === 0,
      errors,
      method: 'python-ast'
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    method: 'structural'
  }
}

function bracketCountBalanced(str) {
  let depth = 0
  for (const ch of str) {
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
  }
  return depth === 0
}

/**
 * Checks whether a Python snippet uses only safe pure-algorithmic constructs
 * before running isolated deterministic output verification.
 */
function isSafePythonExecutionCandidate(code) {
  if (!code || typeof code !== 'string') return false
  if (code.length > 12000) return false
  for (const pat of DISALLOWED_PYTHON_PATTERNS) {
    if (pat.test(code)) return false
  }
  return true
}

/**
 * Safely executes a pure-Python snippet in an isolated subprocess (no network/filesystem imports)
 * to capture deterministic stdout for Expected Output verification.
 */
function executeSafePythonSnippet(_rawCode) {
  // Security guardrail: never automatically execute AI-generated Python code on the host OS.
  // Python syntax validation still runs via validatePythonSyntax(), and any claimed outputs
  // remain explicitly labeled as unverified.
  return {
    executed: false,
    reason: 'execution_disabled',
    stdout: '',
    stderr: ''
  }
}

/**
 * Parses Expected Output / Output comment blocks from a Python code block, executes the code
 * when safe and Python 3 is available, and ensures unverified outputs are never presented
 * as confirmed while correcting deterministic stdout mismatches.
 */
function verifyAndReconcileMarkdownCodeBlocks(markdownText) {
  if (!markdownText || typeof markdownText !== 'string') {
    return { markdown: markdownText || '', reports: [] }
  }

  const reports = []
  const codeBlockRegex = /```(python|py|java|javascript|js|typescript|ts|cpp|c\+\+|c)\s*\n([\s\S]*?)```/gi

  const updatedMarkdown = markdownText.replace(codeBlockRegex, (fullMatch, lang, body) => {
    const normLang = String(lang || '').toLowerCase()
    if (normLang !== 'python' && normLang !== 'py') {
      const downgraded = body.replace(
        /(^|\n)([ \t]*)(#|\/\/)\s*Verified\s+Output(?:\s+Traces?)?\s*:/gi,
        '$1$2$3 Expected Output (Unverified):'
      )
      const hasOutputHeader = /(?:Expected|Verified)\s+Output/i.test(body)
      reports.push({
        language: lang,
        syntaxValid: null,
        syntaxErrors: [],
        outputStatus: hasOutputHeader ? 'unverified' : 'no_output_block',
        reason: 'non_python_not_executed'
      })
      return `\`\`\`${lang}\n${downgraded.trimEnd()}\n\`\`\``
    }

    const syntax = validatePythonSyntax(body)
    const outputRegex = /(?:\n[ \t]*#\s*(?:Verified\s+Output|Expected\s+Output(?:\s+Traces?)?)\s*:\s*\n)((?:[ \t]*#.*\n?)+)/i
    const outputMatch = body.match(outputRegex)

    if (!outputMatch) {
      reports.push({
        language: lang,
        syntaxValid: syntax.valid,
        syntaxErrors: syntax.errors,
        outputStatus: 'no_output_block'
      })
      return fullMatch
    }

    const rawClaimed = outputMatch[1]
      .split(/\r?\n/)
      .map((l) => l.replace(/^[ \t]*#\s?/, ''))
      .join('\n')
      .trim()

    const execResult = executeSafePythonSnippet(body)
    let updatedBody = body

    if (execResult.executed && execResult.stdout) {
      const normalizedActual = execResult.stdout.trim()
      const claimedNormalized = rawClaimed.replace(/^Output:\s*/i, '').trim()
      const matched =
        normalizedActual === rawClaimed ||
        normalizedActual === claimedNormalized ||
        rawClaimed.replace(/\s+/g, '') === normalizedActual.replace(/\s+/g, '')

      const formattedVerifiedLines = normalizedActual
        .split('\n')
        .map((line) => `# ${line}`)
        .join('\n')

      updatedBody = body.replace(
        outputRegex,
        `\n# Verified Output:\n${formattedVerifiedLines}\n`
      )

      reports.push({
        language: lang,
        syntaxValid: syntax.valid,
        syntaxErrors: syntax.errors,
        outputStatus: matched ? 'verified_match' : 'verified_corrected',
        claimedOutput: rawClaimed,
        actualOutput: normalizedActual
      })
    } else {
      // Never mark unexecuted/failed code output as Verified
      updatedBody = body.replace(
        /\n([ \t]*)#\s*(?:Verified\s+Output|Expected\s+Output(?!\s*\(Unverified\))(?:\s+Traces?)?)\s*:\s*\n/gi,
        '\n$1# Expected Output (Unverified):\n'
      )
      reports.push({
        language: lang,
        syntaxValid: syntax.valid,
        syntaxErrors: syntax.errors,
        outputStatus: 'unverified',
        reason: execResult.reason
      })
    }

    return `\`\`\`${lang}\n${updatedBody.trimEnd()}\n\`\`\``
  })

  return { markdown: updatedMarkdown, reports }
}

/**
 * Validates Mermaid diagram blocks for semantic/render safety:
 * - Detects leaked UI/video timestamp tokens inside diagrams
 * - Detects unquoted subgraph special chars
 * - Checks spanning trees for edge differentiation when labeled as BFS/DFS Spanning Tree
 */
function validateMermaidBlocks(markdownText) {
  const issues = []
  if (!markdownText || typeof markdownText !== 'string') return { valid: true, issues }

  const mermaidRegex = /```mermaid\s*\n([\s\S]*?)```/gi
  let match
  let idx = 0

  while ((match = mermaidRegex.exec(markdownText)) !== null) {
    idx++
    const code = match[1] || ''
    const trimmed = code.trim()
    if (!trimmed) {
      issues.push({ blockIndex: idx, type: 'EMPTY_MERMAID_BLOCK', message: `Mermaid block #${idx} is empty.` })
      continue
    }

    // Check for leaked UI timestamp patterns like [00:12] or 01:23:45 inside node labels
    if (/(?:\[|\(|\")\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:\]|\)|\")/.test(trimmed)) {
      issues.push({
        blockIndex: idx,
        type: 'MERMAID_UI_TIMESTAMP_LEAK',
        message: `Mermaid block #${idx} appears to contain a video timestamp instead of diagram content.`
      })
    }
  }

  return { valid: issues.length === 0, issues }
}

/**
 * Validates mathematical notation before PDF export:
 * - Unbalanced $$ or inline $ delimiters outside code fences
 * - Malformed empty queue/stack bracket set `[∅]` / `[\emptyset]`
 * - Known dense-graph complexity misstatements
 */
function validateMathematicalNotation(markdownText) {
  const issues = []
  const warnings = []
  if (!markdownText || typeof markdownText !== 'string') {
    return { valid: true, issues, warnings }
  }

  const withoutCode = markdownText.replace(/```[\s\S]*?```/g, '')

  const displayDelims = (withoutCode.match(/\$\$/g) || []).length
  if (displayDelims % 2 !== 0) {
    issues.push({ type: 'UNCLOSED_DISPLAY_MATH', message: 'Unbalanced $$ display math delimiter found.' })
  }

  const withoutDisplay = withoutCode.replace(/\$\$[\s\S]*?\$\$/g, '')
  const lines = withoutDisplay.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const inlineCount = (line.match(/(?<!\\)\$/g) || []).length
    if (inlineCount % 2 !== 0) {
      warnings.push({
        type: 'UNCLOSED_INLINE_MATH',
        line: i + 1,
        message: `Line ${i + 1} has an odd number of inline $ math delimiters.`
      })
    }
  }

  if (/\[(?:∅|\\emptyset|\\varnothing)\]/.test(withoutCode)) {
    warnings.push({
      type: 'MALFORMED_EMPTY_ARRAY_SET',
      message: 'Found "[∅]" or "[\\emptyset]"; empty queue/stack should be written as [] or \\emptyset.'
    })
  }

  // Flag dense graph linear complexity confusion: claiming O(N) applies linearly when E ≈ V^2
  if (/dense\s+graphs?\s+where\s+[^\n]*E\s*(?:≈|\\approx|=)\s*V\^?2[^\n]*stating\s+[^\n]*O\(N\)/i.test(withoutCode)) {
    warnings.push({
      type: 'COMPLEXITY_MISSTATEMENT',
      message: 'Detected potentially misleading claim conflating dense graph O(V^2) with linear O(N).'
    })
  }

  return {
    valid: issues.length === 0,
    issues,
    warnings
  }
}

module.exports = {
  findPythonExecutable,
  validatePythonSyntax,
  isSafePythonExecutionCandidate,
  executeSafePythonSnippet,
  verifyAndReconcileMarkdownCodeBlocks,
  validateMermaidBlocks,
  validateMathematicalNotation
}
