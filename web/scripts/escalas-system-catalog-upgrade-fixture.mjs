import assert from "node:assert/strict";

const scope = "system_catalog_upgrade_fixture";
const selectScope = `SET search_path = "${scope}", pg_catalog;\n`;

// Isolate all SQL, including the legacy tables and trigger, from the ordinary
// historical fixtures. The official upgrade also applies the migration in public.
const base = String.raw`
CREATE TABLE "Tenant" ("id" TEXT PRIMARY KEY);
CREATE TABLE "EscalaWorkspace" ("tenantId" TEXT, "status" TEXT, "workforceState" JSONB);
CREATE TABLE "EscalaRevision" ("tenantId" TEXT, "status" TEXT, "input" JSONB);
CREATE TABLE "EscalaBranchPolicyVersion" ("tenantId" TEXT, "snapshot" JSONB);
CREATE TABLE "EscalaImportedTeam" ("tenantId" TEXT, "snapshot" JSONB);
CREATE TABLE "EscalaWorkforce" ("tenantId" TEXT, "snapshot" JSONB);
`;

const populated = String.raw`
INSERT INTO "Tenant" VALUES ('fixture-a'), ('fixture-b');
INSERT INTO "ShiftCatalogSequence" ("id", "tenantId", "nextCode", "updatedAt")
VALUES ('seq-a', 'fixture-a', 1502, CURRENT_TIMESTAMP), ('seq-b', 'fixture-b', 1505, CURRENT_TIMESTAMP);
INSERT INTO "ShiftCatalogEntry" ("id", "tenantId", "code", "firstIn", "firstOut", "secondIn", "secondOut", "archivedAt")
VALUES ('late-a',  'fixture-a', 1500, 540, 780, 840, 1104, NULL),
       ('early-a', 'fixture-a', 1501, 480, 720, 840, 1104, NULL),
       ('early-b', 'fixture-b', 1503, 480, 720, 840, 1104, NULL),
       ('old-b',   'fixture-b', 1504, 600, 840, 900, 1164, '2026-10-01');
INSERT INTO "EscalaRevision" VALUES ('fixture-a', 'DRAFT', '{"employees":[{"shiftIds":["local-480"]}]}');
`;

const manifest = String.raw`
INSERT INTO "TurnoExportManifest" ("id", "tenantId", "payload", "expiresAt")
VALUES ('manifest', 'fixture-a', '{}', CURRENT_TIMESTAMP + INTERVAL '1 day');
`;

