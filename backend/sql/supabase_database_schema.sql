-- ============================================================================
-- APP NOTES: VERIFIED SUPABASE DATABASE SCHEMA & RLS POLICIES
-- ============================================================================
-- Verification Date: 28 December 2026
-- Source: Strictly read-only catalog inspection of the live App Notes
--         Supabase PostgreSQL database (`public.notes`, `public.note_contents`).
--
-- IMPORTANT NOTES BEFORE RUNNING:
-- 1. Intended for provisioning FRESH Supabase projects only.
-- 2. Do NOT execute blindly against an existing production database without
--    reviewing the effects (especially `DROP POLICY IF EXISTS` statements).
-- 3. Supabase Auth MUST be enabled/configured first because `public.notes`
--    references `auth.users(id)` and all RLS policies rely on `auth.uid()`
--    and the `authenticated` role.
-- 4. Optional improvements and unverified items are documented strictly as
--    comments in the "Additional Findings & Recommendations" section below.
-- ============================================================================

-- ============================================================================
-- 1. TABLE DEFINITIONS
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.notes (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  title text NOT NULL,
  source_type text NOT NULL,
  source_url text,
  status text NOT NULL DEFAULT 'pending'::text,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  is_pinned boolean NOT NULL DEFAULT false,
  category text NOT NULL DEFAULT 'Other'::text,
  CONSTRAINT notes_pkey PRIMARY KEY (id),
  CONSTRAINT notes_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES auth.users(id) ON DELETE CASCADE,
  CONSTRAINT notes_source_type_check CHECK (
    source_type = ANY (ARRAY['youtube'::text, 'video'::text, 'pdf'::text, 'document'::text, 'audio'::text])
  ),
  CONSTRAINT notes_status_check CHECK (
    status = ANY (ARRAY['pending'::text, 'processing'::text, 'completed'::text, 'failed'::text])
  ),
  CONSTRAINT notes_category_check CHECK (
    category = ANY (ARRAY['Study'::text, 'Programming'::text, 'Personal'::text, 'Ideas'::text, 'Other'::text])
  )
);

CREATE TABLE IF NOT EXISTS public.note_contents (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  note_id uuid NOT NULL,
  content_type text NOT NULL,
  section_title text,
  content text NOT NULL,
  section_order integer DEFAULT 0,
  start_timestamp integer,
  end_timestamp integer,
  citations jsonb DEFAULT '[]'::jsonb,
  metadata jsonb DEFAULT '{}'::jsonb,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  CONSTRAINT note_contents_pkey PRIMARY KEY (id),
  CONSTRAINT note_contents_note_id_fkey FOREIGN KEY (note_id)
    REFERENCES public.notes(id) ON DELETE CASCADE,
  CONSTRAINT note_contents_content_type_check CHECK (
    content_type = ANY (ARRAY['video_based'::text, 'ai_extra'::text, 'text'::text])
  )
);

-- ============================================================================
-- 2. VERIFIED INDEXES
-- (notes_pkey and note_contents_pkey are created automatically by PRIMARY KEY)
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_notes_user_id
  ON public.notes USING btree (user_id);

CREATE INDEX IF NOT EXISTS idx_note_contents_note_id
  ON public.note_contents USING btree (note_id);

CREATE INDEX IF NOT EXISTS idx_note_contents_type
  ON public.note_contents USING btree (content_type);

-- ============================================================================
-- 3. ROW LEVEL SECURITY (RLS) ENABLEMENT
-- ============================================================================

ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.note_contents ENABLE ROW LEVEL SECURITY;

-- ============================================================================
-- 4. VERIFIED AUTHENTICATED-ONLY RLS POLICIES (8 POLICIES TOTAL)
-- ============================================================================

-- ---- public.notes (direct ownership: auth.uid() = user_id) ----

DROP POLICY IF EXISTS "Users can view own notes" ON public.notes;
CREATE POLICY "Users can view own notes"
  ON public.notes
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can create own notes" ON public.notes;
CREATE POLICY "Users can create own notes"
  ON public.notes
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update own notes" ON public.notes;
CREATE POLICY "Users can update own notes"
  ON public.notes
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete own notes" ON public.notes;
CREATE POLICY "Users can delete own notes"
  ON public.notes
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

-- ---- public.note_contents (ownership enforced through parent public.notes) ----

DROP POLICY IF EXISTS "Users can view own note contents" ON public.note_contents;
CREATE POLICY "Users can view own note contents"
  ON public.note_contents
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.notes
      WHERE notes.id = note_contents.note_id
        AND notes.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "Users can insert own note contents" ON public.note_contents;
CREATE POLICY "Users can insert own note contents"
  ON public.note_contents
  FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.notes
      WHERE notes.id = note_contents.note_id
        AND notes.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "Users can update own note contents" ON public.note_contents;
CREATE POLICY "Users can update own note contents"
  ON public.note_contents
  FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.notes
      WHERE notes.id = note_contents.note_id
        AND notes.user_id = auth.uid()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.notes
      WHERE notes.id = note_contents.note_id
        AND notes.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "Users can delete own note contents" ON public.note_contents;
CREATE POLICY "Users can delete own note contents"
  ON public.note_contents
  FOR DELETE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.notes
      WHERE notes.id = note_contents.note_id
        AND notes.user_id = auth.uid()
    )
  );

-- ============================================================================
-- 5. ADDITIONAL FINDINGS & RECOMMENDATIONS (DOCUMENTATION ONLY — NOT EXECUTED)
-- ============================================================================
-- A. No `youtube_id` Column in `public.notes`:
--    Application code in `ReadNote.jsx` (demo fallback) and
--    `youtubeNotesPersistence.js` (`n?.youtube_id === normalizedVid`) checks
--    `youtube_id` defensively, but no `youtube_id` column exists in the live
--    `public.notes` table. Video matching falls back cleanly to parsing
--    `source_url` via `extractVideoIdLoose()`.
--
-- B. `updated_at` Behavior:
--    Both tables define `DEFAULT now()` for `created_at` and `updated_at`,
--    but no server-side `BEFORE UPDATE` trigger was confirmed on the live
--    database. `updated_at` changes on updates only when the client explicitly
--    sends `updated_at` (for example, `handleCategoryChange` in `Notes.jsx`
--    updates `category` without setting `updated_at`).
--
-- C. Unverified Table-Level `GRANT` Privileges:
--    System-catalog inspection verified RLS enablement (`relrowsecurity = true`)
--    and all 8 `authenticated`-scoped policies; table-level `GRANT` entries in
--    `information_schema.role_table_grants` were not inspected and are not
--    reproduced here.
--
-- D. Optional Recommendations (Not Present in Live Audit):
--    1. Add composite ordering indexes for large note libraries, e.g.:
--       - `public.notes (user_id, is_pinned DESC, created_at DESC)`
--       - `public.note_contents (note_id, content_type, section_order)`
--    2. Add an idempotent `BEFORE UPDATE` trigger to keep `updated_at = now()`
--       synchronized automatically across all partial updates.
-- ============================================================================
