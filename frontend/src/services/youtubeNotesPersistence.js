export function extractVideoIdLoose(input) {
  if (!input || typeof input !== 'string') return null
  const trimmed = input.trim()
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed
  const match = trimmed.match(/(?:youtube\.com\/(?:[^/]+\/.+\/|(?:v|e(?:mbed)?|shorts|live)\/|.*[?&]v=)|youtu\.be\/)([^"&?/\s]{11})/i)
  return match ? match[1] : null
}

export function normalizeSavedLanguage(language) {
  const norm = String(language || 'english').trim().toLowerCase()
  return norm === 'hinglish' ? 'hinglish' : 'english'
}

export function normalizeSavedGenerationMode(mode) {
  const norm = String(mode || 'transcript').trim().toLowerCase()
  return norm === 'direct_video' ? 'direct_video' : 'transcript'
}

export function stripNoteMetadataComments(raw) {
  if (!raw || typeof raw !== 'string') return ''
  return raw
    .replace(/^(?:\s*<!--\s*(?:note_language|generation_mode|youtube_video_id):\s*[^>\n]+\s*-->\s*\n?)+/i, '')
    .trim()
}

export function buildPersistedNoteMarkdown({ notes, language = 'english', generationMode = 'transcript', videoId = null } = {}) {
  if (typeof notes !== 'string' || !notes.trim()) {
    throw new Error('Cannot persist empty study notes.')
  }
  const cleanBody = stripNoteMetadataComments(notes)
  if (!cleanBody) {
    throw new Error('Cannot persist empty study notes.')
  }
  const safeLang = normalizeSavedLanguage(language)
  const safeMode = normalizeSavedGenerationMode(generationMode)
  const headers = [
    `<!-- note_language: ${safeLang} -->`,
    `<!-- generation_mode: ${safeMode} -->`
  ]
  if (videoId && /^[a-zA-Z0-9_-]{6,64}$/.test(String(videoId).trim())) {
    headers.push(`<!-- youtube_video_id: ${String(videoId).trim()} -->`)
  }
  return `${headers.join('\n')}\n${cleanBody}`
}

export function parsePersistedNoteMetadata(rawContent = '', noteRecord = null) {
  const text = typeof rawContent === 'string' ? rawContent : ''
  const langMatch = text.match(/<!--\s*note_language:\s*([a-z]+)\s*-->/i)
  const modeMatch = text.match(/<!--\s*generation_mode:\s*([a-z_]+)\s*-->/i)
  const vidMatch = text.match(/<!--\s*youtube_video_id:\s*([a-zA-Z0-9_-]{6,64})\s*-->/i)

  const titleLower = String(noteRecord?.title || '').toLowerCase()
  const language = langMatch
    ? normalizeSavedLanguage(langMatch[1])
    : titleLower.includes('hinglish')
    ? 'hinglish'
    : 'english'

  const generationMode = modeMatch
    ? normalizeSavedGenerationMode(modeMatch[1])
    : titleLower.includes('direct video')
    ? 'direct_video'
    : 'transcript'

  const videoId =
    (vidMatch && vidMatch[1]) ||
    extractVideoIdLoose(noteRecord?.source_url || '') ||
    null

  return {
    language,
    generationMode,
    videoId,
    rawContent: text,
    cleanMarkdown: stripNoteMetadataComments(text)
  }
}

export function isTranscriptOnlyContentRows(contentRows = []) {
  if (!Array.isArray(contentRows) || contentRows.length === 0) return false
  return contentRows.every((row) => {
    const sectionTitle = String(row?.section_title || '').trim().toLowerCase()
    const body = String(row?.content || '')
    const hasStudyMeta = /<!--\s*(?:note_language|generation_mode):/i.test(body)
    return sectionTitle === 'video transcript' && !hasStudyMeta
  })
}

export function buildStudyNoteTitle({ videoTitle, language = 'english', generationMode = 'transcript' } = {}) {
  const langLabel = normalizeSavedLanguage(language) === 'hinglish' ? 'Hinglish' : 'English'
  const modeLabel = normalizeSavedGenerationMode(generationMode) === 'direct_video' ? 'Direct Video' : 'Transcript'
  const baseTitle = typeof videoTitle === 'string' && videoTitle.trim() ? videoTitle.trim() : 'YouTube Lecture'
  return `${baseTitle} (Study Notes - ${langLabel} • ${modeLabel})`
}

export async function saveGeneratedStudyNote({
  supabaseClient,
  videoId = null,
  sourceUrl = '',
  videoTitle = '',
  notes = '',
  language = 'english',
  generationMode = 'transcript'
} = {}) {
  if (!supabaseClient) {
    throw new Error('Supabase client is unavailable.')
  }
  const safeLang = normalizeSavedLanguage(language)
  const safeMode = normalizeSavedGenerationMode(generationMode)
  const taggedMarkdown = buildPersistedNoteMarkdown({
    notes,
    language: safeLang,
    generationMode: safeMode,
    videoId
  })

  const { data: authData, error: userError } = await supabaseClient.auth.getUser()
  const user = authData?.user
  if (userError || !user) {
    throw new Error('Please login to save notes.')
  }

  const canonicalUrl =
    (typeof sourceUrl === 'string' && sourceUrl.trim()) ||
    (videoId ? `https://www.youtube.com/watch?v=${videoId}` : '')

  const langLabel = safeLang === 'hinglish' ? 'Hinglish' : 'English'
  const modeLabel = safeMode === 'direct_video' ? 'Direct Video' : 'Transcript'
  const noteTitle = buildStudyNoteTitle({ videoTitle, language: safeLang, generationMode: safeMode })

  const { data: note, error: noteError } = await supabaseClient
    .from('notes')
    .insert({
      user_id: user.id,
      title: noteTitle,
      source_type: 'youtube',
      source_url: canonicalUrl,
      category: 'Study',
      status: 'completed'
    })
    .select('id, title, source_type, source_url, created_at')
    .single()

  if (noteError) {
    throw Object.assign(new Error(noteError.message || 'Failed to create study note record.'), noteError)
  }
  if (!note?.id) {
    throw new Error('Supabase failed to return created note ID.')
  }

  const { error: contentError } = await supabaseClient.from('note_contents').insert({
    note_id: note.id,
    content_type: 'text',
    section_title: `AI Study Notes (${langLabel} • ${modeLabel})`,
    content: taggedMarkdown,
    section_order: 1
  })

  if (contentError) {
    // Roll back orphaned parent note row so library never stores blank notes
    try {
      await supabaseClient
        .from('notes')
        .delete()
        .eq('id', note.id)
        .eq('user_id', user.id)
    } catch (_) {}
    throw Object.assign(new Error(contentError.message || 'Failed to persist study note content.'), contentError)
  }

  return {
    noteId: note.id,
    title: note.title || noteTitle,
    createdAt: note.created_at || new Date().toISOString(),
    sourceUrl: canonicalUrl,
    videoId: videoId || extractVideoIdLoose(canonicalUrl),
    language: safeLang,
    generationMode: safeMode,
    content: taggedMarkdown,
    cleanMarkdown: stripNoteMetadataComments(taggedMarkdown)
  }
}

export async function loadSavedStudyNotesForVideo({ supabaseClient, videoId } = {}) {
  const normalizedVid = extractVideoIdLoose(videoId)
  if (!supabaseClient || !normalizedVid) return []

  const { data: authData, error: userError } = await supabaseClient.auth.getUser()
  const user = authData?.user
  if (userError || !user) return []

  const { data: noteRows, error: notesError } = await supabaseClient
    .from('notes')
    .select('*')
    .eq('user_id', user.id)
    .eq('source_type', 'youtube')
    .order('created_at', { ascending: false })

  if (notesError || !Array.isArray(noteRows) || noteRows.length === 0) {
    return []
  }

  const matchingNotes = noteRows.filter(
    (n) => extractVideoIdLoose(n?.source_url || '') === normalizedVid || n?.youtube_id === normalizedVid
  )
  if (matchingNotes.length === 0) return []

  const noteIds = matchingNotes.map((n) => n.id).filter(Boolean)
  const { data: contentRows, error: contentError } = await supabaseClient
    .from('note_contents')
    .select('*')
    .in('note_id', noteIds)
    .eq('content_type', 'text')
    .order('section_order', { ascending: true })

  if (contentError || !Array.isArray(contentRows) || contentRows.length === 0) {
    return []
  }

  const groupedByNoteId = new Map()
  for (const row of contentRows) {
    if (!row?.note_id) continue
    if (!groupedByNoteId.has(row.note_id)) groupedByNoteId.set(row.note_id, [])
    groupedByNoteId.get(row.note_id).push(row)
  }

  const savedNotes = []
  for (const noteRow of matchingNotes) {
    const rows = groupedByNoteId.get(noteRow.id) || []
    if (rows.length === 0 || isTranscriptOnlyContentRows(rows)) continue

    const combinedText = rows
      .filter((r) => String(r?.section_title || '').trim().toLowerCase() !== 'video transcript' || /<!--\s*(?:note_language|generation_mode):/i.test(String(r?.content || '')))
      .map((r) => String(r?.content || '').trim())
      .filter(Boolean)
      .join('\n\n')
      .trim()

    if (!combinedText) continue

    const parsedMeta = parsePersistedNoteMetadata(combinedText, noteRow)
    savedNotes.push({
      noteId: noteRow.id,
      title: noteRow.title,
      createdAt: noteRow.created_at,
      sourceUrl: noteRow.source_url,
      videoId: parsedMeta.videoId || normalizedVid,
      language: parsedMeta.language,
      generationMode: parsedMeta.generationMode,
      content: parsedMeta.rawContent,
      cleanMarkdown: parsedMeta.cleanMarkdown
    })
  }

  return savedNotes
}
