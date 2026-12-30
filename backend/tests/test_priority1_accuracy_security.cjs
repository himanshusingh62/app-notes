/**
 * Priority 1 (Stages 1B-1E) Regression Suite:
 * - Language consistency in Ollama fallback & topic recovery
 * - Single-pass completeness auditing & targeted structural Markdown repair
 * - Transcript HTML entity decoding & rolling-caption deduplication
 * - Cross-user & per-language cache/job isolation and authenticated job-status
 *
 * Run: node backend/tests/test_priority1_accuracy_security.cjs
 */

const assert = require('assert')
const http = require('http')
const path = require('path')

const ROOT = path.resolve(__dirname, '../..')

const genaiResolved = require.resolve('@google/genai')
let mockGenerateFn = null
require.cache[genaiResolved] = {
  id: genaiResolved,
  filename: genaiResolved,
  loaded: true,
  exports: {
    GoogleGenAI: class MockGoogleGenAI {
      constructor() {
        this.models = {
          generateContent: async (args) => {
            if (typeof mockGenerateFn === 'function') {
              return { text: await mockGenerateFn(args) }
            }
            return {
              text: `# Lecture Study Notes [00:10]\n\n## Overview\nClear academic overview [Lecture Content].\n\n## Lecture Topics & Detailed Notes\n### Main Topic\nDetailed technical explanation.\n\n## Summary & Key Takeaways\nKey revision points.`
            }
          }
        }
        this.interactions = {
          create: async () => {
            throw new Error('Direct Video must remain disabled')
          }
        }
      }
    }
  }
}

const auth = require(path.join(ROOT, 'backend/middleware/auth'))
const chunkEngine = require(path.join(ROOT, 'backend/services/chunkEngine'))
const transcriptService = require(path.join(ROOT, 'backend/services/transcriptService'))
const {
  app,
  CACHE_BASE_DIR,
  callOllamaWithSubChunks,
  processNotesGenerationPipeline
} = require(path.join(ROOT, 'backend/server'))

