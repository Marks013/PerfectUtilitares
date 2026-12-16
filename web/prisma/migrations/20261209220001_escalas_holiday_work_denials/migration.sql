BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- No backfill: a closed holiday permits separate recording unless explicitly blocked.
CREATE TABLE "EscalaHolidayWorkDenial" (
  "tenantId" TEXT NOT NULL,
  "municipality" TEXT NOT NULL,
  "date" TEXT NOT NULL,
  CONSTRAINT "EscalaHolidayWorkDenial_pkey" PRIMARY KEY ("tenantId", "municipality", "date"),
  CONSTRAINT "EscalaHolidayWorkDenial_tenantId_fkey" FOREIGN KEY ("tenantId")
    REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "EscalaHolidayWorkDenial_municipality" CHECK ("municipality" IN ('ICARAIMA', 'UMUARAMA')),
  CONSTRAINT "EscalaHolidayWorkDenial_date" CHECK ("date" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
);
COMMIT;
