-- One active Quota-Flow desktop session per user.
-- New logins replace the row; old clients receive the UPDATE via Realtime.

CREATE TABLE IF NOT EXISTS public.user_active_sessions (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  session_id UUID NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.user_active_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_active_sessions_select_own ON public.user_active_sessions;
CREATE POLICY user_active_sessions_select_own
ON public.user_active_sessions
FOR SELECT
TO authenticated
USING (user_id = auth.uid());

CREATE OR REPLACE FUNCTION public.claim_active_session()
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_session_id UUID;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authentication required';
  END IF;

  v_session_id := NULLIF(auth.jwt() ->> 'session_id', '')::UUID;
  IF v_session_id IS NULL THEN
    RAISE EXCEPTION 'session_id claim is required';
  END IF;

  -- Ensure concurrent first logins serialize before choosing the winner.
  PERFORM pg_advisory_xact_lock(hashtextextended(auth.uid()::TEXT, 0));

  INSERT INTO public.user_active_sessions (user_id, session_id, updated_at)
  VALUES (auth.uid(), v_session_id, now())
  ON CONFLICT (user_id) DO UPDATE
  SET session_id = EXCLUDED.session_id,
      updated_at = EXCLUDED.updated_at;

  RETURN v_session_id;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_active_session() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_active_session() TO authenticated;
GRANT SELECT ON public.user_active_sessions TO authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'user_active_sessions'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.user_active_sessions;
  END IF;
END $$;
