BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Administrative city and Sunday closing per tenant and branch. Replaces the hard-coded branch 02 rule.
CREATE TABLE "EscalaBranchProfile" (
  "tenantId" TEXT NOT NULL,
  "branchCode" TEXT NOT NULL,
  "municipality" TEXT NOT NULL,
  "closesOnSunday" BOOLEAN NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EscalaBranchProfile_pkey" PRIMARY KEY ("tenantId", "branchCode"),
  CONSTRAINT "EscalaBranchProfile_tenantId_fkey" FOREIGN KEY ("tenantId")
    REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "EscalaBranchProfile_municipality" CHECK ("municipality" IN ('UMUARAMA', 'ICARAIMA'))
);

-- Keeps today's behaviour: only tenants that already have branch 02 workspaces receive the Icaraima profile.
-- Stored revisions are not touched; branches without a row keep the legacy rule until an administrator sets one.
INSERT INTO "EscalaBranchProfile" ("tenantId", "branchCode", "municipality", "closesOnSunday", "updatedAt")
SELECT DISTINCT "tenantId", '02', 'ICARAIMA', TRUE, CURRENT_TIMESTAMP
FROM "EscalaWorkspace"
WHERE "branchCode" IN ('02', '2')
ON CONFLICT DO NOTHING;
COMMIT;
