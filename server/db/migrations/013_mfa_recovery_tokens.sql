-- One-time emailed authenticator reset links. These only clear the old TOTP
-- factor; administrators must enroll a new authenticator before privileged APIs work.
CREATE TABLE mfa_recovery_tokens (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX mfa_recovery_tokens_user_idx ON mfa_recovery_tokens (user_id, created_at DESC);
