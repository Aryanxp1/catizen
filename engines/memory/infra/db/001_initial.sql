BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE SCHEMA catizen;
REVOKE ALL ON SCHEMA catizen FROM PUBLIC;
SET LOCAL search_path = catizen, public;

CREATE DOMAIN sha256 AS text CHECK (VALUE ~ '^sha256:[0-9a-f]{64}$');
CREATE DOMAIN git_sha AS text CHECK (VALUE ~ '^[0-9a-f]{40}$');
CREATE TYPE publication_state AS ENUM ('draft', 'pending_review', 'published', 'superseded', 'revoked');
CREATE TYPE job_state AS ENUM ('queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled');

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject text NOT NULL UNIQUE
);

CREATE TABLE organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE
);

CREATE TABLE memberships (
  org_id uuid REFERENCES organizations,
  user_id uuid REFERENCES users,
  role text NOT NULL CHECK (role IN ('admin', 'reviewer', 'member')),
  PRIMARY KEY (org_id, user_id)
);

CREATE TABLE vaccines (
  id text PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations,
  owner_id uuid NOT NULL,
  FOREIGN KEY (org_id, owner_id) REFERENCES memberships
);

CREATE TABLE vaccine_versions (
  digest sha256 PRIMARY KEY,
  vaccine_id text NOT NULL REFERENCES vaccines,
  semver text NOT NULL,
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
  canonical_manifest text NOT NULL,
  parent_digest sha256 REFERENCES vaccine_versions,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (vaccine_id, semver),
  CHECK (parent_digest IS DISTINCT FROM digest),
  CHECK (canonical_manifest::jsonb = manifest),
  CHECK (digest = 'sha256:' || encode(public.digest(convert_to(canonical_manifest, 'UTF8'), 'sha256'), 'hex')),
  CHECK (manifest->>'id' IS NOT DISTINCT FROM vaccine_id),
  CHECK (manifest->>'version' IS NOT DISTINCT FROM semver),
  CHECK (manifest->>'parent_digest' IS NOT DISTINCT FROM parent_digest::text)
);

CREATE TABLE publications (
  digest sha256 PRIMARY KEY REFERENCES vaccine_versions,
  state publication_state NOT NULL DEFAULT 'draft'
);
CREATE INDEX publications_state_idx ON publications (state, digest);

CREATE TABLE evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations,
  kind text NOT NULL,
  source_uri text,
  commit_sha git_sha,
  digest sha256 NOT NULL,
  visibility text NOT NULL CHECK (visibility IN ('private', 'public_summary')),
  object_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, digest),
  CHECK (object_key = org_id::text || '/' || digest::text)
);

CREATE TABLE qualifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  digest sha256 NOT NULL REFERENCES vaccine_versions,
  level smallint NOT NULL CHECK (level BETWEEN 0 AND 4),
  reviewer_id uuid NOT NULL REFERENCES users,
  scope jsonb NOT NULL CHECK (jsonb_typeof(scope) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX qualification_level_idx ON qualifications (digest, level DESC);

CREATE TABLE qualification_evidence (
  qualification_id uuid REFERENCES qualifications,
  evidence_id uuid REFERENCES evidence,
  PRIMARY KEY (qualification_id, evidence_id)
);

CREATE FUNCTION reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% records are immutable', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER versions_immutable BEFORE UPDATE OR DELETE ON vaccine_versions
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TRIGGER qualifications_immutable BEFORE UPDATE OR DELETE ON qualifications
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TRIGGER qualification_evidence_immutable BEFORE UPDATE OR DELETE ON qualification_evidence
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TRIGGER evidence_immutable BEFORE UPDATE OR DELETE ON evidence
  FOR EACH ROW EXECUTE FUNCTION reject_change();

CREATE TABLE repositories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations,
  repo_ref text NOT NULL,
  UNIQUE (org_id, repo_ref),
  UNIQUE (org_id, id)
);

