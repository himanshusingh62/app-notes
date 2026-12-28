import React, { useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import {
  LayoutDashboard,
  BookOpen,
  Video,
  Image as ImageIcon,
  Settings,
  LogOut,
  X,
  ChevronLeft,
  ChevronRight
} from 'lucide-react'
import { supabase } from '../services/supabase'
import Badge from './ui/Badge'
import AppLogo from './AppLogo'

export function Sidebar({
  mobileOpen = false,
  onCloseMobile = () => {},
  collapsed = false,
  onToggleCollapse = () => {}
}) {
  const location = useLocation()
  const navigate = useNavigate()
  const [user, setUser] = useState(null)

  useEffect(() => {
    let mounted = true

    const fetchUser = async () => {
      const { data, error } = await supabase.auth.getUser()
      if (mounted && !error && data?.user) {
        setUser(data.user)
      }
    }

    fetchUser()

    const {
      data: { subscription }
    } = supabase.auth.onAuthStateChange((_event, session) => {
      if (mounted) {
        setUser(session?.user || null)
      }
    })

    return () => {
      mounted = false
      subscription.unsubscribe()
    }
  }, [])

  const handleLogout = async () => {
    try {
      await supabase.auth.signOut()
    } catch (err) {
      console.error('Sign out error:', err)
    } finally {
      navigate('/login')
    }
  }

  const currentPath = location.pathname

  const navItems = [
    {
      label: 'Dashboard',
      to: '/dashboard',
      icon: LayoutDashboard,
      isActive: currentPath === '/dashboard'
    },
    {
      label: 'My Notes',
      to: '/notes',
      icon: BookOpen,
      isActive: currentPath === '/notes' || currentPath.startsWith('/read-note/')
    },
    {
      label: 'YouTube Studio',
      to: '/youtube-notes',
      icon: Video,
      isActive: currentPath === '/youtube-notes'
    },
    {
      label: 'Visuals',
      to: '#',
      icon: ImageIcon,
      disabled: true,
      badge: 'Soon'
    },
    {
      label: 'Settings',
      to: '/settings',
      icon: Settings,
      isActive: currentPath === '/settings'
    }
  ]

  const userName =
    user?.user_metadata?.full_name ||
    user?.email?.split('@')[0] ||
    'Student'

  const userInitials = (userName || 'U')
    .slice(0, 2)
    .toUpperCase()

  const sidebarContent = (
    <div className="flex flex-col h-full bg-white border-r border-slate-200 select-none">
      {/* Brand Header */}
      <div className="h-16 flex items-center justify-between px-4 border-b border-slate-100 shrink-0">
        <Link
          to="/dashboard"
          onClick={onCloseMobile}
          className="flex items-center text-indigo-700 font-bold text-lg tracking-tight hover:opacity-90 transition-opacity min-w-0"
        >
          <AppLogo size="md" showWordmark={!collapsed} wordmarkClassName="text-slate-900 font-semibold tracking-normal" />
        </Link>

        {/* Mobile Close Button */}
        <button
          type="button"
          onClick={onCloseMobile}
          className="md:hidden text-slate-400 hover:text-slate-600 p-2 rounded-lg hover:bg-slate-100 min-h-[44px] min-w-[44px] flex items-center justify-center"
          aria-label="Close navigation sidebar"
        >
          <X className="w-5 h-5" />
        </button>

        {/* Desktop Collapse Toggle */}
        <button
          type="button"
          onClick={onToggleCollapse}
          className="hidden md:flex text-slate-400 hover:text-slate-600 p-1.5 rounded-lg hover:bg-slate-100 transition-colors"
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        >
          {collapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
        </button>
      </div>

      {/* Navigation Items */}
      <nav className="flex-1 py-4 px-3 space-y-1.5 overflow-y-auto">
        {navItems.map((item) => {
          const Icon = item.icon

          if (item.disabled) {
            return (
              <div
                key={item.label}
                title={collapsed ? `${item.label} (${item.badge})` : undefined}
                className={`flex items-center gap-3 px-3 py-2.5 rounded-lg text-slate-400 bg-transparent cursor-not-allowed opacity-60 min-h-[44px] ${
                  collapsed ? 'justify-center' : 'justify-between'
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <Icon className="w-5 h-5 shrink-0" />
                  {!collapsed && <span className="text-sm font-medium truncate">{item.label}</span>}
                </div>
                {!collapsed && item.badge && (
                  <Badge variant="default" size="sm">
                    {item.badge}
                  </Badge>
                )}
              </div>
            )
          }

          const activeClasses = item.isActive
            ? 'bg-indigo-50 text-indigo-700 font-semibold shadow-xs'
            : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 font-medium'

          return (
            <Link
              key={item.label}
              to={item.to}
              onClick={onCloseMobile}
              title={collapsed ? item.label : undefined}
              className={`flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm transition-colors duration-150 min-h-[44px] ${activeClasses} ${
                collapsed ? 'justify-center' : ''
              }`}
            >
              <Icon
                className={`w-5 h-5 shrink-0 transition-colors ${
                  item.isActive ? 'text-indigo-700' : 'text-slate-500'
                }`}
              />
              {!collapsed && <span className="truncate">{item.label}</span>}
            </Link>
          )
        })}
      </nav>

      {/* User Profile & Sign Out Footer */}
      <div className="p-3 border-t border-slate-100 shrink-0">
        {!collapsed ? (
          <div className="flex items-center justify-between gap-2 p-2 rounded-lg bg-slate-50 border border-slate-200/60">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="h-8 w-8 rounded-full bg-indigo-100 text-indigo-700 font-semibold text-xs flex items-center justify-center shrink-0 border border-indigo-200">
                {userInitials}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-slate-800 truncate leading-tight">
                  {userName}
                </p>
                <p className="text-[11px] text-slate-500 truncate leading-tight">
                  {user?.email || 'Logged In'}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleLogout}
              title="Sign out"
              aria-label="Sign out"
              className="p-1.5 text-slate-400 hover:text-red-600 rounded-md hover:bg-white transition-colors shrink-0 min-h-[36px] min-w-[36px] flex items-center justify-center"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2">
            <div
              className="h-8 w-8 rounded-full bg-indigo-100 text-indigo-700 font-semibold text-xs flex items-center justify-center border border-indigo-200 shrink-0"
              title={`${userName} (${user?.email || ''})`}
            >
              {userInitials}
            </div>
            <button
              type="button"
              onClick={handleLogout}
              title="Sign out"
              aria-label="Sign out"
              className="p-2 text-slate-400 hover:text-red-600 rounded-md hover:bg-slate-100 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        )}
      </div>
    </div>
  )

  return (
    <>
      {/* Desktop / Tablet Sidebar */}
      <aside
        className={`hidden md:block sticky top-0 h-screen transition-all duration-200 shrink-0 z-30 print:hidden ${
          collapsed ? 'w-16' : 'w-60'
        }`}
      >
        {sidebarContent}
      </aside>

      {/* Mobile Drawer Backdrop */}
      {mobileOpen && (
        <div
          className="md:hidden fixed inset-0 z-40 bg-slate-900/50 backdrop-blur-xs transition-opacity duration-200 print:hidden"
          onClick={onCloseMobile}
          aria-hidden="true"
        />
      )}

      {/* Mobile Off-Canvas Drawer */}
      <div
        className={`md:hidden fixed inset-y-0 left-0 z-50 w-72 max-w-[85vw] transform transition-transform duration-200 ease-in-out shadow-2xl print:hidden ${
          mobileOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
        role="dialog"
        aria-modal="true"
        aria-label="Mobile navigation"
      >
        {sidebarContent}
      </div>
    </>
  )
}

export default Sidebar