const verifyNumbered = String.raw`
BEGIN;
DO $$
BEGIN
  IF (SELECT ARRAY_AGG(ARRAY["code", "firstIn", ("archivedAt" IS NOT NULL)::INTEGER] ORDER BY "code")
      FROM "GlobalShiftCatalogEntry") IS DISTINCT FROM ARRAY[[1500, 480, 0], [1501, 540, 0], [1502, 600, 1]]
    OR (SELECT "nextCode" FROM "GlobalShiftCatalogSequence" WHERE "id" = 'global') <> 1503
    OR (SELECT "sealedAt" FROM "GlobalShiftCatalogSequence" WHERE "id" = 'global') IS NOT NULL
    OR (SELECT "firstIssuedAt" FROM "GlobalShiftCatalogSequence" WHERE "id" = 'global') IS NOT NULL
    OR (SELECT COUNT(*) FROM "ShiftCatalogEntry") <> 4
    OR (SELECT "code" FROM "ShiftCatalogEntry" WHERE "id" = 'early-a') <> 1501
    OR (SELECT "input" FROM "EscalaRevision") <> '{"employees":[{"shiftIds":["local-480"]}]}'::JSONB THEN
    RAISE EXCEPTION 'The system catalog did not preserve the expected clocks, historical data and sequence.';
  END IF;

  BEGIN
    UPDATE "ShiftCatalogEntry" SET "code" = 1650 WHERE "id" = 'early-a';
    RAISE EXCEPTION 'Old entry writes were not refused.';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    UPDATE "ShiftCatalogSequence" SET "nextCode" = 1650 WHERE "id" = 'seq-a';
    RAISE EXCEPTION 'Old sequence writes were not refused.';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    INSERT INTO "GlobalShiftCatalogEntry" ("id", "code", "firstIn", "firstOut", "secondIn", "secondOut")
    VALUES ('duplicate', 1650, 480, 720, 840, 1104);
    RAISE EXCEPTION 'A duplicate system clock was accepted.';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    UPDATE "GlobalShiftCatalogEntry" SET "firstIn" = 481 WHERE "code" = 1500;
    RAISE EXCEPTION 'The preparation phase allowed rewriting a clock.';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    UPDATE "GlobalShiftCatalogEntry" SET "id" = 'a-different-clock' WHERE "code" = 1500;
    RAISE EXCEPTION 'The preparation phase allowed replacing a clock identity.';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    TRUNCATE "GlobalShiftCatalogEntry";
    RAISE EXCEPTION 'The preparation phase allowed truncating the catalog.';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    UPDATE "GlobalShiftCatalogEntry" SET "code" = 1501 WHERE "code" = 1500;
    RAISE EXCEPTION 'Code uniqueness was not enforced by default.';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    UPDATE "GlobalShiftCatalogSequence" SET "firstIssuedAt" = CURRENT_TIMESTAMP WHERE "id" = 'global';
    RAISE EXCEPTION 'The preparing catalog accepted an issuance without a seal.';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO "GlobalShiftCatalogEntry" ("id", "code", "firstIn", "firstOut", "secondIn", "secondOut")
  VALUES ('unused-candidate', 1503, 660, 900, 960, 1224);
  DELETE FROM "GlobalShiftCatalogEntry" WHERE "id" = 'unused-candidate';
END;
$$;

-- Review can swap existing codes without introducing temporary/tombstone codes.
SET CONSTRAINTS "GlobalShiftCatalogEntry_code_key" DEFERRED;
UPDATE "GlobalShiftCatalogEntry" SET "code" = 1501 WHERE "id" = 'early-a';
UPDATE "GlobalShiftCatalogEntry" SET "code" = 1500 WHERE "id" = 'late-a';
SET CONSTRAINTS "GlobalShiftCatalogEntry_code_key" IMMEDIATE;

UPDATE "GlobalShiftCatalogSequence" SET "sealedAt" = CURRENT_TIMESTAMP WHERE "id" = 'global';

DO $$
BEGIN
  IF (SELECT "code" FROM "GlobalShiftCatalogEntry" WHERE "id" = 'early-a') IS DISTINCT FROM 1501
    OR (SELECT "code" FROM "GlobalShiftCatalogEntry" WHERE "id" = 'late-a') IS DISTINCT FROM 1500
    OR EXISTS (SELECT 1 FROM "GlobalShiftCatalogEntry" WHERE "id" = 'unused-candidate')
    OR EXISTS (SELECT 1 FROM "GlobalShiftCatalogSequence" WHERE "firstIssuedAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'The preparation phase did not accept reviewed code changes and deletion.';
  END IF;
  BEGIN
    UPDATE "GlobalShiftCatalogEntry" SET "code" = 1650 WHERE "code" = 1500;
    RAISE EXCEPTION 'The sealed system catalog allowed renumbering.';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    DELETE FROM "GlobalShiftCatalogEntry" WHERE "code" = 1500;
    RAISE EXCEPTION 'The sealed system catalog allowed deleting a permanent code.';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    UPDATE "GlobalShiftCatalogSequence" SET "sealedAt" = NULL WHERE "id" = 'global';
    RAISE EXCEPTION 'The system catalog seal was reopened.';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    UPDATE "GlobalShiftCatalogSequence" SET "sealedAt" = "sealedAt" + INTERVAL '1 day' WHERE "id" = 'global';
    RAISE EXCEPTION 'The system catalog seal was rewritten.';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    DELETE FROM "GlobalShiftCatalogSequence" WHERE "id" = 'global';
    RAISE EXCEPTION 'The system catalog seal was deleted.';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    TRUNCATE "GlobalShiftCatalogSequence";
    RAISE EXCEPTION 'The system catalog seal was truncated.';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    UPDATE "GlobalShiftCatalogSequence" SET "firstIssuedAt" = "sealedAt" - INTERVAL '1 day' WHERE "id" = 'global';
    RAISE EXCEPTION 'The system catalog accepted an issuance predating the seal.';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE "GlobalShiftCatalogSequence" SET "firstIssuedAt" = "sealedAt" WHERE "id" = 'global';
  BEGIN
    UPDATE "GlobalShiftCatalogSequence" SET "firstIssuedAt" = NULL WHERE "id" = 'global';
    RAISE EXCEPTION 'The first issuance was erased.';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    UPDATE "GlobalShiftCatalogSequence" SET "firstIssuedAt" = "firstIssuedAt" + INTERVAL '1 day' WHERE "id" = 'global';
    RAISE EXCEPTION 'The first issuance was rewritten.';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  UPDATE "GlobalShiftCatalogEntry" SET "archivedAt" = CURRENT_TIMESTAMP WHERE "code" = 1500;
  IF NOT EXISTS (SELECT 1 FROM "GlobalShiftCatalogEntry" WHERE "code" = 1500 AND "archivedAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'The system catalog did not archive the same code.';
  END IF;
  UPDATE "GlobalShiftCatalogEntry" SET "archivedAt" = NULL WHERE "code" = 1500;
  IF NOT EXISTS (SELECT 1 FROM "GlobalShiftCatalogEntry" WHERE "code" = 1500 AND "archivedAt" IS NULL) THEN
    RAISE EXCEPTION 'The system catalog did not restore the same code.';
  END IF;
  INSERT INTO "GlobalShiftCatalogEntry" ("id", "code", "firstIn", "firstOut", "secondIn", "secondOut")
  SELECT 'after-seal', "nextCode", 660, 900, 960, 1224 FROM "GlobalShiftCatalogSequence" WHERE "id" = 'global';
  UPDATE "GlobalShiftCatalogSequence" SET "nextCode" = "nextCode" + 1 WHERE "id" = 'global';
  IF NOT EXISTS (SELECT 1 FROM "GlobalShiftCatalogEntry" WHERE "id" = 'after-seal' AND "code" = 1503)
    OR NOT EXISTS (
      SELECT 1 FROM "GlobalShiftCatalogSequence"
      WHERE "id" = 'global' AND "nextCode" = 1504 AND "sealedAt" IS NOT NULL AND "firstIssuedAt" = "sealedAt"
    ) THEN
    RAISE EXCEPTION 'The sealed catalog did not accept the next new clock.';
  END IF;
  DELETE FROM "Tenant" WHERE "id" = 'fixture-b';
  IF (SELECT COUNT(*) FROM "GlobalShiftCatalogEntry") <> 4
    OR EXISTS (SELECT 1 FROM "ShiftCatalogEntry" WHERE "tenantId" = 'fixture-b') THEN
    RAISE EXCEPTION 'Ordinary tenant cleanup affected the system catalog or failed to cascade.';
  END IF;
END;
$$;
COMMIT;
`;