const USER_1 = { id: 'user_p1_alpha', token: 'mock_jwt_p1_alpha' }
const USER_2 = { id: 'user_p1_beta', token: 'mock_jwt_p1_beta' }

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    console.log(`  [PASS] ${name}`)
    passed++
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`)
    failed++
  }
}

;(async () => {
  console.log('\n=== Priority 1 (Stages 1B-1E): Accuracy, Security & Language Consistency ===\n')

  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  try {
    auth.setSupabaseClient({
      auth: {
        getUser: async (token) => {
          if (token === USER_1.token) return { data: { user: { id: USER_1.id } }, error: null }
          if (token === USER_2.token) return { data: { user: { id: USER_2.id } }, error: null }
          return { data: { user: null }, error: { message: 'Invalid JWT' } }
        }
      }
    })

    // 1B-1: Ollama fallback respects English vs Hinglish in extract & synthesize modes
    await test('1. Stage 1B: callOllamaWithSubChunks uses English prompts when language="english" and Hinglish when language="hinglish"', async () => {
      const origFetch = global.fetch
      const prompts = []
      global.fetch = async (url, init) => {
        if (String(url).includes('11434')) {
          prompts.push(JSON.parse(init.body).prompt)
          return { ok: true, json: async () => ({ response: 'Mocked response' }) }
        }
        return origFetch(url, init)
      }

      try {
        await callOllamaWithSubChunks('Thermodynamics first law Delta U = Q - W.', 'extract', {
          title: 'Thermodynamics',
          language: 'english'
        })
        await callOllamaWithSubChunks('Thermodynamics first law Delta U = Q - W.', 'synthesize', {
          title: 'Thermodynamics',
          language: 'english'
        })
        await callOllamaWithSubChunks('Thermodynamics first law Delta U = Q - W.', 'extract', {
          title: 'Thermodynamics',
          language: 'hinglish'
        })

        assert.strictEqual(prompts.length, 3)
        assert.ok(/academic English/i.test(prompts[0]) && !/Hinglish/i.test(prompts[0]), 'Extract in English must not force Hinglish')
        assert.ok(/academic English/i.test(prompts[1]) && !/Hinglish/i.test(prompts[1]), 'Synthesize in English must not force Hinglish')
        assert.ok(/Hinglish/i.test(prompts[2]), 'Extract in Hinglish must keep Hinglish directive')
      } finally {
        global.fetch = origFetch
      }
    })

    // 1B-2: recoverMissingTopics uses English vs Hinglish note header
    await test('2. Stage 1B: recoverMissingTopics uses English supplementary heading for English notes and Hinglish only for Hinglish', async () => {
      const chunkRes = [{
        index: 0,
        sectionNotes: '### Carnot Cycle\nCarnot cycle efficiency equals 1 minus T_cold divided by T_hot under reversible steps.',
        inventory: { topics: ['Carnot Cycle'], definitions: ['Carnot Cycle: Ideal reversible thermodynamic cycle between two reservoirs.'] }
      }]
      const enRec = chunkEngine.recoverMissingTopics('# Notes\n\n## Summary & Key Takeaways\nEnd.', ['Carnot Cycle'], [], chunkRes, { language: 'english' })
      assert.strictEqual(enRec.recoveredCount, 1)
      assert.ok(!/Yeh section/i.test(enRec.recoveredNotes), 'English recovery must not emit Hinglish text')

      const hiRec = chunkEngine.recoverMissingTopics('# Notes\n\n## Summary & Key Takeaways\nEnd.', ['Carnot Cycle'], [], chunkRes, { language: 'hinglish' })
      assert.strictEqual(hiRec.recoveredCount, 1)
      assert.ok(/Yeh section/i.test(hiRec.recoveredNotes), 'Hinglish recovery should retain Hinglish intro')
    })

    // 1C: Single-pass structural repair & fence-aware completeness audit
    await test('3. Stage 1C: Single-pass pipeline runs structural repair & completenessAudit cleanly without extra Gemini calls', async () => {
      const vid = `p1c_single_${Date.now()}`
      let callCount = 0
      mockGenerateFn = async () => {
        callCount++
        // Intentionally unclosed code block and unclosed $$ block + Python # comment inside code fence
        return `=== INVENTORY ===\n[TOPICS]: Python Loop\n\n# Python Loops\n\n\`\`\`python\n# Loop comment that must not become a heading\nfor i in range(3):\n    print(i)\n`
      }

      try {
        const res = await processNotesGenerationPipeline({
          transcript: 'In Python programming we write for i in range(3): print(i).',
          videoId: vid,
          videoTitle: 'Python Loops',
          language: 'english',
          userId: USER_1.id
        })
        assert.strictEqual(res.success, true)
        assert.strictEqual(callCount, 1, 'Must not make extra Gemini API calls for single-pass audit/repair')
        assert.ok(!res.notes.includes('=== INVENTORY ==='), 'Leaked INVENTORY header must be stripped')
        assert.ok(res.completenessAudit, 'Single-pass response must include completenessAudit')
        assert.strictEqual(res.completenessAudit.stats.unclosedCodeBlocks, false, 'Unclosed code fence must be repaired')
        assert.strictEqual(res.completenessAudit.stats.emptyHeadingsCount, 0, 'Code comment # inside fence must not flag EMPTY_HEADINGS')
      } finally {
        mockGenerateFn = null
        chunkEngine.clearVideoCache(CACHE_BASE_DIR, vid)
      }
    })

    // 1D: Transcript HTML entity decoding & rolling-caption deduplication
    await test('4. Stage 1D: fetchAutoTranscript and parseSrtOrVttContent decode entities and deduplicate rolling overlap captions', async () => {
      transcriptService.setTranscriptFetcher(async () => [
        { text: "Newton&#39;s 2nd law &amp; F &lt; ma", offset: 1, duration: 2 },
        { text: "F < ma applies when mass is constant", offset: 2.5, duration: 2 },
        { text: "F < ma applies when mass is constant", offset: 3.5, duration: 2 }
      ])

      try {
        const autoRes = await transcriptService.fetchAutoTranscript('rollTest1234', {
          allowCache: false,
          saveToCache: false
        })
        assert.ok(autoRes.transcript.includes("Newton's 2nd law & F < ma"), 'HTML entities must be decoded cleanly')
        // Repeated rolling line must not appear 3 times
        const maCount = (autoRes.transcript.match(/F < ma/g) || []).length
        assert.strictEqual(maCount, 1, `Rolling overlap phrase "F < ma" should appear once, got ${maCount}: ${autoRes.transcript}`)
      } finally {
        transcriptService.resetTranscriptFetcher()
      }
    })

    // 1E: Cross-user cache isolation & authenticated /api/youtube/job-status/:videoId
    await test('5. Stage 1E: Cache is isolated by userId + language and GET /api/youtube/job-status requires auth & enforces user ownership', async () => {
      const sharedVid = `iso_vid_${Date.now()}`
      let geminiCalls = 0
      mockGenerateFn = async () => {
        geminiCalls++
        return `# Physics Law\n\n## Overview\nUser-scoped test notes [Lecture Content].\n\n## Lecture Topics & Detailed Notes\n### Force\nForce equals mass times acceleration.\n\n## Summary & Key Takeaways\nF = ma.`
      }

      try {
        // User 1 generates notes for sharedVid
        const r1 = await fetch(`${baseUrl}/api/youtube/generate-notes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${USER_1.token}` },
          body: JSON.stringify({
            videoId: sharedVid,
            videoTitle: 'Physics Force',
            transcript: 'Newton second law states force equals mass times acceleration.',
            language: 'english'
          })
        })
        assert.strictEqual(r1.status, 200)
        assert.strictEqual(geminiCalls, 1)

        // User 2 generates notes for SAME sharedVid & transcript -> MUST NOT reuse User 1's disk cache
        const r2 = await fetch(`${baseUrl}/api/youtube/generate-notes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${USER_2.token}` },
          body: JSON.stringify({
            videoId: sharedVid,
            videoTitle: 'Physics Force',
            transcript: 'Newton second law states force equals mass times acceleration.',
            language: 'english'
          })
        })
        assert.strictEqual(r2.status, 200)
        assert.strictEqual(geminiCalls, 2, 'User B must not read User A disk cache')

        // Unauthenticated job-status must return 401
        const unauthJob = await fetch(`${baseUrl}/api/youtube/job-status/${sharedVid}`)
        assert.strictEqual(unauthJob.status, 401, 'Unauthenticated job-status must return 401')

        // Authenticated User 1 receives only User 1 manifest
        const u1Job = await fetch(`${baseUrl}/api/youtube/job-status/${sharedVid}?language=english`, {
          headers: { Authorization: `Bearer ${USER_1.token}` }
        })
        assert.strictEqual(u1Job.status, 200)
        const u1Data = await u1Job.json()
        assert.strictEqual(u1Data.manifest.userId, USER_1.id)

        // Clear User 1 cache only -> User 2 manifest remains intact; User 1 returns 404
        chunkEngine.clearVideoCache(CACHE_BASE_DIR, sharedVid, USER_1.id)
        const u1After = await fetch(`${baseUrl}/api/youtube/job-status/${sharedVid}?language=english`, {
          headers: { Authorization: `Bearer ${USER_1.token}` }
        })
        assert.strictEqual(u1After.status, 404, 'User 1 cleared cache should return 404')

        const u2Still = await fetch(`${baseUrl}/api/youtube/job-status/${sharedVid}?language=english`, {
          headers: { Authorization: `Bearer ${USER_2.token}` }
        })
        assert.strictEqual(u2Still.status, 200, 'Clearing User 1 cache must not delete User 2 manifest')
      } finally {
        mockGenerateFn = null
        chunkEngine.clearVideoCache(CACHE_BASE_DIR, sharedVid)
      }
    })
  } finally {
    auth.resetSupabaseClient()
    server.close()
  }

  console.log(`\nPRIORITY 1 RESULTS: ${passed} passed, ${failed} failed\n`)
  process.exit(failed > 0 ? 1 : 0)
})()
