-- Do not infer the origin of a CPF already saved by the old importer.
ALTER TABLE "UnimedPayrollLoan"
  ADD COLUMN "sourceCpfNormalized" TEXT,
  ADD COLUMN "sourceIdentityRecorded" BOOLEAN NOT NULL DEFAULT false;
