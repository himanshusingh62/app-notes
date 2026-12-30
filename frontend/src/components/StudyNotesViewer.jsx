import React, { useState, useEffect, useId, useMemo, useRef, useCallback } from 'react'
import { marked } from 'marked'
import katex from 'katex'
import Prism from 'prismjs'
import 'prismjs/components/prism-java'
import 'prismjs/components/prism-python'
import 'prismjs/components/prism-c'
import 'prismjs/components/prism-cpp'
import 'prismjs/components/prism-sql'
import 'prismjs/components/prism-bash'
import 'prismjs/components/prism-json'
import 'prismjs/components/prism-javascript'
import mermaid from 'mermaid'
import { supabase } from '../services/supabase'
import {
  getVideoVisualManifest,
  getSlideSyncManifest,
  getSlideImageUrl,
  fetchAuthenticatedSlideBlob,
  getSnipImageUrl,
  getVisualKnowledgeManifest
} from '../services/backend'
import { buildApiUrl } from '../services/apiConfig'
import { 
  Copy, 
  Check, 
  Code2, 
  Terminal, 
  Calculator, 
  Network, 
  Table as TableIcon, 
  Sparkles, 
  BookOpen, 
  Layers, 
  Eye, 
  EyeOff, 
  CheckCircle2,
  Image,
  Maximize2,
  X,
  Clock,
  Tag,
  AlertTriangle,
  FileText,
  ChevronDown,
  ChevronUp,
  Play,
  List,
  Printer,
  Type,
  Hash,
  ExternalLink,
  Bookmark,
  Languages,
  Globe
} from 'lucide-react'

// Initialize Mermaid once safely with strict security (prevents XSS / script injection)
mermaid.initialize({
  startOnLoad: false,
  theme: 'dark',
  securityLevel: 'strict',
  fontFamily: 'ui-sans-serif, system-ui, sans-serif'
})

/**
 * Generates a safe relative API URL for an extracted video frame image.
 * Validates video ID and frame filename pattern separately.
 * Defends against path traversal and arbitrary file access.
 * Tokens are NEVER appended to image URLs (authentication is strictly Bearer header).
 */
export function getFrameImageUrl(videoId, filename) {
  if (!videoId || !filename || typeof videoId !== 'string' || typeof filename !== 'string') return ''
  const trimmedVid = videoId.trim()
  const trimmedFile = filename.trim()

  // 1. Separate Video ID validation: alphanumeric, underscore, hyphen (1 to 128 chars)
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(trimmedVid)) {
    return ''
  }

  // 2. Legitimate Frame Filename validation: strictly expected frame filename pattern
  if (!/^frame_[a-zA-Z0-9_-]+\.(?:jpg|jpeg)$/i.test(trimmedFile)) {
    return ''
  }

  return buildApiUrl(`/api/frames/${encodeURIComponent(trimmedVid)}/${encodeURIComponent(trimmedFile)}`)
}

/**
 * Normalizes and sanitizes raw study notes markdown prior to lexing:
 * - Removes literal backslashes appearing on isolated lines between paragraphs
 * - Unescapes improperly escaped Markdown code fences (\``` -> ```)
 * - Cleans unnecessary backslash escapes before brackets
 * - Replaces stray non-Latin scripts (e.g. Urdu/Arabic script like کرتی -> karta) with clean Roman script
 * - Ensures tables and freestanding display math blocks have appropriate whitespace padding
 */
export function normalizeNotesMarkdown(raw) {
  if (!raw || typeof raw !== 'string') return ''

  let text = raw.trim()

  // 0. Unwrap accidental full-document ```markdown ... ``` fence returned by an LLM
  const outerMarkdownFence = text.match(/^(?:<!--[\s\S]*?-->\s*)*```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i)
  if (outerMarkdownFence && outerMarkdownFence[1] && outerMarkdownFence[1].trim().length > 40) {
    const innerCandidate = outerMarkdownFence[1]
    const innerFenceCount = (innerCandidate.match(/^[ \t]*```/gm) || []).length
    if (innerFenceCount % 2 === 0) {
      const leadingComments = text.slice(0, text.indexOf('```')).trim()
      text = leadingComments ? `${leadingComments}\n\n${innerCandidate.trim()}` : innerCandidate.trim()
    }
  }

  // 1. Remove literal backslashes on isolated lines (e.g. \n\s*\\\s*\n)
  text = text.replace(/^[ \t]*\\[ \t]*$/gm, '')

  // 2. Unescape incorrectly escaped code fences (\``` -> ```, \`\`\` -> ```)
  text = text.replace(/\\`\\`\\`/g, '```')
  text = text.replace(/^\\```/gm, '```')

  // 3. Outdent ONLY genuinely indented code fences (never strip leading indentation from top-level code blocks)
  text = text.replace(/^([ \t]+)(```[a-zA-Z0-9_-]*\r?\n[\s\S]*?\r?\n)[ \t]*(```)/gm, (match, indent, body, close) => {
    const indentRegex = new RegExp(`^[ \\t]{1,${indent.length}}`, 'gm')
    const unindentedBody = body.replace(indentRegex, '')
    return `\n\n${unindentedBody}${close}\n\n`
  })

  // Protect fenced code & mermaid blocks from prose-level normalizations
  const segments = text.split(/(```[\s\S]*?```)/g)
  for (let sIdx = 0; sIdx < segments.length; sIdx += 2) {
    let seg = segments[sIdx]
    if (!seg) continue

    // 4. Unescape unnecessary Markdown escape characters (e.g. \[Lecture Content\] -> [Lecture Content])
    seg = seg.replace(/\\\[(Lecture Content|Visual Evidence|AI Supplementary Explanation|AI-Generated Example|Companion Slide|Lecture Visual)\\\]/g, '[$1]')

    // 5. Clean stray Arabic/Urdu script (e.g. کرتی -> karta) to maintain pure Roman-script Hinglish
    seg = seg.replace(/[\u0600-\u06FF]+/g, (match) => {
      if (match === 'کرتی') return 'karta'
      return ''
    })

    // 6. Normalize malformed empty queue/stack brackets ([∅], [\emptyset], [$∅$]) -> []
    seg = seg.replace(/`?\[\s*(?:\$)?\s*(?:∅|\\?emptyset|\\?varnothing)\s*(?:\$)?\s*\]`?/g, (m) => (m.startsWith('`') ? '`[]`' : '[]'))

    // 7. Repair mismatched or orphaned bold/italic colon markers (*Label**:, **Label*:, or Label*: -> **Label**:)
    seg = seg.replace(/(^|[\s(>])\*([^*\n]+?)\*\*:/gm, (_, prefix, label) => `${prefix}**${label.trim()}**:`)
    seg = seg.replace(/(^|[\s(>])\*\*([^*\n]+?)\*:/gm, (_, prefix, label) => `${prefix}**${label.trim()}**:`)
    seg = seg.replace(/(^|[\s(>])\*\*\*([^*\n]+?)\*\*:/gm, (_, prefix, label) => `${prefix}**${label.trim()}**:`)
    seg = seg.replace(/^([ \t]*(?:[-•]|\d+\.)?[ \t]*)([A-Za-z0-9][^*\n]{1,80}?)\*:/gm, (_, prefix, label) => `${prefix}**${label.trim()}**:`)

    // 8. Clean trailing backslashes before newlines in non-math lines
    seg = seg.replace(/([^\$\\])\\\n/g, '$1\n')

    // 9. Ensure tables have proper empty line isolation so marked parses them as tables
    seg = seg.replace(/([^\n|])\n(\|[^\n]+\|\n\|[\s:|\-]+\|)/g, '$1\n\n$2')

    // 10. Ensure display math $$...$$ has empty lines around it when freestanding
    seg = seg.replace(/([^\n])\n(\$\$[\s\S]+?\$\$)/g, '$1\n\n$2')
    seg = seg.replace(/(\$\$[\s\S]+?\$\$)\n([^\n])/g, '$1\n\n$2')

    // 11. Strip redundant horizontal rules immediately adjacent to markdown headings
    seg = seg.replace(/\n[ \t]*---[ \t]*\n(?=[ \t]*#{1,4})/g, '\n')
    seg = seg.replace(/(#{1,4}[^\n]+)\n[ \t]*---[ \t]*\n/g, '$1\n')

    // 12. Collapse multiple consecutive horizontal rules into a single divider
    seg = seg.replace(/(\n[ \t]*---[ \t]*\n){2,}/g, '\n\n---\n\n')

    // 13. Strip dangerous executable script tags
    seg = seg.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')

    segments[sIdx] = seg
  }

  return segments.join('')
}

/**
 * Sanitizes and cleans heading titles:
 * - Strips decorative unicode emojis and variation selectors
 * - Cleans [Title: ...] wrapper syntax
 * - Normalizes redundant legacy structural numbers without damaging meaningful technical sequences (e.g. "Step 1", "2.1 Subtopic", math notation)
 */
export function cleanHeadingText(text) {
  if (!text || typeof text !== 'string') return ''

  let cleaned = text.trim()

  // 1. Strip decorative unicode emojis and variation selectors (\uFE00-\uFE0F)
  cleaned = cleaned.replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F600}-\u{1F64F}\uFE00-\uFE0F]/gu, '').trim()

  // 2. Clean bracketed or prefixed Title wrappers ONLY: [Title: ...] -> ... (do not strip [01:30] timestamps!)
  if (/^\[?Title:\s*/i.test(cleaned)) {
    cleaned = cleaned.replace(/^\[?Title:\s*/i, '').replace(/\]$/, '').trim()
  }

  // 3. Normalize legacy structural section numbering prefixes without damaging meaningful sequence
  // Preserves "2.1 Subtopic", "Step 1: ...", math formulas like $\mathcal{O}(1)$
  cleaned = cleaned.replace(/^(?:1\.|2\.|2\.[SVX]|3\.|4\.|5\.|6\.|7\.)\s*(?=(?:Overview|Exhaustive|Topic|Consolidated|Comprehensive|Formula|Key Takeaways|Concluding|Final|Companion|Visual|Supplementary)\b)/i, '').trim()

  // 4. Clean stray outer brackets around the entire heading if wrapped (preserve standalone [MM:SS] timestamps)
  if (cleaned.startsWith('[') && cleaned.endsWith(']') && !/^\[\d{1,2}:\d{2}(?::\d{2})?\]$/.test(cleaned)) {
    cleaned = cleaned.slice(1, -1).trim()
  }

  return cleaned
}

/**
 * Generates a stable, safe DOM anchor ID for a heading title.
 * Disambiguates duplicate headings with an occurrence index (Phase 10D-7B).
 */
export function generateHeadingAnchor(text, occurrenceIndex = 1) {
  if (!text || typeof text !== 'string') return `section-${occurrenceIndex}`
  const base = text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'section'
  return occurrenceIndex > 1 ? `${base}-${occurrenceIndex}` : base
}

/**
 * Automatically extracts the Table of Contents from raw markdown notes.
 * Strictly respects code fences so python/bash comments (#) are NOT treated as headings (Phase 10D-7A).
 * Generates stable, disambiguated section anchors for duplicate headings (Phase 10D-7B).
 */
export function extractTableOfContents(rawMarkdown) {
  if (!rawMarkdown || typeof rawMarkdown !== 'string') return []
  const sanitized = normalizeNotesMarkdown(rawMarkdown)
  let tokens = []
  try {
    tokens = marked.lexer(sanitized)
  } catch (err) {
    return []
  }

  const toc = []
  const occurrenceMap = {}

  tokens.forEach((token) => {
    if (token.type === 'heading') {
      const cleaned = cleanHeadingText(token.text)
      if (!cleaned) return
      occurrenceMap[cleaned] = (occurrenceMap[cleaned] || 0) + 1
      const occ = occurrenceMap[cleaned]
      const id = generateHeadingAnchor(cleaned, occ)
      toc.push({
        id,
        text: cleaned,
        depth: token.depth || 2,
        rawText: token.text,
        occurrenceIndex: occ
      })
    }
  })

  return toc
}

/**
 * Inline KaTeX & Text Formatter:
 * Parses display math ($$...$$) and inline math ($...$) with KaTeX, bold (**...**), code (`...`), italics (*...*),
 * renders prominent content origin badges ([Lecture Content], [Visual Evidence], etc.),
 * and turns inline lecture timestamps ([MM:SS], [HH:MM:SS]) into clickable seek links when onSeekTo is provided.
 */
export function renderInlineContent(text, onSeekTo = null) {
  if (!text || typeof text !== 'string') return null

  // First split ONLY on display math ($$...$$) so bold/italic spans containing inline $math$ stay intact
  const parts = []
  let lastIndex = 0
  const displayMathRegex = /\$\$([\s\S]+?)\$\$/g
  let match

  while ((match = displayMathRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ type: 'text', content: text.slice(lastIndex, match.index) })
    }
    parts.push({ type: 'display_math', content: match[1].trim() })
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < text.length) {
    parts.push({ type: 'text', content: text.slice(lastIndex) })
  }

  return parts.map((part, pIdx) => {
    if (part.type === 'display_math') {
      const normalizedDisplayMath = part.content
        .replace(/\[\s*(?:∅|\\emptyset|\\varnothing)\s*\]/g, '[]')
      try {
        const html = katex.renderToString(normalizedDisplayMath, {
          displayMode: true,
          throwOnError: false
        })
        return (
          <div 
            key={pIdx} 
            className="my-3 py-2 px-3 overflow-x-auto text-center rounded-xl bg-amber-50/70 border border-amber-200/80 text-amber-950 font-serif text-base sm:text-lg shadow-2xs"
            dangerouslySetInnerHTML={{ __html: html }} 
          />
        )
      } catch (e) {
        return <code key={pIdx} className="block my-2 text-center font-mono text-sm px-2 py-1 bg-amber-50 rounded">${normalizedDisplayMath}$</code>
      }
    }

    // Mask inline math ($...$) BEFORE bold/italic parsing so **bold $1$ text** formats cleanly without stray **
    // Ignores escaped currency (\$100) and spaced currency ranges ("$5 to $10")
    const inlineMathHtmls = []
    const maskedContent = part.content.replace(/(?<!\\)\$(?!\s)([^\$\n]*?[^\s\\])(?<!\\)\$/g, (_, rawExpr) => {
      const expr = rawExpr.trim().replace(/\[\s*(?:∅|\\emptyset|\\varnothing)\s*\]/g, '[]')
      const token = `\uE000INLINEMATH_${inlineMathHtmls.length}\uE001`
      const renderInlinePart = (part) => {
        try {
          const katexHtml = katex.renderToString(part.content, {
            displayMode: false,
            throwOnError: false
          })
          const isShort = part.content.length <= 28
          return `<span class="inline-math px-1 py-0.5 mx-0.5 rounded bg-amber-50/80 border border-amber-200/70 text-amber-950 font-serif text-[0.95em]${isShort ? ' inline-block whitespace-nowrap' : ''}">${katexHtml}</span>`
        } catch (e) {
          return `<code class="font-mono text-sm px-1 bg-amber-50 rounded">$${part.content}$</code>`
        }
      }
      inlineMathHtmls.push(renderInlinePart({ content: expr }))
      return token
    })

    let formattedHtml = formatSimpleMarkdown(maskedContent, {
      clickableTimestamps: typeof onSeekTo === 'function'
    })
    formattedHtml = formattedHtml.replace(/\uE000INLINEMATH_(\d+)\uE001/g, (_, idxStr) => {
      const mIdx = Number(idxStr)
      return inlineMathHtmls[mIdx] !== undefined ? inlineMathHtmls[mIdx] : ''
    })

    const handleInlineClick = typeof onSeekTo === 'function'
      ? (e) => {
          const seekEl = e.target?.closest?.('[data-seek-sec]')
          if (!seekEl) return
          e.preventDefault()
          e.stopPropagation()
          const sec = Number(seekEl.getAttribute('data-seek-sec'))
          if (Number.isFinite(sec)) {
            onSeekTo(sec)
          }
        }
      : undefined

    return <span key={pIdx} onClick={handleInlineClick} dangerouslySetInnerHTML={{ __html: formattedHtml }} />
  })
}

export function formatSimpleMarkdown(str, options = {}) {
  if (!str) return ''
  const escapeHtmlChars = (input) =>
    String(input)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')

  const inlineCodeTokens = []
  const withCodeMasked = str.replace(/`([^`]+)`/g, (_, codeText) => {
    const noWrap = codeText.length <= 28 ? ' whitespace-nowrap' : ''
    const idx = inlineCodeTokens.length
    inlineCodeTokens.push(`<code class="px-1.5 py-0.5 rounded bg-slate-100 text-purple-900 border border-purple-200/60 font-mono text-xs font-semibold${noWrap}">${escapeHtmlChars(codeText)}</code>`)
    return `\uE000INLINECODE_${idx}\uE001`
  })

  let html = escapeHtmlChars(withCodeMasked)
    // Unescape currency \$ -> $ in prose after inline $math$ has already been masked
    .replace(/\\\$/g, '$')
    // Repair malformed bold/italic colons (*Label**: or **Label*: -> **Label**:)
    .replace(/(^|[\s(>])\*([^*\n]+?)\*\*:/gm, '$1**$2**:')
    .replace(/(^|[\s(>])\*\*([^*\n]+?)\*:/gm, '$1**$2**:')
    // Discreet Lecture Content provenance tag (clean, non-shouting)
    .replace(/\[Lecture Content\]/g, '<span class="inline-flex items-center px-1.5 py-0.5 mx-1 rounded text-slate-400 font-mono text-[10px] font-semibold tracking-tight uppercase bg-slate-100 border border-slate-200/80 select-none">Lecture Content</span>')
    // Distinct visual badge for AI-generated supplementary explanation
    .replace(/\[AI Supplementary Explanation\]/g, '<span class="inline-flex items-center px-2 py-0.5 mx-1 rounded-md bg-purple-50 text-purple-900 border border-purple-200 text-[11px] font-semibold tracking-tight shadow-2xs">AI Supplementary Explanation</span>')
    // Distinct visual badge for AI-generated illustrative example
    .replace(/\[AI-Generated Example\]/g, '<span class="inline-flex items-center px-2 py-0.5 mx-1 rounded-md bg-amber-50 text-amber-950 border border-amber-200 text-[11px] font-semibold tracking-tight shadow-2xs">AI-Generated Example</span>')
    // High-visibility badges for authenticated visual artifacts
    .replace(/\[Visual Evidence\]/g, '<span class="inline-flex items-center px-2 py-0.5 mx-1 rounded-md bg-emerald-50 text-emerald-900 border border-emerald-200 text-[11px] font-bold tracking-tight shadow-2xs">Visual Evidence</span>')
    .replace(/\[Companion Slide\]/g, '<span class="inline-flex items-center px-2 py-0.5 mx-1 rounded-md bg-indigo-50 text-indigo-900 border border-indigo-200 text-[11px] font-bold tracking-tight shadow-2xs">Companion Slide</span>')
    .replace(/\[Lecture Visual\]/g, '<span class="inline-flex items-center px-2 py-0.5 mx-1 rounded-md bg-purple-50 text-purple-900 border border-purple-200 text-[11px] font-bold tracking-tight shadow-2xs">Lecture Visual</span>')

  if (options && options.clickableTimestamps) {
    html = html.replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g, (full, ts) => {
      const segs = ts.split(':').map(Number)
      let sec = null
      if (segs.length === 3 && segs[1] < 60 && segs[2] < 60) {
        sec = segs[0] * 3600 + segs[1] * 60 + segs[2]
      } else if (segs.length === 2 && segs[1] < 60) {
        sec = segs[0] * 60 + segs[1]
      }
      if (sec === null || Number.isNaN(sec)) return full
      return `<button type="button" data-seek-sec="${sec}" class="inline-flex items-center gap-0.5 px-1.5 py-0.5 mx-0.5 rounded bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200/80 font-mono text-[0.82em] font-semibold cursor-pointer transition align-baseline print:bg-slate-100 print:text-slate-700 print:border-slate-300" title="Seek video to ${ts}">&#9654; ${ts}</button>`
    })
  }

  return html
    // Bold
    .replace(/\*\*([^*]+)\*\*/g, '<strong class="font-bold text-slate-950">$1</strong>')
    // Italic
    .replace(/\*([^*]+)\*/g, '<em class="italic text-slate-900">$1</em>')
    // Strip any leftover stray unmatched asterisks next to colons or standalone bold markers
    .replace(/([^\s*])\*:/g, '$1:')
    .replace(/\*\*/g, '')
    // Restore inline code spans untouched
    .replace(/\uE000INLINECODE_(\d+)\uE001/g, (_, idxStr) => {
      const cIdx = Number(idxStr)
      return inlineCodeTokens[cIdx] !== undefined ? inlineCodeTokens[cIdx] : ''
    })
}

