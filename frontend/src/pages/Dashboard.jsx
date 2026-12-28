import React, { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  Video,
  BookOpen,
  Sparkles,
  ArrowRight,
  Clock,
  Calendar,
  FileText,
  PlusCircle,
  ExternalLink,
  GraduationCap
} from 'lucide-react'
import { supabase } from '../services/supabase'
import { Button } from '../components/ui/Button'
import { Badge } from '../components/ui/Badge'

export function Dashboard() {
  const navigate = useNavigate()
  const [notes, setNotes] = useState([])
  const [userName, setUserName] = useState('Student')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let mounted = true

    const fetchDashboardData = async () => {
      setLoading(true)
      setError('')

      try {
        const { data: userData } = await supabase.auth.getUser()

        if (mounted && userData?.user) {
          setUserName(
            userData.user.user_metadata?.full_name ||
            userData.user.email?.split('@')[0] ||
            'Student'
          )
        }

        const { data, error: notesError } = await supabase
          .from('notes')
          .select('id, title, category, source_type, created_at, is_pinned')
          .order('created_at', { ascending: false })

        if (notesError) throw notesError

        if (mounted) {
          setNotes(data || [])
        }
      } catch (err) {
        if (mounted) {
          setError(err.message || 'Failed to load dashboard data.')
        }
      } finally {
        if (mounted) {
          setLoading(false)
        }
      }
    }

    fetchDashboardData()

    return () => {
      mounted = false
    }
  }, [])

  const formatDate = (dateString) => {
    if (!dateString) return 'N/A'
    return new Date(dateString).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    })
  }

  // Real statistics derived purely from database records
  const totalNotesCount = notes.length
  const youtubeNotesCount = notes.filter((n) => n.source_type === 'youtube').length
  const standardNotesCount = totalNotesCount - youtubeNotesCount
  const latestNote = notes.length > 0 ? notes[0] : null
  const lastActiveDate = latestNote ? formatDate(latestNote.created_at) : 'No sessions yet'

  return (
    <div className="space-y-8">
      {/* 1. Welcome Banner */}
      <div className="bg-white rounded-xl border border-slate-200 p-6 sm:p-8 shadow-xs relative overflow-hidden">
        <div className="relative z-10 max-w-3xl">
          <Badge variant="primary" size="sm" className="mb-3 font-semibold">
            Academic Workspace
          </Badge>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
            Welcome back, {userName}!
          </h1>
          <p className="mt-2 text-sm sm:text-base text-slate-600 leading-relaxed">
            Your personal learning workspace for automated YouTube lecture synthesis, formula extraction, and synchronized visual diagrams.
          </p>

          <div className="mt-6 flex flex-wrap items-center gap-3">
            <Link to="/youtube-notes">
              <Button
                variant="primary"
                size="md"
                icon={<Video className="w-4 h-4" />}
                className="shadow-xs"
              >
                Analyze YouTube Lecture
              </Button>
            </Link>

            <Link to="/notes">
              <Button
                variant="secondary"
                size="md"
                icon={<BookOpen className="w-4 h-4" />}
              >
                Open My Notes
              </Button>
            </Link>
          </div>
        </div>
      </div>

      {/* 2. Meaningful Real Statistics */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Total Notes */}
        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-xs flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Total Notes
            </p>
            <p className="text-2xl font-bold text-slate-900 mt-1">
              {loading ? '...' : totalNotesCount}
            </p>
            <p className="text-xs text-slate-400 mt-1">Saved in workspace</p>
          </div>
          <div className="h-10 w-10 rounded-lg bg-indigo-50 text-indigo-700 flex items-center justify-center shrink-0">
            <FileText className="w-5 h-5" />
          </div>
        </div>

        {/* YouTube Lectures */}
        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-xs flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              YouTube Lectures
            </p>
            <p className="text-2xl font-bold text-slate-900 mt-1">
              {loading ? '...' : youtubeNotesCount}
            </p>
            <p className="text-xs text-slate-400 mt-1">AI-analyzed videos</p>
          </div>
          <div className="h-10 w-10 rounded-lg bg-rose-50 text-rose-600 flex items-center justify-center shrink-0">
            <Video className="w-5 h-5" />
          </div>
        </div>

        {/* Study Modules */}
        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-xs flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Study Modules
            </p>
            <p className="text-2xl font-bold text-slate-900 mt-1">
              {loading ? '...' : standardNotesCount}
            </p>
            <p className="text-xs text-slate-400 mt-1">Manual & imported</p>
          </div>
          <div className="h-10 w-10 rounded-lg bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0">
            <BookOpen className="w-5 h-5" />
          </div>
        </div>

        {/* Last Study Session */}
        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-xs flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Latest Session
            </p>
            <p className="text-base font-semibold text-slate-900 mt-1 truncate max-w-[130px]">
              {loading ? '...' : lastActiveDate}
            </p>
            <p className="text-xs text-slate-400 mt-1">Recent note activity</p>
          </div>
          <div className="h-10 w-10 rounded-lg bg-amber-50 text-amber-600 flex items-center justify-center shrink-0">
            <Clock className="w-5 h-5" />
          </div>
        </div>
      </div>

      {/* 3. Quick Actions Cards */}
      <div>
        <h2 className="text-base font-bold text-slate-900 mb-4 tracking-tight">
          Quick Study Actions
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {/* Action 1: YouTube */}
          <Link
            to="/youtube-notes"
            className="group bg-white rounded-xl border border-slate-200 p-5 shadow-xs hover:border-indigo-300 hover:shadow-md transition-all flex flex-col justify-between"
          >
            <div>
              <div className="h-10 w-10 rounded-lg bg-indigo-50 text-indigo-700 flex items-center justify-center mb-3 group-hover:scale-105 transition-transform">
                <Video className="w-5 h-5" />
              </div>
              <h3 className="font-semibold text-slate-900 text-sm group-hover:text-indigo-700 transition-colors">
                Analyze YouTube Lecture
              </h3>
              <p className="text-xs text-slate-500 mt-1.5 leading-relaxed">
                Generate structured markdown notes, LaTeX formulas, and visual snips from any lecture URL.
              </p>
            </div>
            <div className="mt-4 pt-3 border-t border-slate-100 flex items-center text-xs font-medium text-indigo-700 gap-1">
              <span>Launch Studio</span>
              <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-1 transition-transform" />
            </div>
          </Link>

          {/* Action 2: My Notes */}
          <Link
            to="/notes"
            className="group bg-white rounded-xl border border-slate-200 p-5 shadow-xs hover:border-indigo-300 hover:shadow-md transition-all flex flex-col justify-between"
          >
            <div>
              <div className="h-10 w-10 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center mb-3 group-hover:scale-105 transition-transform">
                <BookOpen className="w-5 h-5" />
              </div>
              <h3 className="font-semibold text-slate-900 text-sm group-hover:text-indigo-700 transition-colors">
                Open Study Library
              </h3>
              <p className="text-xs text-slate-500 mt-1.5 leading-relaxed">
                Search, filter, export, and review your synchronized library of study materials.
              </p>
            </div>
            <div className="mt-4 pt-3 border-t border-slate-100 flex items-center text-xs font-medium text-slate-700 group-hover:text-indigo-700 gap-1">
              <span>View All Notes</span>
              <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-1 transition-transform" />
            </div>
          </Link>

          {/* Action 3: Continue Latest Note */}
          {latestNote ? (
            <Link
              to={`/read-note/${latestNote.id}`}
              className="group bg-white rounded-xl border border-slate-200 p-5 shadow-xs hover:border-indigo-300 hover:shadow-md transition-all flex flex-col justify-between"
            >
              <div>
                <div className="h-10 w-10 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center mb-3 group-hover:scale-105 transition-transform">
                  <Sparkles className="w-5 h-5" />
                </div>
                <h3 className="font-semibold text-slate-900 text-sm group-hover:text-indigo-700 transition-colors truncate">
                  Continue Studying
                </h3>
                <p className="text-xs text-slate-500 mt-1.5 line-clamp-2 leading-relaxed">
                  Resume reading: <span className="text-slate-700 font-medium">{latestNote.title}</span>
                </p>
              </div>
              <div className="mt-4 pt-3 border-t border-slate-100 flex items-center text-xs font-medium text-emerald-700 gap-1">
                <span>Open Study Viewer</span>
                <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-1 transition-transform" />
              </div>
            </Link>
          ) : (
            <Link
              to="/youtube-notes"
              className="group bg-white rounded-xl border border-slate-200 p-5 shadow-xs hover:border-indigo-300 hover:shadow-md transition-all flex flex-col justify-between"
            >
              <div>
                <div className="h-10 w-10 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center mb-3 group-hover:scale-105 transition-transform">
                  <Sparkles className="w-5 h-5" />
                </div>
                <h3 className="font-semibold text-slate-900 text-sm group-hover:text-indigo-700 transition-colors">
                  Create First Lecture Note
                </h3>
                <p className="text-xs text-slate-500 mt-1.5 leading-relaxed">
                  Begin your study session by generating your first AI-analyzed lecture note.
                </p>
              </div>
              <div className="mt-4 pt-3 border-t border-slate-100 flex items-center text-xs font-medium text-emerald-700 gap-1">
                <span>Start Now</span>
                <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-1 transition-transform" />
              </div>
            </Link>
          )}
        </div>
      </div>

      {/* 4. Recent Notes Section */}
      <div className="bg-white rounded-xl border border-slate-200 p-6 shadow-xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-5 border-b border-slate-100">
          <div>
            <h2 className="text-base font-bold text-slate-900 tracking-tight">
              Recent Study Notes
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Direct access to your most recently created lecture materials
            </p>
          </div>

          {notes.length > 0 && (
            <Link to="/notes">
              <Button variant="ghost" size="sm" icon={<ArrowRight className="w-3.5 h-3.5" />} iconPosition="right">
                View All in Library
              </Button>
            </Link>
          )}
        </div>

        {/* Loading State */}
        {loading ? (
          <div className="py-12 text-center text-slate-400 text-sm">
            <div className="inline-block animate-spin rounded-full h-6 w-6 border-2 border-indigo-600 border-t-transparent mb-3" />
            <p>Loading your study notes...</p>
          </div>
        ) : error ? (
          <div className="py-8 text-center text-rose-600 text-xs">
            {error}
          </div>
        ) : notes.length === 0 ? (
          /* 5. Helpful Empty State */
          <div className="text-center py-12 px-4 max-w-md mx-auto space-y-4">
            <div className="inline-flex items-center justify-center h-14 w-14 rounded-2xl bg-indigo-50 text-indigo-700 mx-auto shadow-xs">
              <GraduationCap className="w-7 h-7" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                No study notes created yet
              </h3>
              <p className="text-xs text-slate-500 mt-1.5 leading-relaxed">
                Transform any educational YouTube video into structured study notes with LaTeX formulas and interactive visual diagrams.
              </p>
            </div>
            <div className="pt-2">
              <Link to="/youtube-notes">
                <Button
                  variant="primary"
                  size="md"
                  icon={<Video className="w-4 h-4" />}
                >
                  Analyze Your First Lecture
                </Button>
              </Link>
            </div>
          </div>
        ) : (
          /* Recent Notes List */
          <div className="mt-4 divide-y divide-slate-100">
            {notes.slice(0, 6).map((note) => (
              <div
                key={note.id}
                className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 group hover:bg-slate-50/80 -mx-2 px-2 rounded-lg transition-colors"
              >
                <div className="min-w-0 flex items-start gap-3">
                  <div className="h-8 w-8 rounded-lg bg-slate-100 text-slate-600 flex items-center justify-center shrink-0 mt-0.5">
                    {note.source_type === 'youtube' ? (
                      <Video className="w-4 h-4 text-rose-600" />
                    ) : (
                      <FileText className="w-4 h-4 text-indigo-600" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <Link
                      to={`/read-note/${note.id}`}
                      className="text-sm font-semibold text-slate-900 hover:text-indigo-700 transition-colors line-clamp-1 group-hover:underline"
                    >
                      {note.title}
                    </Link>
                    <div className="flex items-center gap-2 mt-1 text-xs text-slate-500">
                      <span>{formatDate(note.created_at)}</span>
                      <span>•</span>
                      <Badge
                        variant={note.source_type === 'youtube' ? 'primary' : 'default'}
                        size="sm"
                      >
                        {note.source_type === 'youtube' ? 'YouTube Lecture' : (note.category || 'Lecture Note')}
                      </Badge>
                    </div>
                  </div>
                </div>

                <div className="shrink-0 flex items-center gap-2 self-end sm:self-center">
                  <Link to={`/read-note/${note.id}`}>
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={<ArrowRight className="w-3.5 h-3.5" />}
                      iconPosition="right"
                    >
                      Open Reader
                    </Button>
                  </Link>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

export default Dashboard
