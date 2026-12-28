/**
 * Task 3 End-to-End Regression Suite: Notes Generation -> Streaming -> Supabase Persistence -> Reload Restore
 * Uses mocked Gemini/Interactions & in-memory Supabase relational tables — zero live Gemini quota consumed.
 * Run: node backend/tests/test_notes_end_to_end_pipeline.cjs
 */

const assert = require('assert')
const fs = require('fs')
const http = require('http')
const path = require('path')
const { pathToFileURL } = require('url')

const ROOT = path.resolve(__dirname, '../..')

// Mock @google/genai BEFORE loading backend/server.js so zero live Gemini API quota is consumed
const genaiResolved = require.resolve('@google/genai')
let interactionsCalls = 0
let generateContentCalls = 0
require.cache[genaiResolved] = {
  id: genaiResolved,
  filename: genaiResolved,
  loaded: true,
  exports: {
    GoogleGenAI: class MockGoogleGenAI {
      constructor() {
        this.models = {
          generateContent: async ({ contents }) => {
            generateContentCalls++
            const promptText = String(contents || '')
            if (/topicCoveragePercent|missingTopics|AUDIT/i.test(promptText) && /json/i.test(promptText)) {
              return {
                text: JSON.stringify({
                  topicCoveragePercent: 100,
                  verified: true,
                  missingTopics: []
                })
              }
            }
            if (/hinglish/i.test(promptText)) {
              return {
                text: `# Graph Traversals Hinglish [00:15]\n\nBFS me hum Queue (FIFO) use karte hain aur har node level-wise visit hota hai. Graph traversal ke time visited set maintain kiya jata hai.\n\n## Summary\nQueue (FIFO) for BFS and Stack (LIFO) for DFS.`
              }
            }
            return {
              text: `# Graph Traversals [00:15]\n\nBreadth-First Search uses a Queue (FIFO) to explore vertices level by level while tracking visited nodes.\n\n## Summary\nQueue (FIFO) vs Stack (LIFO).`
            }
          }
        }
        this.interactions = {
          create: async () => {
            interactionsCalls++
            throw new Error('Interactions API must never be called while Direct Video is disabled')
          }
        }
      }
    }
  }
}

const auth = require(path.join(ROOT, 'backend/middleware/auth'))
const directVideoService = require(path.join(ROOT, 'backend/services/directVideoService'))
const { app } = require(path.join(ROOT, 'backend/server'))

const USER_A = { id: 'user_e2e_alpha', token: 'mock_token_alpha' }
const USER_B = { id: 'user_e2e_beta', token: 'mock_token_beta' }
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

/**
 * Relational in-memory Supabase mock with strict user_id RLS simulation and rollback support.
 */
