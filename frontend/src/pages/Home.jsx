import { Link } from 'react-router-dom'
import AppLogo from '../components/AppLogo'

function Home() {
  return (
    <div className="min-h-screen bg-[#f5f7fa] text-slate-900">

      {/* Navbar */}
      <nav className="max-w-7xl mx-auto px-6 py-5 flex items-center justify-between">

        <Link to="/" className="inline-flex items-center hover:opacity-90 transition-opacity">
          <AppLogo size="md" wordmarkClassName="text-xl font-bold tracking-tight text-slate-900" />
        </Link>

        <div className="hidden md:flex items-center gap-8 text-sm font-medium text-slate-600">
          <a href="#home" className="hover:text-blue-600">Home</a>
          <a href="#features" className="hover:text-blue-600">Features</a>
          <a href="#about" className="hover:text-blue-600">About</a>
        </div>

        <div className="flex items-center gap-3">
          <Link
            to="/login"
            className="hidden sm:block px-5 py-2.5 font-semibold hover:text-blue-600"
          >
            Sign In
          </Link>

          <Link
            to="/signup"
            className="bg-slate-950 text-white px-6 py-3 rounded-full font-semibold hover:bg-blue-600 transition"
          >
            Get Started
          </Link>
        </div>

      </nav>

      {/* Hero Section */}
      <section
        id="home"
        className="max-w-7xl mx-auto px-6 pt-20 pb-24 text-center"
      >

        <span className="inline-block bg-blue-100 text-blue-700 px-5 py-2 rounded-full text-sm font-semibold mb-7">
          ✨ Your Personal Learning Workspace
        </span>

        <h1 className="text-4xl md:text-6xl font-bold leading-tight max-w-4xl mx-auto">
          Your Ideas, Organized.
          <span className="text-blue-600"> Your Learning, Simplified.</span>
        </h1>

        <p className="text-slate-500 text-lg max-w-2xl mx-auto mt-7 leading-relaxed">
          Keep your notes, organize your thoughts and manage your learning
          in one simple and powerful workspace.
        </p>

        <div className="flex flex-col sm:flex-row justify-center gap-4 mt-9">

          <Link
            to="/signup"
            className="bg-slate-950 text-white px-8 py-4 rounded-full font-semibold hover:bg-blue-600 transition"
          >
            Get Started Free →
          </Link>

          <Link
            to="/login"
            className="bg-white border border-slate-300 px-8 py-4 rounded-full font-semibold hover:border-blue-500 transition"
          >
            Sign In
          </Link>

        </div>

        {/* Dashboard Preview */}
        <div className="mt-20 bg-white rounded-3xl border border-slate-200 shadow-2xl p-4 md:p-8 text-left">

          <div className="flex items-center justify-between border-b border-slate-100 pb-5">

            <h2 className="text-xl font-bold">
              App Notes Workspace
            </h2>

            <span className="text-sm text-green-600 font-semibold">
              ● Workspace Active
            </span>

          </div>

          <div className="grid md:grid-cols-4 gap-4 mt-7">

            <div className="md:col-span-1 bg-slate-50 rounded-2xl p-5">
              <p className="font-bold text-lg mb-5">Workspace</p>

              <div className="space-y-4 text-slate-600 text-sm">
                <p>🏠 Dashboard</p>
                <p className="text-blue-600 font-semibold">📝 My Notes</p>
                <p>📚 Categories</p>
                <p>⭐ Favorites</p>
              </div>
            </div>

            <div className="md:col-span-3">

              <div className="grid sm:grid-cols-3 gap-4 mb-5">

                <div className="bg-blue-50 p-5 rounded-2xl">
                  <p className="text-sm text-slate-500">Your Notes</p>
                  <h3 className="text-3xl font-bold mt-2">Organized</h3>
                </div>

                <div className="bg-purple-50 p-5 rounded-2xl">
                  <p className="text-sm text-slate-500">Categories</p>
                  <h3 className="text-3xl font-bold mt-2">Simple</h3>
                </div>

                <div className="bg-green-50 p-5 rounded-2xl">
                  <p className="text-sm text-slate-500">Your Workspace</p>
                  <h3 className="text-3xl font-bold mt-2">Ready</h3>
                </div>

              </div>

              <div className="bg-slate-50 rounded-2xl p-6">

                <h3 className="font-bold text-lg mb-4">
                  Everything in one place
                </h3>

                <div className="grid sm:grid-cols-2 gap-4">

                  <div className="bg-white border border-slate-100 p-5 rounded-xl">
                    <span className="text-2xl">📖</span>
                    <h4 className="font-semibold mt-3">Study Notes</h4>
                    <p className="text-sm text-slate-500 mt-1">
                      Keep your learning organized.
                    </p>
                  </div>

                  <div className="bg-white border border-slate-100 p-5 rounded-xl">
                    <span className="text-2xl">💡</span>
                    <h4 className="font-semibold mt-3">Ideas</h4>
                    <p className="text-sm text-slate-500 mt-1">
                      Save your thoughts anytime.
                    </p>
                  </div>

                </div>

              </div>

            </div>

          </div>

        </div>

      </section>

      {/* Features */}
      <section id="features" className="bg-white py-20 px-6">

        <div className="max-w-7xl mx-auto">

          <div className="text-center mb-14">
            <h2 className="text-3xl md:text-4xl font-bold">
              Everything You Need to Stay Organized
            </h2>

            <p className="text-slate-500 mt-4">
              Simple tools to manage your notes and ideas.
            </p>
          </div>

          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-6">

            {[
              ['📝', 'Smart Note Management', 'Create, edit and organize your notes.'],
              ['📂', 'Categories', 'Keep different topics organized.'],
              ['📄', 'PDF & TXT Import', 'Import your existing documents.'],
              ['📌', 'Pin Important Notes', 'Keep important notes easily accessible.'],
              ['🔍', 'Quick Search', 'Find your notes whenever you need them.'],
              ['📥', 'Easy Export', 'Download your notes in different formats.']
            ].map((feature, index) => (

              <div
                key={index}
                className="border border-slate-200 rounded-2xl p-7 hover:shadow-lg hover:-translate-y-1 transition"
              >
                <span className="text-3xl">{feature[0]}</span>

                <h3 className="font-bold text-xl mt-5">
                  {feature[1]}
                </h3>

                <p className="text-slate-500 mt-3 leading-relaxed">
                  {feature[2]}
                </p>

              </div>

            ))}

          </div>

        </div>

      </section>

      {/* About */}
      <section id="about" className="py-20 px-6 text-center">

        <h2 className="text-3xl font-bold">
          One Workspace. Endless Possibilities.
        </h2>

        <p className="text-slate-500 max-w-2xl mx-auto mt-5">
          App Notes helps you bring your notes, ideas and learning
          materials together in one organized workspace.
        </p>

        <Link
          to="/signup"
          className="inline-block mt-8 bg-blue-600 text-white px-8 py-4 rounded-full font-semibold hover:bg-blue-700 transition"
        >
          Create Your Free Account →
        </Link>

      </section>

      {/* Footer */}
      <footer className="bg-slate-950 text-slate-400 text-center py-8 px-6">

        <div className="flex justify-center">
          <AppLogo size="sm" wordmarkClassName="font-bold text-white text-xl tracking-tight" />
        </div>

        <p className="text-sm mt-3">
          Organize your thoughts. Simplify your learning.
        </p>

        <p className="text-xs mt-5">
          © 2026 App Notes. All rights reserved.
        </p>

      </footer>

    </div>
  )
}

export default Home