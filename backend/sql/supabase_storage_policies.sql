-- ============================================================================
-- APP NOTES: SUPABASE STORAGE BUCKET & RLS POLICIES (REVIEW BEFORE APPLYING)
-- ============================================================================
-- Execute in Supabase Dashboard -> SQL Editor.
-- Creates a PRIVATE bucket (`lecture-media`) and strict user-scoped RLS policies
-- enforcing the object path contract:
--   <userId>/<videoId>/<category>/<filename>
-- where <userId> MUST equal auth.uid()::text.
-- ============================================================================

-- 1. Create private bucket (10 MB per-file ceiling; public = false)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'lecture-media',
  'lecture-media',
  false,
  10485760, -- 10 MB max per object (well within Supabase Free 50 MB max & 1 GB project cap)
  ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/json']
)
ON CONFLICT (id) DO UPDATE SET
  public = false,
  file_size_limit = 10485760,
  allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/json'];

-- 2. Enable RLS on storage.objects (enabled by default in Supabase, reinforced here)
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;

-- 3. Drop prior versions if re-running cleanly
DROP POLICY IF EXISTS "AppNotes: users upload own lecture media" ON storage.objects;
DROP POLICY IF EXISTS "AppNotes: users read own lecture media" ON storage.objects;
DROP POLICY IF EXISTS "AppNotes: users update own lecture media" ON storage.objects;
DROP POLICY IF EXISTS "AppNotes: users delete own lecture media" ON storage.objects;

-- 4. INSERT policy: authenticated users can upload ONLY inside their own <auth.uid()>/ folder
CREATE POLICY "AppNotes: users upload own lecture media"
ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
  bucket_id = 'lecture-media'
  AND (storage.foldername(name))[1] = auth.uid()::text
);

-- 5. SELECT policy: authenticated users can read/list ONLY inside their own <auth.uid()>/ folder
CREATE POLICY "AppNotes: users read own lecture media"
ON storage.objects
FOR SELECT
TO authenticated
USING (
  bucket_id = 'lecture-media'
  AND (storage.foldername(name))[1] = auth.uid()::text
);

-- 6. UPDATE policy: authenticated users can overwrite/upsert ONLY inside their own <auth.uid()>/ folder
CREATE POLICY "AppNotes: users update own lecture media"
ON storage.objects
FOR UPDATE
TO authenticated
USING (
  bucket_id = 'lecture-media'
  AND (storage.foldername(name))[1] = auth.uid()::text
)
WITH CHECK (
  bucket_id = 'lecture-media'
  AND (storage.foldername(name))[1] = auth.uid()::text
);

-- 7. DELETE policy: authenticated users can delete ONLY inside their own <auth.uid()>/ folder
CREATE POLICY "AppNotes: users delete own lecture media"
ON storage.objects
FOR DELETE
TO authenticated
USING (
  bucket_id = 'lecture-media'
  AND (storage.foldername(name))[1] = auth.uid()::text
);
