BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- No backfill: municipal settings start empty and stored planning revisions stay intact.
CREATE TABLE "EscalaMunicipalHolidaySettings" (
  "tenantId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,
  "snapshot" JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EscalaMunicipalHolidaySettings_pkey" PRIMARY KEY ("tenantId"),
  CONSTRAINT "EscalaMunicipalHolidaySettings_tenantId_fkey" FOREIGN KEY ("tenantId")
    REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "EscalaMunicipalHolidaySettings_revision" CHECK ("revision" > 0),
  CONSTRAINT "EscalaMunicipalHolidaySettings_snapshot" CHECK (
    jsonb_typeof("snapshot") = 'object'
    AND "snapshot" ?& ARRAY['UMUARAMA', 'ICARAIMA']
    AND ("snapshot" - ARRAY['UMUARAMA', 'ICARAIMA']) = '{}'::jsonb
  )
);
COMMIT;
