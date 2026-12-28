/**
 * Subject-Aware Study Notes Generation Regression Suite
 * Verifies source-aware & subject-aware prompts prevent irrelevant programming code
 * in non-programming subjects (Chemistry, Biology, Physics, Mathematics) while
 * preserving code generation for actual programming/CS lectures.
 * Uses 100% mocked Gemini client and Supabase auth — zero live Gemini quota consumed.
 *
 * Run: node backend/tests/test_subject_aware_notes_generation.cjs
 */

const assert = require('assert')
const http = require('http')
const path = require('path')

const ROOT = path.resolve(__dirname, '../..')

// Mock @google/genai before requiring server.js so zero live Gemini calls can occur
const genaiResolved = require.resolve('@google/genai')
let capturedPrompts = []
let mockResponseOverride = null

require.cache[genaiResolved] = {
  id: genaiResolved,
  filename: genaiResolved,
  loaded: true,
  exports: {
    GoogleGenAI: class MockGoogleGenAI {
      constructor() {
        this.models = {
          generateContent: async ({ contents }) => {
            const promptText = String(contents || '')
            capturedPrompts.push(promptText)
            if (typeof mockResponseOverride === 'function') {
              return { text: mockResponseOverride(promptText) }
            }
            return {
              text: `# Biomolecules Lecture Notes [00:10]\n\n## Overview\nThis lecture covers pentose sugars, nucleotides, DNA base pairing, and hormone function [Lecture Content].\n\n## Lecture Topics & Detailed Notes\n### Pentose Sugars and Nucleotides [02:30]\nRNA contains D-ribose ($\\text{C}_5\\text{H}_{10}\\text{O}_5$) while DNA contains 2-deoxy-D-ribose ($\\text{C}_5\\text{H}_{10}\\text{O}_4$). A nucleoside combines a pentose sugar with a nitrogenous base via an N-glycosidic bond.\n\n## Summary & Key Takeaways\n| Biomolecule Component | Sugar | Bases |\n|---|---|---|\n| DNA | 2-Deoxyribose | A, G, C, T |\n| RNA | Ribose | A, G, C, U |`
            }
          }
        }
        this.interactions = {
          create: async () => {
            throw new Error('Interactions API must not be invoked')
          }
        }
      }
    }
  }
}

const auth = require(path.join(ROOT, 'backend/middleware/auth'))
const chunkEngine = require(path.join(ROOT, 'backend/services/chunkEngine'))
const directVideoService = require(path.join(ROOT, 'backend/services/directVideoService'))
const {
  app,
  CACHE_BASE_DIR,
  buildSingleChunkMasterPrompt,
  callOllamaWithSubChunks,
  processNotesGenerationPipeline
} = require(path.join(ROOT, 'backend/server'))

const VALID_TOKEN = 'mock_subject_jwt_user_1'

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

function assertPromptBlocksIrrelevantCode(promptText, label) {
  assert.ok(
    /STRICT NON-PROGRAMMING SUBJECT POLICY|DO NOT generate Java, Python/i.test(promptText),
    `${label} must forbid Java/Python code in non-programming subjects`
  )
  assert.ok(
    /NEVER force an \[AI-Generated Example\]|never force an example into every/i.test(promptText),
    `${label} must never force examples into every supplementary topic`
  )
  assert.ok(
    !/provide complete, syntactically correct, working code blocks with language tags \(e\.g\., ```java, ```python\)/i.test(promptText),
    `${label} must not prime non-programming prompts with Java/Python fenced examples`
  )
}

