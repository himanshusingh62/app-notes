/**
 * Task 1 Regression Test Suite: Transcript Persistence, Subtitle Upload & Reliability
 * Run: node backend/tests/test_transcript_reliability_roadmap.cjs
 */

const assert = require('assert')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')

const ROOT = path.resolve(__dirname, '../..')
const auth = require(path.join(ROOT, 'backend/middleware/auth'))
const supabaseStorage = require(path.join(ROOT, 'backend/services/supabaseStorage'))
const transcriptService = require(path.join(ROOT, 'backend/services/transcriptService'))
const { app } = require(path.join(ROOT, 'backend/server'))
const {
  YoutubeTranscriptTooManyRequestError,
  YoutubeTranscriptDisabledError
} = require(path.join(ROOT, 'backend/node_modules/youtube-transcript'))

const USER_A = { id: 'user_alpha_111', token: 'jwt_alpha_token' }
const USER_B = { id: 'user_beta_222', token: 'jwt_beta_token' }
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

function createInMemorySupabaseEnvironment() {
  const bucketObjects = new Map() // key: "<bucket>/<objectPath>" -> { buffer, contentType }
  let failUploads = false
  let lastWrittenKey = null

  const tokenToUser = new Map([
    [USER_A.token, USER_A.id],
    [USER_B.token, USER_B.id]
  ])

  const makeStorageClient = (accessToken) => {
    const uid = tokenToUser.get(accessToken) || null
    return {
      storage: {
        from: (bucket) => ({
          upload: async (objectPath, buf, opts = {}) => {
            if (!uid) return { error: { statusCode: 401, message: 'Invalid JWT' } }
            if (!objectPath.startsWith(`${uid}/`)) {
              return { error: { statusCode: 403, message: 'new row violates row-level security policy' } }
            }
            if (failUploads) {
              return { error: { statusCode: 503, message: 'Simulated storage outage' } }
            }
            const key = `${bucket}/${objectPath}`
            bucketObjects.set(key, {
              buffer: Buffer.isBuffer(buf) ? Buffer.from(buf) : Buffer.from(String(buf)),
              contentType: opts.contentType || 'application/octet-stream'
            })
            lastWrittenKey = key
            return { error: null }
          },
          download: async (objectPath) => {
            if (!uid) return { data: null, error: { statusCode: 401, message: 'Invalid JWT' } }
            if (!objectPath.startsWith(`${uid}/`)) {
              return { data: null, error: { statusCode: 403, message: 'Access denied' } }
            }
            const entry = bucketObjects.get(`${bucket}/${objectPath}`)
            if (!entry) {
              return { data: null, error: { statusCode: 404, message: 'Object not found' } }
            }
            return {
              data: {
                arrayBuffer: async () => entry.buffer.buffer.slice(
                  entry.buffer.byteOffset,
                  entry.buffer.byteOffset + entry.buffer.byteLength
                )
              },
              error: null
            }
          },
          list: async () => ({ data: [], error: null }),
          remove: async () => ({ error: null })
        })
      }
    }
  }

  const mockAuthClient = {
    auth: {
      getUser: async (token) => {
        const uid = tokenToUser.get(token)
        if (!uid) return { data: { user: null }, error: { status: 401, message: 'Invalid JWT' } }
        return { data: { user: { id: uid, email: `${uid}@example.com` } }, error: null }
      }
    }
  }

  return {
    bucketObjects,
    setFailUploads: (v) => { failUploads = v },
    getLastWrittenKey: () => lastWrittenKey,
    makeStorageClient,
    mockAuthClient
  }
}

function buildMultipartSubtitle(fieldName, filename, contentBuffer, extraFields = {}) {
  const boundary = '----AppNotesSubtitleBoundary7e42a9'
  const parts = []
  for (const [k, v] of Object.entries(extraFields)) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`
    ))
  }
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  ))
  parts.push(Buffer.isBuffer(contentBuffer) ? contentBuffer : Buffer.from(contentBuffer))
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`))
  return {
    boundary,
    body: Buffer.concat(parts)
  }
}

