BEGIN;

DO $$
DECLARE
  tenant text := 'escala-access-fixture-a';
  first_import_tenant text := 'escala-access-fixture-b';
  base jsonb := '{"version":1,"people":[],"catalogs":[],"absences":[]}';
  bound jsonb := base || '{"sourceCompanyCode":"123"}'::jsonb;
  candidate jsonb;
  constraint_name text;
BEGIN
  INSERT INTO "EscalaWorkforce" ("tenantId", "revision", "snapshot", "updatedAt")
  VALUES (tenant, 1, base, CURRENT_TIMESTAMP),
         (first_import_tenant, 1, bound, CURRENT_TIMESTAMP);
  UPDATE "EscalaWorkforce" SET "snapshot" = bound, "revision" = 2 WHERE "tenantId" = tenant;

  FOREACH candidate IN ARRAY ARRAY[
    base || '{"sourceCompanyCode":123}'::jsonb,
    base || '{"sourceCompanyCode":null}'::jsonb,
    base || '{"sourceCompanyCode":"0123"}'::jsonb,
    base || '{"sourceCompanyCode":"A"}'::jsonb,
    base || jsonb_build_object('sourceCompanyCode', repeat('9', 61)),
    bound || '{"unknown":true}'::jsonb,
    bound - 'people'
  ] LOOP
    BEGIN
      UPDATE "EscalaWorkforce" SET "snapshot" = candidate WHERE "tenantId" = tenant;
      RAISE EXCEPTION 'An invalid workforce snapshot was accepted.';
    EXCEPTION WHEN check_violation THEN
      GET STACKED DIAGNOSTICS constraint_name = CONSTRAINT_NAME;
      IF constraint_name IS DISTINCT FROM 'EscalaWorkforce_snapshot' THEN RAISE; END IF;
    END;
  END LOOP;

  IF NOT EXISTS (
    SELECT FROM "EscalaWorkforce" WHERE "tenantId" = tenant AND "revision" = 2 AND "snapshot" = bound
  ) THEN
    RAISE EXCEPTION 'The confirmed company binding was not preserved.';
  END IF;
END;
$$;
ROLLBACK;
