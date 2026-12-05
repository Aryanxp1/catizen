BEGIN;
SET LOCAL search_path = catizen, public;

-- NET-03/04: independently observed transfer outcomes that are not defects in a fix
-- (missing prerequisite, architectural exception, adapter weakness, environment mismatch).
CREATE TABLE fix_transfer_reports (
  org_id uuid NOT NULL REFERENCES organizations,
  event_id uuid NOT NULL,
  fix_id sha256 NOT NULL,
  actor_id uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN ('missing_prerequisite', 'architectural_exception', 'adapter_weakness', 'environment_mismatch')),
  environment text CHECK (environment IS NULL OR char_length(environment) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id),
  FOREIGN KEY (org_id, actor_id) REFERENCES memberships
);
CREATE INDEX fix_transfer_reports_fix ON fix_transfer_reports(org_id, fix_id);

REVOKE ALL ON fix_transfer_reports FROM PUBLIC;
COMMIT;