function createMockRelationalSupabase(initialUser = USER_A) {
  let currentUser = initialUser
  let nextId = 1
  const notesTable = []
  const noteContentsTable = []
  let failNextContentsInsert = false

  const api = {
    setUser(user) {
      currentUser = user
    },
    setFailNextContentsInsert(flag) {
      failNextContentsInsert = flag
    },
    getTables() {
      return { notesTable, noteContentsTable }
    },
    auth: {
      getUser: async () => {
        if (!currentUser) return { data: { user: null }, error: { message: 'Not authenticated' } }
        return { data: { user: { id: currentUser.id } }, error: null }
      },
      getSession: async () => {
        if (!currentUser) return { data: { session: null }, error: null }
        return {
          data: {
            session: {
              access_token: currentUser.token,
              expires_at: Math.floor(Date.now() / 1000) + 3600,
              user: { id: currentUser.id }
            }
          },
          error: null
        }
      }
    },
    from(tableName) {
      if (tableName === 'notes') {
        return {
          insert(payload) {
            const row = Array.isArray(payload) ? payload[0] : payload
            const created = {
              id: `note_${nextId++}`,
              created_at: new Date(Date.now() + nextId * 1000).toISOString(),
              ...row
            }
            notesTable.push(created)
            return {
              select() {
                return {
                  single: async () => ({ data: created, error: null })
                }
              }
            }
          },
          select() {
            const filters = []
            let orderCol = null
            let orderAsc = true
            const builder = {
              eq(col, val) {
                filters.push({ col, val })
                return builder
              },
              order(col, opts = {}) {
                orderCol = col
                orderAsc = opts.ascending !== false
                return builder
              },
              then(resolve) {
                let rows = notesTable.filter((r) => {
                  if (currentUser && r.user_id !== currentUser.id) return false
                  return filters.every((f) => r[f.col] === f.val)
                })
                if (orderCol) {
                  rows = [...rows].sort((a, b) => {
                    const av = a[orderCol] || ''
                    const bv = b[orderCol] || ''
                    return orderAsc ? String(av).localeCompare(String(bv)) : String(bv).localeCompare(String(av))
                  })
                }
                return resolve({ data: rows, error: null })
              }
            }
            return builder
          },
          delete() {
            const filters = []
            const builder = {
              eq(col, val) {
                filters.push({ col, val })
                return builder
              },
              then(resolve) {
                for (let i = notesTable.length - 1; i >= 0; i--) {
                  const row = notesTable[i]
                  if (filters.every((f) => row[f.col] === f.val)) {
                    notesTable.splice(i, 1)
                  }
                }
                return resolve({ error: null })
              }
            }
            return builder
          }
        }
      }

      if (tableName === 'note_contents') {
        return {
          async insert(payload) {
            if (failNextContentsInsert) {
              failNextContentsInsert = false
              return { error: { message: 'Simulated note_contents constraint/network failure' } }
            }
            const row = Array.isArray(payload) ? payload[0] : payload
            const created = {
              id: `content_${nextId++}`,
              ...row
            }
            noteContentsTable.push(created)
            return { data: created, error: null }
          },
          select() {
            const eqFilters = []
            let inFilter = null
            let orderCol = null
            let orderAsc = true
            const builder = {
              eq(col, val) {
                eqFilters.push({ col, val })
                return builder
              },
              in(col, vals) {
                inFilter = { col, vals: new Set(vals) }
                return builder
              },
              order(col, opts = {}) {
                orderCol = col
                orderAsc = opts.ascending !== false
                return builder
              },
              then(resolve) {
                let rows = noteContentsTable.filter((r) => {
                  const inOk = !inFilter || inFilter.vals.has(r[inFilter.col])
                  const eqOk = eqFilters.every((f) => r[f.col] === f.val)
                  return inOk && eqOk
                })
                if (orderCol) {
                  rows = [...rows].sort((a, b) => (orderAsc ? (a[orderCol] || 0) - (b[orderCol] || 0) : (b[orderCol] || 0) - (a[orderCol] || 0)))
                }
                return resolve({ data: rows, error: null })
              }
            }
            return builder
          }
        }
      }

      throw new Error(`Unexpected table ${tableName}`)
    }
  }
  return api
}

function makeMockSseResponse(chunks, status = 200) {
  let idx = 0
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'text/event-stream' },
    body: {
      getReader() {
        return {
          async read() {
            if (idx >= chunks.length) return { done: true, value: undefined }
            const chunk = Buffer.from(chunks[idx++], 'utf8')
            return { done: false, value: chunk }
          },
          releaseLock() {}
        }
      }
    }
  }
}