export async function verifySystemShiftCatalogMigration(execute, migration, legacyCatalogMigrations, { freshSessionPerCommand = false } = {}) {
  const run = sql => execute(selectScope + sql);
  async function setup() {
    await execute(`CREATE SCHEMA "${scope}";`);
    await run(base + "\n" + legacyCatalogMigrations.join("\n"));
  }
  const discardFixture = () => execute(`DROP SCHEMA "${scope}" CASCADE;`);
  async function rejected(reason, legacyCount = 4) {
    await assert.rejects(
      async () => run(migration),
      error => reason.test(error.stderr?.toString() || error.message),
    );
    // psql closes after a failure; embedded PostgreSQL clients may retain the aborted transaction.
    if (!freshSessionPerCommand) await execute("ROLLBACK;");
    await run(String.raw`
      DO $$ BEGIN
        IF to_regclass('"GlobalShiftCatalogEntry"') IS NOT NULL OR (SELECT COUNT(*) FROM "ShiftCatalogEntry") <> ${legacyCount}
        THEN RAISE EXCEPTION 'Blocked migration left a partial write.'; END IF;
      END $$;
    `);
  }

  await setup();
  await run(migration);
  await run(String.raw`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM "GlobalShiftCatalogEntry") OR NOT EXISTS (
        SELECT 1 FROM "GlobalShiftCatalogSequence"
        WHERE "id" = 'global' AND "nextCode" = 1500 AND "sealedAt" IS NULL AND "firstIssuedAt" IS NULL
      ) THEN RAISE EXCEPTION 'The empty system catalog did not initialize code 1500.'; END IF;
    END $$;
  `);
  await discardFixture();

  await setup();
  await run(String.raw`
    INSERT INTO "Tenant" VALUES ('fixture-a'), ('fixture-b');
    INSERT INTO "ShiftCatalogEntry" ("id", "tenantId", "code", "firstIn", "firstOut", "secondIn", "secondOut")
    VALUES ('stable-a', 'fixture-a', 1500, 480, 720, 840, 1104);
    INSERT INTO "EscalaRevision" VALUES ('fixture-b', 'PUBLISHED', '{"employees":[{"shiftIds":["catalog-1500"]}]}');
  `);
  await rejected(/stored shift reference/, 1);
  await run(`UPDATE "EscalaRevision" SET "tenantId" = 'fixture-a';`);
  await run(migration);
  await run(String.raw`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM "GlobalShiftCatalogEntry" WHERE "code" = 1500)
        OR NOT EXISTS (SELECT 1 FROM "EscalaRevision" WHERE "status" = 'PUBLISHED')
      THEN RAISE EXCEPTION 'The upgrade changed a compatible published reference.'; END IF;
    END $$;
  `);
  await discardFixture();

  await setup();
  await run(populated);
  await run(`UPDATE "EscalaRevision" SET "status" = 'PUBLISHED';`);
  await rejected(/Published schedules/);
  await run(`UPDATE "EscalaRevision" SET "status" = 'DRAFT';` + manifest);
  await rejected(/active shift export/);
  await run(`UPDATE "TurnoExportManifest" SET "expiresAt" = CURRENT_TIMESTAMP - INTERVAL '1 day';`);
  await run(`UPDATE "EscalaRevision" SET "input" = '{"employees":[{"manualShiftOverrides":[{"catalogCode":1501}]}]}';`);
  await rejected(/stored shift reference/);
  await run(`UPDATE "EscalaRevision" SET "input" = '{"employees":[{"shiftIds":["catalog-1501"]}]}';`);
  await rejected(/stored shift reference/);
  await run(`UPDATE "EscalaRevision" SET "input" = '{"employees":[{"shiftIds":["local-480"]}]}';`);
  await run(`UPDATE "ShiftCatalogEntry" SET "archivedAt" = CURRENT_TIMESTAMP WHERE "id" = 'early-b';`);
  await rejected(/both active and archived/);
  await run(`UPDATE "ShiftCatalogEntry" SET "archivedAt" = NULL WHERE "id" = 'early-b';`);

  await run(migration);
  await run(verifyNumbered);
  await discardFixture();
}
