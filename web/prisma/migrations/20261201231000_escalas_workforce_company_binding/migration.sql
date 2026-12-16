BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The first confirmed FPRE136 import stores a normalized company binding.
-- Older snapshots without a binding remain valid; no rows are rewritten.
ALTER TABLE "EscalaWorkforce"
  DROP CONSTRAINT "EscalaWorkforce_snapshot",
  ADD CONSTRAINT "EscalaWorkforce_snapshot" CHECK (
    jsonb_typeof("snapshot") = 'object'
    AND "snapshot" ?& ARRAY['version', 'people', 'catalogs', 'absences']
    AND ("snapshot" - ARRAY['version', 'people', 'catalogs', 'absences', 'sourceCompanyCode']) = '{}'::jsonb
    AND "snapshot"->'version' = '1'::jsonb
    AND jsonb_typeof("snapshot"->'people') = 'array'
    AND jsonb_typeof("snapshot"->'catalogs') = 'array'
    AND jsonb_typeof("snapshot"->'absences') = 'array'
    AND (
      NOT ("snapshot" ? 'sourceCompanyCode')
      OR (
        jsonb_typeof("snapshot"->'sourceCompanyCode') = 'string'
        AND "snapshot"->>'sourceCompanyCode' ~ '^(0|[1-9][0-9]{0,59})$'
      )
    )
  );

COMMIT;
