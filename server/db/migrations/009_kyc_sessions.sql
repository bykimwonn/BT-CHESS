-- Server-side KYC sessions.
--
-- A row is created before we call the provider so an inbound webhook can always
-- be matched to an account, and the provider reference is stored separately from
-- our own id. Decisions are retained verbatim for audit, while the derived flags
-- live on `users` and are written only by the verification services.
CREATE TABLE kyc_sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'created',
  decision JSONB NOT NULL DEFAULT '{}'::jsonb,
  failure_reason TEXT,
  return_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX kyc_sessions_provider_ref_idx
  ON kyc_sessions (provider, provider_session_id)
  WHERE provider_session_id IS NOT NULL;
CREATE INDEX kyc_sessions_user_idx ON kyc_sessions (user_id, created_at DESC);
