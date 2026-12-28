import { useEffect, useState, useContext } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { supabase } from '../services/supabase'
import { AppShellContext } from './AppShell'
import AppLogo from './AppLogo'

function Navbar() {
  const shell = useContext(AppShellContext)
  if (shell?.insideShell) {
    return null
  }

  const navigate = useNavigate()
  const [user, setUser] = useState(null)

  useEffect(() => {
    const getUser = async () => {
      const { data, error } = await supabase.auth.getUser()

      if (!error && data.user) {
        setUser(data.user)
      }
    }

    getUser()

    const {
      data: { subscription }
    } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(session?.user || null)
    })

    return () => {
      subscription.unsubscribe()
    }
  }, [])

  const handleLogout = async () => {
    const { error } = await supabase.auth.signOut()

    if (error) {
      console.error('Logout error:', error.message)
      return
    }

    navigate('/login')
  }

  const userName =
    user?.user_metadata?.full_name ||
    user?.email?.split('@')[0] ||
    'User'

  return (
    <nav className="w-full bg-white border-b border-slate-200 px-4 sm:px-6 py-4 shadow-sm">
      <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-4">

        {/* Logo */}
        <Link
          to="/dashboard"
          className="inline-flex items-center hover:opacity-90 transition-opacity"
        >
          <AppLogo size="md" wordmarkClassName="text-xl font-bold text-slate-900 tracking-tight" />
        </Link>

        {/* Navigation Links */}
 {/* Navigation Links */}
<div className="flex items-center">

  <Link
    to="/dashboard"
    className="text-slate-600 hover:text-blue-700 font-medium px-4"
  >
    Dashboard
  </Link>

  <Link
    to="/notes"
    className="text-slate-600 hover:text-blue-700 font-medium px-4"
  >
    My Notes
  </Link>

  <Link
    to="/youtube-notes"
    className="text-slate-600 hover:text-blue-700 font-medium px-4"
  >
    YouTube Notes
  </Link>

</div>

        {/* User and Logout */}
        <div className="flex items-center gap-3">

          {user && (
            <div className="hidden sm:block text-right">
              <p className="text-slate-800 text-sm font-semibold">
                {userName}
              </p>

              <p className="text-slate-500 text-xs">
                {user.email}
              </p>
            </div>
          )}

          <button
            onClick={handleLogout}
            className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg text-sm font-medium transition"
          >
            Logout
          </button>

        </div>

      </div>
    </nav>
  )
}

export default Navbar