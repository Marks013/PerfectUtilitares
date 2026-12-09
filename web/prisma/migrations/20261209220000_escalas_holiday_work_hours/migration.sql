BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Reporting facts outside immutable planning JSON. No duration is not zero
-- hours. Removal gets its own marker to preserve prior published revisions.
CREATE TABLE "EscalaHolidayWorkHours" (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,
  "employeeId" TEXT NOT NULL,
  "date" TEXT NOT NULL,
  "version" INTEGER NOT NULL CHECK ("version" > 0),
  "category" TEXT NOT NULL CHECK ("category" IN ('ENC', 'EMPLOYEE')),
  "workedMinutes" INTEGER CHECK ("workedMinutes" BETWEEN 1 AND 1439),
  "removed" BOOLEAN NOT NULL DEFAULT false,
  "punches" TEXT[] NOT NULL,
  CONSTRAINT "EscalaHolidayWorkHours_pkey" PRIMARY KEY ("tenantId", "workspaceId", "revision", "employeeId", "date"),
  CONSTRAINT "EscalaHolidayWorkHours_revision_fkey" FOREIGN KEY ("tenantId", "workspaceId", "revision")
    REFERENCES "EscalaRevision" ("tenantId", "workspaceId", "revision") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "EscalaHolidayWorkHours_payload_check" CHECK (
    (("removed" OR "category" = 'EMPLOYEE') AND "workedMinutes" IS NULL AND cardinality("punches") = 0)
    OR (NOT "removed" AND "category" = 'ENC' AND "workedMinutes" IS NOT NULL AND cardinality("punches") IN (0, 4))
  )
);
COMMIT;