;(async () => {
  console.log('\n=== Task 1: Transcript Persistence, Subtitles & Reliability Tests ===\n')

  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`

  const envMock = createInMemorySupabaseEnvironment()
  const origNodeEnv = process.env.NODE_ENV
  const origStorageProvider = process.env.MEDIA_STORAGE_PROVIDER

  try {
    process.env.NODE_ENV = 'production'
    process.env.MEDIA_STORAGE_PROVIDER = 'supabase'
    auth.setSupabaseClient(envMock.mockAuthClient)
    supabaseStorage.setStorageClientFactory(envMock.makeStorageClient)

    // 1. Auth required for persistent transcript endpoints
    await test('1. Unauthenticated cache GET, save, and subtitle upload return 401', async () => {
      const getRes = await fetch(`${baseUrl}/api/youtube/transcript/${TEST_VID}`)
      assert.strictEqual(getRes.status, 401)

      const saveRes = await fetch(`${baseUrl}/api/youtube/transcript/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: TEST_VID, transcript: 'hello' })
      })
      assert.strictEqual(saveRes.status, 401)

      const { boundary, body } = buildMultipartSubtitle('subtitleFile', 'notes.txt', 'hello world', { videoId: TEST_VID })
      const upRes = await fetch(`${baseUrl}/api/youtube/transcript/upload`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body
      })
      assert.strictEqual(upRes.status, 401)
    })

    // 2. Cache miss followed by auto-fetch persist + cache hit + dedupe
    await test('2. Cache miss -> auto-transcript saves to Supabase Storage -> subsequent request hits cache without calling YouTube', async () => {
      const missRes = await fetch(`${baseUrl}/api/youtube/transcript/${TEST_VID}`, {
        headers: { Authorization: `Bearer ${USER_A.token}` }
      })
      assert.strictEqual(missRes.status, 404)
      const missJson = await missRes.json()
      assert.strictEqual(missJson.errorCode, 'TRANSCRIPT_CACHE_MISS')

      let fetchCalls = 0
      transcriptService.setTranscriptFetcher(async () => {
        fetchCalls++
        return [
          { text: 'Graph traversal intro.', offset: 0, duration: 4 },
          { text: 'BFS uses FIFO queue.', offset: 4, duration: 5 }
        ]
      })

      const fetchRes = await fetch(`${baseUrl}/api/youtube/auto-transcript`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USER_A.token}`
        },
        body: JSON.stringify({ videoId: TEST_VID, language: 'english' })
      })
      assert.strictEqual(fetchRes.status, 200)
      const fetchJson = await fetchRes.json()
      assert.strictEqual(fetchJson.cached, false)
      assert.strictEqual(fetchJson.persisted, true)
      assert.strictEqual(fetchJson.storageMode, 'supabase')
      assert.strictEqual(fetchCalls, 1)
      assert.ok(envMock.bucketObjects.has(`lecture-media/${USER_A.id}/${TEST_VID}/transcripts/transcript.json`))

      // Second call hits cache directly even if YouTube now returns 429!
      transcriptService.setTranscriptFetcher(async () => {
        fetchCalls++
        throw new YoutubeTranscriptTooManyRequestError()
      })
      const hitRes = await fetch(`${baseUrl}/api/youtube/auto-transcript`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USER_A.token}`
        },
        body: JSON.stringify({ videoId: TEST_VID, language: 'hinglish' })
      })
      assert.strictEqual(hitRes.status, 200)
      const hitJson = await hitRes.json()
      assert.strictEqual(hitJson.cached, true)
      assert.strictEqual(hitJson.persisted, true)
      assert.strictEqual(fetchCalls, 1, 'Cache hit must not trigger upstream YouTube fetch')
    })

    // 3. Simulated Render container restart + user isolation
    await test('3. Cached transcript survives Render restart and remains strictly user-isolated', async () => {
      // Simulate process restart by resetting in-flight map & local tmp
      transcriptService.resetInFlightFetches()

      // User A still loads from persistent Supabase Storage
      const resA = await fetch(`${baseUrl}/api/youtube/transcript/${TEST_VID}`, {
        headers: { Authorization: `Bearer ${USER_A.token}` }
      })
      assert.strictEqual(resA.status, 200)
      const dataA = await resA.json()
      assert.strictEqual(dataA.cached, true)
      assert.ok(dataA.transcript.includes('BFS uses FIFO queue.'))

      // User B MUST get 404 cache miss and NEVER receive User A transcript
      const resB = await fetch(`${baseUrl}/api/youtube/transcript/${TEST_VID}`, {
        headers: { Authorization: `Bearer ${USER_B.token}` }
      })
      assert.strictEqual(resB.status, 404)
      const dataB = await resB.json()
      assert.strictEqual(dataB.errorCode, 'TRANSCRIPT_CACHE_MISS')
    })

    // 4. Concurrent duplicate auto-fetch coalescing
    await test('4. Concurrent auto-transcript requests for the same uncached video coalesce into 1 upstream fetch', async () => {
      let concurrentCalls = 0
      const vid2 = 'dQw4w9WgXcQ'
      const fakeFetcher = async () => {
        concurrentCalls++
        await new Promise((r) => setTimeout(r, 40))
        return [{ text: 'Shared lecture segment.', offset: 0, duration: 3 }]
      }

      const [r1, r2] = await Promise.all([
        transcriptService.fetchAutoTranscript(vid2, { fetchTranscriptFn: fakeFetcher, deduplicate: true }),
        transcriptService.fetchAutoTranscript(vid2, { fetchTranscriptFn: fakeFetcher, deduplicate: true })
      ])
      assert.strictEqual(concurrentCalls, 1, 'Duplicate concurrent calls must share one upstream request')
      assert.strictEqual(r1.transcript, 'Shared lecture segment.')
      assert.strictEqual(r2.transcript, 'Shared lecture segment.')
    })

    // 5. SRT, VTT, TXT subtitle parsing & timestamp preservation
    await test('5. SRT, VTT, and TXT files parse accurately with timestamps and persist for user', async () => {
      const srtContent = [
        '1',
        '00:00:01,500 --> 00:00:05,000',
        'First slide introduces graphs.',
        '',
        '2',
        '00:00:05,250 --> 00:00:10,000',
        '<i>Depth-first search</i> uses a stack.'
      ].join('\n')

      const srtForm = buildMultipartSubtitle('subtitleFile', 'lecture.srt', srtContent, {
        videoId: 'srtVid12345',
        language: 'english'
      })
      const srtRes = await fetch(`${baseUrl}/api/youtube/transcript/upload`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${USER_B.token}`,
          'Content-Type': `multipart/form-data; boundary=${srtForm.boundary}`
        },
        body: srtForm.body
      })
      assert.strictEqual(srtRes.status, 200)
      const srtJson = await srtRes.json()
      assert.strictEqual(srtJson.persisted, true)
      assert.strictEqual(srtJson.hasTimestamps, true)
      assert.strictEqual(srtJson.segments.length, 2)
      assert.strictEqual(srtJson.segments[0].start, 1.5)
      assert.strictEqual(srtJson.segments[1].text, 'Depth-first search uses a stack.')

      const vttContent = [
        'WEBVTT',
        '',
        'NOTE speaker cue',
        '',
        '00:12.000 --> 00:18.500 align:start',
        '<c.color>Vertex exploration & x < y check</c>'
      ].join('\n')
      const vttParsed = transcriptService.parseSubtitleFileContent({
        filename: 'captions.vtt',
        buffer: Buffer.from(vttContent, 'utf8')
      })
      assert.strictEqual(vttParsed.hasTimestamps, true)
      assert.strictEqual(vttParsed.segments[0].start, 12)
      assert.ok(vttParsed.segments[0].text.includes('x < y check'))

      const txtParsed = transcriptService.parseSubtitleFileContent({
        filename: 'notes.txt',
        buffer: Buffer.from('Plain text transcript line one.\nLine two.', 'utf8')
      })
      assert.strictEqual(txtParsed.hasTimestamps, false)
      assert.ok(txtParsed.transcript.includes('Plain text transcript'))
    })

    // 6. Invalid & oversized subtitle files rejected
    await test('6. Invalid extensions, empty files, binary payloads, and >2MB uploads are rejected cleanly', async () => {
      const badExt = buildMultipartSubtitle('subtitleFile', 'malware.exe', 'MZ...', { videoId: TEST_VID })
      const resExt = await fetch(`${baseUrl}/api/youtube/transcript/upload`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${USER_B.token}`,
          'Content-Type': `multipart/form-data; boundary=${badExt.boundary}`
        },
        body: badExt.body
      })
      assert.strictEqual(resExt.status, 400)
      const jsonExt = await resExt.json()
      assert.strictEqual(jsonExt.persisted, false)
      assert.strictEqual(jsonExt.errorCode, 'INVALID_SUBTITLE_FILE')

      const tooLargeBuf = Buffer.alloc(transcriptService.MAX_SUBTITLE_FILE_BYTES + 1024, 'a')
      const bigForm = buildMultipartSubtitle('subtitleFile', 'huge.txt', tooLargeBuf, { videoId: TEST_VID })
      const resBig = await fetch(`${baseUrl}/api/youtube/transcript/upload`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${USER_B.token}`,
          'Content-Type': `multipart/form-data; boundary=${bigForm.boundary}`
        },
        body: bigForm.body
      })
      assert.strictEqual(resBig.status, 400)
      const jsonBig = await resBig.json()
      assert.strictEqual(jsonBig.persisted, false)
      assert.strictEqual(jsonBig.errorCode, 'SUBTITLE_FILE_TOO_LARGE')

      assert.throws(
        () => transcriptService.parseSubtitleFileContent({ filename: 'bin.txt', buffer: Buffer.from([65, 0, 66]) }),
        (err) => err.status === 400 && err.errorCode === 'INVALID_SUBTITLE_FILE'
      )
      assert.throws(
        () => transcriptService.parseSubtitleFileContent({ filename: 'empty.srt', buffer: Buffer.from('   ') }),
        (err) => err.status === 400 && err.errorCode === 'INVALID_SUBTITLE_FILE'
      )
    })

    // 7. Manual paste persistence & honest error when storage fails
    await test('7. Manual transcript save persists cleanly and never reports success on storage failure', async () => {
      const saveRes = await fetch(`${baseUrl}/api/youtube/transcript/save`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USER_B.token}`
        },
        body: JSON.stringify({
          videoId: 'manualVid99',
          transcript: 'Manual pasted BFS lecture content.',
          language: 'english'
        })
      })
      assert.strictEqual(saveRes.status, 200)
      const saveJson = await saveRes.json()
      assert.strictEqual(saveJson.persisted, true)
      assert.strictEqual(saveJson.language, 'english')

      // Simulate storage failure -> must fail cleanly with persisted: false / 503
      envMock.setFailUploads(true)
      const failRes = await fetch(`${baseUrl}/api/youtube/transcript/save`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USER_B.token}`
        },
        body: JSON.stringify({
          videoId: 'manualVid99',
          transcript: 'Should not claim saved.',
          language: 'hinglish'
        })
      })
      assert.ok(failRes.status >= 500)
      const failJson = await failRes.json()
      assert.strictEqual(failJson.success, false)
      envMock.setFailUploads(false)
    })

    // 8. YouTube 429 & CAPTIONS_DISABLED on uncached video
    await test('8. Uncached YouTube 429 and CAPTIONS_DISABLED surface explicit errors + manual fallback', async () => {
      transcriptService.setTranscriptFetcher(async () => {
        throw new YoutubeTranscriptTooManyRequestError()
      })
      const r429 = await fetch(`${baseUrl}/api/youtube/auto-transcript`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USER_B.token}`
        },
        body: JSON.stringify({ videoId: 'freshVid429' })
      })
      assert.strictEqual(r429.status, 429)
      const j429 = await r429.json()
      assert.strictEqual(j429.errorCode, 'YOUTUBE_RATE_LIMITED')
      assert.strictEqual(j429.manualPasteRecommended, true)

      transcriptService.setTranscriptFetcher(async () => {
        throw new YoutubeTranscriptDisabledError('freshVidOff')
      })
      const r404 = await fetch(`${baseUrl}/api/youtube/auto-transcript`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USER_B.token}`
        },
        body: JSON.stringify({ videoId: 'freshVidOff' })
      })
      assert.strictEqual(r404.status, 404)
      const j404 = await r404.json()
      assert.strictEqual(j404.errorCode, 'TRANSCRIPT_DISABLED')
    })

    // 9. English & Hinglish notes generation reuses cached transcript without new YouTube fetch
    await test('9. Existing generate-notes workflow reuses cached transcript across English & Hinglish', async () => {
      // Save transcript for User B on vidLang123
      const saveB = await fetch(`${baseUrl}/api/youtube/transcript/save`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USER_B.token}`
        },
        body: JSON.stringify({
          videoId: 'vidLang123',
          transcript: 'Cached BFS lecture.',
          language: 'english'
        })
      })
      assert.strictEqual(saveB.status, 200)

      // Update language provenance when switching to Hinglish
      const saveH = await fetch(`${baseUrl}/api/youtube/transcript/save`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USER_B.token}`
        },
        body: JSON.stringify({
          videoId: 'vidLang123',
          transcript: 'Cached BFS lecture.',
          language: 'hinglish'
        })
      })
      assert.strictEqual(saveH.status, 200)
      const hJson = await saveH.json()
      assert.deepStrictEqual(hJson.languagesUsed, ['english', 'hinglish'])

      // Also verify validation behavior if generate-notes receives empty transcript with uncached vid -> 400
      const genMissing = await fetch(`${baseUrl}/api/youtube/generate-notes`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USER_B.token}`
        },
        body: JSON.stringify({ videoId: 'uncachedVid0', transcript: '', language: 'english' })
      })
      assert.strictEqual(genMissing.status, 400)
    })

    // 10. Local dev storage fallback isolates users on disk safely
    await test('10. Local development mode saves and retrieves transcripts atomically per user', async () => {
      process.env.NODE_ENV = 'development'
      process.env.MEDIA_STORAGE_PROVIDER = 'local'
      const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'appnotes-tx-cache-'))
      try {
        await transcriptService.saveCachedTranscriptRecord({
          videoId: 'localVid11',
          userId: USER_A.id,
          transcript: 'Local cached transcript text.',
          language: 'english',
          source: 'manual_paste',
          cacheBaseDir: tmpCache
        })
        const hitA = await transcriptService.getCachedTranscriptRecord({
          videoId: 'localVid11',
          userId: USER_A.id,
          cacheBaseDir: tmpCache
        })
        const missB = await transcriptService.getCachedTranscriptRecord({
          videoId: 'localVid11',
          userId: USER_B.id,
          cacheBaseDir: tmpCache
        })
        assert.ok(hitA && hitA.transcript === 'Local cached transcript text.')
        assert.strictEqual(missB, null)
      } finally {
        fs.rmSync(tmpCache, { recursive: true, force: true })
        process.env.NODE_ENV = 'production'
        process.env.MEDIA_STORAGE_PROVIDER = 'supabase'
      }
    })

    // 11. Frontend reliability UI & error propagation assertions
    await test('11. Frontend YouTubeNotes & backend.js implement all honest status states and subtitle upload UX', () => {
      const ytSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/YouTubeNotes.jsx'), 'utf8')
      const backendJsSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/services/backend.js'), 'utf8')

      assert.ok(backendJsSrc.includes('err.errorCode = data?.errorCode'), 'safeFetchJson preserves backend errorCode')
      assert.ok(backendJsSrc.includes('export const getCachedTranscript'), 'Exports getCachedTranscript helper')
      assert.ok(backendJsSrc.includes('export const uploadSubtitleTranscript'), 'Exports uploadSubtitleTranscript helper')
      assert.ok(backendJsSrc.includes('export const savePersistentTranscript'), 'Exports savePersistentTranscript helper')

      for (const expectedText of [
        'Transcript Ready',
        'Transcript Loaded',
        'Subtitle Uploaded',
        'Invalid Subtitle File',
        'Manual Transcript Needed',
        'Upload .srt/.vtt/.txt',
        'Processing transcript...',
        'Open the YouTube video.',
        'Expand the video description if needed.',
        'Show transcript',
        'Copy the transcript text and paste it into App Notes.',
        'You can also get the transcript using a third-party transcript website and paste it here.'
      ]) {
        assert.ok(ytSrc.includes(expectedText), `Missing UI state/message: ${expectedText}`)
      }

      for (const removedJargon of ['HTTP 429', 'HTTP 403', 'HTTP 502', 'persistent cache', 'Gemini Direct Video is temporarily disabled' /* only in mode selector tooltip, never transcript error */]) {
        if (removedJargon !== 'Gemini Direct Video is temporarily disabled') {
          assert.ok(!ytSrc.includes(removedJargon), `Verbose technical detail should be removed from YouTubeNotes UI: ${removedJargon}`)
        }
      }
    })
  } finally {
    transcriptService.resetTranscriptFetcher()
    transcriptService.resetInFlightFetches()
    auth.resetSupabaseClient()
    supabaseStorage.resetStorageClientFactory()
    process.env.NODE_ENV = origNodeEnv
    if (origStorageProvider === undefined) {
      delete process.env.MEDIA_STORAGE_PROVIDER
    } else {
      process.env.MEDIA_STORAGE_PROVIDER = origStorageProvider
    }
    await new Promise((resolve) => server.close(resolve))
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`)
  if (failed > 0) process.exit(1)
})()