CREATE TABLE snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  repo_id uuid NOT NULL,
  commit_sha git_sha NOT NULL,
  lock_digest sha256,
  index_status text NOT NULL CHECK (index_status IN ('pending', 'ready', 'partial', 'failed')),
  FOREIGN KEY (org_id, repo_id) REFERENCES repositories (org_id, id),
  UNIQUE (repo_id, commit_sha),
  UNIQUE (org_id, id)
);

CREATE TABLE embedding_models (
  id text PRIMARY KEY,
  dimensions integer NOT NULL CHECK (dimensions BETWEEN 1 AND 16000),
  UNIQUE (id, dimensions)
);

CREATE TABLE chunks (
  snapshot_id uuid REFERENCES snapshots,
  id sha256,
  path text NOT NULL,
  symbol text NOT NULL,
  first_line integer NOT NULL CHECK (first_line >= 1),
  last_line integer NOT NULL CHECK (last_line >= first_line),
  content_digest sha256 NOT NULL,
  excerpt text NOT NULL,
  search_document tsvector GENERATED ALWAYS AS
    (to_tsvector('simple'::regconfig, path || ' ' || symbol || ' ' || excerpt)) STORED,
  model_id text,
  embedding vector,
  dimensions integer GENERATED ALWAYS AS (vector_dims(embedding)) STORED,
  PRIMARY KEY (snapshot_id, id),
  FOREIGN KEY (model_id, dimensions) REFERENCES embedding_models (id, dimensions) MATCH FULL
);
CREATE INDEX chunks_search_idx ON chunks USING gin (search_document);

CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  kind text NOT NULL,
  state job_state NOT NULL DEFAULT 'queued',
  request_hash sha256 NOT NULL,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  input jsonb NOT NULL,
  result jsonb,
  lease_token uuid,
  lease_until timestamptz,
  worker_id uuid,
  attempt smallint NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  max_attempts smallint NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  available_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, actor_id) REFERENCES memberships,
  UNIQUE (org_id, actor_id, idempotency_key),
  UNIQUE (org_id, id),
  CHECK (
    (state = 'running' AND lease_token IS NOT NULL AND lease_until IS NOT NULL AND worker_id IS NOT NULL)
    OR (state <> 'running' AND lease_token IS NULL AND lease_until IS NULL AND worker_id IS NULL)
  ),
  CHECK (attempt <= max_attempts)
);
CREATE INDEX jobs_ready_idx ON jobs (org_id, available_at, id) WHERE state = 'queued';
CREATE INDEX jobs_expiring_idx ON jobs (org_id, lease_until, id) WHERE state = 'running';

CREATE FUNCTION claim_job(tenant uuid, worker uuid, lease_duration interval)
  RETURNS SETOF jobs LANGUAGE plpgsql SET search_path = catizen, pg_catalog AS $$
BEGIN
  IF tenant IS NULL OR worker IS NULL OR lease_duration IS NULL OR
      lease_duration < interval '1 second' OR lease_duration > interval '10 minutes' THEN
    RAISE EXCEPTION 'Invalid job lease' USING ERRCODE = '22023';
  END IF;

  UPDATE jobs SET state = 'failed', result = '{"code":"LEASE_EXHAUSTED"}',
    worker_id = NULL, lease_token = NULL, lease_until = NULL
  WHERE id IN (
    SELECT id FROM jobs WHERE org_id = tenant AND state = 'running'
      AND lease_until <= statement_timestamp() AND attempt = max_attempts
    ORDER BY lease_until, id LIMIT 100 FOR UPDATE SKIP LOCKED
  );

  RETURN QUERY UPDATE jobs SET state = 'running', worker_id = worker,
    lease_token = gen_random_uuid(), lease_until = statement_timestamp() + lease_duration,
    attempt = attempt + 1
  WHERE id = (
    SELECT id FROM jobs WHERE org_id = tenant AND attempt < max_attempts AND (
      (state = 'queued' AND available_at <= statement_timestamp()) OR
      (state = 'running' AND lease_until <= statement_timestamp())
    )
    ORDER BY available_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  RETURNING *;
END;
$$;

CREATE FUNCTION settle_job(
  tenant uuid, job uuid, worker uuid, token uuid, next_state job_state, outcome jsonb,
  retry_delay interval DEFAULT interval '0 seconds'
) RETURNS boolean LANGUAGE plpgsql SET search_path = catizen, pg_catalog AS $$
BEGIN
  IF next_state IS NULL OR next_state NOT IN ('queued', 'waiting_approval', 'succeeded', 'failed') OR
      retry_delay IS NULL OR retry_delay < interval '0 seconds' OR retry_delay > interval '1 day' THEN
    RAISE EXCEPTION 'Invalid job transition' USING ERRCODE = '22023';
  END IF;
  UPDATE jobs SET state = CASE WHEN next_state = 'queued' AND attempt = max_attempts
      THEN 'failed'::job_state ELSE next_state END,
    result = outcome, available_at = statement_timestamp() + retry_delay,
    worker_id = NULL, lease_token = NULL, lease_until = NULL
  WHERE org_id = tenant AND id = job AND state = 'running' AND
    worker_id = worker AND lease_token = token AND lease_until > statement_timestamp();
  RETURN FOUND;
END;
$$;

CREATE TABLE runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  job_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  manifest_digest sha256 NOT NULL REFERENCES vaccine_versions,
  adapter_digest sha256 NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('PASS', 'FAIL', 'INCONCLUSIVE', 'NOT_APPLICABLE')),
  bundle_digest sha256 NOT NULL,
  FOREIGN KEY (org_id, job_id) REFERENCES jobs (org_id, id),
  FOREIGN KEY (org_id, snapshot_id) REFERENCES snapshots (org_id, id),
  UNIQUE (org_id, id)
);

