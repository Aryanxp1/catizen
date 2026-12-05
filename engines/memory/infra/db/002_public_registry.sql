BEGIN;
SET LOCAL search_path = catizen, public;

CREATE VIEW registry_public_versions AS
SELECT v.vaccine_id AS id, v.semver AS version, v.digest, v.manifest->>'title' AS title,
  v.manifest->>'contract' AS contract, v.manifest->>'failure_family' AS "failureFamily",
  q.level, p.state, v.manifest
FROM vaccine_versions v
JOIN publications p USING (digest)
JOIN LATERAL (
  SELECT max(level)::integer AS level FROM qualifications WHERE digest = v.digest
) q ON q.level >= 2
WHERE p.state IN ('published', 'superseded', 'revoked');

CREATE VIEW registry_public_evidence AS
SELECT DISTINCT p.digest AS version_digest, e.kind, e.digest, e.source_uri AS "sourceUri"
FROM registry_public_versions p
JOIN vaccines v ON v.id = p.id
JOIN qualifications q ON q.digest = p.digest AND q.level >= 2
JOIN qualification_evidence qe ON qe.qualification_id = q.id
JOIN evidence e ON e.id = qe.evidence_id AND e.org_id = v.org_id
WHERE e.visibility = 'public_summary';

CREATE VIEW registry_public_changes AS
SELECT sequence, digest, state, signature, key_id FROM registry_changes;

REVOKE ALL ON registry_public_versions, registry_public_evidence, registry_public_changes FROM PUBLIC;
COMMIT;
