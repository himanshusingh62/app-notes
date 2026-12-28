/**
 * Verification Suite: Gemini Direct Video Temporarily Disabled + Transcript Pipeline Preserved
 * Uses 100% mocked Gemini client and Supabase auth — zero live Gemini quota consumed.
 * Run: node backend/tests/test_direct_video_generation.cjs
 */

const assert = require('assert')
const fs = require('fs')
const http = require('http')
const path = require('path')
const { pathToFileURL } = require('url')

const ROOT = path.resolve(__dirname, '../..')

// Mock @google/genai before requiring backend/server.js to ensure zero live Gemini API calls
const genaiResolved = require.resolve('@google/genai')
let interactionsCallCount = 0
let generateContentCallCount = 0

require.cache[genaiResolved] = {
  id: genaiResolved,
  filename: genaiResolved,
  loaded: true,
  exports: {
    GoogleGenAI: class MockGoogleGenAI {
      constructor() {
        this.models = {
          generateContent: async () => {
            generateContentCallCount++
            return {
              text: '# BFS & DFS Study Notes [00:15]\n\nBreadth-First Search uses a Queue (FIFO) and Depth-First Search uses a Stack (LIFO).'
            }
          }
        }
        this.interactions = {
          create: async () => {
            interactionsCallCount++
            return { id: 'should_not_run', status: 'completed', output_text: 'unexpected' }
          }
        }
      }
    }
  }
}

const auth = require(path.join(ROOT, 'backend/middleware/auth'))
const directVideoService = require(path.join(ROOT, 'backend/services/directVideoService'))
const { app, activeJobs } = require(path.join(ROOT, 'backend/server'))

const VALID_TOKEN = 'mock_supabase_jwt_user_1'
const TEST_VID = 'pcKY4hjDrxk'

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

function makeMockAuthClient() {
  return {
    auth: {
      getUser: async (token) => {
        if (token === VALID_TOKEN) {
          return { data: { user: { id: 'user_direct_1', email: 'student@example.com' } }, error: null }
        }
        return { data: { user: null }, error: { message: 'Invalid JWT' } }
      }
    }
  }
}