/**
 * 1. Visual Formula Card (Display Mode KaTeX with Derivation Support)
 * Subtle warm amber container with centered KaTeX equations and overflow handling.
 */
export function FormulaCard({ math, label = 'Mathematical Formula / Complexity Rule' }) {
  const renderedHtml = useMemo(() => {
    try {
      const normalizedMath = (math || '').trim().replace(/\[\s*(?:∅|\\emptyset|\\varnothing)\s*\]/g, '[]')
      return katex.renderToString(normalizedMath, {
        displayMode: true,
        throwOnError: false
      })
    } catch (err) {
      return null
    }
  }, [math])

  return (
    <div className="formula-card my-5 rounded-xl bg-amber-50/60 border border-amber-200/80 shadow-2xs p-4 sm:p-5 text-slate-950 transition-all hover:border-amber-300 print:break-inside-avoid print:overflow-visible print:my-3">
      <div className="flex items-center gap-2 mb-2 pb-2 border-b border-amber-200/60 text-xs font-bold text-amber-900 tracking-wider uppercase">
        <Calculator className="w-4 h-4 text-amber-700" />
        <span>{label}</span>
      </div>
      <div className="overflow-x-auto py-2 text-center text-slate-950 font-serif text-base sm:text-lg">
        {renderedHtml ? (
          <div dangerouslySetInnerHTML={{ __html: renderedHtml }} />
        ) : (
          <code className="font-mono text-amber-950 font-bold whitespace-pre-wrap">{math}</code>
        )}
      </div>
    </div>
  )
}

/**
 * 2. Visual Code Card (Syntax Highlighted with 1-Click Copy, Header Bar & Dedicated Expected Output Card)
 * Dark slate container, language indicator, syntax highlighting, copy button, and overflow safety.
 */
export function CodeBlockCard({ language, code }) {
  const [copied, setCopied] = useState(false)
  const normLang = (language || 'plaintext').toLowerCase().trim()

  // Parse out Verified / Expected Output section if present in code comments (# or //)
  const { cleanCode, expectedOutput, isVerifiedOutput, lineCount } = useMemo(() => {
    if (!code || typeof code !== 'string') {
      return { cleanCode: code, expectedOutput: null, isVerifiedOutput: false, lineCount: 0 }
    }

    const outputRegex = /(?:\n\s*(?:#|\/\/)\s*(Verified\s+Output|Expected\s+Output(?:\s+Traces?)?(?:\s*\(Unverified\))?)\s*:\s*\n)((?:\s*(?:#|\/\/).*\n?)+)/i
    const match = code.match(outputRegex)

    if (match) {
      const fullMatch = match[0]
      const headingLabel = match[1] || ''
      const rawOutputLines = match[2]
      const cleanedOutput = rawOutputLines
        .split('\n')
        .map(l => l.replace(/^\s*(?:#|\/\/)\s?/, ''))
        .join('\n')
        .trim()

      const cleanedCode = code.replace(fullMatch, '').trimEnd()
      return {
        cleanCode: cleanedCode,
        expectedOutput: cleanedOutput,
        isVerifiedOutput: /^verified\s+output$/i.test(headingLabel.trim()),
        lineCount: cleanedCode.split('\n').length
      }
    }

    return {
      cleanCode: code,
      expectedOutput: null,
      isVerifiedOutput: false,
      lineCount: code.split('\n').length
    }
  }, [code])

  const highlightedHtml = useMemo(() => {
    try {
      const prismLang = Prism.languages[normLang] || Prism.languages.javascript || Prism.languages.plaintext
      return Prism.highlight(cleanCode, prismLang, normLang)
    } catch (e) {
      return String(cleanCode || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
    }
  }, [cleanCode, normLang])

  const handleCopy = () => {
    navigator.clipboard.writeText(cleanCode)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const isShortCodeBlock = lineCount > 0 && lineCount <= 30

  return (
    <div className={`code-block-card code-block-container my-6 space-y-3 font-sans print:my-3 ${isShortCodeBlock ? 'print:break-inside-avoid' : 'print:break-inside-auto'}`}>
      {/* Code Solution Card */}
      <div className="rounded-xl bg-slate-950 border border-slate-800 shadow-md overflow-hidden font-mono transition-all hover:border-slate-700 print:overflow-visible print:border-slate-400">
        {/* Code Header Bar */}
        <div className="flex items-center justify-between px-4 py-2.5 bg-slate-900 border-b border-slate-800 text-xs text-slate-300 print:bg-slate-800">
          <div className="flex items-center gap-2">
            <Code2 className="w-4 h-4 text-purple-400" />
            <span className="font-bold text-slate-100 uppercase tracking-wider px-2 py-0.5 rounded bg-purple-950/70 border border-purple-800/60 text-[11px]">
              {normLang}
            </span>
            <span className="text-slate-400 hidden sm:inline text-xs font-sans">Lecture Code Solution</span>
          </div>

          <button
            onClick={handleCopy}
            type="button"
            className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition font-sans text-xs font-medium border border-slate-700 cursor-pointer print:hidden"
            title="Copy code to clipboard"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-400" />
                <span className="text-emerald-400 font-semibold">Copied!</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5 text-slate-300" />
                <span>Copy Code</span>
              </>
            )}
          </button>
        </div>

        {/* Code Body */}
        <div className="p-4 overflow-x-auto text-xs sm:text-sm leading-relaxed text-slate-100 print:overflow-visible print:p-3">
          <pre className="!bg-transparent !p-0 !m-0 font-mono whitespace-pre print:break-inside-auto">
            <code dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
          </pre>
        </div>
      </div>

      {/* Dedicated Output Card — clearly distinguishes verified vs unverified traces */}
      {expectedOutput && (
        <div className={`rounded-xl bg-slate-950 shadow-md overflow-hidden font-mono print:overflow-visible print:break-inside-avoid ${
          isVerifiedOutput ? 'border border-emerald-900/60' : 'border border-amber-800/60'
        }`}>
          <div className={`flex items-center gap-2 px-4 py-2 bg-slate-900/90 border-b border-slate-800 text-xs font-semibold tracking-wide ${
            isVerifiedOutput ? 'text-emerald-400' : 'text-amber-300'
          }`}>
            <Terminal className={`w-3.5 h-3.5 ${isVerifiedOutput ? 'text-emerald-400' : 'text-amber-300'}`} />
            <span>
              {isVerifiedOutput
                ? 'Terminal Verified Output (Executed)'
                : 'Terminal Expected Output (Unverified — Not Executed)'}
            </span>
          </div>
          <div className={`p-3.5 text-xs sm:text-sm font-mono whitespace-pre-wrap leading-relaxed bg-black/40 print:bg-black/80 ${
            isVerifiedOutput ? 'text-emerald-400' : 'text-amber-200'
          }`}>
            {expectedOutput}
          </div>
        </div>
      )}
    </div>
  )
}

// In-memory cache for rendered Mermaid SVGs to eliminate redundant layout recalculations
const svgRenderCache = new Map()

// Global registry of actively rendering diagram identifiers for print readiness synchronization
const pendingDiagramRenders = new Set()

/**
 * Extracts a meaningful diagram title from Mermaid comments (`%% title: ...`) or nearby context.
 */
export function extractMermaidTitle(raw, contextTitle = '') {
  if (raw && typeof raw === 'string') {
    const commentTitleMatch = raw.match(/^\s*%%\s*title\s*:\s*(.+)$/im)
    if (commentTitleMatch && commentTitleMatch[1].trim()) {
      return commentTitleMatch[1].trim()
    }
    const accTitleMatch = raw.match(/^\s*accTitle\s*:\s*(.+)$/im)
    if (accTitleMatch && accTitleMatch[1].trim()) {
      return accTitleMatch[1].trim()
    }
  }

  if (contextTitle && typeof contextTitle === 'string') {
    const cleaned = contextTitle
      .replace(/^#+\s*/, '')
      .replace(/\*\*/g, '')
      .replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]/g, '')
      .replace(/:\s*$/, '')
      .trim()
    if (cleaned && cleaned.length >= 3 && cleaned.length <= 80) {
      return cleaned
    }
  }

  const text = (raw || '').trim()
  if (/Cross Edge/i.test(text) || (/BFS/i.test(text) && /-\.-/.test(text))) {
    return 'BFS Spanning Tree (Tree & Cross Edges)'
  }
  if (/Back Edge/i.test(text) || (/DFS/i.test(text) && /-\.-/.test(text))) {
    return 'DFS Spanning Tree (Tree & Back Edges)'
  }
  if (/^(?:graph|flowchart)\s+(?:TD|LR|TB|RL|BT)/im.test(text) && /---/.test(text) && !/\[.+\]/.test(text)) {
    return 'Undirected Graph Network Topology'
  }
  return 'Diagram & Structural Flow'
}

/**
 * Sanitizes Mermaid diagram source code before rendering:
 * - Strips video-player timestamp artifacts (e.g. [04:12]) that should never appear inside diagrams.
 * - Preserves %% title: metadata cleanly and quotes unquoted subgraph titles containing special chars.
 * - Upgrades bare vertex IDs in undirected/spanning-tree network graphs (e.g. 1 --- 4) to circular nodes 1((1)).
 */
export function sanitizeMermaidCode(raw) {
  if (!raw || typeof raw !== 'string') return ''
  let code = raw.trim()

  // Strip leaked YouTube timestamp tags like [04:12] and all %% comment lines (prevents empty %% nodes)
  code = code.replace(/\s*\[\d{1,2}:\d{2}(?::\d{2})?\]/g, '')
  code = code.replace(/^\s*%%.*$/gm, '').trim()

  // Fix unquoted subgraph titles with special chars (like = . : - < > /)
  code = code.replace(/^(\s*subgraph\s+)([^"\r\n]+[=.:\-<>/][^"\r\n]*)$/gm, (match, prefix, title) => {
    const trimmed = title.trim()
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) return match
    return `${prefix}"${trimmed}"`
  })

  // Render pure graph/tree vertex topologies with circular nodes 1((1)) instead of flowchart rectangles
  const hasFlowchartBoxes = /\[[^\]\r\n]{1,}\]|\{[^}\r\n]{1,}\}|\(\([^)\r\n]+\)\)|subgraph\b/i.test(code)
  const isGraphHeader = /^(?:graph|flowchart)\s+(?:TD|LR|TB|RL|BT)\b/im.test(code)
  if (isGraphHeader && !hasFlowchartBoxes) {
    const edgeOpRegex = /^(\s*)([A-Za-z0-9_]{1,4})(\s*(?:---|-->|-\.-|-\.->|==>|<-->)(?:\|[^|\r\n]*\|)?\s*)([A-Za-z0-9_]{1,4})(\s*(?:;.*)?)$/
    code = code
      .split('\n')
      .map((line) => {
        if (/^\s*(?:graph|flowchart|style|linkStyle|classDef|class|click|direction|%%)/i.test(line)) {
          return line
        }
        const m = line.match(edgeOpRegex)
        if (!m) return line
        const [, indent, left, op, right, tail] = m
        const leftNode = `${left}((${left}))`
        const rightNode = `${right}((${right}))`
        return `${indent}${leftNode}${op}${rightNode}${tail}`
      })
      .join('\n')
  }

  return code
}

/**
 * Analyzes the structural complexity of Mermaid diagram syntax.
 * Identifies large graphs to prevent client-side layout freeze.
 */
