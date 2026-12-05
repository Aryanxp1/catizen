BEGIN;
SET LOCAL search_path = catizen, public;

-- NET-06: distributed exploration coordination. Agents and CI runners record which schedules of a
-- scenario they already executed and which failure signatures they confirmed, so others skip them.
CREATE TABLE exploration_marks (
  org_id uuid NOT NULL REFERENCES organizations,
  scenario_key text NOT NULL CHECK (scenario_key ~ '^[a-f0-9]{32}$'),
  kind text NOT NULL CHECK (kind IN ('schedule', 'signature')),
  digest text NOT NULL CHECK (digest ~ '^sha256:[a-f0-9]{64}$'),
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, scenario_key, kind, digest),
  FOREIGN KEY (org_id, actor_id) REFERENCES memberships
);

REVOKE ALL ON exploration_marks FROM PUBLIC;
COMMIT;