;(async () => {
  console.log('\n=== Task 3: End-to-End Notes Generation -> Persistence -> Display Suite ===\n')

  const persistence = await import(pathToFileURL(path.join(ROOT, 'frontend/src/services/youtubeNotesPersistence.js')).href)
  const backendClient = await import(pathToFileURL(path.join(ROOT, 'frontend/src/services/backend.js')).href)

  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  const dbMock = createMockRelationalSupabase(USER_A)
  backendClient.setAuthClient(dbMock)

  try {
    auth.setSupabaseClient({
      auth: {
        getUser: async (token) => {
          if (token === USER_A.token) return { data: { user: { id: USER_A.id } }, error: null }
          if (token === USER_B.token) return { data: { user: { id: USER_B.id } }, error: null }
          return { data: { user: null }, error: { message: 'Invalid JWT' } }
        }
      }
    })

    // 1. Transcript-Based English & Hinglish over HTTP SSE + legacy saved Direct Video coexistence on reload
    await test('1. Transcript-Based English & Hinglish stream -> extract -> Supabase save -> reload restore preserves versions & legacy Direct Video notes', async () => {
      const sampleTranscript =
        '[00:05] Welcome to Graph Traversals. [00:15] Breadth-First Search uses a Queue FIFO to visit neighbors level by level. [00:45] Depth-First Search uses a Stack LIFO.'
      const sampleSegments = [
        { offset: 5, duration: 10, text: 'Welcome to Graph Traversals.' },
        { offset: 15, duration: 30, text: 'Breadth-First Search uses a Queue FIFO to visit neighbors level by level.' },
        { offset: 45, duration: 25, text: 'Depth-First Search uses a Stack LIFO.' }
      ]

      for (const lang of ['english', 'hinglish']) {
        const res = await fetch(`${baseUrl}/api/youtube/generate-notes-stream`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${USER_A.token}`
          },
          body: JSON.stringify({
            videoId: TEST_VID,
            videoTitle: '5.1 Graph Traversals',
            transcript: sampleTranscript,
            segments: sampleSegments,
            language: lang
          })
        })

        assert.strictEqual(res.status, 200)
        const receivedEvents = []
        const result = await backendClient.parseSseStream(res, {
          onEvent: (t, d) => receivedEvents.push({ t, d })
        })

        assert.ok(result.notes.length > 30)
        assert.strictEqual(result.language, lang)
        assert.ok(receivedEvents.some((e) => e.t === 'completed'))
        assert.ok(generateContentCalls > 0, 'Mocked Gemini transcript pipeline must handle generation')

        const saved = await persistence.saveGeneratedStudyNote({
          supabaseClient: dbMock,
          videoId: TEST_VID,
          sourceUrl: `https://www.youtube.com/watch?v=${TEST_VID}`,
          videoTitle: '5.1 Graph Traversals',
          notes: result.notes,
          language: lang,
          generationMode: 'transcript'
        })
        assert.ok(saved.noteId)
        assert.strictEqual(saved.language, lang)
        assert.strictEqual(saved.generationMode, 'transcript')
      }

      // Existing saved legacy Direct Video note must still restore intact
      await persistence.saveGeneratedStudyNote({
        supabaseClient: dbMock,
        videoId: TEST_VID,
        sourceUrl: `https://www.youtube.com/watch?v=${TEST_VID}`,
        videoTitle: '5.1 Graph Traversals',
        notes: '# Legacy Direct Video Note [00:20]\n\nPreviously saved Direct Video study notes remain accessible.',
        language: 'english',
        generationMode: 'direct_video'
      })

      const restored = await persistence.loadSavedStudyNotesForVideo({
        supabaseClient: dbMock,
        videoId: TEST_VID
      })
      assert.strictEqual(restored.length, 3, 'All saved transcript + legacy direct_video notes must restore after reload')
      assert.ok(restored.some((n) => n.language === 'english' && n.generationMode === 'transcript'))
      assert.ok(restored.some((n) => n.language === 'hinglish' && n.generationMode === 'transcript'))
      assert.ok(restored.some((n) => n.language === 'english' && n.generationMode === 'direct_video'))
      assert.strictEqual(interactionsCalls, 0, 'Direct Video Interactions API must never be called')
    })

    // 2. Previously saved English & Hinglish notes coexist with Transcript exclusion
    await test('2. Saved Direct Video & Transcript notes coexist cleanly on reload (with raw transcript exclusion)', async () => {
      // Save a raw Video Transcript row (must NEVER be mistaken for Study Notes on reload!)
      const { data: txNote } = await dbMock
        .from('notes')
        .insert({
          user_id: USER_A.id,
          title: '5.1 Graph Traversals (Transcript)',
          source_type: 'youtube',
          source_url: `https://youtu.be/${TEST_VID}`,
          category: 'Study',
          status: 'completed'
        })
        .select('id')
        .single()
      await dbMock.from('note_contents').insert({
        note_id: txNote.id,
        content_type: 'text',
        section_title: 'Video Transcript',
        content: 'Raw transcript words without headings or metadata...',
        section_order: 1
      })

      for (const lang of ['english', 'hinglish']) {
        const md =
          lang === 'english'
            ? '# BFS Transcript Notes [01:10]\n\nLevel order traversal explanation in English.'
            : '# BFS Transcript Hinglish [01:10]\n\nLevel order traversal ko Queue se samajhte hain.'

        const saved = await persistence.saveGeneratedStudyNote({
          supabaseClient: dbMock,
          videoId: TEST_VID,
          sourceUrl: `https://youtu.be/${TEST_VID}?t=45`,
          videoTitle: '5.1 Graph Traversals',
          notes: md,
          language: lang,
          generationMode: 'transcript'
        })
        assert.strictEqual(saved.generationMode, 'transcript')
      }

      const restored = await persistence.loadSavedStudyNotesForVideo({
        supabaseClient: dbMock,
        videoId: TEST_VID
      })

      assert.strictEqual(restored.length, 5, 'Should restore all 5 Study Note versions and exclude raw transcript row')
      assert.ok(restored.every((n) => n.cleanMarkdown && !n.cleanMarkdown.includes('Raw transcript words')))
    })

    // 3. CRLF SSE stream normalization & split-frame parsing
    await test('3. parseSseStream parses CRLF (\\r\\n\\r\\n) and split SSE frames accurately', async () => {
      const sseChunks = [
        'event: connected\r\ndata: {"message":"connected"}\r\n\r\nevent: compl',
        'eted\r\ndata: {"notes":"# Title\\n\\nBody","language":"english"}\r\n\r\n'
      ]
      const res = makeMockSseResponse(sseChunks)
      const events = []
      const out = await backendClient.parseSseStream(res, {
        onEvent: (t) => events.push(t)
      })
      assert.strictEqual(out.notes, '# Title\n\nBody')
      assert.deepStrictEqual(events, ['connected', 'completed'])
    })

    // 4. Empty AI completed payload rejection (never marks completed or empties Study Notes!)
    await test('4. Empty AI completed payload throws actionable error and never fires completed callback', async () => {
      const emptyRes = makeMockSseResponse([
        'event: connected\ndata: {"message":"ok"}\n\n',
        'event: completed\ndata: {"notes":"   ","language":"english"}\n\n'
      ])

      const events = []
      await assert.rejects(
        () =>
          backendClient.parseSseStream(emptyRes, {
            onEvent: (t) => events.push(t)
          }),
        /without returning study notes content/i
      )
      assert.ok(!events.includes('completed'), 'Must NEVER emit completed event for empty/whitespace notes')
      assert.ok(events.includes('error'), 'Must emit error event when completed payload has blank notes')
    })

    // 5. Interrupted SSE stream before completed event
    await test('5. Interrupted SSE connection throws explicit disconnect error', async () => {
      const truncatedRes = makeMockSseResponse([
        'event: connected\ndata: {"message":"started"}\n\n',
        'event: chunk_started\ndata: {"chunkIndex":0}\n\n'
      ])

      await assert.rejects(
        () => backendClient.parseSseStream(truncatedRes, {}),
        /SSE stream disconnected unexpectedly before valid study notes/i
      )
    })

    // 6. Backend Direct Video endpoints reject all requests with DIRECT_VIDEO_DISABLED
    await test('6. Direct Video endpoints reject requests with HTTP 503 DIRECT_VIDEO_DISABLED without invoking Gemini', async () => {
      for (const endpoint of [
        '/api/youtube/direct-video/estimate',
        '/api/youtube/direct-video/generate',
        '/api/youtube/direct-video/generate-stream'
      ]) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${USER_A.token}`
          },
          body: JSON.stringify({ videoId: TEST_VID, durationSeconds: 600, language: 'english' })
        })
        assert.strictEqual(res.status, 503, `${endpoint} should return 503`)
        const data = await res.json()
        assert.strictEqual(data.success, false)
        assert.strictEqual(data.code, 'DIRECT_VIDEO_DISABLED')
      }
      assert.strictEqual(interactionsCalls, 0)
    })

    // 7. Supabase note_contents failure rolls back orphan parent row
    await test('7. Supabase save failure on note_contents rolls back orphaned parent notes row', async () => {
      const beforeCount = dbMock.getTables().notesTable.length
      dbMock.setFailNextContentsInsert(true)

      await assert.rejects(
        () =>
          persistence.saveGeneratedStudyNote({
            supabaseClient: dbMock,
            videoId: TEST_VID,
            sourceUrl: `https://www.youtube.com/watch?v=${TEST_VID}`,
            videoTitle: 'Rollback Test',
            notes: '# Heading\n\nValid body text.',
            language: 'english',
            generationMode: 'transcript'
          }),
        /Simulated note_contents constraint/i
      )

      assert.strictEqual(dbMock.getTables().notesTable.length, beforeCount, 'Orphan parent note row must be rolled back')
    })

    // 8. Strict User Isolation across users on reload
    await test('8. User B cannot load User A saved study notes on reload', async () => {
      dbMock.setUser(USER_B)
      const userBNotes = await persistence.loadSavedStudyNotesForVideo({
        supabaseClient: dbMock,
        videoId: TEST_VID
      })
      assert.strictEqual(userBNotes.length, 0, 'User B must see zero notes owned by User A')
      dbMock.setUser(USER_A)
    })

    // 9. StudyNotesViewer & YouTubeNotes UI resilience checks
    await test('9. StudyNotesViewer unwraps outer markdown fences and handles fallback text/loading/regeneration snapshots', async () => {
      const viewerSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/StudyNotesViewer.jsx'), 'utf8')
      const studioSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/YouTubeNotes.jsx'), 'utf8')

      // Verify normalizeNotesMarkdown outer markdown fence unwrap logic cleanly using static + extraction
      const match = viewerSrc.match(/export function normalizeNotesMarkdown\(raw\) \{([\s\S]*?)\n\}/)
      assert.ok(match, 'normalizeNotesMarkdown must exist')
      const normalizeFn = new Function(`return function normalizeNotesMarkdown(raw) {${match[1]}\n}`)()

      const wrapped = '<!-- note_language: english -->\n```markdown\n# Lecture Title\n\nThis paragraph is over forty characters long for test validation.\n```'
      const unwrapped = normalizeFn(wrapped)
      assert.ok(unwrapped.includes('# Lecture Title'), 'Outer markdown fence should be unwrapped')
      assert.ok(!unwrapped.includes('```markdown'), 'Markdown wrapper backticks should be stripped')

      // Verify UI preserves loading indicator, tab state persistence, failure snapshot recovery, and version switcher
      assert.ok(studioSrc.includes('previousNotesSnapshotRef.current'))
      assert.ok(studioSrc.includes('Generating Study Notes...'))
      assert.ok(studioSrc.includes('Saved Versions ({savedNotesList.length})'))
      assert.ok(studioSrc.includes("saveStatus === 'save_failed'"))
      assert.ok(studioSrc.includes('validateAndRestoreVideo'))
      assert.ok(viewerSrc.includes("token.type === 'text'"))
    })

    // 10. Direct Video disabled in UI + unsaved local note protection on same-video reload
    await test('10. YouTubeNotes locks transcript mode, removes Direct Video fallback, and protects save_failed notes', async () => {
      const studioSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/YouTubeNotes.jsx'), 'utf8')

      assert.ok(studioSrc.includes("const generationMode = 'transcript'"), 'generationMode must be locked to transcript')
      assert.ok(!studioSrc.includes("setGenerationMode('direct_video')"), 'UI must not allow switching to direct_video')
      assert.ok(!studioSrc.includes('Switch to Gemini Direct Video'), 'No Direct Video fallback button may remain')

      // Fix 4: validateAndRestoreVideo protects unsaved local notes when saveStatus === 'save_failed'
      const restoreMatch = studioSrc.match(/const validateAndRestoreVideo = async[\s\S]*?\n  \}/)
      assert.ok(restoreMatch, 'validateAndRestoreVideo must exist')
      const restoreBody = restoreMatch[0]
      assert.ok(restoreBody.includes("saveStatus === 'save_failed'"))
      assert.ok(restoreBody.includes('preserveUnsavedNotes'))
      assert.ok(restoreBody.includes('if (!preserveUnsavedNotes)'))
    })
  } finally {
    directVideoService.resetDirectVideoClientFactory()
    auth.resetSupabaseClient()
    backendClient.resetAuthClient()
    server.close()
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`)
  process.exit(failed > 0 ? 1 : 0)
})()