CREATE TABLE findings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  run_id uuid NOT NULL,
  oracle_id text NOT NULL,
  target_sha git_sha NOT NULL,
  FOREIGN KEY (org_id, run_id) REFERENCES runs (org_id, id),
  UNIQUE (org_id, id)
);

CREATE TABLE patches (
  org_id uuid NOT NULL,
  finding_id uuid NOT NULL,
  diff_digest sha256,
  verification_state text NOT NULL CHECK (verification_state IN ('pending', 'verified', 'failed', 'denied')),
  FOREIGN KEY (org_id, finding_id) REFERENCES findings (org_id, id),
  PRIMARY KEY (finding_id, diff_digest)
);

CREATE TABLE subscriptions (
  org_id uuid NOT NULL,
  repo_id uuid NOT NULL,
  digest sha256 REFERENCES vaccine_versions,
  enforced boolean NOT NULL DEFAULT false,
  FOREIGN KEY (org_id, repo_id) REFERENCES repositories (org_id, id),
  PRIMARY KEY (repo_id, digest)
);

CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  approved_by uuid NOT NULL,
  action text NOT NULL,
  digest sha256 NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  FOREIGN KEY (org_id, actor_id) REFERENCES memberships,
  FOREIGN KEY (org_id, approved_by) REFERENCES memberships
);

CREATE FUNCTION consume_approval(tenant uuid, actor uuid, approval uuid, operation text, target sha256)
  RETURNS boolean LANGUAGE plpgsql SET search_path = catizen, pg_catalog AS $$
BEGIN
  UPDATE approvals SET used_at = statement_timestamp()
  FROM memberships reviewer
  WHERE approvals.id = approval AND approvals.org_id = tenant AND approvals.actor_id = actor AND
    approvals.action = operation AND approvals.digest = target AND approvals.used_at IS NULL AND
    approvals.expires_at > statement_timestamp() AND reviewer.org_id = tenant AND
    reviewer.user_id = approvals.approved_by AND reviewer.role IN ('admin', 'reviewer');
  RETURN FOUND;
END;
$$;

CREATE TABLE audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  action text NOT NULL,
  digest sha256,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, actor_id) REFERENCES memberships
);
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit
  FOR EACH ROW EXECUTE FUNCTION reject_change();

