BEGIN;
SET LOCAL search_path = catizen, public;

-- MEM-06: verified repository immunity state shared across an organization's agents and devices.
-- Rows are keyed by an opaque repository key (a digest of the normalized origin URL). Each entry keeps the
-- newest verification; clients re-validate evidence against their own content hashes before trusting it,
-- and treat pulled checks they have not approved locally as unresolved.
CREATE TABLE repo_immunity_entries (
  org_id uuid NOT NULL REFERENCES organizations,
  repo_key text NOT NULL CHECK (repo_key ~ '^[a-f0-9]{32}$'),
  digest text NOT NULL CHECK (char_length(digest) BETWEEN 1 AND 200),
  entry jsonb NOT NULL CHECK (jsonb_typeof(entry) = 'object' AND octet_length(entry::text) <= 32768),
  verified_at timestamptz,
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, repo_key, digest),
  FOREIGN KEY (org_id, updated_by) REFERENCES memberships
);

REVOKE ALL ON repo_immunity_entries FROM PUBLIC;
COMMIT;
