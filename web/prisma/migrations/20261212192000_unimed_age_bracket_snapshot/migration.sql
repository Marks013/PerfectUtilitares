BEGIN;

ALTER TABLE "UnimedBillingSetting" ADD COLUMN "ageBracketSnapshot" JSONB;

-- Existing periods had no immutable brackets. Freeze the definitions that
-- were observable at upgrade; do not claim to recover overwritten values.
WITH legacy AS (
  SELECT "tenantId", jsonb_agg(jsonb_build_object(
    'code', "code", 'label', "label", 'minAge', "minAge",
    'maxAge', "maxAge", 'sortOrder', "sortOrder"
  ) ORDER BY "sortOrder", "code") AS brackets
  FROM "UnimedAgeBracket"
  WHERE "active"
  GROUP BY "tenantId"
)
UPDATE "UnimedBillingSetting" AS billing
SET "ageBracketSnapshot" = legacy.brackets
FROM legacy
WHERE billing."tenantId" = legacy."tenantId";

COMMIT;
