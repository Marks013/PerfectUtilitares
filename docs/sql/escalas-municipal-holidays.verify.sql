BEGIN;

DO $$
DECLARE
  tenant_a text := 'escala-access-fixture-a';
  tenant_b text := 'escala-access-fixture-b';
  snapshot_a jsonb := '{"UMUARAMA":{"holidayDates":["2026-12-16"],"closedDates":["2026-12-16"]},"ICARAIMA":{"holidayDates":[],"closedDates":[]}}';
  constraint_name text;
BEGIN
  IF EXISTS (SELECT FROM "EscalaMunicipalHolidaySettings") THEN
    RAISE EXCEPTION 'The upgrade must not backfill shared municipal settings';
  END IF;

  INSERT INTO "EscalaMunicipalHolidaySettings" ("tenantId", "revision", "snapshot", "updatedAt")
  VALUES (tenant_a, 1, snapshot_a, CURRENT_TIMESTAMP);
  IF NOT EXISTS (
    SELECT FROM "EscalaMunicipalHolidaySettings"
    WHERE "tenantId" = tenant_a AND "revision" = 1 AND "snapshot" = snapshot_a
  ) OR EXISTS (SELECT FROM "EscalaMunicipalHolidaySettings" WHERE "tenantId" = tenant_b) THEN
    RAISE EXCEPTION 'The settings must be saved only for the selected tenant';
  END IF;

  BEGIN
    INSERT INTO "EscalaMunicipalHolidaySettings" ("tenantId", "revision", "snapshot", "updatedAt")
    VALUES (tenant_b, 1, snapshot_a - 'ICARAIMA', CURRENT_TIMESTAMP);
    RAISE EXCEPTION 'A municipal settings snapshot with a missing municipality was accepted';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS constraint_name = CONSTRAINT_NAME;
    IF constraint_name IS DISTINCT FROM 'EscalaMunicipalHolidaySettings_snapshot' THEN RAISE; END IF;
  END;

  IF EXISTS (SELECT FROM "EscalaMunicipalHolidaySettings" WHERE "tenantId" = tenant_b) THEN
    RAISE EXCEPTION 'An invalid snapshot left a partial change';
  END IF;
END;
$$;

ROLLBACK;
