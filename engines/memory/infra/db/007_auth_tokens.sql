BEGIN;
SET LOCAL search_path = catizen, public;

ALTER TABLE api_tokens
  ADD COLUMN IF NOT EXISTS id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  ADD COLUMN IF NOT EXISTS label text NOT NULL DEFAULT 'API Token' CHECK (length(label) BETWEEN 1 AND 120),
  ADD COLUMN IF NOT EXISTS token_prefix text NOT NULL DEFAULT 'imn_' CHECK (length(token_prefix) BETWEEN 4 AND 24),
  ADD COLUMN IF NOT EXISTS revoked_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_used_at timestamptz;

CREATE TABLE user_credentials (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email text NOT NULL UNIQUE CHECK (length(email) BETWEEN 3 AND 254),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 120),
  password_salt bytea NOT NULL CHECK (octet_length(password_salt) = 16),
  password_hash bytea NOT NULL CHECK (octet_length(password_hash) = 64),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE user_identities (
  provider text NOT NULL CHECK (provider IN ('github')),
  provider_user_id text NOT NULL CHECK (length(provider_user_id) BETWEEN 1 AND 120),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  login text NOT NULL CHECK (length(login) BETWEEN 1 AND 120),
  email text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, provider_user_id)
);
CREATE TABLE user_sessions (
  token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_org_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX user_sessions_user_idx ON user_sessions (user_id);
CREATE INDEX api_tokens_org_idx ON api_tokens (org_id, created_at DESC);
REVOKE ALL ON user_credentials, user_identities, user_sessions FROM PUBLIC;
COMMIT;
