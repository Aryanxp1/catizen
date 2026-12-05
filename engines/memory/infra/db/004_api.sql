BEGIN;
SET LOCAL search_path = catizen, public;

CREATE TABLE api_tokens (
  token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  user_id uuid NOT NULL,
  org_id uuid NOT NULL,
  scopes text[] NOT NULL CHECK (cardinality(scopes) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, user_id) REFERENCES memberships
);

CREATE TABLE api_idempotency (
  actor_id uuid NOT NULL REFERENCES users,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  request_digest sha256 NOT NULL,
  response_status integer NOT NULL CHECK (response_status BETWEEN 200 AND 599),
  response_body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (actor_id, idempotency_key)
);

CREATE OR REPLACE FUNCTION consume_approval(tenant uuid, actor uuid, approval uuid, operation text, target sha256)
  RETURNS boolean LANGUAGE plpgsql SET search_path = catizen, pg_catalog AS $$
BEGIN
  UPDATE approvals SET used_at = statement_timestamp()
  FROM memberships reviewer
  WHERE approvals.id = approval AND approvals.org_id = tenant AND approvals.actor_id = actor AND
    approvals.action = CASE WHEN operation = 'superseded' THEN 'published' ELSE operation END AND
    approvals.digest = target AND approvals.used_at IS NULL AND approvals.expires_at > statement_timestamp() AND
    reviewer.org_id = tenant AND reviewer.user_id = approvals.approved_by AND reviewer.role IN ('admin', 'reviewer');
  RETURN FOUND;
END;
$$;

REVOKE ALL ON api_tokens, api_idempotency FROM PUBLIC;
COMMIT;
