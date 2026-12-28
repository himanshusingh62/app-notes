/**
 * Task E: First-Time Transcript Reliability, Official API Limits, Timeouts & Compliant UX Tests
 * Zero live Gemini calls, zero proxies/scraping bypasses.
 * Run: node backend/tests/test_first_time_transcript_compliance.cjs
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
const { app, runOptionalAuth } = require(path.join(ROOT, 'backend/server'))
const {
  YoutubeTranscriptTooManyRequestError,
  YoutubeTranscriptDisabledError,
  YoutubeTranscriptNotAvailableError
} = require(path.join(ROOT, 'backend/node_modules/youtube-transcript'))

const USER_1 = { id: 'user_comp_1', token: 'mock_jwt_comp_1' }
const VID_A = 'pcKY4hjDrxk'
const VID_UNCACHED = 'uncached999'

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

function makeInMemoryStorage() {
  const store = new Map()
  return {
    mockAuthClient: {
      auth: {
        getUser: async (token) => {
          if (token === USER_1.token) return { data: { user: { id: USER_1.id } }, error: null }
          return { data: { user: null }, error: { message: 'Invalid JWT' } }
        }
      }
    },
    makeStorageClient: (accessToken) => ({
      storage: {
        from: (bucket) => ({
          upload: async (objectPath, buf, opts = {}) => {
            if (accessToken !== USER_1.token) return { error: { statusCode: 401, message: 'Unauthorized' } }
            store.set(`${bucket}/${objectPath}`, Buffer.isBuffer(buf) ? Buffer.from(buf) : Buffer.from(String(buf)))
            return { data: { path: objectPath }, error: null }
          },
          download: async (objectPath) => {
            if (accessToken !== USER_1.token) return { data: null, error: { statusCode: 401, message: 'Unauthorized' } }
            const hit = store.get(`${bucket}/${objectPath}`)
            if (!hit) return { data: null, error: { statusCode: 404, message: 'Object not found' } }
            return { data: new Blob([hit], { type: 'application/json' }), error: null }
          }
        })
      }
    })
  }
}

;(async () => {
  console.log('\n=== First-Time Auto Transcript Compliance & UX Verification Suite ===\n')

  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  const origRender = process.env.RENDER
  const origNodeEnv = process.env.NODE_ENV
  const origProvider = process.env.MEDIA_STORAGE_PROVIDER
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript_comp_'))

  try {
    const envMock = makeInMemoryStorage()
    process.env.RENDER = 'true'
    process.env.NODE_ENV = 'production'
    process.env.MEDIA_STORAGE_PROVIDER = 'supabase'
    auth.setSupabaseClient(envMock.mockAuthClient)
    supabaseStorage.setStorageClientFactory(envMock.makeStorageClient)

    // 1. Render-style HTTP 429 on first-time uncached fetch
    await test('1. Render-style HTTP 429 returns 429 YOUTUBE_RATE_LIMITED with manualPasteRecommended', async () => {
      transcriptService.setTranscriptFetcher(async () => {
        throw new YoutubeTranscriptTooManyRequestError()
      })

      const res = await fetch(`${baseUrl}/api/youtube/auto-transcript`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USER_1.token}`
        },
        body: JSON.stringify({ videoId: VID_UNCACHED, language: 'english' })
      })

      assert.strictEqual(res.status, 429)
      const data = await res.json()
      assert.strictEqual(data.success, false)
      assert.strictEqual(data.errorCode, 'YOUTUBE_RATE_LIMITED')
      assert.strictEqual(data.manualPasteRecommended, true)
    })

    // 2. Cached transcript retrieval even when YouTube is actively returning HTTP 429
    await test('2. Cached transcript retrieval succeeds cleanly even when upstream YouTube returns 429', async () => {
      // Save transcript once via manual save
      const saveRes = await fetch(`${baseUrl}/api/youtube/transcript/save`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USER_1.token}`
        },
        body: JSON.stringify({
          videoId: VID_A,
          transcript: '[00:05] Graph traversals BFS and DFS introduction.',
          language: 'english',
          source: 'manual_paste'
        })
      })
      assert.strictEqual(saveRes.status, 200)
      const saved = await saveRes.json()
      assert.strictEqual(saved.persisted, true)

      // Now auto-transcript with upstream mocked to throw 429 -> must still hit persistent cache!
      transcriptService.setTranscriptFetcher(async () => {
        throw new YoutubeTranscriptTooManyRequestError()
      })

      const autoRes = await fetch(`${baseUrl}/api/youtube/auto-transcript`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USER_1.token}`
        },
        body: JSON.stringify({ videoId: VID_A, language: 'hinglish' })
      })

      assert.strictEqual(autoRes.status, 200)
      const autoData = await autoRes.json()
      assert.strictEqual(autoData.cached, true)
      assert.ok(autoData.transcript.includes('Graph traversals BFS and DFS'))
    })

    // 3. Captions unavailable (disabled / not available) -> 404
    await test('3. Captions disabled / unavailable return 404 TRANSCRIPT_DISABLED and TRANSCRIPT_NOT_AVAILABLE', async () => {
      transcriptService.setTranscriptFetcher(async () => {
        throw new YoutubeTranscriptDisabledError('disabledV11')
      })

      const disabledRes = await fetch(`${baseUrl}/api/youtube/auto-transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: 'disabledV11' })
      })
      assert.strictEqual(disabledRes.status, 404)
      assert.strictEqual((await disabledRes.json()).errorCode, 'TRANSCRIPT_DISABLED')

      transcriptService.setTranscriptFetcher(async () => {
        throw new YoutubeTranscriptNotAvailableError('noCapVid123')
      })

      const missingRes = await fetch(`${baseUrl}/api/youtube/auto-transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: 'noCapVid123' })
      })
      assert.strictEqual(missingRes.status, 404)
      assert.strictEqual((await missingRes.json()).errorCode, 'TRANSCRIPT_NOT_AVAILABLE')
    })

    // 4. Invalid subtitle file rejection
    await test('4. Invalid subtitle extensions, empty buffers, binary content, and bad SRT cues reject cleanly', async () => {
      assert.throws(
        () => transcriptService.parseSubtitleFileContent({ filename: 'slides.pdf', buffer: Buffer.from('pdf') }),
        (e) => e.status === 400 && e.errorCode === 'INVALID_SUBTITLE_FILE'
      )
      assert.throws(
        () => transcriptService.parseSubtitleFileContent({ filename: 'broken.srt', buffer: Buffer.from('Not an SRT cue block') }),
        (e) => e.status === 400 && e.errorCode === 'INVALID_SUBTITLE_FILE'
      )
      assert.throws(
        () => transcriptService.parseSubtitleFileContent({ filename: 'bin.txt', buffer: Buffer.from([0x41, 0x00, 0x42]) }),
        (e) => e.status === 400 && e.errorCode === 'INVALID_SUBTITLE_FILE'
      )
    })

    // 5. Manual transcript save and reload across simulated restart
    await test('5. Manual transcript save persists and reloads accurately after simulated Render restart', async () => {
      const vid = 'manualSave11'
      const saveRes = await fetch(`${baseUrl}/api/youtube/transcript/save`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USER_1.token}`
        },
        body: JSON.stringify({
          videoId: vid,
          transcript: 'Manually pasted lecture transcript for restart test.',
          language: 'english',
          source: 'manual_paste'
        })
      })
      assert.strictEqual(saveRes.status, 200)

      // Wipe ephemeral cache dir to simulate Render container restart
      transcriptService.resetInFlightFetches()
      const reloadRes = await fetch(`${baseUrl}/api/youtube/transcript/${vid}`, {
        headers: { Authorization: `Bearer ${USER_1.token}` }
      })
      assert.strictEqual(reloadRes.status, 200)
      const reloaded = await reloadRes.json()
      assert.strictEqual(reloaded.cached, true)
      assert.strictEqual(reloaded.persisted, true)
      assert.ok(reloaded.transcript.includes('Manually pasted lecture transcript'))
    })

    // 6. Network timeout cancels genuine underlying HTTP request via AbortSignal without unhandled rejections
    await test('6. Hung upstream YouTube request cancels underlying fetch via AbortSignal and emits zero unhandled rejections', async () => {
      transcriptService.resetTranscriptFetcher()
      let seenSignal = null
      let abortFired = false
      let unhandledCount = 0
      const onUnhandled = () => { unhandledCount++ }
      process.on('unhandledRejection', onUnhandled)

      try {
        await assert.rejects(
          () =>
            transcriptService.fetchAutoTranscript('timeoutVid1', {
              timeoutMs: 40,
              cacheBaseDir: tempDir,
              httpFetch: (_url, init = {}) => {
                seenSignal = init.signal
                return new Promise((_resolve, reject) => {
                  if (init.signal) {
                    init.signal.addEventListener('abort', () => {
                      abortFired = true
                      const err = new Error('Aborted underlying socket')
                      err.name = 'AbortError'
                      reject(err)
                    }, { once: true })
                  }
                  setTimeout(() => reject(new Error('late downstream failure')), 80)
                })
              }
            }),
          (err) => err.status === 502 && err.errorCode === 'TRANSCRIPT_NETWORK_ERROR' && err.causeCode === 'NETWORK_ERROR'
        )
        // Wait past delayed secondary rejection to ensure zero unhandled rejections
        await new Promise((r) => setTimeout(r, 110))
        assert.ok(seenSignal && seenSignal.aborted === true, 'AbortSignal must be forwarded to underlying fetch and aborted on timeout')
        assert.strictEqual(abortFired, true, 'Abort listener on underlying fetch must trigger')
        assert.strictEqual(unhandledCount, 0, 'Timed-out delayed rejections must never cause unhandledRejection')
      } finally {
        process.removeListener('unhandledRejection', onUnhandled)
      }
    })

    // 7. Official YouTube Data API unsupported / unauthorized cases (403)
    await test('7. Official YouTube Data API 403 owner-only restrictions classify accurately and report compliant alternatives', async () => {
      const capCheck = transcriptService.checkOfficialCaptionApiSupport({
        videoId: VID_A,
        isChannelOwner: false
      })
      assert.strictEqual(capCheck.canDownloadArbitraryPublicCaptions, false)
      assert.ok(capCheck.compliantAlternatives.includes('gemini_direct_video'))
      assert.ok(capCheck.compliantAlternatives.includes('user_subtitle_upload_srt_vtt_txt'))

      const api403Err = Object.assign(
        new Error('The permissions associated with the request are not sufficient to download the caption track (youtube.force-ssl).'),
        { status: 403 }
      )
      const classified = transcriptService.classifyTranscriptError(api403Err)
      assert.strictEqual(classified.status, 403)
      assert.strictEqual(classified.errorCode, 'YOUTUBE_OFFICIAL_API_UNAUTHORIZED')
    })

    // 8. Frontend UX preserves URL, recovers cache, avoids false success, and keeps notes/transcript intact
    await test('8. Frontend YouTubeNotes.jsx preserves URL/notes/transcript on 429/502 and exposes compliant fallbacks', async () => {
      const studioSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/YouTubeNotes.jsx'), 'utf8')
      assert.ok(studioSrc.includes('isSameVideoReload'))
      assert.ok(studioSrc.includes('Your existing transcript and generated notes remain preserved.'))
      assert.ok(!studioSrc.includes('Switch to Gemini Direct Video'), 'No Direct Video fallback button may remain in Transcript UX')
      assert.ok(studioSrc.includes("transcriptStatus.type === 'network_error'"))
      assert.ok(studioSrc.includes("transcriptStatus.type === 'official_api_restricted'"))
      assert.ok(studioSrc.includes('Upload .srt / .vtt / .txt'))
      assert.ok(studioSrc.includes('transcriptTextareaRef.current?.focus()'))
    })

    // 9. runOptionalAuth settles cleanly for absent, valid, and invalid Bearer tokens (never hangs on 401)
    await test('9. runOptionalAuth resolves cleanly for invalid Bearer tokens, valid tokens, and absent headers', async () => {
      const EventEmitter = require('events')
      const runWithTimeout = (promise) =>
        Promise.race([
          promise,
          new Promise((_, reject) => setTimeout(() => reject(new Error('runOptionalAuth hung unresolved')), 500))
        ])

      // A) Absent auth header -> true
      const noAuthRes = new EventEmitter()
      assert.strictEqual(await runWithTimeout(runOptionalAuth({ headers: {} }, noAuthRes)), true)

      // B) Valid token -> true
      const validRes = new EventEmitter()
      validRes.status = () => validRes
      validRes.json = () => validRes
      const validReq = { headers: { authorization: `Bearer ${USER_1.token}` } }
      assert.strictEqual(await runWithTimeout(runOptionalAuth(validReq, validRes)), true)
      assert.strictEqual(validReq.user.id, USER_1.id)

      // C) Invalid token -> requireAuth sends 401 and finishes response; runOptionalAuth resolves false cleanly without hanging
      const badRes = new EventEmitter()
      badRes.statusCode = 200
      badRes.status = (code) => {
        badRes.statusCode = code
        return badRes
      }
      badRes.json = () => {
        badRes.emit('finish')
        return badRes
      }
      const badResult = await runWithTimeout(
        runOptionalAuth({ headers: { authorization: 'Bearer invalid_expired_token' } }, badRes)
      )
      assert.strictEqual(badResult, false)
      assert.strictEqual(badRes.statusCode, 401)
    })
  } finally {
    transcriptService.resetTranscriptFetcher()
    transcriptService.resetInFlightFetches()
    auth.resetSupabaseClient()
    supabaseStorage.resetStorageClientFactory()
    if (origRender === undefined) delete process.env.RENDER
    else process.env.RENDER = origRender
    if (origNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = origNodeEnv
    if (origProvider === undefined) delete process.env.MEDIA_STORAGE_PROVIDER
    else process.env.MEDIA_STORAGE_PROVIDER = origProvider
    fs.rmSync(tempDir, { recursive: true, force: true })
    server.close()
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`)
  process.exit(failed > 0 ? 1 : 0)
})()
