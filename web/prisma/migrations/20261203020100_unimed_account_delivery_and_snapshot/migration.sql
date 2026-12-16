CREATE TYPE "UnimedExcelSnapshotScope" AS ENUM ('FULL', 'CALCULATION');

-- Older servers omit this column. Keep their credentials usable during and after rollback.
ALTER TABLE "UnimedExcelDevice"
  ADD COLUMN "snapshotScope" "UnimedExcelSnapshotScope" NOT NULL DEFAULT 'FULL';

ALTER TABLE "UnimedEmailEvent" ADD COLUMN "rejectedRecipientCount" INTEGER;
-- A pending send from the previous implementation may already have reached SMTP.
-- Module access sessions are independent of delivery events and keep their existing state.
UPDATE "UnimedEmailEvent" SET "status" = 'SENDING' WHERE "status" = 'PENDING';

CREATE TABLE "UnimedExcelSnapshotRevision" (
  "tenantId" TEXT NOT NULL,
  "revision" BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT "UnimedExcelSnapshotRevision_pkey" PRIMARY KEY ("tenantId"),
  CONSTRAINT "UnimedExcelSnapshotRevision_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE FUNCTION unimed_excel_snapshot_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  old_query TEXT;
  new_query TEXT;
  tenants_query TEXT;
BEGIN
  IF TG_TABLE_NAME = 'UnimedAddress' THEN
    old_query := 'SELECT b."tenantId" FROM old_rows r JOIN "UnimedBeneficiary" b ON b.id = r."beneficiaryId"';
    new_query := 'SELECT b."tenantId" FROM new_rows r JOIN "UnimedBeneficiary" b ON b.id = r."beneficiaryId"';
  ELSE
    old_query := 'SELECT "tenantId" FROM old_rows';
    new_query := 'SELECT "tenantId" FROM new_rows';
  END IF;
  CASE TG_OP
    WHEN 'INSERT' THEN tenants_query := new_query;
    WHEN 'UPDATE' THEN tenants_query := old_query || ' UNION ' || new_query;
    WHEN 'DELETE' THEN tenants_query := old_query;
  END CASE;

  -- Transition tables keep the cost proportional to affected tenants in bulk imports.
  EXECUTE 'INSERT INTO "UnimedExcelSnapshotRevision" ("tenantId", "revision")
    SELECT DISTINCT tenant.id, 1 FROM (' || tenants_query || ') changed
    JOIN "Tenant" tenant ON tenant.id = changed."tenantId"
    ORDER BY tenant.id
    ON CONFLICT ("tenantId") DO UPDATE
    SET "revision" = "UnimedExcelSnapshotRevision"."revision" + 1';
  RETURN NULL;
END;
$$;

DO $$
DECLARE
  snapshot_table TEXT;
BEGIN
  FOREACH snapshot_table IN ARRAY ARRAY[
    'UnimedCompetency',
    'UnimedBranch',
    'UnimedBeneficiary',
    'UnimedAddress',
    'UnimedInvoiceItem',
    'UnimedPayrollLoan',
    'UnimedAgeBracket',
    'UnimedPlanPriceVersion',
    'UnimedAddonPriceVersion',
    'UnimedBillingSetting',
    'UnimedCalculationRuleVersion',
    'UnimedExclusionReason'
  ] LOOP
    EXECUTE format('CREATE TRIGGER unimed_excel_revision_insert AFTER INSERT ON %I
      REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION unimed_excel_snapshot_changed()', snapshot_table);
    EXECUTE format('CREATE TRIGGER unimed_excel_revision_update AFTER UPDATE ON %I
      REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION unimed_excel_snapshot_changed()', snapshot_table);
    EXECUTE format('CREATE TRIGGER unimed_excel_revision_delete AFTER DELETE ON %I
      REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION unimed_excel_snapshot_changed()', snapshot_table);
  END LOOP;
END;
$$;