CREATE TABLE registry_changes (
  sequence bigint PRIMARY KEY,
  digest sha256 NOT NULL REFERENCES vaccine_versions,
  state publication_state NOT NULL CHECK (state IN ('published', 'superseded', 'revoked')),
  signature text NOT NULL CHECK (length(signature) BETWEEN 1 AND 1024),
  key_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER registry_changes_append_only BEFORE UPDATE OR DELETE ON registry_changes
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TABLE registry_cursor (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  last_sequence bigint NOT NULL DEFAULT 0
);
INSERT INTO registry_cursor DEFAULT VALUES;

CREATE FUNCTION transition_registry(
  target sha256, next_state publication_state, actor uuid, approval uuid, signed_change text, key text
) RETURNS bigint LANGUAGE plpgsql SET search_path = catizen, pg_catalog AS $$
DECLARE
  tenant uuid;
  prior publication_state;
  change_sequence bigint;
BEGIN
  SELECT publications.state, vaccines.org_id INTO STRICT prior, tenant
  FROM publications JOIN vaccine_versions USING (digest) JOIN vaccines ON vaccine_versions.vaccine_id = vaccines.id
  WHERE publications.digest = target FOR UPDATE OF publications;

  IF next_state = 'published' AND prior = 'pending_review' THEN
    IF NOT EXISTS (
      SELECT 1 FROM qualifications q
      JOIN qualification_evidence qe ON qe.qualification_id = q.id
      JOIN evidence e ON e.id = qe.evidence_id AND e.org_id = tenant
      JOIN memberships reviewer ON reviewer.user_id = q.reviewer_id AND reviewer.org_id = tenant
      WHERE q.digest = target AND q.level >= 2 AND reviewer.role IN ('admin', 'reviewer')
    ) THEN
      RAISE EXCEPTION 'Source validation is required for publication' USING ERRCODE = '55000';
    END IF;
  ELSIF next_state = 'superseded' AND prior = 'published' THEN
    NULL;
  ELSIF next_state = 'revoked' AND prior IN ('published', 'superseded') THEN
    NULL;
  ELSE
    RAISE EXCEPTION 'Invalid registry transition' USING ERRCODE = '55000';
  END IF;

  IF NOT consume_approval(tenant, actor, approval, next_state::text, target) THEN
    RAISE EXCEPTION 'Required approval is missing, expired or already used' USING ERRCODE = '42501';
  END IF;

  UPDATE registry_cursor SET last_sequence = last_sequence + 1 RETURNING last_sequence INTO change_sequence;
  UPDATE publications SET state = next_state WHERE digest = target;
  INSERT INTO registry_changes (sequence, digest, state, signature, key_id)
    VALUES (change_sequence, target, next_state, signed_change, key);
  INSERT INTO audit (org_id, actor_id, action, digest) VALUES (tenant, actor, next_state::text, target);
  RETURN change_sequence;
END;
$$;

CREATE FUNCTION resume_job(tenant uuid, job uuid, actor uuid, approval uuid)
  RETURNS boolean LANGUAGE plpgsql SET search_path = catizen, pg_catalog AS $$
DECLARE
  target sha256;
BEGIN
  SELECT request_hash INTO target FROM jobs
    WHERE org_id = tenant AND id = job AND actor_id = actor AND state = 'waiting_approval'
    FOR UPDATE;
  IF NOT FOUND OR NOT consume_approval(tenant, actor, approval, 'resume_job', target) THEN
    RETURN false;
  END IF;
  UPDATE jobs SET state = 'queued', available_at = statement_timestamp(), attempt = attempt - 1
    WHERE id = job;
  INSERT INTO audit (org_id, actor_id, action, digest) VALUES (tenant, actor, 'resume_job', target);
  RETURN true;
END;
$$;

CREATE FUNCTION cancel_job(tenant uuid, job uuid, actor uuid)
  RETURNS boolean LANGUAGE plpgsql SET search_path = catizen, pg_catalog AS $$
DECLARE
  target sha256;
BEGIN
  UPDATE jobs SET state = 'cancelled', lease_token = NULL, lease_until = NULL, worker_id = NULL
    WHERE org_id = tenant AND id = job AND actor_id = actor AND state IN ('queued', 'running', 'waiting_approval')
    RETURNING request_hash INTO target;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO audit (org_id, actor_id, action, digest) VALUES (tenant, actor, 'cancel_job', target);
  RETURN true;
END;
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA catizen FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA catizen FROM PUBLIC;

COMMIT;
