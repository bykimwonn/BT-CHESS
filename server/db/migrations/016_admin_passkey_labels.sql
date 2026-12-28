-- Passkeys are durable secrets, so an administrator needs to recognise which
-- device each row belongs to. The label is cosmetic and never used for
-- authentication; the credential id, public key and counter remain the only
-- values the verifier trusts.
ALTER TABLE admin_passkeys ADD COLUMN IF NOT EXISTS label TEXT;
