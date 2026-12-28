import React, { useState, useEffect, useRef } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import * as pdfjsLib from 'pdfjs-dist'
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker
import { jsPDF } from 'jspdf'
import {
  BookOpen,
  Search,
  Filter,
  Plus,
  Upload,
  Download,
  Printer,
  Copy,
  Edit,
  Trash2,
  Pin,
  PinOff,
  Video,
  FileText,
  Clock,
  Sparkles,
  ArrowUpDown,
  MoreVertical,
  X,
  Check,
  AlertCircle,
  FileCheck,
  RotateCcw
} from 'lucide-react'
import { supabase } from '../services/supabase'
import Navbar from '../components/Navbar'
import { Button } from '../components/ui/Button'
import { Badge } from '../components/ui/Badge'
import { Modal } from '../components/ui/Modal'

export function Notes() {
  const navigate = useNavigate()

  // Data state
  const [notes, setNotes] = useState([])
  const [contents, setContents] = useState({})
  const [selectedNotes, setSelectedNotes] = useState([])

  // Search, filter, and sort state
  const [searchTerm, setSearchTerm] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('All')
  const [sourceTypeFilter, setSourceTypeFilter] = useState('All')
  const [sortOrder, setSortOrder] = useState('newest')

  // Operation / Feedback state
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [deletingId, setDeletingId] = useState(null)
  const [error, setError] = useState('')
  const [successMsg, setSuccessMsg] = useState('')

  // Action Menu dropdown state: note.id -> boolean
  const [activeMenuId, setActiveMenuId] = useState(null)

  // Dedicated Note Editor Modal State
  const [isEditorOpen, setIsEditorOpen] = useState(false)
  const [editingNote, setEditingNote] = useState(null) // null = create new, object = edit existing
  const [editorTitle, setEditorTitle] = useState('')
  const [editorCategory, setEditorCategory] = useState('Study')
  const [editorContent, setEditorContent] = useState('')
  const [initialEditorState, setInitialEditorState] = useState({ title: '', category: 'Study', content: '' })
  const [showUnsavedModal, setShowUnsavedModal] = useState(false)

  // Confirmation Modals State
  const [noteToDelete, setNoteToDelete] = useState(null)
  const [showBulkDeleteModal, setShowBulkDeleteModal] = useState(false)

  // Hidden file input ref for import
  const fileInputRef = useRef(null)

  // Close card action menus on external click
  useEffect(() => {
    const handleOutsideClick = (e) => {
      if (!e.target.closest('.card-action-menu')) {
        setActiveMenuId(null)
      }
    }
    document.addEventListener('click', handleOutsideClick)
    return () => document.removeEventListener('click', handleOutsideClick)
  }, [])

  // Clear transient success messages
  useEffect(() => {
    if (successMsg) {
      const timer = setTimeout(() => setSuccessMsg(''), 3000)
      return () => clearTimeout(timer)
    }
  }, [successMsg])

  // Fetch all user notes and text contents
  const fetchNotes = async () => {
    setLoading(true)
    setError('')

    try {
      const { data, error: notesError } = await supabase
        .from('notes')
        .select('*')
        .order('is_pinned', { ascending: false })
        .order('created_at', { ascending: false })

      if (notesError) throw notesError

      setNotes(data || [])

      if (data && data.length > 0) {
        const noteIds = data.map((note) => note.id)

        const { data: contentData, error: contentError } = await supabase
          .from('note_contents')
          .select('*')
          .in('note_id', noteIds)
          .eq('content_type', 'text')

        if (contentError) throw contentError

        const contentMap = {}
        contentData.forEach((item) => {
          if (!contentMap[item.note_id]) {
            contentMap[item.note_id] = item
          }
        })
        setContents(contentMap)
      } else {
        setContents({})
      }
    } catch (err) {
      setError(err.message || 'Failed to load study notes.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchNotes()
  }, [])

  // Filter and sort computation
  const filteredNotes = notes
    .filter((note) => {
      const search = searchTerm.toLowerCase().trim()
      const titleMatch = (note.title || '').toLowerCase().includes(search)
      const contentMatch = (contents[note.id]?.content || '').toLowerCase().includes(search)
      const searchMatch = !search || titleMatch || contentMatch

      const categoryMatch = categoryFilter === 'All' || note.category === categoryFilter

      let sourceMatch = true
      if (sourceTypeFilter === 'youtube') {
        sourceMatch = note.source_type === 'youtube'
      } else if (sourceTypeFilter === 'document') {
        sourceMatch = note.source_type !== 'youtube'
      }

      return searchMatch && categoryMatch && sourceMatch
    })
    .sort((a, b) => {
      // Pins always stay at top
      if (a.is_pinned !== b.is_pinned) {
        return Number(b.is_pinned) - Number(a.is_pinned)
      }

      if (sortOrder === 'oldest') {
        return new Date(a.created_at) - new Date(b.created_at)
      }
      if (sortOrder === 'az') {
        return (a.title || '').localeCompare(b.title || '')
      }
      if (sortOrder === 'za') {
        return (b.title || '').localeCompare(a.title || '')
      }
      // default: newest
      return new Date(b.created_at) - new Date(a.created_at)
    })

  // Lightweight preview extractor (avoids rendering full StudyNotesViewer in cards)
  const getLightweightPreview = (rawContent) => {
    if (!rawContent || typeof rawContent !== 'string') return 'No content added yet.'
    const plainText = rawContent
      .replace(/```[\s\S]*?```/g, '[Code Block]')
      .replace(/\$\$[\s\S]*?\$\$/g, '[Formula]')
      .replace(/^#+\s+/gm, '')
      .replace(/[*_~`>]/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
    return plainText || 'No content added yet.'
  }

  // Formatting dates
  const formatDate = (dateString) => {
    if (!dateString) return 'N/A'
    return new Date(dateString).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    })
  }

  // Bulk Selection Handlers
  const handleSelectNote = (noteId) => {
    setSelectedNotes((prev) =>
      prev.includes(noteId) ? prev.filter((id) => id !== noteId) : [...prev, noteId]
    )
  }

  const handleSelectAll = () => {
    const visibleIds = filteredNotes.map((n) => n.id)
    const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedNotes.includes(id))

    if (allSelected) {
      setSelectedNotes((prev) => prev.filter((id) => !visibleIds.includes(id)))
    } else {
      setSelectedNotes((prev) => [...new Set([...prev, ...visibleIds])])
    }
  }

  // Dedicated Note Editor Handlers
  const openCreateEditor = () => {
    setEditingNote(null)
    setEditorTitle('')
    setEditorCategory('Study')
    setEditorContent('')
    setInitialEditorState({ title: '', category: 'Study', content: '' })
    setError('')
    setIsEditorOpen(true)
  }

  const openEditEditor = (note) => {
    const existingContent = contents[note.id]?.content || ''
    setEditingNote(note)
    setEditorTitle(note.title || '')
    setEditorCategory(note.category || 'Study')
    setEditorContent(existingContent)
    setInitialEditorState({
      title: note.title || '',
      category: note.category || 'Study',
      content: existingContent
    })
    setError('')
    setIsEditorOpen(true)
  }

  const isEditorDirty = () => {
    return (
      editorTitle !== initialEditorState.title ||
      editorCategory !== initialEditorState.category ||
      editorContent !== initialEditorState.content
    )
  }

  const handleEditorCloseRequest = () => {
    if (isEditorDirty()) {
      setShowUnsavedModal(true)
    } else {
      setIsEditorOpen(false)
    }
  }

  const handleSaveEditor = async (e) => {
    e?.preventDefault()

    if (!editorTitle.trim()) {
      setError('Please provide a note title.')
      return
    }

    setSaving(true)
    setError('')

    try {
      const { data: { user }, error: userError } = await supabase.auth.getUser()
      if (userError || !user) throw new Error('Please login to save notes.')

      if (editingNote) {
        // Update existing note
        const { error: updateNoteErr } = await supabase
          .from('notes')
          .update({
            title: editorTitle.trim(),
            category: editorCategory,
            updated_at: new Date().toISOString()
          })
          .eq('id', editingNote.id)

        if (updateNoteErr) throw updateNoteErr

        const existingContentRecord = contents[editingNote.id]
        if (existingContentRecord) {
          const { error: updateContentErr } = await supabase
            .from('note_contents')
            .update({
              content: editorContent.trim(),
              updated_at: new Date().toISOString()
            })
            .eq('id', existingContentRecord.id)

          if (updateContentErr) throw updateContentErr
        } else if (editorContent.trim()) {
          const { error: insertContentErr } = await supabase
            .from('note_contents')
            .insert([
              {
                id: crypto.randomUUID(),
                note_id: editingNote.id,
                content_type: 'text',
                content: editorContent.trim(),
                section_order: 1
              }
            ])

          if (insertContentErr) throw insertContentErr
        }

        setSuccessMsg('Note updated successfully!')
      } else {
        // Create new note
        const { data: newNote, error: createNoteErr } = await supabase
          .from('notes')
          .insert([
            {
              user_id: user.id,
              title: editorTitle.trim(),
              source_type: 'document',
              status: 'completed',
              category: editorCategory
            }
          ])
          .select()
          .single()

        if (createNoteErr) throw createNoteErr

        if (editorContent.trim()) {
          const { error: createContentErr } = await supabase
            .from('note_contents')
            .insert([
              {
                id: crypto.randomUUID(),
                note_id: newNote.id,
                content_type: 'text',
                section_title: 'Note Content',
                content: editorContent.trim(),
                section_order: 1
              }
            ])

          if (createContentErr) throw createContentErr
        }

        setSuccessMsg('New note created successfully!')
      }

      setIsEditorOpen(false)
      await fetchNotes()
    } catch (err) {
      setError(err.message || 'Failed to save note.')
    } finally {
      setSaving(false)
    }
  }

  // Import Notes (.txt or .pdf)
  const handleImportNote = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return

    setError('')
    setSaving(true)

    try {
      let importedContent = ''

      if (file.type === 'text/plain') {
        importedContent = await file.text()
      } else if (file.type === 'application/pdf') {
        const arrayBuffer = await file.arrayBuffer()
        const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise

        for (let i = 1; i <= pdf.numPages; i++) {
          const page = await pdf.getPage(i)
          const textContent = await page.getTextContent()
          importedContent += textContent.items.map((item) => item.str).join(' ') + '\n\n'
        }
      } else {
        throw new Error('Only TXT and PDF files are supported.')
      }

      if (!importedContent.trim()) {
        throw new Error('No readable text found in this file.')
      }

      const { data: { user }, error: userError } = await supabase.auth.getUser()
      if (userError || !user) throw new Error('Please login again.')

      const noteTitle = file.name.replace(/\.[^/.]+$/, '')

      const { data: newNote, error: noteError } = await supabase
        .from('notes')
        .insert([
          {
            user_id: user.id,
            title: noteTitle,
            source_type: 'document',
            status: 'completed',
            category: 'Study'
          }
        ])
        .select()
        .single()

      if (noteError) throw noteError

      const { error: contentError } = await supabase
        .from('note_contents')
        .insert([
          {
            note_id: newNote.id,
            content_type: 'text',
            section_title: 'Imported Content',
            content: importedContent,
            section_order: 1
          }
        ])

      if (contentError) throw contentError

      setSuccessMsg(`Imported "${noteTitle}" successfully!`)
      await fetchNotes()
    } catch (err) {
      setError(err.message || 'Import failed.')
    } finally {
      setSaving(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  // Duplicate Note Action
  const handleDuplicateNote = async (note) => {
    setError('')
    try {
      const { data: { user }, error: userError } = await supabase.auth.getUser()
      if (userError || !user) throw new Error('Please login to duplicate notes.')

      const { data: newNote, error: noteError } = await supabase
        .from('notes')
        .insert({
          user_id: user.id,
          title: `${note.title} (Copy)`,
          source_type: note.source_type || 'document',
          status: note.status || 'completed',
          category: note.category || 'Other'
        })
        .select()
        .single()

      if (noteError) throw noteError

      const existingContent = contents[note.id]
      if (existingContent) {
        const { error: contentError } = await supabase.from('note_contents').insert({
          id: crypto.randomUUID(),
          note_id: newNote.id,
          content_type: 'text',
          content: existingContent.content,
          section_order: 1
        })

        if (contentError) throw contentError
      }

      setSuccessMsg(`Duplicated "${note.title}".`)
      await fetchNotes()
    } catch (err) {
      setError(err.message || 'Failed to duplicate note.')
    }
  }

  // Pin / Unpin Action
  const handlePinNote = async (note) => {
    setError('')
    try {
      const { error: pinErr } = await supabase
        .from('notes')
        .update({
          is_pinned: !note.is_pinned,
          updated_at: new Date().toISOString()
        })
        .eq('id', note.id)

      if (pinErr) throw pinErr
      await fetchNotes()
    } catch (err) {
      setError(err.message || 'Failed to update pin.')
    }
  }

  // Category change directly from menu
  const handleCategoryChange = async (note, newCategory) => {
    setError('')
    try {
      const { error: catErr } = await supabase
        .from('notes')
        .update({ category: newCategory })
        .eq('id', note.id)

      if (catErr) throw catErr
      await fetchNotes()
    } catch (err) {
      setError(err.message || 'Failed to update category.')
    }
  }

  // Delete single note
  const confirmDeleteNote = async () => {
    if (!noteToDelete) return
    setDeletingId(noteToDelete.id)
    setError('')

    try {
      const { error: delErr } = await supabase
        .from('notes')
        .delete()
        .eq('id', noteToDelete.id)

      if (delErr) throw delErr
      setSuccessMsg('Note deleted successfully.')
      setNoteToDelete(null)
      await fetchNotes()
    } catch (err) {
      setError(err.message || 'Failed to delete note.')
    } finally {
      setDeletingId(null)
    }
  }

  // Bulk Delete
  const confirmBulkDelete = async () => {
    if (selectedNotes.length === 0) return
    setError('')

    try {
      const { error: bulkErr } = await supabase
        .from('notes')
        .delete()
        .in('id', selectedNotes)

      if (bulkErr) throw bulkErr

      setSuccessMsg(`Deleted ${selectedNotes.length} notes.`)
      setSelectedNotes([])
      setShowBulkDeleteModal(false)
      await fetchNotes()
    } catch (err) {
      setError(err.message || 'Bulk delete failed.')
    }
  }

  // Bulk Export TXT
  const handleBulkExport = () => {
    if (selectedNotes.length === 0) return

    const exportText = selectedNotes
      .map((noteId, index) => {
        const note = notes.find((n) => n.id === noteId)
        if (!note) return ''
        const content = contents[note.id]?.content || 'No content added.'
        return [
          `${index + 1}. ${note.title}`,
          `Category: ${note.category || 'Other'}`,
          `Created: ${new Date(note.created_at).toLocaleString()}`,
          '',
          'Content:',
          content,
          '',
          '------------------------------',
          ''
        ].join('\n')
      })
      .join('\n')

    const blob = new Blob([exportText], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'selected-notes.txt'
    link.click()
    URL.revokeObjectURL(url)
  }

  // Bulk Export PDF
  const handleBulkExportPDF = () => {
    if (selectedNotes.length === 0) return

    const doc = new jsPDF()
    let y = 20

    doc.setFontSize(18)
    doc.text('My Selected Notes', 15, y)
    y += 15

    selectedNotes.forEach((noteId, index) => {
      const note = notes.find((n) => n.id === noteId)
      if (!note) return

      const content = contents[note.id]?.content || 'No content added.'

      if (y > 250) {
        doc.addPage()
        y = 20
      }

      doc.setFontSize(14)
      doc.text(`${index + 1}. ${note.title}`, 15, y)
      y += 9

      doc.setFontSize(10)
      doc.text(`Category: ${note.category || 'Other'}`, 15, y)
      y += 7

      doc.text(`Created: ${new Date(note.created_at).toLocaleString()}`, 15, y)
      y += 9

      doc.setFontSize(11)
      const lines = doc.splitTextToSize(content, 180)
      lines.forEach((line) => {
        if (y > 275) {
          doc.addPage()
          y = 20
        }
        doc.text(line, 15, y)
        y += 6
      })

      y += 12
    })

    doc.save('selected-notes.pdf')
  }

  // Download Single Note TXT
  const handleExportSingleNote = (note) => {
    const noteContent = contents[note.id]?.content || 'No content added.'
    const text = `Title: ${note.title}\nCreated: ${new Date(note.created_at).toLocaleString()}\nStatus: ${note.status}\nCategory: ${note.category || 'Other'}\n\nContent:\n${noteContent}\n`
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${(note.title || 'note').replace(/[^a-z0-9]/gi, '_')}.txt`
    link.click()
    URL.revokeObjectURL(url)
  }

  // Print Note
  const handlePrintNote = (note) => {
    const content = contents[note.id]?.content || 'No content added.'
    const printWindow = window.open('', '_blank')
    if (!printWindow) {
      alert('Please allow pop-ups to print note.')
      return
    }

    printWindow.document.write(`
      <html>
        <head>
          <title>${note.title}</title>
          <style>
            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 40px; line-height: 1.6; color: #0f172a; }
            h1 { border-bottom: 2px solid #e2e8f0; padding-bottom: 12px; margin-bottom: 8px; }
            .meta { color: #64748b; font-size: 14px; margin-bottom: 24px; }
            .content { white-space: pre-wrap; font-size: 15px; }
          </style>
        </head>
        <body>
          <h1>${note.title}</h1>
          <div class="meta">
            <span>Category: ${note.category || 'Other'}</span> • 
            <span>Created: ${new Date(note.created_at).toLocaleString()}</span>
          </div>
          <div class="content">${content.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div>
        </body>
      </html>
    `)
    printWindow.document.close()
    printWindow.focus()
    printWindow.print()
  }

  // Copy Note Content
  const handleCopyContent = async (noteId) => {
    try {
      const text = contents[noteId]?.content || ''
      await navigator.clipboard.writeText(text)
      setSuccessMsg('Note content copied to clipboard!')
    } catch (err) {
      setError('Unable to copy note content.')
    }
  }

  // Clear all search and filter conditions
  const handleClearFilters = () => {
    setSearchTerm('')
    setCategoryFilter('All')
    setSourceTypeFilter('All')
    setSortOrder('newest')
  }

  const hasActiveFilters =
    Boolean(searchTerm) || categoryFilter !== 'All' || sourceTypeFilter !== 'All' || sortOrder !== 'newest'

  return (
    <div className="space-y-6 antialiased">
      <Navbar />

      {/* Hidden file input for note imports */}
      <input
        type="file"
        ref={fileInputRef}
        accept=".txt,.pdf"
        onChange={handleImportNote}
        className="hidden"
      />

      {/* 1. Academic Library Header */}
      <div className="bg-white rounded-xl border border-slate-200 p-6 sm:p-8 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-5">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
              My Notes
            </h1>
            <Badge variant="primary" size="sm">
              {notes.length} {notes.length === 1 ? 'Note' : 'Notes'}
            </Badge>
          </div>
          <p className="mt-1.5 text-sm text-slate-500 max-w-2xl leading-relaxed">
            Your centralized academic study repository. Search, organize, and review your lecture notes, formula sheets, and study summaries.
          </p>
        </div>

        {/* Header Action Buttons */}
        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <Button
            variant="secondary"
            size="md"
            icon={<Upload className="w-4 h-4" />}
            onClick={() => fileInputRef.current?.click()}
            disabled={saving}
          >
            Import Notes
          </Button>

          <Button
            variant="primary"
            size="md"
            icon={<Plus className="w-4 h-4" />}
            onClick={openCreateEditor}
          >
            Create New Note
          </Button>
        </div>
      </div>

      {/* Feedback Alerts */}
      {error && (
        <div
          role="alert"
          className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs sm:text-sm flex items-start gap-3 shadow-xs"
        >
          <AlertCircle className="w-5 h-5 shrink-0 text-rose-600 mt-0.5" />
          <div className="flex-1">
            <span className="font-semibold">Error: </span>
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => setError('')}
            className="text-rose-500 hover:text-rose-800 p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {successMsg && (
        <div
          role="status"
          className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs sm:text-sm flex items-center justify-between shadow-xs animate-in fade-in"
        >
          <div className="flex items-center gap-2.5">
            <FileCheck className="w-5 h-5 text-emerald-600" />
            <span className="font-medium">{successMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setSuccessMsg('')}
            className="text-emerald-600 hover:text-emerald-900 p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 2. Search, Filter & Sort Controls */}
      <div className="bg-white rounded-xl border border-slate-200 p-4 sm:p-5 shadow-xs space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3">
          {/* Search Input */}
          <div className="lg:col-span-5 relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search notes by title or content..."
              className="w-full bg-slate-50 hover:bg-white focus:bg-white border border-slate-300 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-100 rounded-lg pl-10 pr-9 py-2 text-sm text-slate-900 placeholder:text-slate-400 outline-none transition-all"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-1"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Category Filter */}
          <div className="lg:col-span-3">
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="w-full bg-slate-50 hover:bg-white focus:bg-white border border-slate-300 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-100 rounded-lg px-3 py-2 text-sm text-slate-700 outline-none transition-all"
            >
              <option value="All">All Categories</option>
              <option value="Study">📚 Study</option>
              <option value="Programming">💻 Programming</option>
              <option value="Personal">📝 Personal</option>
              <option value="Ideas">💡 Ideas</option>
              <option value="Other">📁 Other</option>
            </select>
          </div>

          {/* Source Type Filter */}
          <div className="lg:col-span-2">
            <select
              value={sourceTypeFilter}
              onChange={(e) => setSourceTypeFilter(e.target.value)}
              className="w-full bg-slate-50 hover:bg-white focus:bg-white border border-slate-300 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-100 rounded-lg px-3 py-2 text-sm text-slate-700 outline-none transition-all"
            >
              <option value="All">All Sources</option>
              <option value="youtube">YouTube</option>
              <option value="document">Manual / PDF</option>
            </select>
          </div>

          {/* Sort Order */}
          <div className="lg:col-span-2">
            <select
              value={sortOrder}
              onChange={(e) => setSortOrder(e.target.value)}
              className="w-full bg-slate-50 hover:bg-white focus:bg-white border border-slate-300 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-100 rounded-lg px-3 py-2 text-sm text-slate-700 outline-none transition-all"
            >
              <option value="newest">Newest First</option>
              <option value="oldest">Oldest First</option>
              <option value="az">Title A–Z</option>
              <option value="za">Title Z–A</option>
            </select>
          </div>
        </div>

        {/* Active Filters Bar / Results Count */}
        <div className="flex flex-wrap items-center justify-between text-xs text-slate-500 pt-2 border-t border-slate-100">
          <div>
            <span>Showing </span>
            <span className="font-semibold text-slate-800">{filteredNotes.length}</span>
            <span> of </span>
            <span className="font-semibold text-slate-800">{notes.length}</span>
            <span> notes</span>
          </div>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={handleClearFilters}
              className="text-indigo-600 hover:text-indigo-800 font-medium inline-flex items-center gap-1 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset all filters</span>
            </button>
          )}
        </div>
      </div>

      {/* Bulk Selection Action Toolbar */}
      {selectedNotes.length > 0 && (
        <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-3 sm:p-4 shadow-xs flex flex-wrap items-center justify-between gap-3 animate-in fade-in">
          <div className="flex items-center gap-2">
            <Badge variant="primary" size="md">
              {selectedNotes.length} selected
            </Badge>
            <button
              type="button"
              onClick={() => setSelectedNotes([])}
              className="text-xs text-slate-600 hover:text-slate-900 underline ml-2"
            >
              Clear selection
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              icon={<Download className="w-3.5 h-3.5" />}
              onClick={handleBulkExport}
            >
              Export TXT
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={<Download className="w-3.5 h-3.5" />}
              onClick={handleBulkExportPDF}
            >
              Export PDF
            </Button>
            <Button
              variant="danger"
              size="sm"
              icon={<Trash2 className="w-3.5 h-3.5" />}
              onClick={() => setShowBulkDeleteModal(true)}
            >
              Delete Selected
            </Button>
          </div>
        </div>
      )}

      {/* 3. Notes Display Grid */}
      <div className="space-y-4">
        {/* Selection Toggle Control */}
        {filteredNotes.length > 0 && (
          <div className="flex items-center justify-between px-1">
            <button
              type="button"
              onClick={handleSelectAll}
              className="text-xs font-semibold text-indigo-700 hover:text-indigo-900 transition-colors cursor-pointer"
            >
              {filteredNotes.every((n) => selectedNotes.includes(n.id))
                ? 'Deselect All Visible'
                : 'Select All Visible'}
            </button>
          </div>
        )}

        {/* Loading State */}
        {loading ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-16 text-center shadow-xs">
            <div className="inline-block animate-spin rounded-full h-8 w-8 border-2 border-indigo-600 border-t-transparent mb-3" />
            <p className="text-sm font-medium text-slate-600">Loading your academic notes...</p>
          </div>
        ) : notes.length === 0 ? (
          /* Empty State: No Notes */
          <div className="bg-white border border-slate-200 rounded-2xl p-12 sm:p-16 text-center max-w-lg mx-auto shadow-xs space-y-4">
            <div className="inline-flex items-center justify-center h-16 w-16 rounded-2xl bg-indigo-50 text-indigo-700 mx-auto shadow-xs">
              <BookOpen className="w-8 h-8" />
            </div>
            <div>
              <h3 className="text-lg font-bold text-slate-900">Your Study Library is Empty</h3>
              <p className="text-xs sm:text-sm text-slate-500 mt-1.5 leading-relaxed">
                Start capturing your lectures, reading notes, and formulas. You can create a note from scratch, import existing documents, or analyze YouTube videos.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
              <Button
                variant="primary"
                size="md"
                icon={<Plus className="w-4 h-4" />}
                onClick={openCreateEditor}
              >
                Create Your First Note
              </Button>
              <Link to="/youtube-notes">
                <Button
                  variant="secondary"
                  size="md"
                  icon={<Video className="w-4 h-4 text-rose-600" />}
                >
                  Analyze YouTube Lecture
                </Button>
              </Link>
            </div>
          </div>
        ) : filteredNotes.length === 0 ? (
          /* Empty State: No search results */
          <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center max-w-md mx-auto shadow-xs space-y-3">
            <div className="inline-flex items-center justify-center h-12 w-12 rounded-xl bg-slate-100 text-slate-500 mx-auto">
              <Search className="w-6 h-6" />
            </div>
            <h3 className="text-base font-semibold text-slate-900">No matching notes found</h3>
            <p className="text-xs text-slate-500 leading-relaxed">
              We couldn't find any notes matching your current search query or active filter settings.
            </p>
            <div className="pt-2">
              <Button variant="secondary" size="sm" onClick={handleClearFilters}>
                Clear All Filters
              </Button>
            </div>
          </div>
        ) : (
          /* Notes Responsive Card Grid */
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {filteredNotes.map((note) => {
              const previewText = getLightweightPreview(contents[note.id]?.content)
              const isSelected = selectedNotes.includes(note.id)
              const isMenuOpen = activeMenuId === note.id

              return (
                <div
                  key={note.id}
                  className={`group relative bg-white border rounded-xl p-5 shadow-xs hover:shadow-md transition-all flex flex-col justify-between ${
                    note.is_pinned
                      ? 'border-indigo-300 ring-1 ring-indigo-200 bg-linear-to-b from-indigo-50/20 to-white'
                      : 'border-slate-200 hover:border-slate-300'
                  }`}
                >
                  {/* Top Bar: Selection, Badges, Pin & Menu */}
                  <div>
                    <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100">
                      <div className="flex items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => handleSelectNote(note.id)}
                          aria-label={`Select ${note.title}`}
                          className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500 border-slate-300 cursor-pointer"
                        />
                        <Badge
                          variant={note.source_type === 'youtube' ? 'primary' : 'default'}
                          size="sm"
                        >
                          {note.source_type === 'youtube' ? 'YouTube' : (note.category || 'Lecture')}
                        </Badge>
                      </div>

                      <div className="flex items-center gap-1">
                        {/* Pin Button */}
                        <button
                          type="button"
                          onClick={() => handlePinNote(note)}
                          title={note.is_pinned ? 'Unpin note' : 'Pin note to top'}
                          aria-label={note.is_pinned ? 'Unpin note' : 'Pin note'}
                          className={`p-1.5 rounded-md transition-colors cursor-pointer ${
                            note.is_pinned
                              ? 'text-indigo-600 bg-indigo-50 hover:bg-indigo-100'
                              : 'text-slate-400 hover:text-slate-600 hover:bg-slate-100'
                          }`}
                        >
                          {note.is_pinned ? <Pin className="w-3.5 h-3.5 fill-current" /> : <Pin className="w-3.5 h-3.5" />}
                        </button>

                        {/* Card Action Menu Dropdown */}
                        <div className="relative card-action-menu">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              setActiveMenuId(isMenuOpen ? null : note.id)
                            }}
                            aria-label="Note actions menu"
                            className="p-1.5 text-slate-400 hover:text-slate-600 rounded-md hover:bg-slate-100 transition-colors cursor-pointer"
                          >
                            <MoreVertical className="w-4 h-4" />
                          </button>

                          {isMenuOpen && (
                            <div className="absolute right-0 top-full mt-1 w-44 bg-white border border-slate-200 rounded-lg shadow-lg z-20 py-1 text-xs text-slate-700 animate-in fade-in">
                              <button
                                type="button"
                                onClick={() => {
                                  setActiveMenuId(null)
                                  openEditEditor(note)
                                }}
                                className="w-full text-left px-3 py-2 hover:bg-slate-50 flex items-center gap-2 cursor-pointer"
                              >
                                <Edit className="w-3.5 h-3.5 text-slate-500" />
                                <span>Edit Note</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => {
                                  setActiveMenuId(null)
                                  handleCopyContent(note.id)
                                }}
                                className="w-full text-left px-3 py-2 hover:bg-slate-50 flex items-center gap-2 cursor-pointer"
                              >
                                <Copy className="w-3.5 h-3.5 text-slate-500" />
                                <span>Copy Content</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => {
                                  setActiveMenuId(null)
                                  handleDuplicateNote(note)
                                }}
                                className="w-full text-left px-3 py-2 hover:bg-slate-50 flex items-center gap-2 cursor-pointer"
                              >
                                <Sparkles className="w-3.5 h-3.5 text-slate-500" />
                                <span>Duplicate Note</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => {
                                  setActiveMenuId(null)
                                  handleExportSingleNote(note)
                                }}
                                className="w-full text-left px-3 py-2 hover:bg-slate-50 flex items-center gap-2 cursor-pointer"
                              >
                                <Download className="w-3.5 h-3.5 text-slate-500" />
                                <span>Download (.txt)</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => {
                                  setActiveMenuId(null)
                                  handlePrintNote(note)
                                }}
                                className="w-full text-left px-3 py-2 hover:bg-slate-50 flex items-center gap-2 cursor-pointer"
                              >
                                <Printer className="w-3.5 h-3.5 text-slate-500" />
                                <span>Print Note</span>
                              </button>

                              <div className="border-t border-slate-100 my-1" />

                              <button
                                type="button"
                                onClick={() => {
                                  setActiveMenuId(null)
                                  setNoteToDelete(note)
                                }}
                                className="w-full text-left px-3 py-2 hover:bg-rose-50 text-rose-600 flex items-center gap-2 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5 text-rose-500" />
                                <span>Delete Note</span>
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Note Title */}
                    <div className="mt-3">
                      <Link
                        to={`/read-note/${note.id}`}
                        className="text-base font-bold text-slate-900 hover:text-indigo-700 transition-colors line-clamp-2 leading-snug group-hover:underline"
                        title={note.title}
                      >
                        {note.title}
                      </Link>
                    </div>

                    {/* Lightweight Text Preview (2-3 lines) */}
                    <p className="mt-2 text-xs text-slate-500 line-clamp-3 leading-relaxed">
                      {previewText}
                    </p>
                  </div>

                  {/* Card Bottom Meta & Open Reader Action */}
                  <div className="mt-5 pt-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-400">
                    <span className="truncate">{formatDate(note.created_at)}</span>

                    <Link to={`/read-note/${note.id}`}>
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<BookOpen className="w-3.5 h-3.5 text-indigo-700" />}
                        className="text-xs font-semibold"
                      >
                        Read Note
                      </Button>
                    </Link>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* =====================================================================
          PART B: DEDICATED NOTE EDITOR MODAL
         ===================================================================== */}
      <Modal
        isOpen={isEditorOpen}
        onClose={handleEditorCloseRequest}
        title={editingNote ? 'Edit Study Note' : 'Create New Study Note'}
        description={
          editingNote
            ? 'Modify note title, category, and markdown content.'
            : 'Compose a new academic study note with formulas, code, and structured topics.'
        }
        size="xl"
        footer={
          <div className="flex items-center justify-between w-full">
            <div className="text-xs text-slate-400">
              <span>Words: {editorContent.trim() ? editorContent.trim().split(/\s+/).length : 0}</span>
              <span className="mx-2">•</span>
              <span>Chars: {editorContent.length}</span>
            </div>

            <div className="flex items-center gap-2.5">
              <Button
                variant="secondary"
                size="sm"
                onClick={handleEditorCloseRequest}
                disabled={saving}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={handleSaveEditor}
                isLoading={saving}
              >
                {editingNote ? 'Save Changes' : 'Create Note'}
              </Button>
            </div>
          </div>
        }
      >
        <form onSubmit={handleSaveEditor} className="space-y-4 pt-1">
          {/* Note Title */}
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-slate-700 mb-1.5">
              Note Title <span className="text-rose-500">*</span>
            </label>
            <input
              type="text"
              required
              value={editorTitle}
              onChange={(e) => setEditorTitle(e.target.value)}
              placeholder="e.g. Data Structures: Graph Traversal Algorithms"
              className="w-full bg-white border border-slate-300 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-100 rounded-lg px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 outline-none transition-all"
            />
          </div>

          {/* Category Selection */}
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-slate-700 mb-1.5">
              Academic Category
            </label>
            <select
              value={editorCategory}
              onChange={(e) => setEditorCategory(e.target.value)}
              className="w-full bg-white border border-slate-300 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-100 rounded-lg px-3 py-2 text-sm text-slate-800 outline-none transition-all"
            >
              <option value="Study">📚 Study / Academic</option>
              <option value="Programming">💻 Programming / Computer Science</option>
              <option value="Personal">📝 Personal Study Notes</option>
              <option value="Ideas">💡 Research Ideas & Hypotheses</option>
              <option value="Other">📁 General / Other</option>
            </select>
          </div>

          {/* Main Content Textarea */}
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-slate-700 mb-1.5">
              Note Content (Markdown, LaTeX & Code supported)
            </label>
            <textarea
              value={editorContent}
              onChange={(e) => setEditorContent(e.target.value)}
              placeholder="Write your study notes here using Markdown headers, lists, code fences (```), and KaTeX math ($$...$$)..."
              rows={12}
              className="w-full bg-slate-50/50 hover:bg-white focus:bg-white border border-slate-300 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-100 rounded-lg p-3.5 text-sm font-sans text-slate-900 placeholder:text-slate-400 outline-none transition-all resize-y leading-relaxed"
            />
          </div>
        </form>
      </Modal>

      {/* Unsaved Changes Confirmation Modal */}
      <Modal
        isOpen={showUnsavedModal}
        onClose={() => setShowUnsavedModal(false)}
        title="Discard Unsaved Changes?"
        description="You have made edits that have not yet been saved."
        size="sm"
        footer={
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setShowUnsavedModal(false)}
            >
              Keep Editing
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={() => {
                setShowUnsavedModal(false)
                setIsEditorOpen(false)
              }}
            >
              Discard Changes
            </Button>
          </>
        }
      >
        <p className="text-sm text-slate-600">
          Closing the editor now will discard all recent modifications to your note title, category, and content.
        </p>
      </Modal>

      {/* Delete Single Note Confirmation Modal */}
      <Modal
        isOpen={Boolean(noteToDelete)}
        onClose={() => setNoteToDelete(null)}
        title="Confirm Note Deletion"
        description="This action will permanently delete the selected study note."
        size="sm"
        footer={
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setNoteToDelete(null)}
              disabled={Boolean(deletingId)}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={confirmDeleteNote}
              isLoading={Boolean(deletingId)}
            >
              Delete Note
            </Button>
          </>
        }
      >
        <p className="text-sm text-slate-600">
          Are you sure you want to delete <span className="font-semibold text-slate-900">"{noteToDelete?.title}"</span>? All associated note contents and diagrams will be removed from your account.
        </p>
      </Modal>

      {/* Bulk Delete Confirmation Modal */}
      <Modal
        isOpen={showBulkDeleteModal}
        onClose={() => setShowBulkDeleteModal(false)}
        title="Confirm Bulk Deletion"
        description="Permanently delete multiple selected study notes."
        size="sm"
        footer={
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setShowBulkDeleteModal(false)}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={confirmBulkDelete}
            >
              Delete {selectedNotes.length} Notes
            </Button>
          </>
        }
      >
        <p className="text-sm text-slate-600">
          Are you sure you want to delete <span className="font-semibold text-slate-900">{selectedNotes.length} notes</span>? This action cannot be undone.
        </p>
      </Modal>
    </div>
  )
}

export default Notes
