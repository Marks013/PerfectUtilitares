BEGIN;

-- Quiesce Escalas writes during the migration and until all application instances
-- use the system catalog. The old catalog remains available for recovery.
SET LOCAL lock_timeout = '5s';
LOCK TABLE "EscalaWorkspace", "EscalaRevision", "EscalaBranchPolicyVersion",
  "EscalaImportedTeam", "EscalaWorkforce", "TurnoExportManifest",
  "ShiftCatalogEntry", "ShiftCatalogSequence" IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE "GlobalShiftCatalogSequence" (
  "id" TEXT NOT NULL,
  "nextCode" INTEGER NOT NULL DEFAULT 1500,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "sealedAt" TIMESTAMP(3),
  "firstIssuedAt" TIMESTAMP(3),
  CONSTRAINT "GlobalShiftCatalogSequence_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GlobalShiftCatalogSequence_singleton_check" CHECK ("id" = 'global'),
  CONSTRAINT "GlobalShiftCatalogSequence_nextCode_check" CHECK ("nextCode" BETWEEN 1500 AND 2000000001),
  CONSTRAINT "GlobalShiftCatalogSequence_firstIssuedAt_check" CHECK (
    "firstIssuedAt" IS NULL OR ("sealedAt" IS NOT NULL AND "firstIssuedAt" >= "sealedAt")
  )
);

CREATE TABLE "GlobalShiftCatalogEntry" (
  "id" TEXT NOT NULL,
  "code" INTEGER NOT NULL,
  "firstIn" INTEGER NOT NULL,
  "firstOut" INTEGER NOT NULL,
  "secondIn" INTEGER NOT NULL,
  "secondOut" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "archivedAt" TIMESTAMP(3),
  CONSTRAINT "GlobalShiftCatalogEntry_pkey" PRIMARY KEY ("id"),
  -- A reviewed permutation can update consecutive codes without allocating
  -- temporary codes. Application transactions defer this constraint explicitly.
  CONSTRAINT "GlobalShiftCatalogEntry_code_key" UNIQUE ("code") DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT "GlobalShiftCatalogEntry_code_check" CHECK ("code" BETWEEN 1500 AND 2000000000),
  CONSTRAINT "GlobalShiftCatalogEntry_first_period_check" CHECK ("firstIn" >= 0 AND "firstOut" > "firstIn" AND "firstOut" < 1440),
  CONSTRAINT "GlobalShiftCatalogEntry_second_period_check" CHECK (
    ("secondIn" = 0 AND "secondOut" = 0)
    OR ("secondIn" >= "firstOut" AND "secondOut" > "secondIn" AND "secondOut" < 1440)
  )
);