;(async () => {
  console.log('\n=== Subject-Aware Study Notes Generation Regression Suite ===\n')

  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  try {
    auth.setSupabaseClient({
      auth: {
        getUser: async (token) => {
          if (token === VALID_TOKEN) {
            return { data: { user: { id: 'user_subject_1' } }, error: null }
          }
          return { data: { user: null }, error: { message: 'Invalid JWT' } }
        }
      }
    })

    // Test Case 1: Class 12 Chemistry — Biomolecules (including words like "Class 12", "function of hormones", "DNA")
    await test('1. Biomolecules Chemistry: classifies as chemistry, forbids Java/Python code across all prompts & checks mocked HTTP generation', async () => {
      const bioTranscript =
        '[00:05] Welcome to Class 12 Chemistry Biomolecules. Today we study carbohydrates, pentose sugar ribose and deoxyribose, nucleosides, nucleotides, phosphodiester linkage, DNA complementary base pairing (A pairs with T, G pairs with C via hydrogen bonds), and the biological function of hormones and enzymes.'
      const title = 'Class 12 Chemistry: Biomolecules'

      const profile = chunkEngine.analyzeSourceSubjectProfile({ title, text: bioTranscript })
      assert.strictEqual(profile.domain, 'chemistry')
      assert.strictEqual(profile.allowProgrammingCode, false)

      const singlePrompt = buildSingleChunkMasterPrompt(bioTranscript, title, 'english')
      const chunkPrompt = chunkEngine.buildChunkExtractionPrompt(bioTranscript, 0, 2, '', 'english', title)
      const modulePrompt = chunkEngine.buildIntermediateModulePrompt(bioTranscript, 1, 2, 'english', title)
      const synthPrompt = chunkEngine.buildMasterSynthesisPrompt(bioTranscript, title, 'english')
      const dvPrompt = directVideoService.buildDirectVideoPrompt({ videoTitle: title, durationSeconds: 1200, language: 'english' })
      const hinglishPrompt = buildSingleChunkMasterPrompt(bioTranscript, title, 'hinglish')

      for (const [name, prompt] of [
        ['SingleChunkMasterPrompt', singlePrompt],
        ['ChunkExtractionPrompt', chunkPrompt],
        ['IntermediateModulePrompt', modulePrompt],
        ['MasterSynthesisPrompt', synthPrompt],
        ['DirectVideoPrompt', dvPrompt],
        ['HinglishPrompt', hinglishPrompt]
      ]) {
        assertPromptBlocksIrrelevantCode(prompt, name)
      }

      assert.ok(/molecular structures|chemical equations|reaction mechanisms|molecular comparisons/i.test(singlePrompt))
      assert.ok(!/Cross Edges vs\. Back Edges/i.test(singlePrompt), 'Chemistry synthesis summary must not ask for BFS/DFS edge classifications')

      // Verify completeness audit detects leaked PentoseSugar / NucleotideStructure code blocks if returned
      const leakedNotes = `# Biomolecules\n\n### Pentose Sugar [AI Supplementary Explanation]\n\`\`\`python\nclass PentoseSugar:\n    pass\n\`\`\`\n\`\`\`java\npublic class NucleotideStructure {}\n\`\`\``
      const leakAudit = chunkEngine.auditLectureNotesCompleteness(leakedNotes, [], { subjectProfile: profile })
      assert.ok(
        leakAudit.warnings.some((w) => w.type === 'IRRELEVANT_PROGRAMMING_CODE' && w.language === 'python'),
        'Audit must flag unexpected Python code in Chemistry lecture'
      )
      assert.ok(
        leakAudit.warnings.some((w) => w.type === 'IRRELEVANT_PROGRAMMING_CODE' && w.language === 'java'),
        'Audit must flag unexpected Java code in Chemistry lecture'
      )

      // End-to-end mocked HTTP call to /api/youtube/generate-notes
      chunkEngine.clearVideoCache(CACHE_BASE_DIR, 'chemBio1234')
      capturedPrompts = []
      try {
        const res = await fetch(`${baseUrl}/api/youtube/generate-notes`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${VALID_TOKEN}`
          },
          body: JSON.stringify({
            videoId: 'chemBio1234',
            videoTitle: title,
            transcript: bioTranscript,
            language: 'english'
          })
        })
        assert.strictEqual(res.status, 200)
        const data = await res.json()
        assert.strictEqual(data.success, true)
        assert.ok(capturedPrompts.length > 0)
        assertPromptBlocksIrrelevantCode(capturedPrompts[0], 'Live-pipeline mocked prompt')
        assert.ok(!/```(?:python|java)/i.test(data.notes), 'Biomolecules Chemistry notes must contain zero Java/Python code blocks')
      } finally {
        chunkEngine.clearVideoCache(CACHE_BASE_DIR, 'chemBio1234')
      }
    })

    // Test Case 2: Chemical Bonding
    await test('2. Chemical Bonding: classifies as chemistry and prefers molecular structures, Lewis & bonding diagrams without code', async () => {
      const bondingTranscript =
        '[00:10] In Chemical Bonding we explore ionic bonds, covalent bond formation, VSEPR theory, sp3 hybridization in CH4, molecular orbital diagram, resonance, and dipole moment.'
      const title = 'Chemical Bonding and Molecular Structure'

      const profile = chunkEngine.analyzeSourceSubjectProfile({ title, text: bondingTranscript })
      assert.strictEqual(profile.domain, 'chemistry')
      assert.strictEqual(profile.allowProgrammingCode, false)

      const prompt = buildSingleChunkMasterPrompt(bondingTranscript, title, 'english')
      assertPromptBlocksIrrelevantCode(prompt, 'Chemical Bonding prompt')
      assert.ok(/CHEMISTRY SUBJECT PREFERENCES/i.test(prompt))
      assert.ok(/bonding diagrams|molecular comparisons|balanced chemical equations/i.test(prompt))
    })

    // Test Case 3: Biology lecture
    await test('3. Biology lecture: classifies as biology and prefers biological diagrams and processes without code', async () => {
      const biologyTranscript =
        '[00:15] Today in Biology we cover cell membrane transport, photosynthesis light reaction in chloroplast, Calvin cycle, Krebs cycle in mitochondria, and transcription to translation.'
      const title = 'Cell Biology & Cellular Respiration'

      const profile = chunkEngine.analyzeSourceSubjectProfile({ title, text: biologyTranscript })
      assert.strictEqual(profile.domain, 'biology')
      assert.strictEqual(profile.allowProgrammingCode, false)

      const prompt = buildSingleChunkMasterPrompt(biologyTranscript, title, 'english')
      assertPromptBlocksIrrelevantCode(prompt, 'Biology prompt')
      assert.ok(/BIOLOGY SUBJECT PREFERENCES/i.test(prompt))
      assert.ok(/biological pathways|process diagrams/i.test(prompt))
    })

    // Test Case 4: Physics lecture
    await test('4. Physics lecture: classifies as physics and prefers equations, derivations, graphs, and numerical examples without code', async () => {
      const physicsTranscript =
        '[00:10] In Electrostatics and Gauss Law, electric flux Phi equals E dot dA. Using Coulomb law we derive electric field intensity, check wave optics diffraction graphs, and solve numerical capacitance problems.'
      const title = 'Physics: Electrostatics, Gauss Law & Numericals'

      const profile = chunkEngine.analyzeSourceSubjectProfile({ title, text: physicsTranscript })
      assert.strictEqual(profile.domain, 'physics')
      assert.strictEqual(profile.allowProgrammingCode, false)

      const prompt = buildSingleChunkMasterPrompt(physicsTranscript, title, 'english')
      assertPromptBlocksIrrelevantCode(prompt, 'Physics prompt')
      assert.ok(/PHYSICS SUBJECT PREFERENCES/i.test(prompt))
      assert.ok(/LaTeX equations|derivations|SI units|graphs|worked numerical/i.test(prompt))
    })

    // Test Case 5: Mathematics lecture
    await test('5. Mathematics lecture: classifies as mathematics and prefers formulas, derivations, proofs, graphs, and examples without code', async () => {
      const mathTranscript =
        '[00:10] Let us prove Rolle theorem and Lagrange mean value theorem in calculus, evaluate definite integrals, compute eigenvalues of matrices, and solve differential equations.'
      const title = 'Engineering Mathematics: Calculus & Differential Equations'

      const profile = chunkEngine.analyzeSourceSubjectProfile({ title, text: mathTranscript })
      assert.strictEqual(profile.domain, 'mathematics')
      assert.strictEqual(profile.allowProgrammingCode, false)

      const prompt = buildSingleChunkMasterPrompt(mathTranscript, title, 'english')
      assertPromptBlocksIrrelevantCode(prompt, 'Mathematics prompt')
      assert.ok(/MATHEMATICS SUBJECT PREFERENCES/i.test(prompt))
      assert.ok(/theorems|derivations and proofs|graphs|worked numerical/i.test(prompt))
    })

    // Test Case 6: Java programming lecture
    await test('6. Java programming lecture: classifies as computer_science, allows relevant Java code, and works in English & Hinglish', async () => {
      const javaTranscript =
        '[00:12] In this Java programming tutorial we implement Breadth-First Search using ArrayList and Queue in public static void main, print traversal output with System.out.println, and analyze O(V+E) time complexity.'
      const title = 'Java Programming: OOP & BFS Graph Traversal'

      const profile = chunkEngine.analyzeSourceSubjectProfile({ title, text: javaTranscript })
      assert.strictEqual(profile.domain, 'computer_science')
      assert.strictEqual(profile.allowProgrammingCode, true)

      const enPrompt = buildSingleChunkMasterPrompt(javaTranscript, title, 'english')
      const hiPrompt = chunkEngine.buildMasterSynthesisPrompt(javaTranscript, title, 'hinglish')

      assert.ok(/CODE ELIGIBILITY \(SOURCE CONTAINS PROGRAMMING\/CS\)/i.test(enPrompt))
      assert.ok(/```java/.test(enPrompt), 'Java CS lecture prompt should keep Java code guidance')
      assert.ok(/Cross Edges vs\. Back Edges/i.test(hiPrompt), 'CS synthesis prompt should preserve algorithm comparison table guidance')

      const validJavaNotes = `# Java BFS\n\n\`\`\`java\npublic class Main { public static void main(String[] args) { System.out.println("ok"); } }\n\`\`\``
      const audit = chunkEngine.auditLectureNotesCompleteness(validJavaNotes, [], { subjectProfile: profile })
      assert.strictEqual(
        audit.warnings.filter((w) => w.type === 'IRRELEVANT_PROGRAMMING_CODE').length,
        0,
        'Relevant Java code must NOT be flagged in a Java lecture'
      )
    })

    // Test Case 7: Tail-only subject keywords beyond 30,000 chars + generic title "Lecture 4"
    await test('7. Representative sampling detects subject keywords appearing only near the end of a >30,000 char transcript under generic title "Lecture 4"', async () => {
      const genericPadding = 'Welcome everyone to Lecture 4. Let us review the attendance schedule and exam dates carefully before starting today session. '.repeat(350) // ~43,050 chars
      const tailChemistry =
        ' Now turning to Biomolecules: glucose, fructose, pentose sugar ribose, deoxyribose, nucleotides, phosphodiester bond, amino acids, peptide linkage, and covalent bonds.'
      const longTranscript = genericPadding + tailChemistry

      assert.ok(longTranscript.length > 40000, 'Test transcript must exceed 30,000 chars')

      const profile = chunkEngine.analyzeSourceSubjectProfile({
        title: 'Lecture 4',
        text: longTranscript
      })
      assert.strictEqual(profile.domain, 'chemistry', 'Tail Chemistry keywords past 30k chars must classify as chemistry')
      assert.strictEqual(profile.allowProgrammingCode, false)
    })

    // Test Case 8: Multi-chunk >47.5k char Chemistry lecture with generic title "Lecture 4" where Chunk 2 has NO chemistry keywords
    await test('8. Multi-chunk pipeline preserves precomputed Chemistry profile in later keyword-free chunks and synthesis (generic title "Lecture 4")', async () => {
      const chunk1Chem =
        'Today in Class 12 Biomolecules we examine carbohydrates, glucose, fructose, pentose sugars ribose and deoxyribose, nucleotides, phosphodiester bonds, peptide linkage, and chemical bonding. '
      const neutralFill =
        'Students should pay close attention to board diagrams, structural comparisons, definitions, exam revision points, and classroom explanations throughout this unit. '
      // Make Chunk 1 strongly Chemistry (> 25k), then fill past DEFAULT_GEMINI_CHUNK_SIZE (~47,500) so Chunk 2 has zero Chemistry keywords
      const firstHalf = chunk1Chem + neutralFill.repeat(260)
      const secondHalf = 'In this next segment we focus purely on structural comparison points, deficiency disorders, dietary importance, and board exam revision checklists. '.repeat(220)
      const fullTranscript = firstHalf + secondHalf

      const chunkCheck = chunkEngine.createIntelligentChunks(fullTranscript)
      assert.ok(chunkCheck.length >= 2, `Expected >=2 chunks, got ${chunkCheck.length}`)
      const lastChunkProfileWithoutGlobal = chunkEngine.analyzeSourceSubjectProfile({
        title: 'Lecture 4',
        text: chunkCheck[chunkCheck.length - 1].text
      })
      assert.strictEqual(
        lastChunkProfileWithoutGlobal.domain,
        'general',
        'Sanity check: final chunk alone lacks chemistry keywords and would degrade to general without precomputed profile'
      )

      const testVid = `chem_multichunk_${Date.now()}`
      capturedPrompts = []
      mockResponseOverride = (promptText) => {
        if (/Chapter\s+1|Chapter\s+2/i.test(promptText) && /=== SECTION_NOTES ===/i.test(promptText)) {
          return `=== INVENTORY ===\n[TOPICS]: Biomolecules Overview, Hormone Balance\n[DEFINITIONS]: Pentose: Five-carbon sugar\n[FORMULAS]: C5H10O5\n[EXAMPLES]: None\n\n=== SECTION_NOTES ===\n## Chapter 1: Biomolecules\n### Pentose & Hormones\nRibose ($\\text{C}_5\\text{H}_{10}\\text{O}_5$) and regulatory hormones explained [Lecture Content].`
        }
        return `# Lecture 4\n\n## Overview\nComprehensive chemistry notes on biomolecules and regulatory mechanisms [Lecture Content].\n\n## Lecture Topics & Detailed Notes\n### Pentose & Hormones\nDetailed molecular comparison without programming code.\n\n## Summary & Key Takeaways\n| Molecule | Formula |\n|---|---|\n| Ribose | $\\text{C}_5\\text{H}_{10}\\text{O}_5$ |`
      }

      try {
        const result = await processNotesGenerationPipeline({
          transcript: fullTranscript,
          videoId: testVid,
          videoTitle: 'Lecture 4',
          language: 'english'
        })
        assert.strictEqual(result.success, true)
        assert.ok(capturedPrompts.length >= 3, 'Should run >=2 chunk extractions + master synthesis')

        for (let idx = 0; idx < capturedPrompts.length; idx++) {
          const p = capturedPrompts[idx]
          assert.ok(
            /Detected Lecture Subject Domain:\s*CHEMISTRY/i.test(p),
            `Prompt #${idx + 1} (including later keyword-free chunk & synthesis) must keep CHEMISTRY domain`
          )
          assertPromptBlocksIrrelevantCode(p, `Multi-chunk Prompt #${idx + 1}`)
        }
      } finally {
        mockResponseOverride = null
        chunkEngine.clearVideoCache(CACHE_BASE_DIR, testVid)
      }
    })

    // Test Case 9: Ollama fallback extraction & synthesis retain precomputed lecture subject across sub-chunks
    await test('9. callOllamaWithSubChunks retains precomputed lecture subject across keyword-free sub-chunks in both extract and synthesize modes', async () => {
      const origFetch = global.fetch
      const ollamaPrompts = []

      global.fetch = async (url, init) => {
        if (String(url).includes('11434')) {
          const body = JSON.parse(init.body)
          ollamaPrompts.push(body.prompt)
          return {
            ok: true,
            json: async () => ({ response: 'Mocked Hinglish Chemistry sub-chunk notes without any code.' })
          }
        }
        return origFetch(url, init)
      }

      try {
        const chemProfile = chunkEngine.analyzeSourceSubjectProfile({
          title: 'Class 12 Chemistry: Biomolecules',
          text: 'Biomolecules, glucose, ribose, phosphodiester linkage'
        })
        // >5,500 chars split across 2 Ollama sub-chunks where Sub-chunk 2 has NO chemistry keywords
        const sub1 = 'Biomolecules chapter covers glucose and ribose pentose structures. '.repeat(90)
        const sub2 = 'Hormone balance and exam revision tips are discussed here cleanly without repeating subject names. '.repeat(70)
        const combinedText = sub1 + sub2

        await callOllamaWithSubChunks(combinedText, 'extract', {
          title: 'Lecture 4',
          language: 'hinglish',
          subjectProfile: chemProfile
        })
        await callOllamaWithSubChunks(combinedText, 'synthesize', {
          title: 'Lecture 4',
          language: 'hinglish',
          subjectProfile: chemProfile
        })

        assert.ok(ollamaPrompts.length >= 4, `Expected >=4 mocked Ollama prompts, got ${ollamaPrompts.length}`)
        for (let i = 0; i < ollamaPrompts.length; i++) {
          assert.ok(
            /Detected Lecture Subject Domain:\s*CHEMISTRY/i.test(ollamaPrompts[i]),
            `Ollama prompt #${i + 1} must retain CHEMISTRY subject`
          )
          assertPromptBlocksIrrelevantCode(ollamaPrompts[i], `Ollama Prompt #${i + 1}`)
        }
      } finally {
        global.fetch = origFetch
      }
    })
  } finally {
    auth.resetSupabaseClient()
    server.close()
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`)
  process.exit(failed > 0 ? 1 : 0)
})()