;(async () => {
  console.log('\n=== Gemini Direct Video Disabled Verification Suite ===\n')

  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    auth.setSupabaseClient(makeMockAuthClient())

    // 1. Auth enforcement remains active
    await test('1. Unauthenticated Direct Video routes still reject with HTTP 401', async () => {
      for (const endpoint of [
        '/api/youtube/direct-video/estimate',
        '/api/youtube/direct-video/generate',
        '/api/youtube/direct-video/generate-stream'
      ]) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ videoId: TEST_VID, durationSeconds: 1112, language: 'english' })
        })
        assert.strictEqual(res.status, 401, `${endpoint} should require authentication`)
      }
    })

    // 2. All Direct Video backend endpoints reject authenticated requests with DIRECT_VIDEO_DISABLED
    await test('2. Authenticated Direct Video estimate, sync, and SSE routes reject with 503 DIRECT_VIDEO_DISABLED', async () => {
      let factoryCalls = 0
      directVideoService.setDirectVideoClientFactory(() => ({
        interactions: {
          create: async () => {
            factoryCalls++
            return {}
          }
        }
      }))

      for (const endpoint of [
        '/api/youtube/direct-video/estimate',
        '/api/youtube/direct-video/generate',
        '/api/youtube/direct-video/generate-stream'
      ]) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${VALID_TOKEN}`
          },
          body: JSON.stringify({
            videoId: TEST_VID,
            videoTitle: '5.1 Graph Traversals - BFS & DFS',
            durationSeconds: 1112,
            language: 'english'
          })
        })
        assert.strictEqual(res.status, 503, `${endpoint} must return HTTP 503`)
        const data = await res.json()
        assert.strictEqual(data.success, false)
        assert.strictEqual(data.code, 'DIRECT_VIDEO_DISABLED')
      }

      assert.strictEqual(factoryCalls, 0, 'Mock Interactions API must never be called')
      assert.strictEqual(interactionsCallCount, 0, 'GoogleGenAI Interactions API must never be called')
      assert.ok(!activeJobs.has(`direct_${TEST_VID}`), 'No direct_video job must be registered in activeJobs')
    })

    // 3. Service-level guard rejects internal/programmatic calls cleanly
    await test('3. directVideoService programmatic entry points reject with DIRECT_VIDEO_DISABLED', async () => {
      assert.strictEqual(directVideoService.DIRECT_VIDEO_ENABLED, false)
      assert.strictEqual(directVideoService.getDirectVideoConfig().enabled, false)

      assert.throws(
        () => directVideoService.estimateDirectVideoTokens({ durationSeconds: 600 }),
        (err) => err.code === 'DIRECT_VIDEO_DISABLED' && err.status === 503
      )

      assert.throws(
        () => directVideoService.validateDirectVideoRequest({ videoId: TEST_VID, durationSeconds: 600 }),
        (err) => err.code === 'DIRECT_VIDEO_DISABLED' && err.status === 503
      )

      await assert.rejects(
        () =>
          directVideoService.generateNotesFromDirectVideo({
            videoId: TEST_VID,
            durationSeconds: 600,
            client: {
              interactions: {
                create: async () => {
                  interactionsCallCount++
                  return {}
                }
              }
            }
          }),
        (err) => err.code === 'DIRECT_VIDEO_DISABLED' && err.status === 503
      )
      assert.strictEqual(interactionsCallCount, 0)
    })

    // 4. Transcript-based Gemini Study Notes generation remains functional (mocked Gemini)
    await test('4. Transcript-based /api/youtube/generate-notes remains operational with mocked Gemini', async () => {
      const beforeCount = generateContentCallCount
      const res = await fetch(`${baseUrl}/api/youtube/generate-notes`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${VALID_TOKEN}`
        },
        body: JSON.stringify({
          videoId: TEST_VID,
          videoTitle: '5.1 Graph Traversals',
          transcript: '[00:05] BFS uses Queue (FIFO). [00:25] DFS uses Stack (LIFO).',
          language: 'english'
        })
      })
      assert.strictEqual(res.status, 200)
      const data = await res.json()
      assert.strictEqual(data.success, true)
      assert.ok(typeof data.notes === 'string' && data.notes.includes('Breadth-First Search'))
      assert.ok(generateContentCallCount > beforeCount)
    })

    // 5. Frontend backend.js client stubs reject locally with DIRECT_VIDEO_DISABLED
    await test('5. Frontend backend.js Direct Video functions reject immediately without making network requests', async () => {
      const backendClient = await import(pathToFileURL(path.join(ROOT, 'frontend/src/services/backend.js')).href)
      for (const fn of [
        () => backendClient.estimateDirectVideoTokens({ videoId: TEST_VID, durationSeconds: 600 }),
        () => backendClient.generateDirectVideoNotes({ videoId: TEST_VID, durationSeconds: 600 }),
        () => backendClient.generateDirectVideoNotesStream({ videoId: TEST_VID, durationSeconds: 600 })
      ]) {
        await assert.rejects(fn, (err) => err.code === 'DIRECT_VIDEO_DISABLED' && err.status === 503)
      }
    })

    // 6. Frontend YouTubeNotes.jsx disables Direct Video UI & fallback while preserving transcript & saved note display
    await test('6. YouTubeNotes.jsx disables Direct Video selector, removes auto/manual fallback, and preserves Transcript + Saved Notes', async () => {
      const studioSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/YouTubeNotes.jsx'), 'utf8')
      const persistenceSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/services/youtubeNotesPersistence.js'), 'utf8')

      assert.ok(studioSrc.includes("const generationMode = 'transcript'"))
      assert.ok(!studioSrc.includes("setGenerationMode('direct_video')"))
      assert.ok(!studioSrc.includes('estimateDirectVideoTokens('))
      assert.ok(!studioSrc.includes('generateDirectVideoNotes('))
      assert.ok(!studioSrc.includes('generateDirectVideoNotesStream('))
      assert.ok(!studioSrc.includes('Switch to Gemini Direct Video'))
      assert.ok(studioSrc.includes('Temporarily Disabled'))
      assert.ok(studioSrc.includes('Transcript-Based Generation'))
      // Preserves existing saved Direct Video notes display & metadata
      assert.ok(studioSrc.includes("aiMeta.generationMode === 'direct_video'"))
      assert.ok(persistenceSrc.includes("norm === 'direct_video' ? 'direct_video' : 'transcript'"))
    })
  } finally {
    directVideoService.resetDirectVideoClientFactory()
    auth.resetSupabaseClient()
    server.close()
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`)
  process.exit(failed > 0 ? 1 : 0)
})()