CREATE UNIQUE INDEX "global_shift_catalog_clocks_key"
  ON "GlobalShiftCatalogEntry"("firstIn", "firstOut", "secondIn", "secondOut");

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "ShiftCatalogEntry" GROUP BY "firstIn", "firstOut", "secondIn", "secondOut"
      HAVING BOOL_OR("archivedAt" IS NULL) AND BOOL_OR("archivedAt" IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'The same legacy clock is both active and archived. Resolve the conflict before initializing the system catalog.';
  END IF;
END;
$$;

INSERT INTO "GlobalShiftCatalogEntry" ("id", "code", "firstIn", "firstOut", "secondIn", "secondOut", "createdAt", "archivedAt")
SELECT "id", (1499 + ROW_NUMBER() OVER (ORDER BY "firstIn", "firstOut", "secondIn", "secondOut"))::INTEGER,
  "firstIn", "firstOut", "secondIn", "secondOut", "createdAt", "archivedAt"
FROM (
  SELECT MIN("id") AS "id", "firstIn", "firstOut", "secondIn", "secondOut",
    MIN("createdAt") AS "createdAt", MIN("archivedAt") AS "archivedAt"
  FROM "ShiftCatalogEntry"
  GROUP BY "firstIn", "firstOut", "secondIn", "secondOut"
) clocks;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "ShiftCatalogEntry" legacy
    JOIN "GlobalShiftCatalogEntry" global USING ("firstIn", "firstOut", "secondIn", "secondOut")
    WHERE legacy."code" <> global."code"
  ) THEN
    IF EXISTS (SELECT 1 FROM "EscalaWorkspace" WHERE "status" = 'PUBLISHED')
      OR EXISTS (SELECT 1 FROM "EscalaRevision" WHERE "status" = 'PUBLISHED') THEN
      RAISE EXCEPTION 'Published schedules prevent renumbering the legacy shift catalog.';
    END IF;
    IF EXISTS (SELECT 1 FROM "TurnoExportManifest" WHERE "expiresAt" > CURRENT_TIMESTAMP) THEN
      RAISE EXCEPTION 'An active shift export prevents renumbering the legacy shift catalog.';
    END IF;
  END IF;
  -- An orphaned reference can start pointing to another company's clock even
  -- when no existing row changes code. Validate explicit references in all cases.
  IF EXISTS (
    WITH artifacts ("tenantId", content) AS (
      SELECT "tenantId", "input" FROM "EscalaRevision" UNION ALL
      SELECT "tenantId", "workforceState" FROM "EscalaWorkspace" UNION ALL
      SELECT "tenantId", "snapshot" FROM "EscalaBranchPolicyVersion" UNION ALL
      SELECT "tenantId", "snapshot" FROM "EscalaImportedTeam" UNION ALL
      SELECT "tenantId", "snapshot" FROM "EscalaWorkforce"
    )
    SELECT 1 FROM artifacts
    CROSS JOIN LATERAL (
      SELECT value #>> '{}' AS code
      FROM jsonb_path_query(artifacts.content, '$.**.catalogCode ? (@.type() == "number")') AS value
      UNION ALL
      SELECT SUBSTRING(value #>> '{}' FROM '^catalog-([0-9]+)($|[-_.:])') AS code
      FROM jsonb_path_query(artifacts.content, '$.** ? (@.type() == "string" && @ like_regex "^catalog-[0-9]+($|[-_.:])")') AS value
    ) reference
    LEFT JOIN "ShiftCatalogEntry" legacy
      ON legacy."tenantId" = artifacts."tenantId" AND legacy."code"::TEXT = reference.code
    LEFT JOIN "GlobalShiftCatalogEntry" global
      ON (legacy."firstIn", legacy."firstOut", legacy."secondIn", legacy."secondOut")
       = (global."firstIn", global."firstOut", global."secondIn", global."secondOut")
    WHERE legacy."code" IS NULL OR legacy."code" IS DISTINCT FROM global."code"
  ) THEN
    RAISE EXCEPTION 'A stored shift reference would change meaning after renumbering. The legacy catalog was preserved.';
  END IF;
END;
$$;

INSERT INTO "GlobalShiftCatalogSequence" ("id", "nextCode", "updatedAt")
SELECT 'global', COALESCE(MAX("code") + 1, 1500), CURRENT_TIMESTAMP FROM "GlobalShiftCatalogEntry";

CREATE FUNCTION protect_legacy_shift_catalog() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  -- Allow ordinary referential cleanup of a deleted tenant, not direct writes
  -- from an older application instance.
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'The legacy shift catalog is read-only. Use the system catalog.' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER "ShiftCatalogEntry_legacy_write_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "ShiftCatalogEntry"
  FOR EACH ROW EXECUTE FUNCTION protect_legacy_shift_catalog();
CREATE TRIGGER "ShiftCatalogSequence_legacy_write_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "ShiftCatalogSequence"
  FOR EACH ROW EXECUTE FUNCTION protect_legacy_shift_catalog();
CREATE TRIGGER "ShiftCatalogEntry_legacy_truncate_guard"
  BEFORE TRUNCATE ON "ShiftCatalogEntry"
  EXECUTE FUNCTION protect_legacy_shift_catalog();
CREATE TRIGGER "ShiftCatalogSequence_legacy_truncate_guard"
  BEFORE TRUNCATE ON "ShiftCatalogSequence"
  EXECUTE FUNCTION protect_legacy_shift_catalog();

CREATE FUNCTION protect_system_shift_identity() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  seal TIMESTAMP(3);
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'The system shift catalog cannot be truncated.' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (OLD."id", OLD."firstIn", OLD."firstOut", OLD."secondIn", OLD."secondOut", OLD."createdAt")
      IS DISTINCT FROM
      (NEW."id", NEW."firstIn", NEW."firstOut", NEW."secondIn", NEW."secondOut", NEW."createdAt") THEN
      RAISE EXCEPTION 'System shift identities and clock marks cannot be changed.' USING ERRCODE = '55000';
    END IF;
    IF OLD."code" = NEW."code" THEN
      RETURN NEW;
    END IF;
  END IF;
  SELECT "sealedAt" INTO seal FROM "GlobalShiftCatalogSequence" WHERE "id" = 'global' FOR UPDATE;
  IF NOT FOUND OR seal IS NOT NULL THEN
    RAISE EXCEPTION 'System shift codes are sealed and permanent. Archive the entry instead.' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION protect_system_shift_seal() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (OLD."sealedAt" IS NULL OR OLD."sealedAt" IS NOT DISTINCT FROM NEW."sealedAt")
      AND (OLD."firstIssuedAt" IS NULL OR OLD."firstIssuedAt" IS NOT DISTINCT FROM NEW."firstIssuedAt") THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'The system shift catalog seal and first issuance cannot be reset or removed.' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER "GlobalShiftCatalogEntry_identity_guard"
  BEFORE UPDATE OR DELETE ON "GlobalShiftCatalogEntry"
  FOR EACH ROW EXECUTE FUNCTION protect_system_shift_identity();
CREATE TRIGGER "GlobalShiftCatalogEntry_truncate_guard"
  BEFORE TRUNCATE ON "GlobalShiftCatalogEntry"
  EXECUTE FUNCTION protect_system_shift_identity();
CREATE TRIGGER "GlobalShiftCatalogSequence_seal_guard"
  BEFORE UPDATE OR DELETE ON "GlobalShiftCatalogSequence"
  FOR EACH ROW EXECUTE FUNCTION protect_system_shift_seal();
CREATE TRIGGER "GlobalShiftCatalogSequence_truncate_guard"
  BEFORE TRUNCATE ON "GlobalShiftCatalogSequence"
  EXECUTE FUNCTION protect_system_shift_seal();

COMMIT;
