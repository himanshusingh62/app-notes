import React, { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  User,
  Shield,
  HardDrive,
  LogOut,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Info,
  Clock,
  Sparkles
} from 'lucide-react'
import { supabase } from '../services/supabase'
import { buildApiUrl } from '../services/apiConfig'
import { Button } from '../components/ui/Button'
import { Badge } from '../components/ui/Badge'
import { Modal } from '../components/ui/Modal'

export function Settings() {
  const navigate = useNavigate()
  const [user, setUser] = useState(null)
  const [storageHealth, setStorageHealth] = useState(null)
  const [storageLoading, setStorageLoading] = useState(false)
  const [showLogoutModal, setShowLogoutModal] = useState(false)
  const [isLoggingOut, setIsLoggingOut] = useState(false)

  useEffect(() => {
    let mounted = true

    const loadUserData = async () => {
      const { data, error } = await supabase.auth.getUser()
      if (mounted && !error && data?.user) {
        setUser(data.user)
      }
    }

    loadUserData()
    fetchStorageHealth()

    return () => {
      mounted = false
    }
  }, [])

  const fetchStorageHealth = async () => {
    setStorageLoading(true)
    try {
      const { data: sessionData } = await supabase.auth.getSession()
      const token = sessionData?.session?.access_token

      if (!token) {
        setStorageHealth({ status: 'no_session', message: 'No active session token' })
        setStorageLoading(false)
        return
      }

      const res = await fetch(buildApiUrl('/api/storage/health'), {
        headers: {
          Authorization: `Bearer ${token}`
        }
      })
      const data = await res.json()
      setStorageHealth(data)
    } catch (err) {
      console.warn('Storage health fetch failed:', err)
      setStorageHealth({ status: 'offline', message: 'Backend unreachable' })
    } finally {
      setStorageLoading(false)
    }
  }

  const handleSignOut = async () => {
    setIsLoggingOut(true)
    try {
      await supabase.auth.signOut()
    } catch (err) {
      console.error('Logout error:', err)
    } finally {
      setIsLoggingOut(false)
      setShowLogoutModal(false)
      navigate('/login')
    }
  }

  const userName =
    user?.user_metadata?.full_name ||
    user?.email?.split('@')[0] ||
    'Student'

  const userEmail = user?.email || 'N/A'
  const createdAt = user?.created_at
    ? new Date(user.created_at).toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      })
    : 'N/A'

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div>
        <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Account & Platform Settings</h1>
        <p className="text-sm text-slate-500 mt-1">
          Manage your student profile, cloud storage status, and platform preferences.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left Column (Profile & Account) */}
        <div className="lg:col-span-2 space-y-6">
          {/* Profile Card */}
          <div className="bg-white rounded-xl border border-slate-200 p-6 shadow-sm">
            <div className="flex items-center gap-3 pb-4 border-b border-slate-100">
              <div className="p-2 rounded-lg bg-indigo-50 text-indigo-700">
                <User className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-slate-900">Student Profile</h2>
                <p className="text-xs text-slate-500">Your registered authentication details</p>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="text-xs font-medium text-slate-500 uppercase tracking-wider">
                  Full Name
                </label>
                <p className="text-sm font-medium text-slate-800 mt-1">{userName}</p>
              </div>

              <div>
                <label className="text-xs font-medium text-slate-500 uppercase tracking-wider">
                  Email Address
                </label>
                <p className="text-sm font-medium text-slate-800 mt-1">{userEmail}</p>
              </div>

              <div>
                <label className="text-xs font-medium text-slate-500 uppercase tracking-wider">
                  Account Created
                </label>
                <div className="flex items-center gap-1.5 mt-1 text-sm text-slate-700">
                  <Clock className="w-4 h-4 text-slate-400" />
                  <span>{createdAt}</span>
                </div>
              </div>

              <div>
                <label className="text-xs font-medium text-slate-500 uppercase tracking-wider">
                  Authentication Provider
                </label>
                <div className="mt-1">
                  <Badge variant="primary" size="sm">
                    Supabase Auth (JWT)
                  </Badge>
                </div>
              </div>
            </div>

            <div className="mt-6 pt-4 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
              <span className="font-mono text-[11px] truncate max-w-[280px]">
                UID: {user?.id || 'Anonymous'}
              </span>
              <span className="text-emerald-600 font-medium flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Verified Session
              </span>
            </div>
          </div>

          {/* Storage & Backend Health */}
          <div className="bg-white rounded-xl border border-slate-200 p-6 shadow-sm">
            <div className="flex items-center justify-between pb-4 border-b border-slate-100">
              <div className="flex items-center gap-3">
                <div className="p-2 rounded-lg bg-emerald-50 text-emerald-700">
                  <HardDrive className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-base font-semibold text-slate-900">Storage & Engine Health</h2>
                  <p className="text-xs text-slate-500">Persistence engine and visual asset cache</p>
                </div>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={fetchStorageHealth}
                isLoading={storageLoading}
                icon={<RefreshCw className="w-3.5 h-3.5" />}
              >
                Refresh
              </Button>
            </div>

            <div className="mt-4 space-y-3">
              <div className="flex items-center justify-between p-3 rounded-lg bg-slate-50 border border-slate-100">
                <div className="text-sm">
                  <p className="font-medium text-slate-800">Storage Mode</p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {storageHealth?.storageEngine || storageHealth?.mode || 'Supabase Storage with Local Fallback'}
                  </p>
                </div>
                <Badge variant={storageHealth?.healthy !== false ? 'success' : 'warning'} dot size="sm">
                  {storageHealth?.healthy !== false ? 'Operational' : 'Degraded'}
                </Badge>
              </div>

              <div className="flex items-center justify-between p-3 rounded-lg bg-slate-50 border border-slate-100">
                <div className="text-sm">
                  <p className="font-medium text-slate-800">Visual Snip Storage</p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Lecture snips, manifests & diagram reconstructions
                  </p>
                </div>
                <Badge variant="primary" size="sm">
                  Persistent
                </Badge>
              </div>
            </div>
          </div>
        </div>

        {/* Right Column (Platform Info & Actions) */}
        <div className="space-y-6">
          {/* Platform Info */}
          <div className="bg-white rounded-xl border border-slate-200 p-6 shadow-sm">
            <div className="flex items-center gap-3 pb-4 border-b border-slate-100">
              <div className="p-2 rounded-lg bg-indigo-50 text-indigo-700">
                <Sparkles className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-slate-900">Platform Info</h2>
                <p className="text-xs text-slate-500">Academic Study Platform</p>
              </div>
            </div>

            <div className="mt-4 space-y-3 text-sm">
              <div className="flex justify-between py-1 border-b border-slate-50">
                <span className="text-slate-500">Version</span>
                <span className="font-medium text-slate-800">v1.1.0</span>
              </div>
              <div className="flex justify-between py-1 border-b border-slate-50">
                <span className="text-slate-500">Design System</span>
                <span className="font-medium text-slate-800">Phase 11B Shell</span>
              </div>
              <div className="flex justify-between py-1 border-b border-slate-50">
                <span className="text-slate-500">Visual Engine</span>
                <span className="font-medium text-slate-800">Phase 10D Unified</span>
              </div>
              <div className="flex justify-between py-1">
                <span className="text-slate-500">Math & Diagrams</span>
                <span className="font-medium text-slate-800">KaTeX + Mermaid</span>
              </div>
            </div>
          </div>

          {/* Session Actions Card */}
          <div className="bg-white rounded-xl border border-slate-200 p-6 shadow-sm">
            <div className="flex items-center gap-3 pb-4 border-b border-slate-100">
              <div className="p-2 rounded-lg bg-red-50 text-red-600">
                <Shield className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-slate-900">Session Security</h2>
                <p className="text-xs text-slate-500">End your current session</p>
              </div>
            </div>

            <p className="text-xs text-slate-500 mt-4 leading-relaxed">
              Signing out terminates your current authenticated session on this device.
            </p>

            <div className="mt-4">
              <Button
                variant="danger"
                size="md"
                fullWidth
                icon={<LogOut className="w-4 h-4" />}
                onClick={() => setShowLogoutModal(true)}
              >
                Sign Out
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* Confirmation Modal */}
      <Modal
        isOpen={showLogoutModal}
        onClose={() => setShowLogoutModal(false)}
        title="Confirm Sign Out"
        description="Are you sure you want to end your current session?"
        size="sm"
        footer={
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setShowLogoutModal(false)}
              disabled={isLoggingOut}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={handleSignOut}
              isLoading={isLoggingOut}
            >
              Sign Out
            </Button>
          </>
        }
      >
        <p className="text-sm text-slate-600">
          Any unsaved work will be preserved in your browser cache, but you will need to log back in to access synchronized notes and YouTube study materials.
        </p>
      </Modal>
    </div>
  )
}

export default Settings
