BEGIN;
SET LOCAL search_path = catizen, public;

-- One row per organization. Its row lock serializes appends so that committed
-- sequence numbers are contiguous and follow commit order.
CREATE TABLE fix_cursors (
  org_id uuid PRIMARY KEY REFERENCES organizations,
  last_sequence bigint NOT NULL DEFAULT 0 CHECK (last_sequence >= 0)
);

CREATE TABLE fix_events (
  org_id uuid NOT NULL REFERENCES organizations,
  sequence bigint NOT NULL CHECK (sequence > 0),
  event_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('save', 'outcome', 'retire')),
  fix_id sha256 NOT NULL,
  payload_digest sha256 NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND octet_length(payload::text) <= 131072),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, sequence),
  UNIQUE (org_id, event_id),
  FOREIGN KEY (org_id, actor_id) REFERENCES memberships
);

CREATE INDEX fix_events_saved_ids ON fix_events(org_id, fix_id) WHERE event_type = 'save';

CREATE TRIGGER fix_events_immutable BEFORE UPDATE OR DELETE ON fix_events
  FOR EACH ROW EXECUTE FUNCTION reject_change();

REVOKE ALL ON fix_cursors, fix_events FROM PUBLIC;
COMMIT;
