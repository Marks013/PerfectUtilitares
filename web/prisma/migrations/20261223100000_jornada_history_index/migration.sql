BEGIN;

SET LOCAL lock_timeout = '5s';

-- "My history" filters by user and sorts by date. The composite index also covers lookups by user alone.
CREATE INDEX "JornadaValidation_userId_createdAt_idx" ON "JornadaValidation"("userId", "createdAt");
DROP INDEX "JornadaValidation_userId_idx";

-- Both are already covered by a unique index that starts with the same columns. No data is removed.
DROP INDEX "UserUsageDaily_userId_date_idx";
DROP INDEX "UnimedEmailDailySequence_tenantId_day_idx";

COMMIT;
