BEGIN;
SET LOCAL search_path = catizen, public;

DO $$
DECLARE
  tenant uuid;
  actor uuid;
  reviewer uuid;
  approval uuid;
  revocation uuid;
  resume_approval uuid;
  qualification_id uuid;
  evidence_id uuid;
  canonical text := '{"id":"catizen.example","version":"0.1.0"}';
  version_digest sha256 := 'sha256:' || encode(public.digest(canonical, 'sha256'), 'hex');
  worker_one uuid := gen_random_uuid();
  worker_two uuid := gen_random_uuid();
  job_id uuid;
  first_lease uuid;
  next_lease uuid;
  change_sequence bigint;
  settled boolean;
BEGIN
  INSERT INTO organizations (slug) VALUES ('qualification-smoke') RETURNING id INTO tenant;
  INSERT INTO users (subject) VALUES ('smoke-actor') RETURNING id INTO actor;
  INSERT INTO users (subject) VALUES ('smoke-reviewer') RETURNING id INTO reviewer;
  INSERT INTO memberships (org_id, user_id, role) VALUES
    (tenant, actor, 'member'), (tenant, reviewer, 'reviewer');
  INSERT INTO vaccines (id, org_id, owner_id) VALUES ('catizen.example', tenant, actor);

  BEGIN
    INSERT INTO vaccine_versions (digest, vaccine_id, semver, manifest, canonical_manifest)
      VALUES ('sha256:' || repeat('0', 64), 'catizen.example', '0.1.0', canonical::jsonb, canonical);
    RAISE EXCEPTION 'A wrong content digest was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO vaccine_versions (digest, vaccine_id, semver, manifest, canonical_manifest)
    VALUES (version_digest, 'catizen.example', '0.1.0', canonical::jsonb, canonical);
  BEGIN
    UPDATE vaccine_versions SET semver = '0.2.0' WHERE digest = version_digest;
    RAISE EXCEPTION 'A version was rewritten';
  EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
  END;

  INSERT INTO publications (digest, state) VALUES (version_digest, 'pending_review');
  INSERT INTO approvals (org_id, actor_id, approved_by, action, digest, expires_at)
    VALUES (tenant, actor, reviewer, 'published', version_digest, now() + interval '1 minute')
    RETURNING id INTO approval;
  BEGIN
    PERFORM transition_registry(version_digest, 'published', actor, approval, 'fixture', 'test-key');
    RAISE EXCEPTION 'An unqualified release was published';
  EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
  END;
  INSERT INTO qualifications (digest, level, reviewer_id, scope)
    VALUES (version_digest, 2, reviewer, '{"fixture":true}') RETURNING id INTO qualification_id;
  INSERT INTO evidence (org_id, kind, digest, visibility, object_key)
    VALUES (tenant, 'run', version_digest, 'public_summary', tenant::text || '/' || version_digest::text)
    RETURNING id INTO evidence_id;
  INSERT INTO qualification_evidence VALUES (qualification_id, evidence_id);
  BEGIN
    PERFORM transition_registry(version_digest, 'published', actor, gen_random_uuid(), 'fixture', 'test-key');
    RAISE EXCEPTION 'A release was published without the exact approval';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF transition_registry(version_digest, 'published', actor, approval, 'fixture', 'test-key') <> 1 THEN
    RAISE EXCEPTION 'Publication was not recorded at sequence one';
  END IF;
  INSERT INTO approvals (org_id, actor_id, approved_by, action, digest, expires_at)
    VALUES (tenant, actor, reviewer, 'revoked', version_digest, now() + interval '1 minute')
    RETURNING id INTO revocation;
  change_sequence := transition_registry(version_digest, 'revoked', actor, revocation, 'fixture', 'test-key');
  IF change_sequence <> 2 OR
      NOT EXISTS (SELECT 1 FROM publications WHERE digest = version_digest AND state = 'revoked') THEN
    RAISE EXCEPTION 'Revocation was not recorded at sequence two';
  END IF;

  INSERT INTO jobs (org_id, actor_id, kind, request_hash, idempotency_key, input)
    VALUES (tenant, actor, 'qualify', version_digest, 'smoke-job', '{}') RETURNING id INTO job_id;
  SELECT lease_token INTO STRICT first_lease FROM claim_job(tenant, worker_one, interval '10 seconds');
  IF EXISTS (SELECT 1 FROM claim_job(tenant, worker_two, interval '10 seconds')) THEN
    RAISE EXCEPTION 'A second worker claimed an active job';
  END IF;
  UPDATE jobs SET lease_until = statement_timestamp() - interval '1 second' WHERE id = job_id;
  SELECT lease_token INTO STRICT next_lease FROM claim_job(tenant, worker_two, interval '10 seconds');
  IF first_lease = next_lease OR settle_job(tenant, job_id, worker_one, first_lease, 'succeeded', '{}') THEN
    RAISE EXCEPTION 'An expired worker committed a result';
  END IF;
  settled := settle_job(tenant, job_id, worker_two, next_lease, 'succeeded', '{"verified":true}');
  IF NOT settled OR
      NOT EXISTS (SELECT 1 FROM jobs WHERE id = job_id AND state = 'succeeded' AND attempt = 2) THEN
    RAISE EXCEPTION 'The current worker could not commit its result';
  END IF;

  INSERT INTO jobs (org_id, actor_id, kind, request_hash, idempotency_key, input, max_attempts)
    VALUES (tenant, actor, 'repair', version_digest, 'waiting-job', '{}', 1) RETURNING id INTO job_id;
  SELECT lease_token INTO STRICT first_lease FROM claim_job(tenant, worker_one, interval '10 seconds');
  IF NOT settle_job(tenant, job_id, worker_one, first_lease, 'waiting_approval', '{}') THEN
    RAISE EXCEPTION 'A worker could not wait for approval';
  END IF;
  IF resume_job(tenant, job_id, actor, gen_random_uuid()) THEN
    RAISE EXCEPTION 'A job resumed without approval';
  END IF;
  INSERT INTO approvals (org_id, actor_id, approved_by, action, digest, expires_at)
    VALUES (tenant, actor, reviewer, 'resume_job', version_digest, now() + interval '1 minute')
    RETURNING id INTO resume_approval;
  IF NOT resume_job(tenant, job_id, actor, resume_approval) THEN
    RAISE EXCEPTION 'An approved job could not resume';
  END IF;
  SELECT lease_token INTO STRICT next_lease FROM claim_job(tenant, worker_two, interval '10 seconds');
  IF NOT cancel_job(tenant, job_id, actor) THEN
    RAISE EXCEPTION 'An actor could not cancel their job';
  END IF;
  IF settle_job(tenant, job_id, worker_two, next_lease, 'succeeded', '{}') THEN
    RAISE EXCEPTION 'A cancelled job committed a result';
  END IF;
END;
$$;
ROLLBACK;
\echo Registry and job persistence smoke passed
