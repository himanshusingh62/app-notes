import React, { createContext, useContext, useState } from 'react'
import { Outlet, useLocation, Link } from 'react-router-dom'
import { Menu, Plus, ChevronRight, Home } from 'lucide-react'
import Sidebar from './Sidebar'
import Button from './ui/Button'

/**
 * AppShellContext allows child components (such as legacy Navbar) to detect
 * that they are already being rendered within the shell and suppress duplicate navigation bars.
 */
export const AppShellContext = createContext({ insideShell: false })

export const useAppShell = () => useContext(AppShellContext)

export function AppShell({ children }) {
  const [mobileOpen, setMobileOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const location = useLocation()

  // Dynamic route information
  const getBreadcrumb = (pathname) => {
    if (pathname === '/dashboard') {
      return [{ label: 'Dashboard', to: '/dashboard' }]
    }
    if (pathname === '/notes') {
      return [{ label: 'My Notes', to: '/notes' }]
    }
    if (pathname.startsWith('/read-note/')) {
      return [
        { label: 'My Notes', to: '/notes' },
        { label: 'Study Viewer', to: pathname }
      ]
    }
    if (pathname === '/youtube-notes') {
      return [{ label: 'YouTube Studio', to: '/youtube-notes' }]
    }
    if (pathname === '/settings') {
      return [{ label: 'Settings', to: '/settings' }]
    }
    return [{ label: 'App Notes', to: '/dashboard' }]
  }

  const breadcrumbs = getBreadcrumb(location.pathname)
  const currentPageTitle = breadcrumbs[breadcrumbs.length - 1]?.label || 'App Notes'

  return (
    <AppShellContext.Provider value={{ insideShell: true, mobileOpen, setMobileOpen, collapsed, setCollapsed }}>
      <div className="min-h-screen bg-slate-50 flex flex-row text-slate-900 antialiased print:min-h-0 print:h-auto print:bg-white print:block">
        {/* Navigation Sidebar (Desktop + Mobile Drawer) */}
        <Sidebar
          mobileOpen={mobileOpen}
          onCloseMobile={() => setMobileOpen(false)}
          collapsed={collapsed}
          onToggleCollapse={() => setCollapsed((prev) => !prev)}
        />

        {/* Main Content Workspace */}
        <div className="app-shell-workspace flex-1 flex flex-col min-w-0 h-screen overflow-hidden print:h-auto print:overflow-visible print:block">
          {/* Topbar */}
          <header className="h-16 bg-white border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between shrink-0 z-10 shadow-xs print:hidden">
            {/* Left: Mobile Menu Toggle & Breadcrumbs */}
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                onClick={() => setMobileOpen(true)}
                className="md:hidden text-slate-600 hover:text-slate-900 p-2 rounded-lg hover:bg-slate-100 min-h-[44px] min-w-[44px] flex items-center justify-center cursor-pointer"
                aria-label="Open navigation sidebar"
              >
                <Menu className="w-5 h-5" />
              </button>

              <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-xs sm:text-sm min-w-0">
                <Link
                  to="/dashboard"
                  className="text-slate-400 hover:text-slate-600 flex items-center p-1 rounded transition-colors"
                  aria-label="Go to Dashboard"
                >
                  <Home className="w-3.5 h-3.5" />
                </Link>

                {breadcrumbs.map((crumb, idx) => {
                  const isLast = idx === breadcrumbs.length - 1
                  return (
                    <React.Fragment key={crumb.to + idx}>
                      <ChevronRight className="w-3.5 h-3.5 text-slate-300 shrink-0" />
                      {isLast ? (
                        <span className="font-semibold text-slate-900 truncate">
                          {crumb.label}
                        </span>
                      ) : (
                        <Link
                          to={crumb.to}
                          className="text-slate-500 hover:text-slate-800 truncate transition-colors"
                        >
                          {crumb.label}
                        </Link>
                      )}
                    </React.Fragment>
                  )
                })}
              </nav>
            </div>

            {/* Right: Quick Action Button */}
            <div className="flex items-center gap-3 shrink-0">
              <Link to="/youtube-notes">
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Plus className="w-3.5 h-3.5" />}
                  className="shadow-xs font-semibold"
                >
                  New Lecture Note
                </Button>
              </Link>
            </div>
          </header>

          {/* Scrollable Main Area */}
          <main className="flex-1 overflow-y-auto bg-slate-50 print:h-auto print:overflow-visible print:bg-white print:p-0">
            <div className="max-w-7xl mx-auto p-4 sm:p-6 lg:p-8 print:p-0 print:max-w-none">
              {children || <Outlet />}
            </div>
          </main>
        </div>
      </div>
    </AppShellContext.Provider>
  )
}

export default AppShell
