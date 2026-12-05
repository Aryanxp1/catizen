BEGIN;
SET LOCAL search_path = catizen, public;

ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'team' CHECK (kind IN ('personal', 'team')),
  ADD COLUMN IF NOT EXISTS share_fixes_to_community boolean NOT NULL DEFAULT false;

CREATE TABLE device_authorizations (
  device_code_hash bytea PRIMARY KEY CHECK (octet_length(device_code_hash) = 32),
  user_code text NOT NULL UNIQUE CHECK (length(user_code) BETWEEN 6 AND 16),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  client_label text NOT NULL DEFAULT 'Catizen CLI' CHECK (length(client_label) BETWEEN 1 AND 120),
  approved_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX device_authorizations_expires_idx ON device_authorizations (expires_at);

CREATE TABLE community_fixes (
  id sha256 PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE,
  source_org_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
  stack text NOT NULL DEFAULT 'Community' CHECK (length(stack) BETWEEN 1 AND 80),
  difficulty text NOT NULL DEFAULT 'niche' CHECK (difficulty IN ('common-ai-trap', 'niche')),
  tags text[] NOT NULL DEFAULT ARRAY['community']::text[],
  fix jsonb NOT NULL CHECK (jsonb_typeof(fix) = 'object' AND octet_length(fix::text) <= 65536),
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX community_fixes_published_idx ON community_fixes (published_at DESC);

REVOKE ALL ON device_authorizations, community_fixes FROM PUBLIC;
COMMIT;