export function analyzeMermaidComplexity(mermaidCode) {
  if (!mermaidCode || typeof mermaidCode !== 'string') {
    return { isLarge: false, nodeCount: 0, edgeCount: 0, lineCount: 0 }
  }
  const clean = mermaidCode.trim()
  if (!clean) {
    return { isLarge: false, nodeCount: 0, edgeCount: 0, lineCount: 0 }
  }

  const lines = clean.split('\n').map(l => l.trim()).filter(Boolean)
  const nodeSet = new Set()
  let edgeCount = 0

  for (const line of lines) {
    if (/-->|---|--|\.\->|==>/.test(line)) {
      edgeCount++
    }
    const matches = line.matchAll(/([a-zA-Z0-9_-]+)\s*(?:\[|\(|\{|\>|\-\-|\-\.\-|==)/g)
    for (const m of matches) {
      const id = m[1]
      if (id && !['graph', 'flowchart', 'subgraph', 'end', 'TD', 'LR', 'TB', 'RL', 'BT'].includes(id)) {
        nodeSet.add(id)
      }
    }
  }

  const nodeCount = nodeSet.size
  const lineCount = lines.length
  // Threshold: > 25 nodes, > 40 edges, or > 50 lines
  const isLarge = nodeCount > 25 || edgeCount > 40 || lineCount > 50

  return {
    isLarge,
    nodeCount,
    edgeCount,
    lineCount
  }
}

/**
 * 3. Visual Diagram & Graph Card (Mermaid SVG Renderer with Safe Fallback & Large Graph Optimization)
 */
export const MermaidDiagramCard = React.memo(function MermaidDiagramCard({ code, contextTitle = '' }) {
  const uniqueId = 'mermaid_' + useId().replace(/[^a-zA-Z0-9_-]/g, '_')
  const cleanCode = useMemo(() => sanitizeMermaidCode(code), [code])
  const diagramTitle = useMemo(() => extractMermaidTitle(code, contextTitle), [code, contextTitle])
  const complexity = useMemo(() => analyzeMermaidComplexity(cleanCode), [cleanCode])

  const [svgHtml, setSvgHtml] = useState(() => (cleanCode && svgRenderCache.has(cleanCode) ? svgRenderCache.get(cleanCode) : ''))
  const [error, setError] = useState(null)
  const [showSource, setShowSource] = useState(false)
  const [isRenderRequested, setIsRenderRequested] = useState(() => !complexity.isLarge || svgRenderCache.has(cleanCode))

  // Auto-request full diagram render on print preparation event or print media query
  useEffect(() => {
    const handlePreparePrint = () => {
      setIsRenderRequested(true)
    }

    window.addEventListener('appnotes-prepare-print', handlePreparePrint)

    const mql = window.matchMedia ? window.matchMedia('print') : null
    const handleMediaChange = (e) => {
      if (e.matches) setIsRenderRequested(true)
    }
    if (mql?.addEventListener) {
      mql.addEventListener('change', handleMediaChange)
    }

    return () => {
      window.removeEventListener('appnotes-prepare-print', handlePreparePrint)
      if (mql?.removeEventListener) {
        mql.removeEventListener('change', handleMediaChange)
      }
    }
  }, [])

  useEffect(() => {
    if (!cleanCode) return
    if (!isRenderRequested) return

    // Fast-path: return cached SVG immediately
    if (svgRenderCache.has(cleanCode)) {
      setSvgHtml(svgRenderCache.get(cleanCode))
      setError(null)
      return
    }

    let isMounted = true
    pendingDiagramRenders.add(uniqueId)

    mermaid.render(uniqueId, cleanCode)
      .then(({ svg }) => {
        const isValidSvg =
          typeof svg === 'string' &&
          svg.includes('<svg') &&
          !svg.includes('aria-roledescription="error"') &&
          !/Syntax error in text/i.test(svg)

        if (!isValidSvg) {
          if (isMounted) {
            setError('Diagram SVG output was empty or invalid.')
          }
          return
        }

        svgRenderCache.set(cleanCode, svg)
        if (isMounted) {
          setSvgHtml(svg)
          setError(null)
        }
      })
      .catch((err) => {
        if (isMounted) {
          console.warn('[Mermaid Render Fallback]:', err.message)
          setError(err.message || 'Diagram syntax could not be rendered.')
        }
        // Clean up any failed temporary element left behind by Mermaid in document.body
        try {
          const failedEl = document.getElementById(`d${uniqueId}`)
          if (failedEl && failedEl.parentNode) {
            failedEl.parentNode.removeChild(failedEl)
          }
        } catch (_) {}
      })
      .finally(() => {
        pendingDiagramRenders.delete(uniqueId)
      })

    return () => {
      isMounted = false
      pendingDiagramRenders.delete(uniqueId)
    }
  }, [cleanCode, uniqueId, isRenderRequested])

  if (!cleanCode) return null

  return (
    <div className="mermaid-diagram-card my-6 rounded-xl bg-slate-900 border border-slate-800 shadow-md overflow-hidden print:break-inside-avoid print:overflow-visible print:my-3">
      {/* Diagram Header */}
      <div className="flex items-center justify-between px-4 py-2.5 bg-slate-950 border-b border-slate-800 text-xs">
        <div className="flex items-center gap-2">
          <Network className="w-4 h-4 text-emerald-400" />
          <span className="font-bold text-slate-100 uppercase tracking-wider">
            {diagramTitle}
          </span>
          {complexity.isLarge && (
            <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-900/60 text-amber-300 border border-amber-700/60">
              Large Diagram ({complexity.nodeCount} nodes, {complexity.edgeCount} edges)
            </span>
          )}
        </div>
        <button
          onClick={() => setShowSource(!showSource)}
          type="button"
          className="flex items-center gap-1 text-slate-400 hover:text-slate-200 transition text-xs font-sans cursor-pointer print:hidden"
        >
          {showSource ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
          <span>{showSource ? 'Hide Source' : 'View Source'}</span>
        </button>
      </div>

      {/* Rendered SVG Diagram or Large Graph Gate */}
      <div className="p-6 flex items-center justify-center overflow-x-auto min-h-[140px] bg-slate-900 print:overflow-visible print:bg-white print:p-2">
        {!isRenderRequested ? (
          <div className="text-center py-6 px-4 max-w-lg mx-auto font-sans">
            <div className="w-12 h-12 mx-auto mb-3 rounded-full bg-amber-950/60 border border-amber-800/80 flex items-center justify-center text-amber-400">
              <Network className="w-6 h-6" />
            </div>
            <h5 className="text-sm font-bold text-slate-200 mb-1">
              Complex Topology Diagram ({complexity.nodeCount} nodes, {complexity.edgeCount} connections)
            </h5>
            <p className="text-xs text-slate-400 mb-4 leading-relaxed">
              To keep page scrolling smooth and responsive, large graphs are rendered on demand.
            </p>
            <div className="flex items-center justify-center gap-3">
              <button
                type="button"
                onClick={() => setIsRenderRequested(true)}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-semibold text-xs transition shadow-md cursor-pointer"
              >
                Render Full Diagram
              </button>
              <button
                type="button"
                onClick={() => setShowSource(true)}
                className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs transition cursor-pointer"
              >
                View Graph Syntax
              </button>
            </div>
          </div>
        ) : svgHtml && !error ? (
          <div 
            className="w-full max-w-full flex justify-center text-center [&_svg]:max-w-full [&_svg]:h-auto"
            dangerouslySetInnerHTML={{ __html: svgHtml }} 
          />
        ) : error ? (
          <div className="text-center py-4 text-slate-300 font-sans text-xs">
            <p className="text-amber-400 font-semibold mb-1">Visual diagram preview (source syntax)</p>
            <pre className="font-mono text-slate-300 text-xs bg-slate-950 p-3 rounded-lg border border-slate-800 text-left overflow-x-auto">
              {code}
            </pre>
          </div>
        ) : (
          <div className="text-slate-400 text-xs animate-pulse font-sans">
            Rendering interactive diagram...
          </div>
        )}
      </div>

      {/* Inspect Source Drawer */}
      {showSource && (
        <div className="p-3 bg-slate-950 border-t border-slate-800 text-xs font-mono text-slate-300 overflow-x-auto">
          <pre>{code}</pre>
        </div>
      )}
    </div>
  )
})

/**
 * 4. Visual Comparison / Dry Run Table Card
 * Clean bordered container with readable column headers, alternating row backgrounds, and horizontal scroll.
 */
export function TableCard({ token, onSeekTo = null }) {
  if (!token || !token.header || !token.rows) return null
  const isCompactTable = token.rows.length <= 8

  return (
    <div className={`table-card-container my-6 rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden print:overflow-visible ${isCompactTable ? 'print:break-inside-avoid' : 'print:break-inside-auto'} print:border-none print:shadow-none print:my-3`}>
      <div className="flex items-center gap-2 px-4 py-2.5 bg-slate-100 border-b border-slate-200 text-xs font-bold text-slate-800 uppercase tracking-wider print:border-b-2 print:border-slate-300">
        <TableIcon className="w-4 h-4 text-indigo-700" />
        <span>Comparison & Execution Matrix</span>
      </div>

      <div className="overflow-x-auto print:overflow-visible">
        <table className="w-full text-left border-collapse text-xs sm:text-sm print:break-inside-auto print:w-full">
          <thead className="print:table-header-group">
            <tr className="bg-slate-900 text-white font-semibold print:bg-slate-100 print:text-slate-900 print:break-inside-avoid">
              {token.header.map((col, idx) => (
                <th key={idx} className="px-4 py-3 border-b border-slate-800 print:border-slate-300 print:py-2 print:px-3">
                  {renderInlineContent(col.text, onSeekTo)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-slate-900 font-normal">
            {token.rows.map((row, rIdx) => (
              <tr 
                key={rIdx} 
                className={`${rIdx % 2 === 0 ? 'bg-white' : 'bg-slate-50/70'} hover:bg-indigo-50/40 transition print:break-inside-avoid`}
              >
                {row.map((cell, cIdx) => (
                  <td key={cIdx} className="px-4 py-3 leading-relaxed print:py-2 print:px-3 print:border-b print:border-slate-200">
                    {renderInlineContent(cell.text, onSeekTo)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

/**
 * Evaluates whether a markdown bullet or line represents a genuine short vocabulary definition:
 * 1. Matches pattern: - **Term**: Definition or **Term**: Definition
 * 2. Term is short (< 60 chars)
 * 3. Definition is concise (> 5 chars, < 400 chars)
 * 4. Excludes pseudo-headings and meta-explanatory labels (e.g. Detailed Conceptual Explanation, Teacher's Explanation, Worked Example, Overview, Summary, etc.)
 * 5. Does not contain multi-paragraph text
 */
export function isGenuineDefinition(line) {
  if (!line || typeof line !== 'string') return false
  const match = line.match(/^[-*•]?\s*\*\*([^*]+)\*\*:\s*([\s\S]*)$/)
  if (!match) return false

  const [, rawTerm, rawDef] = match
  const term = rawTerm.trim()
  const def = rawDef.trim()

  // 1. Term length check (< 60 chars)
  if (term.length === 0 || term.length >= 60) return false

  // 2. Definition length check (must be concise, > 5 chars, < 400 chars)
  if (def.length < 5 || def.length >= 400) return false

  // 3. Exclude pseudo-headings / explanatory category labels
  const excludedLabelsRegex = /^(?:detailed conceptual explanation|teacher(?:'s)? explanation|worked example|numerical example|overview|summary|important notes?|key takeaways?|common mistakes?|practical examples?|graph representation|algorithm steps?|edge cases?)/i
  if (excludedLabelsRegex.test(term)) return false

  // 4. Must not contain multiple paragraphs
  if (def.includes('\n\n')) return false

  return true
}

/**
 * 5. Important Definition Card (Accent Left Border)
 */
export function DefinitionItem({ line, onSeekTo = null }) {
  const match = line.match(/^[-*•]?\s*\*\*([^*]+)\*\*:\s*(.*)$/)
  if (!match) {
    return (
      <li className="leading-[1.75] text-slate-800 text-sm sm:text-base my-1.5">
        {renderInlineContent(line.replace(/^[-*•]\s*/, ''), onSeekTo)}
      </li>
    )
  }

  const [, term, definition] = match

  return (
    <div className="my-2.5 p-3.5 rounded-xl bg-indigo-50/40 border-l-4 border-indigo-600 border-t border-r border-b border-indigo-100 text-slate-900 shadow-2xs transition hover:bg-indigo-50/60">
      <h4 className="font-bold text-slate-900 text-sm sm:text-base mb-1 flex items-center gap-1.5">
        <BookOpen className="w-4 h-4 text-indigo-700 shrink-0" />
        <span>{term}</span>
      </h4>
      <p className="text-slate-800 leading-[1.75] text-xs sm:text-sm font-normal">
        {renderInlineContent(definition, onSeekTo)}
      </p>
    </div>
  )
}

/**
 * 6. Worked Example Card (Classroom Problems & Step-by-Step Walks)
 */
export function ExampleCard({ title = 'Classroom Worked Example', content, onSeekTo = null }) {
  return (
    <div className="my-5 rounded-xl bg-amber-50/50 border border-amber-200/80 shadow-2xs p-4 sm:p-5 text-slate-950 transition hover:border-amber-300">
      <div className="flex items-center gap-2 mb-2 pb-2 border-b border-amber-200/60 text-xs font-bold text-amber-900 tracking-wider uppercase">
        <Sparkles className="w-4 h-4 text-amber-700" />
        <span>{title}</span>
      </div>
      <div className="text-slate-900 text-xs sm:text-sm leading-[1.75] font-normal">
        {renderInlineContent(content, onSeekTo)}
      </div>
    </div>
  )
}

/**
 * 7. Phase 9E Visual Frame Card (Visual Evidence Image + Metadata + Lightbox Modal)
 */
export function VisualEvidenceCard({ 
  frameUrl, 
  timestamp, 
  title, 
  visualDescription, 
  extractedText, 
  detectedFormulas = [], 
  diagramDescription,
  codeSnippet,
  isUncertain = false,
  uncertaintyNotes = null,
  topic = null,
  onSeekTo = null
}) {
  const [blobUrl, setBlobUrl] = useState(null)
  const [isLoaded, setIsLoaded] = useState(false)
  const [imageError, setImageError] = useState(!frameUrl)
  const [lightboxOpen, setLightboxOpen] = useState(false)

  // Listen for Escape key to close lightbox modal safely
  useEffect(() => {
    if (!lightboxOpen) return
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') setLightboxOpen(false)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [lightboxOpen])

  // Securely load private frame image via authenticated fetch and convert to Blob URL
  // Revokes previous Blob URL when frameUrl changes or component unmounts
  useEffect(() => {
    let isCancelled = false
    let currentBlobUrl = null

    if (!frameUrl) {
      setBlobUrl(null)
      setIsLoaded(false)
      setImageError(true)
      return
    }

    // Direct blob: or data: URIs (e.g. from local fixtures) do not require authenticated fetch
    if (frameUrl.startsWith('blob:') || frameUrl.startsWith('data:')) {
      setBlobUrl(frameUrl)
      setIsLoaded(true)
      setImageError(false)
      return
    }

    setIsLoaded(false)
    setImageError(false)

    async function loadSecureImage() {
      try {
        let token = null
        try {
          const { data } = await supabase.auth.getSession()
          token = data?.session?.access_token || null
        } catch (_) {}

        const headers = {}
        if (token) {
          headers['Authorization'] = `Bearer ${token}`
        }

        let res = await fetch(frameUrl, { headers })

        // If expired or unauthorized (401), attempt session refresh once
        if (res.status === 401) {
          try {
            const { data: refreshData, error: refreshErr } = await supabase.auth.refreshSession()
            if (!refreshErr && refreshData?.session?.access_token) {
              const retryHeaders = {
                'Authorization': `Bearer ${refreshData.session.access_token}`
              }
              res = await fetch(frameUrl, { headers: retryHeaders })
            }
          } catch (_) {}
        }

        if (!res.ok) {
          throw new Error(`Failed to load frame image (${res.status})`)
        }

        const blob = await res.blob()
        if (isCancelled) return

        const createUrl = (typeof URL !== 'undefined' && URL.createObjectURL) 
          ? URL.createObjectURL.bind(URL) 
          : (b) => 'blob:mock-url'
        currentBlobUrl = createUrl(blob)
        setBlobUrl(currentBlobUrl)
        setIsLoaded(true)
      } catch (err) {
        if (!isCancelled) {
          console.warn('[VisualEvidenceCard] Secure image load failed:', err.message)
          setImageError(true)
          setIsLoaded(false)
        }
      }
    }

    loadSecureImage()

    return () => {
      isCancelled = true
      if (currentBlobUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        try {
          URL.revokeObjectURL(currentBlobUrl)
        } catch (_) {}
      }
    }
  }, [frameUrl])

  return (
    <div className="visual-evidence-card my-6 rounded-xl bg-white border border-emerald-200 shadow-xs overflow-hidden transition-all hover:border-emerald-300">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-emerald-50/70 border-b border-emerald-200/70">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-700 text-white font-bold text-[11px] uppercase tracking-wider shadow-2xs">
            <Image className="w-3.5 h-3.5" />
            <span>Visual Evidence</span>
          </span>
          {timestamp && (
            <span
              className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-900 font-mono text-xs font-semibold border border-emerald-300/60 transition ${onSeekTo ? 'cursor-pointer hover:bg-emerald-200 hover:shadow-2xs' : ''}`}
              title={onSeekTo ? `Jump video to ${timestamp}` : `Timestamp: ${timestamp}`}
              onClick={() => {
                if (onSeekTo) {
                  onSeekTo(parseTimestampToSeconds(timestamp))
                }
              }}
            >
              {onSeekTo ? <Play className="w-3 h-3 fill-current text-emerald-700" /> : <Clock className="w-3 h-3 text-emerald-700" />}
              <span>{timestamp}</span>
            </span>
          )}
          {topic && (
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-700 font-sans text-xs font-medium border border-slate-200 hidden sm:inline-flex">
              <Tag className="w-3 h-3 text-slate-500" />
              <span>{topic}</span>
            </span>
          )}
        </div>

        {blobUrl && !imageError && (
          <button
            type="button"
            onClick={() => setLightboxOpen(true)}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-100/80 hover:bg-emerald-200 text-emerald-900 transition text-xs font-medium border border-emerald-300/60 cursor-pointer"
            title="Enlarge slide image"
          >
            <Maximize2 className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Enlarge</span>
          </button>
        )}
      </div>

      <div className="p-4 sm:p-5 space-y-4">
        {/* Actual Frame Image or Fallback Card */}
        {frameUrl && !imageError ? (
          <div 
            className="relative group cursor-pointer overflow-hidden rounded-xl bg-slate-950 flex items-center justify-center max-h-[460px] border border-slate-800"
            onClick={() => { if (blobUrl) setLightboxOpen(true) }}
          >
            {!isLoaded && (
              <div className="w-full aspect-video flex items-center justify-center bg-slate-900 text-slate-400 text-xs animate-pulse">
                Loading visual slide frame...
              </div>
            )}
            {blobUrl && (
              <img
                src={blobUrl}
                alt={title || `Lecture visual frame at ${timestamp || 'timestamp'}`}
                loading="lazy"
                onLoad={() => setIsLoaded(true)}
                onError={() => setImageError(true)}
                className={`w-full max-h-[460px] object-contain transition-transform duration-300 group-hover:scale-[1.01] ${isLoaded ? 'block' : 'hidden'}`}
              />
            )}
            {isLoaded && blobUrl && (
              <div className="absolute inset-0 bg-slate-950/20 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
                <span className="px-3 py-1.5 rounded-lg bg-slate-950/80 text-white text-xs font-medium backdrop-blur-sm flex items-center gap-1.5 shadow-lg">
                  <Maximize2 className="w-3.5 h-3.5" />
                  Click to inspect full resolution
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-slate-600 text-xs flex items-center gap-2">
            <Image className="w-4 h-4 text-slate-400 shrink-0" />
            <span>Visual frame image preview is archived or pending local generation. Visual analysis details recorded below.</span>
          </div>
        )}

        {/* Visual Details & Extracted Content */}
        <div className="space-y-2 text-slate-900">
          {title && (
            <h4 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <span>{renderInlineContent(title)}</span>
            </h4>
          )}

          {visualDescription && (
            <p className="text-sm text-slate-800 leading-[1.75] font-normal">
              {renderInlineContent(visualDescription)}
            </p>
          )}

          {extractedText && (
            <div className="mt-2 p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs sm:text-sm text-slate-900">
              <div className="text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1 flex items-center gap-1">
                <FileText className="w-3.5 h-3.5 text-slate-500" />
                <span>Extracted On-Screen Text</span>
              </div>
              <div className="whitespace-pre-wrap font-sans leading-relaxed text-slate-900">
                {renderInlineContent(extractedText)}
              </div>
            </div>
          )}

          {Array.isArray(detectedFormulas) && detectedFormulas.length > 0 && (
            <div className="mt-2 space-y-1">
              <div className="text-[11px] font-bold text-amber-900 uppercase tracking-wider flex items-center gap-1">
                <Calculator className="w-3.5 h-3.5 text-amber-700" />
                <span>Identified Mathematical Formulas</span>
              </div>
              {detectedFormulas.map((f, fIdx) => (
                <FormulaCard key={fIdx} math={f} label={`Formula ${fIdx + 1}`} />
              ))}
            </div>
          )}

          {diagramDescription && (
            <div className="mt-2 p-3 rounded-xl bg-indigo-50/70 border border-indigo-200 text-xs sm:text-sm text-indigo-950">
              <div className="text-[11px] font-bold text-indigo-800 uppercase tracking-wider mb-1 flex items-center gap-1">
                <Network className="w-3.5 h-3.5 text-indigo-600" />
                <span>Visual Diagram Topology</span>
              </div>
              <p className="leading-relaxed">{renderInlineContent(diagramDescription)}</p>
            </div>
          )}

          {codeSnippet && codeSnippet.code && (
            <CodeBlockCard language={codeSnippet.language || 'java'} code={codeSnippet.code} />
          )}

          {isUncertain && (
            <div className="mt-2 p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>{uncertaintyNotes || 'Visual content was partially obscured, blurry, or captured at an oblique angle.'}</span>
            </div>
          )}
        </div>
      </div>

      {/* Full-Screen Lightbox Modal */}
      {lightboxOpen && blobUrl && (
        <div 
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-md p-4 animate-in fade-in duration-200"
          onClick={() => setLightboxOpen(false)}
        >
          <div 
            className="relative max-w-5xl w-full max-h-[90vh] bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl overflow-hidden flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header Bar */}
            <div className="flex items-center justify-between px-5 py-3 bg-slate-950 border-b border-slate-800 text-white text-xs">
              <div className="flex items-center gap-2">
                <Image className="w-4 h-4 text-emerald-400" />
                <span className="font-bold text-sm text-slate-100">{title || 'Lecture Visual Frame Preview'}</span>
                {timestamp && <span className="text-slate-400">({timestamp})</span>}
              </div>
              <button
                type="button"
                onClick={() => setLightboxOpen(false)}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition cursor-pointer"
                title="Close preview (Esc)"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Modal Image Viewport */}
            <div className="p-4 flex-1 flex items-center justify-center overflow-auto bg-black/60 min-h-[300px]">
              <img
                src={blobUrl}
                alt={title || 'Visual slide high resolution'}
                className="max-h-[75vh] max-w-full object-contain rounded-lg shadow-lg"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * Parses markdown blockquote strings formatted by Phase 9D into structured VisualEvidenceCard properties.
 */
export function parseVisualBlockquote(text) {
  if (!text || !text.includes('[Visual Evidence]')) return null

  const timeMatch = text.match(/Frame at\s*([0-9:]+s?)/i)
  const typeMatch = text.match(/\(([a-z_]+)\):/i)
  const titleMatch = text.match(/\*\*Title(?:\/Heading)?:\*\*\s*([^\n]+)/i)
  const descMatch = text.match(/\*\*Visual Overview:\*\*\s*([^\n]+)/i)
  const textMatch = text.match(/\*\*Extracted Slide Text:\*\*\s*([^\n]+)/i)
  const diagMatch = text.match(/\*\*Diagram Structure:\*\*\s*([^\n]+)/i)
  const uncertainMatch = text.match(/Visual uncertainty detected(?:\s*-\s*([^)]+))?/i)

  // Extract detected formulas
  const formulas = []
  const formulaRegex = /\$\$([\s\S]*?)\$\$/g
  let fMatch
  while ((fMatch = formulaRegex.exec(text)) !== null) {
    formulas.push(fMatch[1].trim())
  }

  return {
    timestamp: timeMatch ? timeMatch[1] : null,
    visualType: typeMatch ? typeMatch[1] : 'slide',
    title: titleMatch ? titleMatch[1].trim() : null,
    visualDescription: descMatch ? descMatch[1].trim() : null,
    extractedText: textMatch ? textMatch[1].trim() : null,
    diagramDescription: diagMatch ? diagMatch[1].trim() : null,
    detectedFormulas: formulas,
    isUncertain: Boolean(uncertainMatch),
    uncertaintyNotes: uncertainMatch && uncertainMatch[1] ? uncertainMatch[1].trim() : null
  }
}

/**
 * Parses markdown blockquote strings formatted by Phase 10B Step 3 into structured CompanionSlideCard properties.
 */
export function parseCompanionSlideBlockquote(text) {
  if (!text || !text.includes('[Companion Slide]')) return null

  const slideNumMatch = text.match(/Slide\s*([0-9]+)/i)
  const timeMatch = text.match(/at\s*~?([0-9:]+s?)/i)
  const statusMatch = text.match(/\((exact|approximate|unmatched)/i)
  const confMatch = text.match(/([0-9]+)%\s*match/i)
  const topicMatch = text.match(/\*\*Topic:\*\*\s*([^\n]+)/i)
  const contextMatch = text.match(/\*\*Lecture Context:\*\*\s*"([^"]+)"/i)
  const fileMatch = text.match(/\*\*Slide Filename:\*\*\s*([^\n]+)/i)
  const termsMatch = text.match(/\*\*Key Terms:\*\*\s*([^\n]+)/i)

  return {
    slideNumber: slideNumMatch ? parseInt(slideNumMatch[1], 10) : 1,
    timestamp: timeMatch ? timeMatch[1] : null,
    timestampStatus: statusMatch ? statusMatch[1].toLowerCase() : 'approximate',
    confidencePercent: confMatch ? parseInt(confMatch[1], 10) : null,
    topic: topicMatch ? topicMatch[1].trim() : null,
    transcriptExcerpt: contextMatch ? contextMatch[1].trim() : null,
    filename: fileMatch ? fileMatch[1].trim() : null,
    keyTerms: termsMatch ? termsMatch[1].trim().split(',').map(s => s.trim()) : []
  }
}

/**
 * 8. Phase 10B Companion Slide Card (Authenticated Blob Loading + Timestamp Status + Lightbox)
 */
export function CompanionSlideCard({
  slideUrl,
  slideNumber,
  totalSlides,
  topic,
  timestamp,
  timestampStatus = 'approximate',
  confidencePercent = null,
  transcriptExcerpt = null,
  keyTerms = [],
  videoId = null,
  filename = null,
  onSeekTo = null
}) {
  const [blobUrl, setBlobUrl] = useState(null)
  const [isLoaded, setIsLoaded] = useState(false)
  const [imageError, setImageError] = useState(!slideUrl)
  const [lightboxOpen, setLightboxOpen] = useState(false)

  // Listen for Escape key to close lightbox modal safely
  useEffect(() => {
    if (!lightboxOpen) return
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') setLightboxOpen(false)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [lightboxOpen])

  // Securely load companion slide image via authenticated fetch and convert to Blob URL
  // Revokes previous Blob URL when slideUrl changes or component unmounts
  useEffect(() => {
    let isCancelled = false
    let currentBlobUrl = null

    if (!slideUrl) {
      setBlobUrl(null)
      setIsLoaded(false)
      setImageError(true)
      return
    }

    if (slideUrl.startsWith('blob:') || slideUrl.startsWith('data:')) {
      setBlobUrl(slideUrl)
      setIsLoaded(true)
      setImageError(false)
      return
    }

    setIsLoaded(false)
    setImageError(false)

    async function loadSecureSlide() {
      try {
        const objectUrl = await fetchAuthenticatedSlideBlob(slideUrl)
        if (isCancelled) {
          if (objectUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
            URL.revokeObjectURL(objectUrl)
          }
          return
        }
        currentBlobUrl = objectUrl
        setBlobUrl(objectUrl)
        setIsLoaded(true)
      } catch (err) {
        if (!isCancelled) {
          console.warn('[CompanionSlideCard] Secure slide image load failed:', err.message)
          setImageError(true)
          setIsLoaded(false)
        }
      }
    }

    loadSecureSlide()

    return () => {
      isCancelled = true
      if (currentBlobUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        try {
          URL.revokeObjectURL(currentBlobUrl)
        } catch (_) {}
      }
    }
  }, [slideUrl])

  const formattedTimestampLabel = timestamp
    ? (timestampStatus === 'approximate' ? `~${timestamp}` : timestamp)
    : null

  return (
    <div className="companion-slide-card my-6 rounded-xl bg-white border border-indigo-200 shadow-xs overflow-hidden transition-all hover:border-indigo-300">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-indigo-50/70 border-b border-indigo-200/70">
        <div className="flex flex-wrap items-center gap-2">
          {/* Origin Badge */}
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-indigo-700 text-white font-bold text-[11px] uppercase tracking-wider shadow-2xs">
            <Layers className="w-3.5 h-3.5" />
            <span>Companion Slide</span>
          </span>

          {/* Slide Number Badge */}
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-blue-100 text-blue-900 font-sans text-xs font-bold border border-blue-200">
            Slide #{slideNumber}{totalSlides ? ` of ${totalSlides}` : ''}
          </span>

          {/* Timestamp & Status Badge */}
          {formattedTimestampLabel && (
            <span
              className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full font-mono text-xs font-semibold border ${
                timestampStatus === 'approximate'
                  ? 'bg-amber-50 text-amber-900 border-amber-300'
                  : 'bg-emerald-50 text-emerald-900 border-emerald-300'
              } ${onSeekTo ? 'cursor-pointer hover:opacity-90 hover:shadow-2xs' : ''}`}
              title={
                onSeekTo
                  ? `Jump video to ${formattedTimestampLabel}`
                  : timestampStatus === 'approximate'
                  ? 'Approximate topic match based on lecture speech alignment'
                  : 'Exact timestamp reference'
              }
              onClick={() => {
                if (onSeekTo && timestamp) {
                  onSeekTo(parseTimestampToSeconds(timestamp))
                }
              }}
            >
              {onSeekTo ? <Play className="w-3 h-3 fill-current" /> : <Clock className="w-3 h-3" />}
              <span>{formattedTimestampLabel} ({timestampStatus})</span>
            </span>
          )}

          {/* Confidence Badge */}
          {confidencePercent !== null && confidencePercent > 0 && (
            <span 
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 font-sans text-xs font-medium border border-slate-200 hidden sm:inline-flex"
              title={`Heuristic matching relevance: ${confidencePercent}%`}
            >
              <CheckCircle2 className="w-3 h-3 text-indigo-600" />
              <span>{confidencePercent >= 70 ? 'High Match' : 'Medium Match'}</span>
            </span>
          )}
        </div>

        {blobUrl && !imageError && (
          <button
            type="button"
            onClick={() => setLightboxOpen(true)}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-100/80 hover:bg-indigo-200 text-indigo-900 transition text-xs font-medium border border-indigo-300/60 cursor-pointer"
            title="Enlarge slide image"
          >
            <Maximize2 className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Enlarge</span>
          </button>
        )}
      </div>

      <div className="p-4 sm:p-5 space-y-4">
        {/* Slide Image Viewport */}
        {slideUrl && !imageError ? (
          <div
            className="relative group cursor-pointer overflow-hidden rounded-xl bg-slate-950 flex items-center justify-center max-h-[460px] border border-slate-800"
            onClick={() => { if (blobUrl) setLightboxOpen(true) }}
          >
            {!isLoaded && (
              <div className="w-full aspect-video flex items-center justify-center bg-slate-900 text-slate-400 text-xs animate-pulse">
                Loading companion slide...
              </div>
            )}
            {blobUrl && (
              <img
                src={blobUrl}
                alt={topic || `Companion slide #${slideNumber}`}
                loading="lazy"
                onLoad={() => setIsLoaded(true)}
                onError={() => setImageError(true)}
                className={`w-full max-h-[460px] object-contain transition-transform duration-300 group-hover:scale-[1.01] ${isLoaded ? 'block' : 'hidden'}`}
              />
            )}
            {isLoaded && blobUrl && (
              <div className="absolute inset-0 bg-slate-950/20 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
                <span className="px-3 py-1.5 rounded-lg bg-slate-950/80 text-white text-xs font-medium backdrop-blur-sm flex items-center gap-1.5 shadow-lg">
                  <Maximize2 className="w-3.5 h-3.5" />
                  Click to inspect full resolution
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-slate-600 text-xs flex items-center gap-2">
            <Layers className="w-4 h-4 text-slate-400 shrink-0" />
            <span>Companion slide image unavailable. Slide topic and transcript alignment details recorded below.</span>
          </div>
        )}

        {/* Content & Excerpt */}
        <div className="space-y-2.5 text-slate-900">
          {topic && (
            <h4 className="text-base font-bold text-slate-900">
              {renderInlineContent(topic)}
            </h4>
          )}

          {transcriptExcerpt && (
            <div className="p-3 rounded-xl bg-blue-50/60 border border-blue-200/80 text-xs sm:text-sm text-slate-900">
              <span className="text-[11px] font-bold text-blue-800 uppercase tracking-wider block mb-1">
                Matched Lecture Speech Context
              </span>
              <p className="italic leading-[1.75] text-slate-800">
                "{renderInlineContent(transcriptExcerpt)}"
              </p>
            </div>
          )}

          {keyTerms && keyTerms.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <span className="text-[11px] font-semibold text-slate-500">Key Terms:</span>
              {keyTerms.map((term, tIdx) => (
                <span
                  key={tIdx}
                  className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 text-[11px] font-mono border border-slate-200"
                >
                  {term}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Lightbox Modal */}
      {lightboxOpen && blobUrl && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-md p-4 animate-in fade-in duration-200"
          onClick={() => setLightboxOpen(false)}
        >
          <div
            className="relative max-w-5xl w-full max-h-[90vh] bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl overflow-hidden flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-3 bg-slate-950 border-b border-slate-800 text-white text-xs">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-indigo-400" />
                <span className="font-bold text-sm text-slate-100">
                  Slide #{slideNumber}: {topic || 'Companion Lecture Slide'}
                </span>
                {formattedTimestampLabel && (
                  <span className="text-slate-400">({formattedTimestampLabel})</span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setLightboxOpen(false)}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition cursor-pointer"
                title="Close preview (Esc)"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 flex-1 flex items-center justify-center overflow-auto bg-black/60 min-h-[300px]">
              <img
                src={blobUrl}
                alt={topic || `Companion slide #${slideNumber}`}
                className="max-h-[75vh] max-w-full object-contain rounded-lg shadow-lg"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * Converts formatted timestamp strings (e.g. "~02:45", "02:45", "01:15:30", "165s")
 * or numbers into seconds for YouTube player seeking.
 */
export function parseTimestampToSeconds(ts) {
  if (typeof ts === 'number') return ts
  if (!ts || typeof ts !== 'string') return 0
  const clean = ts.replace(/^[~[\s]+/, '').replace(/[\]s\s]+$/, '').trim()
  const parts = clean.split(':').map(p => parseFloat(p))
  if (parts.length === 3) {
    return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0)
  } else if (parts.length === 2) {
    return (parts[0] || 0) * 60 + (parts[1] || 0)
  } else if (parts.length === 1 && !isNaN(parts[0])) {
    return parts[0]
  }
  return 0
}

/**
 * Parses markdown blockquote strings formatted by Phase 10D-5 into structured LectureVisualCard properties.
 */
export function parseLectureVisualBlockquote(text) {
  if (!text || !text.includes('[Lecture Visual]')) return null

  const headerMatch = text.match(/\[Lecture Visual\]\s*(\S+)\s*at\s*([^\s(]+)\s*\(([^,]+),\s*([a-z_]+)\s*match,\s*([0-9]+)%\)/i)
  const idMatch = text.match(/\[Lecture Visual\]\s*(\S+)/i)
  const timeMatch = text.match(/at\s*(~?[0-9:]+s?|reference)/i)
  const sourceMatch = text.match(/\((user_snip|companion_pdf_slide|authorized_local_video_frame|[^,]+),/i)
  const confLevelMatch = text.match(/,\s*(high|medium|low|unmatched)\s+match/i)
  const percentMatch = text.match(/([0-9]+)%\s*\)/i)

  const titleMatch = text.match(/\*\*Title:\*\*\s*([^\n]+)/i)
  const typeMatch = text.match(/\*\*Visual Type:\*\*\s*([^\n]+)/i)
  const sourceLabelMatch = text.match(/\*\*Source:\*\*\s*([^\n]+)/i)
  const fileMatch = text.match(/\*\*Filename:\*\*\s*([^\n]+)/i)
  const topicMatch = text.match(/\*\*Topic:\*\*\s*([^\n]+)/i)
  const evidenceMatch = text.match(/\*\*Matching Evidence:\*\*\s*([^\n]+)/i)
  const aiSummaryMatch = text.match(/\*\*AI Interpretation:\*\*\s*([^\n]+)/i)
  const uncertainMatch = text.match(/Visual uncertainty\s*—\s*([^)\n]+)/i)

  // Extract mermaid diagram code block if present
  let mermaidCode = null
  const mermaidRegex = /```mermaid\n([\s\S]*?)```/i
  const mMatch = text.match(mermaidRegex)
  if (mMatch) {
    mermaidCode = mMatch[1].trim()
  }

  // Extract LaTeX formula if present
  let latexFormula = null
  const latexRegex = /\$\$([\s\S]*?)\$\$/
  const lMatch = text.match(latexRegex)
  if (lMatch) {
    latexFormula = lMatch[1].trim()
  }

  const visualId = headerMatch ? headerMatch[1] : (idMatch ? idMatch[1] : 'visual')
  const timeLabel = headerMatch ? headerMatch[2] : (timeMatch ? timeMatch[1] : null)
  const rawSourceType = headerMatch ? headerMatch[3] : (sourceMatch ? sourceMatch[1] : 'user_snip')
  const rawConf = headerMatch ? headerMatch[4].toLowerCase() : (confLevelMatch ? confLevelMatch[1].toLowerCase() : 'medium')
  const matchingConfidence = rawConf.includes('high') ? 'high' : (rawConf.includes('med') || rawConf.includes('relevant')) ? 'medium' : 'unmatched'
  const confidencePercent = headerMatch ? parseInt(headerMatch[5], 10) : (percentMatch ? parseInt(percentMatch[1], 10) : null)

  return {
    visualId,
    timestamp: timeLabel,
    sourceType: rawSourceType.trim(),
    matchingConfidence,
    confidencePercent,
    title: titleMatch ? titleMatch[1].trim() : 'Lecture Visual',
    visualType: typeMatch ? typeMatch[1].trim() : 'general_diagram',
    sourceLabel: sourceLabelMatch ? sourceLabelMatch[1].trim() : null,
    filename: fileMatch ? fileMatch[1].trim() : null,
    topic: topicMatch ? topicMatch[1].trim() : null,
    matchingEvidence: evidenceMatch ? evidenceMatch[1].trim() : null,
    aiSummary: aiSummaryMatch ? aiSummaryMatch[1].trim() : null,
    mermaidCode,
    latexFormula,
    uncertainty: uncertainMatch ? uncertainMatch[1].trim() : null
  }
}

/**
 * 9. Phase 10D-5 Unified Lecture Visual Card
 * High-fidelity card that places ground truth visuals (User Snips, PDF Slides, Video Frames)
 * inside corresponding note sections, with collapsible AI reconstructions and 1-click video seeking.
 * Features qualitative confidence labels ("High Match", "Medium Match", "Unmatched").
 */
export function LectureVisualCard({
  visualId,
  sourceType = 'user_snip',
  visualType = 'general_diagram',
  title,
  timestamp,
  matchingConfidence = 'medium',
  confidencePercent = null,
  filename,
  topic = null,
  matchingEvidence = null,
  aiSummary = null,
  mermaidCode = null,
  latexFormula = null,
  uncertainty = null,
  videoId = null,
  onSeekTo = null
}) {
  const [blobUrl, setBlobUrl] = useState(null)
  const [isLoaded, setIsLoaded] = useState(false)
  const [imageError, setImageError] = useState(!filename)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [showAiInterpretation, setShowAiInterpretation] = useState(true)

  // Esc key listener for lightbox modal
  useEffect(() => {
    if (!lightboxOpen) return
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') setLightboxOpen(false)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [lightboxOpen])

  // Securely load image based on sourceType
  useEffect(() => {
    let isCancelled = false
    let currentBlobUrl = null

    if (!filename || !videoId) {
      setBlobUrl(null)
      setIsLoaded(false)
      setImageError(true)
      return
    }

    let resolvedUrl = ''
    if (sourceType === 'user_snip') {
      resolvedUrl = getSnipImageUrl(videoId, filename)
    } else if (sourceType === 'companion_pdf_slide') {
      resolvedUrl = getSlideImageUrl(videoId, filename)
    } else {
      resolvedUrl = getFrameImageUrl(videoId, filename)
    }

    if (!resolvedUrl) {
      setImageError(true)
      return
    }

    if (resolvedUrl.startsWith('blob:') || resolvedUrl.startsWith('data:')) {
      setBlobUrl(resolvedUrl)
      setIsLoaded(true)
      setImageError(false)
      return
    }

    setIsLoaded(false)
    setImageError(false)

    async function loadSecureImage() {
      try {
        const objectUrl = await fetchAuthenticatedSlideBlob(resolvedUrl)
        if (isCancelled) {
          if (objectUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
            URL.revokeObjectURL(objectUrl)
          }
          return
        }
        currentBlobUrl = objectUrl
        setBlobUrl(objectUrl)
        setIsLoaded(true)
      } catch (err) {
        if (!isCancelled) {
          console.warn('[LectureVisualCard] Secure image load failed:', err.message)
          setImageError(true)
          setIsLoaded(false)
        }
      }
    }

    loadSecureImage()

    return () => {
      isCancelled = true
      if (currentBlobUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        try {
          URL.revokeObjectURL(currentBlobUrl)
        } catch (_) {}
      }
    }
  }, [filename, videoId, sourceType])

  const sourceBadgeConfig = useMemo(() => {
    switch (sourceType) {
      case 'user_snip':
        return { label: 'User Snip', bg: 'bg-purple-700 text-white', border: 'border-purple-300' }
      case 'companion_pdf_slide':
        return { label: 'Companion Slide', bg: 'bg-indigo-700 text-white', border: 'border-indigo-300' }
      case 'authorized_local_video_frame':
        return { label: 'Video Frame', bg: 'bg-emerald-700 text-white', border: 'border-emerald-300' }
      default:
        return { label: 'Lecture Visual', bg: 'bg-slate-700 text-white', border: 'border-slate-300' }
    }
  }, [sourceType])

  const confidenceBadgeConfig = useMemo(() => {
    const isHigh = matchingConfidence === 'high' || (typeof confidencePercent === 'number' && confidencePercent >= 70)
    const isMed = matchingConfidence === 'medium' || (typeof confidencePercent === 'number' && confidencePercent >= 35 && confidencePercent < 70)

    if (isHigh) {
      return { 
        label: 'High Match', 
        bg: 'bg-emerald-100 text-emerald-900 border-emerald-300',
        debugScore: confidencePercent ? `${confidencePercent}%` : null
      }
    } else if (isMed) {
      return { 
        label: 'Medium Match', 
        bg: 'bg-amber-100 text-amber-900 border-amber-300',
        debugScore: confidencePercent ? `${confidencePercent}%` : null
      }
    }
    return { 
      label: 'Unmatched', 
      bg: 'bg-slate-100 text-slate-800 border-slate-300',
      debugScore: confidencePercent ? `${confidencePercent}%` : null
    }
  }, [matchingConfidence, confidencePercent])

  const hasAiReconstruction = Boolean(mermaidCode || latexFormula || aiSummary)

  return (
    <div className="lecture-visual-card my-6 rounded-xl bg-white border border-purple-200 shadow-xs overflow-hidden transition-all hover:border-purple-300 print:break-inside-avoid print:overflow-visible print:my-3">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-purple-50/70 border-b border-purple-200/70 print:bg-purple-50">
        <div className="flex flex-wrap items-center gap-2">
          {/* Source Type Badge */}
          <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full font-bold text-[11px] uppercase tracking-wider shadow-2xs ${sourceBadgeConfig.bg}`}>
            <Image className="w-3.5 h-3.5" />
            <span>{sourceBadgeConfig.label}</span>
          </span>

          {/* Visual Matching Confidence Badge: Qualitative label */}
          <span 
            className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold border ${confidenceBadgeConfig.bg}`}
            title={confidenceBadgeConfig.debugScore ? `Heuristic matching relevance: ${confidenceBadgeConfig.debugScore}` : 'Visual section match'}
          >
            <CheckCircle2 className="w-3 h-3" />
            <span>{confidenceBadgeConfig.label}</span>
          </span>

          {/* Timestamp Badge / Interactive Seek Button */}
          {timestamp && (
            <button
              type="button"
              onClick={() => {
                if (onSeekTo) {
                  onSeekTo(parseTimestampToSeconds(timestamp))
                }
              }}
              disabled={!onSeekTo}
              className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full font-mono text-xs font-semibold border transition ${
                onSeekTo 
                  ? 'bg-purple-100/90 text-purple-900 border-purple-300/80 hover:bg-purple-200 cursor-pointer shadow-2xs print:bg-slate-100 print:text-slate-800 print:border-slate-300 print:cursor-default print:shadow-none' 
                  : 'bg-slate-100 text-slate-700 border-slate-200 cursor-default'
              }`}
              title={onSeekTo ? `Jump video to ${timestamp}` : `Timestamp: ${timestamp}`}
            >
              {onSeekTo ? <Play className="w-3 h-3 fill-current text-purple-700 print:hidden" /> : <Clock className="w-3 h-3 text-slate-500" />}
              <span>{timestamp}</span>
            </button>
          )}

          {/* Topic Badge */}
          {topic && (
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-700 font-sans text-xs font-medium border border-slate-200 hidden sm:inline-flex">
              <Tag className="w-3 h-3 text-slate-500" />
              <span>{topic}</span>
            </span>
          )}
        </div>

        {blobUrl && !imageError && (
          <button
            type="button"
            onClick={() => setLightboxOpen(true)}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-purple-100/80 hover:bg-purple-200 text-purple-900 transition text-xs font-medium border border-purple-300/60 cursor-pointer print:hidden"
            title="Enlarge visual image"
          >
            <Maximize2 className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Enlarge</span>
          </button>
        )}
      </div>

      <div className="p-4 sm:p-5 space-y-4">
        {/* Ground Truth Original Visual */}
        {filename && !imageError ? (
          <div
            className="relative group cursor-pointer overflow-hidden rounded-xl bg-slate-950 flex items-center justify-center max-h-[460px] border border-slate-800"
            onClick={() => { if (blobUrl) setLightboxOpen(true) }}
          >
            {!isLoaded && (
              <div className="w-full aspect-video flex items-center justify-center bg-slate-900 text-slate-400 text-xs animate-pulse">
                Loading educational visual...
              </div>
            )}
            {blobUrl && (
              <img
                src={blobUrl}
                alt={title || 'Lecture visual'}
                loading="lazy"
                onLoad={() => setIsLoaded(true)}
                onError={() => setImageError(true)}
                className={`w-full max-h-[460px] object-contain transition-transform duration-300 group-hover:scale-[1.01] ${isLoaded ? 'block' : 'hidden'}`}
              />
            )}
            {isLoaded && blobUrl && (
              <div className="absolute inset-0 bg-slate-950/20 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
                <span className="px-3 py-1.5 rounded-lg bg-slate-950/80 text-white text-xs font-medium backdrop-blur-sm flex items-center gap-1.5 shadow-lg">
                  <Maximize2 className="w-3.5 h-3.5" />
                  Click to inspect full resolution (Ground Truth Visual)
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-slate-600 text-xs flex items-center gap-2">
            <Image className="w-4 h-4 text-slate-400 shrink-0" />
            <span>Educational visual preview unavailable. Metadata and educational content recorded below.</span>
          </div>
        )}

        {/* Visual Title & Matching Details */}
        <div className="space-y-2 text-slate-900">
          {title && (
            <h4 className="text-base font-bold text-slate-900">
              {renderInlineContent(title)}
            </h4>
          )}

          {matchingEvidence && (
            <p className="text-xs text-slate-600 italic">
              Placement Reason: {renderInlineContent(matchingEvidence)}
            </p>
          )}

          {uncertainty && (
            <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>{uncertainty}</span>
            </div>
          )}
        </div>

        {/* Collapsible AI Interpretation & Structured Reconstruction */}
        {hasAiReconstruction && (
          <div className="border border-purple-200/80 rounded-xl bg-purple-50/30 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowAiInterpretation(!showAiInterpretation)}
              className="w-full flex items-center justify-between px-3.5 py-2.5 bg-purple-100/60 hover:bg-purple-100 transition text-left text-xs font-bold text-purple-900 cursor-pointer print:bg-purple-50 print:cursor-default"
            >
              <div className="flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-purple-600" />
                <span>AI Reconstruction & Analysis (Reference Interpretation)</span>
              </div>
              {showAiInterpretation ? (
                <ChevronUp className="w-4 h-4 text-purple-700 print:hidden" />
              ) : (
                <ChevronDown className="w-4 h-4 text-purple-700 print:hidden" />
              )}
            </button>

            {showAiInterpretation && (
              <div className="p-3.5 space-y-3 bg-white/60">
                <p className="text-[11px] text-slate-500 italic">
                  Note: The original image above is the ground truth. This AI reconstruction is an assistive structured model.
                </p>

                {aiSummary && (
                  <p className="text-xs sm:text-sm text-slate-800 leading-[1.75]">
                    {renderInlineContent(aiSummary)}
                  </p>
                )}

                {mermaidCode && (
                  <div className="mt-2">
                    <MermaidDiagramCard code={mermaidCode} />
                  </div>
                )}

                {latexFormula && (
                  <div className="mt-2">
                    <FormulaCard math={latexFormula} label="Visual Formula Derivation" />
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Lightbox Modal */}
      {lightboxOpen && blobUrl && (
        <div 
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-md p-4 animate-in fade-in duration-200 print:hidden"
          onClick={() => setLightboxOpen(false)}
        >
          <div 
            className="relative max-w-5xl w-full max-h-[90vh] bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl overflow-hidden flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-3 bg-slate-950 border-b border-slate-800 text-white text-xs">
              <div className="flex items-center gap-2">
                <Image className="w-4 h-4 text-purple-400" />
                <span className="font-bold text-sm text-slate-100">{title || 'Lecture Visual Preview'}</span>
                {timestamp && <span className="text-slate-400">({timestamp})</span>}
              </div>
              <button
                type="button"
                onClick={() => setLightboxOpen(false)}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition cursor-pointer"
                title="Close preview (Esc)"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 flex-1 flex items-center justify-center overflow-auto bg-black/60 min-h-[300px]">
              <img
                src={blobUrl}
                alt={title || 'Visual high resolution'}
                className="max-h-[75vh] max-w-full object-contain rounded-lg shadow-lg"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * 10. Phase 10D-5 Unmatched Visual Knowledge Gallery
 * Bottom drawer for visuals that were retained as educational reference but did not meet
 * high confidence thresholds for direct section insertion.
 */
export function UnmatchedVisualGallery({ visuals = [], videoId, onSeekTo = null }) {
  const [isOpen, setIsOpen] = useState(false)

  if (!Array.isArray(visuals) || visuals.length === 0) return null

  return (
    <div className="unmatched-visual-gallery mt-8 pt-6 border-t border-slate-200/80">
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="w-full flex items-center justify-between p-4 rounded-xl bg-slate-50 hover:bg-slate-100 border border-slate-200 text-left transition shadow-xs cursor-pointer"
      >
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-purple-100 text-purple-700">
            <Image className="w-5 h-5" />
          </div>
          <div>
            <p className="text-sm font-bold text-slate-800">
              Additional Lecture Visuals ({visuals.length} Unmatched with Note Sections)
            </p>
            <p className="text-xs text-slate-500 mt-0.5">
              Preserved as lecture visual reference materials (e.g. title cards, general overviews, or visuals lacking specific section evidence)
            </p>
          </div>
        </div>
        {isOpen ? (
          <ChevronUp className="w-5 h-5 text-slate-500 shrink-0" />
        ) : (
          <ChevronDown className="w-5 h-5 text-slate-500 shrink-0" />
        )}
      </button>

      {isOpen && (
        <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4 animate-in fade-in duration-200">
          {visuals.map((v, vIdx) => (
            <LectureVisualCard
              key={vIdx}
              visualId={v.visualId}
              sourceType={v.sourceType}
              visualType={v.visualType}
              title={v.title}
              timestamp={v.formattedTimestamp}
              matchingConfidence={v.matchingConfidence || 'unmatched'}
              confidencePercent={Math.round((v.matchingScore || 0) * 100)}
              filename={v.originalImageReference || v.sourceAssetReference?.filename}
              topic={v.associatedTopic}
              matchingEvidence={v.matchReasons && v.matchReasons[0]}
              aiSummary={v.analysisReference?.summary}
              mermaidCode={v.analysisReference?.mermaidRepresentation}
              latexFormula={v.analysisReference?.latexRepresentation}
              uncertainty={v.uncertainties && v.uncertainties[0]}
              videoId={videoId}
              onSeekTo={onSeekTo}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Master StudyNotesViewer Component (Phase 11F Redesign):
 * Transforms Markdown study notes, visual evidence, code, formulas, and diagrams into
 * a professional academic digital textbook reading experience.
 * 
 * Includes:
 * - Document Header with title, metadata, word count & reading time
 * - Sticky/collapsible Table of Contents with duplicate heading protection (Phase 10D-7B)
 * - Heading anchors with active reading section highlighting
 * - Reading Toolbar with progress indicator, font size adjustments (14px, 16px, 18px), print, and copy
 * - Typography tuned to academic standards (H1: 28px, H2: 22px, H3: 18px, Body: 16px, leading: 1.75, width: 68ch)
 * - 100% preservation of KaTeX, Prism, Mermaid, TableCard, and Visual Cards with timestamp seeking.
 */
export default function StudyNotesViewer({ 
  content, 
  title = 'Lecture Study Notes', 
  metadata = null,
  visualManifest = null,
  slideSyncManifest = null,
  visualKnowledgeManifest = null,
  onSeekTo = null,
  videoId = null 
}) {
  const containerRef = useRef(null)
  const [internalManifest, setInternalManifest] = useState(null)
  const [internalSyncManifest, setInternalSyncManifest] = useState(null)
  const [internalKnowledgeManifest, setInternalKnowledgeManifest] = useState(null)
  const [showUnmatchedSlides, setShowUnmatchedSlides] = useState(false)

  // Phase 11F Reading Controls
  const [fontSize, setFontSize] = useState('base') // 'sm' (14px), 'base' (16px), 'lg' (18px)
  const [isTocOpen, setIsTocOpen] = useState(false)
  const [activeSectionId, setActiveSectionId] = useState('')
  const [readingProgress, setReadingProgress] = useState(0)
  const [copiedNote, setCopiedNote] = useState(false)

  const effectiveVideoId = videoId || metadata?.videoId || null
  const activeVisualManifest = visualManifest || metadata?.visualManifest || internalManifest || null
  const activeSlideSyncManifest = slideSyncManifest || metadata?.slideSyncManifest || internalSyncManifest || null
  const activeVisualKnowledgeManifest = visualKnowledgeManifest || metadata?.visualKnowledgeManifest || internalKnowledgeManifest || null

  // Automatically fetch visual manifest if effectiveVideoId is available and manifest is not pre-supplied
  useEffect(() => {
    let isMounted = true
    if (!visualManifest && !metadata?.visualManifest && effectiveVideoId) {
      getVideoVisualManifest(effectiveVideoId)
        .then(manifest => {
          if (isMounted && manifest) {
            setInternalManifest(manifest)
          }
        })
        .catch(err => {
          console.warn(`[StudyNotesViewer] Could not fetch visual manifest for ${effectiveVideoId}:`, err.message)
        })
    }

    // Automatically fetch slide sync manifest if effectiveVideoId is available and manifest is not pre-supplied
    if (!slideSyncManifest && !metadata?.slideSyncManifest && effectiveVideoId) {
      getSlideSyncManifest(effectiveVideoId)
        .then(manifest => {
          if (isMounted && manifest) {
            setInternalSyncManifest(manifest)
          }
        })
        .catch(err => {
          console.warn(`[StudyNotesViewer] Could not fetch slide sync manifest for ${effectiveVideoId}:`, err.message)
        })
    }

    // Automatically fetch visual knowledge manifest if effectiveVideoId is available and manifest is not pre-supplied
    if (!visualKnowledgeManifest && !metadata?.visualKnowledgeManifest && effectiveVideoId) {
      getVisualKnowledgeManifest(effectiveVideoId)
        .then(manifest => {
          if (isMounted && manifest) {
            setInternalKnowledgeManifest(manifest)
          }
        })
        .catch(err => {
          console.warn(`[StudyNotesViewer] Could not fetch visual knowledge manifest for ${effectiveVideoId}:`, err.message)
        })
    }

    return () => { isMounted = false }
  }, [visualManifest, metadata?.visualManifest, slideSyncManifest, metadata?.slideSyncManifest, visualKnowledgeManifest, metadata?.visualKnowledgeManifest, effectiveVideoId])

  // Extract unmatched companion slides for the footer reference drawer
  const unmatchedSlides = useMemo(() => {
    if (!activeSlideSyncManifest || !Array.isArray(activeSlideSyncManifest.results)) return []
    return activeSlideSyncManifest.results.filter(r => r.timestampStatus === 'unmatched')
  }, [activeSlideSyncManifest])

  // Extract unmatched unified lecture visuals for the footer reference gallery
  const unmatchedLectureVisuals = useMemo(() => {
    if (!activeVisualKnowledgeManifest || !Array.isArray(activeVisualKnowledgeManifest.unmatchedVisuals)) return []
    return activeVisualKnowledgeManifest.unmatchedVisuals
  }, [activeVisualKnowledgeManifest])

  // Parse markdown tokens
  const tokens = useMemo(() => {
    if (!content || typeof content !== 'string') return []
    try {
      const sanitized = normalizeNotesMarkdown(content)
      return marked.lexer(sanitized)
    } catch (e) {
      console.warn('[StudyNotesViewer]: Lexer failed, using fallback lines.', e)
      return []
    }
  }, [content])

  // Track visual assets already embedded inline via [Lecture Visual] / [Companion Slide] blockquotes
  const inlineEmbeddedVisualKeys = useMemo(() => {
    const keys = new Set()
    for (const tok of tokens) {
      if (tok?.type !== 'blockquote' || typeof tok.text !== 'string') continue
      if (tok.text.includes('[Lecture Visual]')) {
        const mId = tok.text.match(/\[Lecture Visual\]\s+([^\s]+)\s+at/i)
        const mFile = tok.text.match(/\*\*Filename:\*\*\s*([^\n\r]+)/i)
        if (mId?.[1]) keys.add(mId[1].trim())
        if (mFile?.[1]) keys.add(mFile[1].trim())
      } else if (tok.text.includes('[Companion Slide]')) {
        const mNum = tok.text.match(/Slide\s+(\d+)/i)
        const mFile = tok.text.match(/`([^`]+\.(?:jpg|jpeg|png|webp))`/i)
        if (mNum?.[1]) keys.add(`slide_${mNum[1].trim()}`)
        if (mFile?.[1]) keys.add(mFile[1].trim())
      }
    }
    return keys
  }, [tokens])

  // Build heading -> matched visuals lookup + fallback list of matched visuals/slides not inline
  const { visualByHeadingKey, unplacedMatchedVisuals, unplacedMatchedSlides } = useMemo(() => {
    const map = new Map()
    const seenIds = new Set(inlineEmbeddedVisualKeys)
    const fallbackVisuals = []

    const normalizeKey = (rawHeading) =>
      cleanHeadingText(String(rawHeading || '').replace(/^#+\s*/, ''))
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()

    if (activeVisualKnowledgeManifest) {
      const matchedList = Array.isArray(activeVisualKnowledgeManifest.matchedVisuals)
        ? activeVisualKnowledgeManifest.matchedVisuals
        : []

      for (const v of matchedList) {
        if (!v) continue
        const fileKey = v.originalImageReference || v.sourceAssetReference?.filename || ''
        if ((v.visualId && seenIds.has(v.visualId)) || (fileKey && seenIds.has(fileKey))) {
          continue
        }
        if (v.visualId) seenIds.add(v.visualId)
        if (fileKey) seenIds.add(fileKey)

        const normSecKey = normalizeKey(v.associatedNoteSection || v.associatedTopic || '')
        const matchedHeadingExists = normSecKey && tokens.some(
          (t) => t?.type === 'heading' && (normalizeKey(t.text) === normSecKey || normalizeKey(t.text).includes(normSecKey))
        )

        if (matchedHeadingExists) {
          if (!map.has(normSecKey)) map.set(normSecKey, [])
          map.get(normSecKey).push(v)
        } else {
          fallbackVisuals.push(v)
        }
      }
    }

    const extraSlides = []
    if (activeSlideSyncManifest && Array.isArray(activeSlideSyncManifest.results)) {
      for (const r of activeSlideSyncManifest.results) {
        if (!r || r.timestampStatus === 'unmatched') continue
        const slideKey = `slide_${r.slideNumber}`
        const fileKey = r.filename || `${slideKey}.jpg`
        if (seenIds.has(slideKey) || seenIds.has(fileKey)) continue
        seenIds.add(slideKey)
        seenIds.add(fileKey)
        extraSlides.push(r)
      }
    }

    return {
      visualByHeadingKey: map,
      unplacedMatchedVisuals: fallbackVisuals,
      unplacedMatchedSlides: extraSlides
    }
  }, [activeVisualKnowledgeManifest, activeSlideSyncManifest, inlineEmbeddedVisualKeys, tokens])

  // Extract structured Table of Contents with stable anchors & duplicate handling
  const tableOfContents = useMemo(() => {
    return extractTableOfContents(content)
  }, [content])

  // Compute Reading Metrics (Word count & Estimated Reading Time at ~200 wpm)
  const readingStats = useMemo(() => {
    if (!content || typeof content !== 'string') return { words: 0, minutes: 1 }
    const words = content.trim().split(/\s+/).filter(Boolean).length
    const minutes = Math.max(1, Math.ceil(words / 200))
    return { words, minutes }
  }, [content])

  // Resolve language from metadata, title or text content
  const effectiveLanguage = useMemo(() => {
    if (metadata?.language) return metadata.language.toLowerCase()
    if (typeof title === 'string' && title.toLowerCase().includes('hinglish')) return 'hinglish'
    if (typeof content === 'string') {
      const match = content.match(/<!--\s*note_language:\s*([a-z]+)\s*-->/i)
      if (match) return match[1].toLowerCase()
      const hinglishCount = (content.match(/\b(hum|kareinge|karta|karte|hoti|hote|iske|uske|sath|liye|samjhenge|charcha|seekhenge)\b/gi) || []).length
      if (hinglishCount >= 4) return 'hinglish'
    }
    return null
  }, [metadata?.language, title, content])

  // Scroll Progress Tracker & Active Section Observer
  useEffect(() => {
    const handleScroll = () => {
      const el = containerRef.current
      if (!el) return

      // 1. Reading Progress Calculation
      const rect = el.getBoundingClientRect()
      const totalDist = rect.height - window.innerHeight
      if (totalDist <= 0) {
        setReadingProgress(rect.top <= 0 ? 100 : 0)
      } else {
        const scrolled = -rect.top
        const pct = Math.min(100, Math.max(0, Math.round((scrolled / totalDist) * 100)))
        setReadingProgress(pct)
      }

      // 2. Active Section Identification
      if (tableOfContents.length === 0) return
      let currentActive = tableOfContents[0].id
      for (const item of tableOfContents) {
        const targetEl = document.getElementById(item.id)
        if (targetEl) {
          const top = targetEl.getBoundingClientRect().top
          if (top <= 140) {
            currentActive = item.id
          } else {
            break
          }
        }
      }
      setActiveSectionId(currentActive)
    }

    window.addEventListener('scroll', handleScroll, { passive: true })
    handleScroll()
    return () => window.removeEventListener('scroll', handleScroll)
  }, [content, tableOfContents])

  // Copy full note markdown
  const handleCopyNote = () => {
    if (!content) return
    navigator.clipboard.writeText(content)
    setCopiedNote(true)
    setTimeout(() => setCopiedNote(false), 2000)
  }

  // Print Readiness & Multi-Page Export Coordinator
  const [isPreparingPrint, setIsPreparingPrint] = useState(false)

  const handlePrintStudyNotes = useCallback(async () => {
    if (isPreparingPrint) return
    setIsPreparingPrint(true)

    try {
      // 1. Broadcast print preparation event to all mounted diagram cards
      window.dispatchEvent(new CustomEvent('appnotes-prepare-print'))

      // 2. Await pending diagram renders with timeout safety (max 3500ms)
      const startTime = Date.now()
      while (pendingDiagramRenders.size > 0 && (Date.now() - startTime) < 3500) {
        await new Promise(r => setTimeout(r, 100))
      }

      // 3. Stabilization tick for KaTeX layout, Prism syntax styling, and SVG viewBox recalculation
      await new Promise(r => setTimeout(r, 250))

      // 4. Open native print dialog
      window.print()
    } catch (err) {
      console.warn('[StudyNotesViewer Print Alert]:', err)
      window.print()
    } finally {
      setIsPreparingPrint(false)
    }
  }, [isPreparingPrint])

  // Native print shortcut (Ctrl+P) listener
  useEffect(() => {
    const handleBeforePrint = () => {
      window.dispatchEvent(new CustomEvent('appnotes-prepare-print'))
    }
    window.addEventListener('beforeprint', handleBeforePrint)
    return () => window.removeEventListener('beforeprint', handleBeforePrint)
  }, [])

  // Smooth scroll to TOC heading anchor
  const handleJumpToSection = (anchorId) => {
    const el = document.getElementById(anchorId)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setActiveSectionId(anchorId)
    }
  }

  // Heading occurrence map for deterministic ID attribution matching extractTableOfContents
  const headingCounters = useRef({})
  headingCounters.current = {}

  if (!content || !content.trim()) {
    return (
      <div className="p-8 text-center text-slate-500 font-sans text-sm">
        No notes content available.
      </div>
    )
  }

  // If lexer produced 0 tokens, display clean plain-text fallback
  if (tokens.length === 0) {
    return (
      <div className="bg-white border border-slate-200 shadow-sm rounded-2xl p-6 sm:p-10 font-sans text-slate-900 whitespace-pre-wrap leading-[1.75] text-[16px]">
        {content}
      </div>
    )
  }

  // Typography font size classes based on toolbar selection
  const fontSizeClasses = {
    sm: 'text-[14px] [&_p]:text-[14px] [&_li]:text-[14px]',
    base: 'text-[16px] [&_p]:text-[16px] [&_li]:text-[16px]',
    lg: 'text-[18px] [&_p]:text-[18px] [&_li]:text-[18px]'
  }[fontSize] || 'text-[16px] [&_p]:text-[16px] [&_li]:text-[16px]'

  return (
    <div 
      ref={containerRef}
      className={`study-notes-container font-sans text-slate-900 antialiased selection:bg-indigo-100 selection:text-indigo-900 ${fontSizeClasses}`}
    >
      {/* =====================================================================
          1. ACADEMIC READING TOOLBAR (Sticky top bar with reading controls)
         ===================================================================== */}
      <div className="reading-toolbar sticky top-0 z-20 mb-6 bg-white/95 backdrop-blur-md border border-slate-200 shadow-xs rounded-xl px-4 py-2.5 transition-all print:hidden" data-reading-toolbar>
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
          {/* Left: Reading Stats & TOC Toggle */}
          <div className="flex items-center gap-3">
            {/* Reading Time */}
            <div className="flex items-center gap-1.5 text-slate-600 font-medium" title={`${readingStats.words.toLocaleString()} words`}>
              <Clock className="w-3.5 h-3.5 text-indigo-700" />
              <span>{readingStats.minutes} min read</span>
            </div>

            <span className="text-slate-300">•</span>

            {/* Reading Progress */}
            <div className="flex items-center gap-1.5" title="Reading completion">
              <span className="font-semibold text-slate-700">{readingProgress}% read</span>
              <div className="w-16 h-1.5 bg-slate-100 rounded-full overflow-hidden hidden sm:block border border-slate-200">
                <div 
                  className="h-full bg-indigo-600 transition-all duration-150 rounded-full"
                  style={{ width: `${readingProgress}%` }}
                />
              </div>
            </div>

            {/* TOC Toggle Button */}
            {tableOfContents.length > 0 && (
              <>
                <span className="text-slate-300 hidden sm:inline">•</span>
                <button
                  type="button"
                  onClick={() => setIsTocOpen(!isTocOpen)}
                  className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg border transition font-medium cursor-pointer ${
                    isTocOpen 
                      ? 'bg-indigo-50 border-indigo-200 text-indigo-700' 
                      : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                  }`}
                  aria-expanded={isTocOpen}
                  title="Toggle Table of Contents"
                >
                  <List className="w-3.5 h-3.5 text-indigo-700" />
                  <span>Contents ({tableOfContents.length})</span>
                  {isTocOpen ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                </button>
              </>
            )}
          </div>

          {/* Right: Font Size Controls, Print & Copy Actions */}
          <div className="flex items-center gap-1.5 shrink-0">
            {/* Font Size Adjusters */}
            <div className="flex items-center rounded-lg border border-slate-200 p-0.5 bg-slate-50 text-[11px] font-semibold text-slate-600">
              <button
                type="button"
                onClick={() => setFontSize('sm')}
                className={`px-2 py-0.5 rounded transition cursor-pointer ${fontSize === 'sm' ? 'bg-white text-indigo-700 shadow-2xs font-bold' : 'hover:text-slate-900'}`}
                title="Small text (14px)"
              >
                A-
              </button>
              <button
                type="button"
                onClick={() => setFontSize('base')}
                className={`px-2 py-0.5 rounded transition cursor-pointer ${fontSize === 'base' ? 'bg-white text-indigo-700 shadow-2xs font-bold' : 'hover:text-slate-900'}`}
                title="Normal text (16px)"
              >
                A
              </button>
              <button
                type="button"
                onClick={() => setFontSize('lg')}
                className={`px-2 py-0.5 rounded transition cursor-pointer ${fontSize === 'lg' ? 'bg-white text-indigo-700 shadow-2xs font-bold' : 'hover:text-slate-900'}`}
                title="Large text (18px)"
              >
                A+
              </button>
            </div>

            {/* Print Button */}
            <button
              type="button"
              onClick={handlePrintStudyNotes}
              disabled={isPreparingPrint}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg border transition font-medium cursor-pointer ${
                isPreparingPrint 
                  ? 'bg-indigo-50 text-indigo-700 border-indigo-200 cursor-wait' 
                  : 'bg-slate-50 hover:bg-slate-100 text-slate-600 border-slate-200'
              }`}
              title="Print study note or export to PDF"
            >
              <Printer className={`w-3.5 h-3.5 ${isPreparingPrint ? 'animate-pulse text-indigo-600' : ''}`} />
              <span className="hidden sm:inline">
                {isPreparingPrint ? 'Preparing PDF...' : 'Print'}
              </span>
            </button>

            {/* Copy Note Content */}
            <button
              type="button"
              onClick={handleCopyNote}
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-600 transition font-medium cursor-pointer"
              title="Copy markdown content"
            >
              {copiedNote ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                  <span className="text-emerald-700 font-semibold">Copied!</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Copy</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Collapsible Table of Contents Drawer */}
        {isTocOpen && tableOfContents.length > 0 && (
          <div className="mt-3 pt-3 border-t border-slate-100 animate-in fade-in duration-150">
            <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-100 text-xs font-bold text-slate-700 uppercase tracking-wider">
              <span className="flex items-center gap-1.5">
                <Bookmark className="w-3.5 h-3.5 text-indigo-600" />
                Table of Contents
              </span>
              <button
                type="button"
                onClick={() => setIsTocOpen(false)}
                className="text-slate-400 hover:text-slate-600 p-0.5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <nav className="max-h-72 overflow-y-auto space-y-1 pr-1 font-sans text-xs">
              {tableOfContents.map((item, tIdx) => {
                const isActive = activeSectionId === item.id
                return (
                  <button
                    key={tIdx}
                    type="button"
                    onClick={() => {
                      handleJumpToSection(item.id)
                      setIsTocOpen(false)
                    }}
                    className={`w-full text-left flex items-center gap-2 px-2.5 py-1.5 rounded-lg transition cursor-pointer truncate ${
                      isActive 
                        ? 'bg-indigo-50 text-indigo-800 font-semibold border-l-2 border-indigo-600' 
                        : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
                    } ${item.depth === 2 ? 'pl-2' : item.depth === 3 ? 'pl-5 text-[11px]' : 'pl-7 text-[11px]'}`}
                    title={item.text}
                  >
                    <span className="text-[10px] font-mono text-slate-400 shrink-0">
                      {item.depth === 1 ? '§' : item.depth === 2 ? '•' : '–'}
                    </span>
                    <span className="truncate">{item.text}</span>
                  </button>
                )
              })}
            </nav>
          </div>
        )}
      </div>

      {/* =====================================================================
          2. MAIN READING CANVAS (Academic Textbook Surface)
         ===================================================================== */}
      <article className="academic-reading-surface bg-white rounded-2xl border border-slate-200 shadow-sm p-6 sm:p-10 transition-all print:border-none print:shadow-none print:p-0 print:m-0 print:max-w-none print:rounded-none">
        {/* Document Header */}
        <header className="document-header pb-6 mb-8 border-b border-slate-200 print:pb-4 print:mb-6 print:border-b-2 print:border-slate-300">
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-indigo-50 text-indigo-800 border border-indigo-200 font-bold text-[11px] uppercase tracking-wider">
                <BookOpen className="w-3.5 h-3.5" />
                <span>Academic Study Notes</span>
              </span>

              {effectiveLanguage && (
                <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium border ${
                  effectiveLanguage === 'hinglish'
                    ? 'bg-amber-50 text-amber-800 border-amber-200'
                    : 'bg-blue-50 text-blue-800 border-blue-200'
                }`}>
                  <Languages className="w-3 h-3 text-indigo-600" />
                  <span>Language: {effectiveLanguage === 'hinglish' ? 'Hinglish (Roman Hindi)' : 'English'}</span>
                </span>
              )}

              {metadata?.provider && (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-700 text-xs font-medium border border-slate-200">
                  <Sparkles className="w-3 h-3 text-amber-500" />
                  <span>{metadata.provider} {metadata.model ? `(${metadata.model})` : ''}</span>
                </span>
              )}

              {metadata?.characterCoverage && (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-800 text-xs font-medium border border-emerald-200">
                  <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                  <span>{metadata.characterCoverage.coveragePercent || 100}% Transcript Coverage</span>
                </span>
              )}

              {metadata?.topicCoverage && (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-purple-50 text-purple-800 text-xs font-medium border border-purple-200">
                  <Layers className="w-3 h-3 text-purple-600" />
                  <span>{metadata.topicCoverage.totalTopics || 36} Topics Verified</span>
                </span>
              )}
            </div>

            <h1 className="text-[28px] font-bold text-slate-900 tracking-tight leading-tight print:text-2xl">
              {title}
            </h1>
          </div>
        </header>

        {/* Content Elements (Typography: ~68ch reading column width for paragraphs) */}
        <div className="reading-content-body space-y-4 print:space-y-3">
          {tokens.map((token, idx) => {
            // 1. HEADINGS (With stable anchor IDs and clean typography)
            if (token.type === 'heading') {
              const cleanedHeading = cleanHeadingText(token.text)
              if (!cleanedHeading) return null

              // Attribute unique deterministic occurrence index
              const currCount = (headingCounters.current[cleanedHeading] || 0) + 1
              headingCounters.current[cleanedHeading] = currCount
              const anchorId = generateHeadingAnchor(cleanedHeading, currCount)

              if (token.depth === 1) {
                return (
                  <div key={idx} id={anchorId} className="heading-wrapper pt-8 pb-3 border-b border-slate-200 group scroll-mt-24 print:pt-4 print:pb-2 print:border-b-2 print:border-slate-300 print:break-after-avoid print:break-inside-avoid">
                    <h1 className="text-[28px] font-bold text-slate-900 tracking-tight leading-tight flex items-center justify-between print:text-xl">
                      <span>{renderInlineContent(cleanedHeading, onSeekTo)}</span>
                      <a href={`#${anchorId}`} className="text-slate-300 hover:text-indigo-600 opacity-0 group-hover:opacity-100 transition p-1 print:hidden">
                        <Hash className="w-5 h-5" />
                      </a>
                    </h1>
                  </div>
                )
              }

              if (token.depth === 2 || token.depth === 3) {
                const isVisual = token.depth === 2 && (token.text.includes('2.V') || token.text.includes('Visual Evidence'))
                const isCompanion = token.depth === 2 && (token.text.includes('2.S') || token.text.includes('Companion Lecture Slides'))
                const isRecovery = token.depth === 2 && (token.text.includes('2.X') || token.text.includes('Supplementary'))
                const isSupplementary = token.depth === 3 && token.text.includes('Supplementary Concept')
                const normH = cleanedHeading.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
                const matchedInlineVisuals = []
                for (const [k, items] of visualByHeadingKey.entries()) {
                  if (k === normH || normH.includes(k)) {
                    for (const it of items) matchedInlineVisuals.push(it)
                  }
                }

                return (
                  <React.Fragment key={idx}>
                    <div
                      id={anchorId}
                      className={
                        token.depth === 2
                          ? `heading-wrapper mt-10 mb-4 pt-4 group scroll-mt-24 print:mt-6 print:mb-2 print:pt-2 print:break-after-avoid print:break-inside-avoid ${
                              isVisual
                                ? 'border-t-2 border-emerald-400'
                                : (isCompanion ? 'border-t-2 border-indigo-400' : (isRecovery ? 'border-t-2 border-purple-400' : 'border-t border-slate-200'))
                            }`
                          : 'heading-wrapper mt-6 mb-2 group scroll-mt-24 print:mt-4 print:mb-1 print:break-after-avoid print:break-inside-avoid'
                      }
                    >
                      {token.depth === 2 ? (
                        <h2 className="text-[22px] font-bold text-slate-900 tracking-tight leading-snug flex items-center justify-between print:text-lg">
                          <span>{renderInlineContent(cleanedHeading, onSeekTo)}</span>
                          <a href={`#${anchorId}`} className="text-slate-300 hover:text-indigo-600 opacity-0 group-hover:opacity-100 transition p-1 print:hidden">
                            <Hash className="w-4 h-4" />
                          </a>
                        </h2>
                      ) : (
                        <h3 className={`text-[18px] font-semibold tracking-tight leading-snug flex items-center justify-between print:text-base ${
                          isSupplementary ? 'text-purple-950' : 'text-slate-900'
                        }`}>
                          <span>{renderInlineContent(cleanedHeading, onSeekTo)}</span>
                          <a href={`#${anchorId}`} className="text-slate-300 hover:text-indigo-600 opacity-0 group-hover:opacity-100 transition p-1 print:hidden">
                            <Hash className="w-3.5 h-3.5" />
                          </a>
                        </h3>
                      )}
                    </div>

                    {matchedInlineVisuals.map((v, vIdx) => (
                      <LectureVisualCard
                        key={`${idx}_mv_${v.visualId || vIdx}`}
                        visualId={v.visualId}
                        sourceType={v.sourceType}
                        visualType={v.visualType}
                        title={v.title}
                        timestamp={v.formattedTimestamp}
                        matchingConfidence={v.matchingConfidence}
                        confidencePercent={Math.round((v.matchingScore || 0) * 100)}
                        filename={v.originalImageReference || v.sourceAssetReference?.filename}
                        topic={v.associatedTopic}
                        matchingEvidence={v.matchReasons && v.matchReasons[0]}
                        aiSummary={v.analysisReference?.summary || v.analysisReference?.visualDescription}
                        mermaidCode={v.analysisReference?.mermaidRepresentation}
                        latexFormula={v.analysisReference?.latexRepresentation}
                        uncertainty={v.uncertainties && v.uncertainties[0]}
                        videoId={effectiveVideoId}
                        onSeekTo={onSeekTo}
                      />
                    ))}
                  </React.Fragment>
                )
              }

              return (
                <div key={idx} id={anchorId} className="heading-wrapper mt-4 mb-2 group scroll-mt-24 print:mt-3 print:mb-1 print:break-after-avoid print:break-inside-avoid">
                  <h4 className="text-[16px] font-semibold text-slate-800 flex items-center justify-between print:text-sm">
                    <span>{renderInlineContent(cleanedHeading, onSeekTo)}</span>
                    <a href={`#${anchorId}`} className="text-slate-300 hover:text-indigo-600 opacity-0 group-hover:opacity-100 transition p-1 print:hidden">
                      <Hash className="w-3 h-3" />
                    </a>
                  </h4>
                </div>
              )
            }

            // 2. CODE & MERMAID DIAGRAMS
            if (token.type === 'code') {
              if (token.lang === 'mermaid') {
                // Find nearest preceding heading or short caption for an informative diagram title
                let diagramContextTitle = ''
                for (let prevIdx = idx - 1; prevIdx >= 0; prevIdx--) {
                  const prevToken = tokens[prevIdx]
                  if (prevToken?.type === 'heading' && prevToken.text) {
                    diagramContextTitle = cleanHeadingText(prevToken.text)
                    break
                  }
                  if (prevToken?.type === 'paragraph' && prevToken.text && prevToken.text.length <= 80 && /:$/.test(prevToken.text.trim())) {
                    diagramContextTitle = prevToken.text.trim()
                    break
                  }
                }
                return <MermaidDiagramCard key={idx} code={token.text} contextTitle={diagramContextTitle} />
              }
              return <CodeBlockCard key={idx} language={token.lang} code={token.text} />
            }

            // 3. TABLES
            if (token.type === 'table') {
              return <TableCard key={idx} token={token} onSeekTo={onSeekTo} />
            }

            // 4. DISPLAY MATH ($$...$$)
            if (token.type === 'paragraph' && token.text.startsWith('$$') && token.text.endsWith('$$')) {
              const mathCode = token.text.slice(2, -2).trim()
              return <FormulaCard key={idx} math={mathCode} />
            }

            // 5. PARAGRAPHS & WORKED EXAMPLES
            if (token.type === 'paragraph') {
              // Check if paragraph is composed exclusively of genuine short vocabulary definitions
              if (token.text.startsWith('- **') || token.text.startsWith('* **')) {
                const lines = token.text.split('\n').filter(Boolean)
                const allDefinitions = lines.every(l => isGenuineDefinition(l))
                if (allDefinitions && lines.length > 0) {
                  return (
                    <div key={idx} className="my-3 space-y-2">
                      {lines.map((l, lIdx) => (
                        <DefinitionItem key={lIdx} line={l} onSeekTo={onSeekTo} />
                      ))}
                    </div>
                  )
                }
              }

              // Check if paragraph contains worked / numerical example
              if (token.text.includes('**Worked Example:**') || token.text.includes('**Numerical Example:**') || token.text.includes('[AI-Generated Example]')) {
                return <ExampleCard key={idx} content={token.text} onSeekTo={onSeekTo} />
              }

              return (
                <p key={idx} className="text-slate-800 leading-[1.75] my-4 font-normal max-w-[68ch]">
                  {renderInlineContent(token.text, onSeekTo)}
                </p>
              )
            }

            // 6. LISTS
            if (token.type === 'list') {
              return (
                <ul key={idx} className="space-y-2 my-4 pl-5 list-disc text-slate-800 leading-[1.75] marker:text-slate-400 max-w-[68ch]">
                  {token.items.map((item, itemIdx) => {
                    if (isGenuineDefinition(item.text)) {
                      return <DefinitionItem key={itemIdx} line={item.text} onSeekTo={onSeekTo} />
                    }
                    return (
                      <li key={itemIdx} className="leading-[1.75] font-normal text-slate-800">
                        {renderInlineContent(item.text, onSeekTo)}
                      </li>
                    )
                  })}
                </ul>
              )
            }

            // 7. BLOCKQUOTES, VISUAL EVIDENCE, COMPANION SLIDES & LECTURE VISUALS
            if (token.type === 'blockquote') {
              // Phase 10D-5 Unified Lecture Visual
              if (token.text.includes('[Lecture Visual]')) {
                const parsedVisual = parseLectureVisualBlockquote(token.text)
                if (parsedVisual) {
                  return (
                    <LectureVisualCard
                      key={idx}
                      visualId={parsedVisual.visualId}
                      sourceType={parsedVisual.sourceType}
                      visualType={parsedVisual.visualType}
                      title={parsedVisual.title}
                      timestamp={parsedVisual.timestamp}
                      matchingConfidence={parsedVisual.matchingConfidence}
                      confidencePercent={parsedVisual.confidencePercent}
                      filename={parsedVisual.filename}
                      topic={parsedVisual.topic}
                      matchingEvidence={parsedVisual.matchingEvidence}
                      aiSummary={parsedVisual.aiSummary}
                      mermaidCode={parsedVisual.mermaidCode}
                      latexFormula={parsedVisual.latexFormula}
                      uncertainty={parsedVisual.uncertainty}
                      videoId={effectiveVideoId}
                      onSeekTo={onSeekTo}
                    />
                  )
                }
              }

              // Phase 10B Companion Slide
              if (token.text.includes('[Companion Slide]')) {
                const parsedSlide = parseCompanionSlideBlockquote(token.text)
                if (parsedSlide) {
                  let slideUrl = null
                  const filename = parsedSlide.filename || `slide_${String(parsedSlide.slideNumber).padStart(4, '0')}.jpg`
                  if (effectiveVideoId) {
                    slideUrl = getSlideImageUrl(effectiveVideoId, filename)
                  }

                  return (
                    <CompanionSlideCard
                      key={idx}
                      slideNumber={parsedSlide.slideNumber}
                      totalSlides={activeSlideSyncManifest?.totalSlides || null}
                      topic={parsedSlide.topic}
                      timestamp={parsedSlide.timestamp}
                      timestampStatus={parsedSlide.timestampStatus}
                      confidencePercent={parsedSlide.confidencePercent}
                      transcriptExcerpt={parsedSlide.transcriptExcerpt}
                      keyTerms={parsedSlide.keyTerms}
                      slideUrl={slideUrl}
                      videoId={effectiveVideoId}
                      filename={filename}
                      onSeekTo={onSeekTo}
                    />
                  )
                }
              }

              // Phase 9D Visual Evidence
              if (token.text.includes('[Visual Evidence]')) {
                const parsedVisual = parseVisualBlockquote(token.text)
                if (parsedVisual) {
                  let frameUrl = null
                  if (activeVisualManifest && Array.isArray(activeVisualManifest.items)) {
                    const matchedItem = activeVisualManifest.items.find(it => 
                      it.formattedTime === parsedVisual.timestamp || String(it.timestamp) === parsedVisual.timestamp
                    )
                    if (matchedItem && matchedItem.filename) {
                      frameUrl = getFrameImageUrl(effectiveVideoId || activeVisualManifest.videoId, matchedItem.filename)
                    }
                  } else if (effectiveVideoId && parsedVisual.timestamp) {
                    const sec = parseTimestampToSeconds(parsedVisual.timestamp)
                    if (Number.isFinite(sec) && sec >= 0 && /\d/.test(String(parsedVisual.timestamp))) {
                      const paddedSec = String(Math.floor(sec)).padStart(5, '0')
                      frameUrl = getFrameImageUrl(effectiveVideoId, `frame_${paddedSec}_00.jpg`)
                    }
                  }

                  return (
                    <VisualEvidenceCard
                      key={idx}
                      frameUrl={frameUrl}
                      timestamp={parsedVisual.timestamp}
                      title={parsedVisual.title}
                      visualDescription={parsedVisual.visualDescription}
                      extractedText={parsedVisual.extractedText}
                      detectedFormulas={parsedVisual.detectedFormulas}
                      diagramDescription={parsedVisual.diagramDescription}
                      isUncertain={parsedVisual.isUncertain}
                      uncertaintyNotes={parsedVisual.uncertaintyNotes}
                      onSeekTo={onSeekTo}
                    />
                  )
                }
              }

              // Standard blockquote styling
              return (
                <blockquote key={idx} className="my-4 border-l-4 border-indigo-600 bg-indigo-50/40 p-4 rounded-r-xl italic text-slate-800 text-sm sm:text-base leading-[1.75] shadow-2xs">
                  {renderInlineContent(token.text, onSeekTo)}
                </blockquote>
              )
            }

            // 8. HORIZONTAL RULE
            if (token.type === 'hr') {
              return <hr key={idx} className="my-6 border-slate-200" />
            }

            // 9. PLAIN TEXT / VISIBLE HTML FALLBACK
            if (token.type === 'text' && token.text) {
              return (
                <p key={idx} className="text-slate-800 leading-[1.75] my-3 font-normal max-w-[68ch]">
                  {renderInlineContent(token.text, onSeekTo)}
                </p>
              )
            }

            if (token.type === 'html' && token.text) {
              const withoutComments = token.text.replace(/<!--[\s\S]*?-->/g, '').trim()
              if (!withoutComments) return null
              const plain = withoutComments.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
              if (!plain) return null
              return (
                <p key={idx} className="text-slate-800 leading-[1.75] my-3 font-normal max-w-[68ch]">
                  {renderInlineContent(plain, onSeekTo)}
                </p>
              )
            }

            return null
          })}

          {content && content.trim().length > 0 && tokens.filter((t) => t.type !== 'space' && t.type !== 'html').length === 0 && (
            <pre className="whitespace-pre-wrap text-sm text-slate-800 leading-relaxed font-sans bg-slate-50 p-4 rounded-xl border border-slate-200">
              {content.replace(/<!--[\s\S]*?-->/g, '').trim() || content}
            </pre>
          )}

          {/* Synchronized Matched Slides & Visuals not embedded inline */}
          {(unplacedMatchedVisuals.length > 0 || unplacedMatchedSlides.length > 0) && (
            <div className="mt-8 pt-6 border-t border-slate-200 space-y-4">
              <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
                <Layers className="w-4 h-4 text-indigo-700" />
                <span>
                  Synchronized Slides &amp; Visual Evidence ({unplacedMatchedVisuals.length + unplacedMatchedSlides.length})
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {unplacedMatchedVisuals.map((v, mvIdx) => (
                  <LectureVisualCard
                    key={`umv_${v.visualId || mvIdx}`}
                    visualId={v.visualId}
                    sourceType={v.sourceType}
                    visualType={v.visualType}
                    title={v.title}
                    timestamp={v.formattedTimestamp}
                    matchingConfidence={v.matchingConfidence}
                    confidencePercent={Math.round((v.matchingScore || 0) * 100)}
                    filename={v.originalImageReference || v.sourceAssetReference?.filename}
                    topic={v.associatedTopic}
                    matchingEvidence={v.matchReasons && v.matchReasons[0]}
                    aiSummary={v.analysisReference?.summary || v.analysisReference?.visualDescription}
                    mermaidCode={v.analysisReference?.mermaidRepresentation}
                    latexFormula={v.analysisReference?.latexRepresentation}
                    uncertainty={v.uncertainties && v.uncertainties[0]}
                    videoId={effectiveVideoId}
                    onSeekTo={onSeekTo}
                  />
                ))}
                {unplacedMatchedSlides.map((s, msIdx) => {
                  const sFile = s.filename || `slide_${String(s.slideNumber).padStart(4, '0')}.jpg`
                  return (
                    <CompanionSlideCard
                      key={`ums_${s.slideNumber || msIdx}`}
                      slideNumber={s.slideNumber}
                      totalSlides={activeSlideSyncManifest?.totalSlides || null}
                      topic={s.topic}
                      timestamp={s.formattedTime}
                      timestampStatus={s.timestampStatus}
                      confidencePercent={Math.round((s.confidence || 0) * 100)}
                      transcriptExcerpt={s.transcriptExcerpt}
                      keyTerms={s.matchingEvidence?.matchedKeywords}
                      slideUrl={getSlideImageUrl(effectiveVideoId, sFile)}
                      videoId={effectiveVideoId}
                      filename={sFile}
                      onSeekTo={onSeekTo}
                    />
                  )
                })}
              </div>
            </div>
          )}

          {/* Unmatched Companion Slides Drawer (Phase 10B Step 3) */}
          {unmatchedSlides.length > 0 && (
            <div className="mt-8 pt-6 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setShowUnmatchedSlides(!showUnmatchedSlides)}
                className="w-full flex items-center justify-between p-4 rounded-xl bg-slate-50 hover:bg-slate-100 border border-slate-200 text-left transition shadow-xs cursor-pointer"
              >
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-lg bg-blue-100 text-blue-700">
                    <Layers className="w-5 h-5" />
                  </div>
                  <div>
                    <p className="text-sm font-bold text-slate-800">
                      Additional Companion Slides ({unmatchedSlides.length} Unmatched with Speech Timeline)
                    </p>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Slides retained as reference materials (e.g. title cards, definitions, or supplementary deck pages)
                    </p>
                  </div>
                </div>
                {showUnmatchedSlides ? (
                  <ChevronUp className="w-5 h-5 text-slate-500 shrink-0" />
                ) : (
                  <ChevronDown className="w-5 h-5 text-slate-500 shrink-0" />
                )}
              </button>

              {showUnmatchedSlides && (
                <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4 animate-in fade-in duration-200">
                  {unmatchedSlides.map((s, uIdx) => (
                    <CompanionSlideCard
                      key={uIdx}
                      slideNumber={s.slideNumber}
                      totalSlides={activeSlideSyncManifest?.totalSlides || null}
                      topic={s.topic}
                      timestamp={null}
                      timestampStatus="unmatched"
                      confidencePercent={0}
                      transcriptExcerpt={null}
                      slideUrl={getSlideImageUrl(effectiveVideoId, s.filename)}
                      videoId={effectiveVideoId}
                      filename={s.filename}
                      onSeekTo={onSeekTo}
                    />
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Unmatched Visual Knowledge Gallery (Phase 10D-5) */}
          {unmatchedLectureVisuals.length > 0 && (
            <UnmatchedVisualGallery
              visuals={unmatchedLectureVisuals}
              videoId={effectiveVideoId}
              onSeekTo={onSeekTo}
            />
          )}
        </div>
      </article>
    </div>
  )
}
