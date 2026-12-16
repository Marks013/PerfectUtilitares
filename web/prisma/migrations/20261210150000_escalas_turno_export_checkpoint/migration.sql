CREATE TYPE "EscalaTurnoExportFormat" AS ENUM ('CADASTRO', 'VINCULOS');

CREATE TABLE "EscalaTurnoExportCheckpoint" (
    "tenantId" TEXT NOT NULL,
    "format" "EscalaTurnoExportFormat" NOT NULL,
    "subject" VARCHAR(64) NOT NULL,
    "signature" CHAR(64) NOT NULL,
    "batchId" UUID NOT NULL,
    "emittedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EscalaTurnoExportCheckpoint_pkey" PRIMARY KEY ("tenantId", "format", "subject")
);

ALTER TABLE "EscalaTurnoExportCheckpoint"
ADD CONSTRAINT "EscalaTurnoExportCheckpoint_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
