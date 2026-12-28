import { createClient } from '@supabase/supabase-js'

function cleanEnvValue(value) {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/^(['"])(.*)\1$/, '$2').trim()
}

const supabaseUrl = cleanEnvValue(import.meta?.env?.VITE_SUPABASE_URL)
const supabaseKey = cleanEnvValue(import.meta?.env?.VITE_SUPABASE_ANON_KEY)

function createUnconfiguredSupabaseProxy() {
  const missingConfigError = () =>
    new Error(
      'Missing Supabase configuration: set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in frontend/.env (see frontend/.env.example).'
    )

  const throwingHandler = {
    get(_target, prop) {
      if (prop === 'then') return undefined
      return new Proxy(() => {
        throw missingConfigError()
      }, throwingHandler)
    },
    apply() {
      throw missingConfigError()
    }
  }

  return new Proxy({}, throwingHandler)
}

if ((!supabaseUrl || !supabaseKey) && typeof window !== 'undefined') {
  throw new Error(
    'Missing Supabase configuration: set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in your environment (see frontend/.env.example).'
  )
}

export const supabase =
  supabaseUrl && supabaseKey
    ? createClient(supabaseUrl, supabaseKey)
    : createUnconfiguredSupabaseProxy()
