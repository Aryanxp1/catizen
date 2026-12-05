BEGIN;
SET LOCAL search_path = catizen, public;

ALTER TABLE snapshots ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE patches
  ADD COLUMN diff text CHECK (
    octet_length(diff) <= 200000 AND
    diff_digest = 'sha256:' || encode(public.digest(convert_to(diff, 'UTF8'), 'sha256'), 'hex')
  ),
  ADD COLUMN verification jsonb CHECK (
    jsonb_typeof(verification) = 'object' AND octet_length(verification::text) <= 64000
  );
COMMIT;
