import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { removeOperatorGrantFixtures, seedOperatorGrants, verifyOperatorGrants } from "./escalas-operator-actions-upgrade-fixture.mjs";
import { verifySystemShiftCatalogMigration } from "./escalas-system-catalog-upgrade-fixture.mjs";

const container = process.env.ESCALAS_CI_POSTGRES_CONTAINER;
const runId = process.env.GITHUB_RUN_ID;
if (process.env.GITHUB_ACTIONS !== "true" || process.env.CI !== "true" || !/^\d+$/.test(runId ?? "") || !/^[a-f0-9]{64}$/.test(container ?? "")) {
  throw new Error("This check requires the dedicated GitHub Actions PostgreSQL service.");
}
const [service] = JSON.parse(execFileSync("docker", ["inspect", container], { encoding: "utf8" }));
if (
  service.Id !== container ||
  !["postgres:17", "public.ecr.aws/docker/library/postgres:17"].includes(service.Config.Image) ||
  !service.Config.Env.includes("POSTGRES_DB=perfectutilitares_ci") ||
  !Object.keys(service.NetworkSettings.Networks).some(name => /^github_network_[a-f0-9]+$/.test(name)) ||
  service.State.Health?.Status !== "healthy"
) {
  throw new Error("Refusing to access a database outside the verified CI service.");
}

const migration = "20261114072100_escalas_scoped_access";
const operatorActions = "20261201160000_escalas_operator_branch_actions";
const systemCatalog = "20261201230000_escalas_system_shift_catalog";
const municipalHolidays = "20261207100000_escalas_municipal_holiday_settings";
const payrollReferences = "20261208130000_escalas_payroll_shift_reference";
const payrollReferenceFullRange = "20261210152000_escalas_payroll_reference_full_range";
const migrations = new URL("../prisma/migrations/", import.meta.url);
const fixtures = new URL("../../docs/sql/", import.meta.url);
const read = (dir, path) => readFileSync(new URL(path, dir), "utf8");
const chain = readdirSync(migrations, { withFileTypes: true })
  .filter(entry => entry.isDirectory() && /^\d+_/.test(entry.name))
  .map(entry => entry.name)
  .sort();
const old = chain.filter(name => name < migration);
const successors = chain.filter(name => name > migration);
if (!successors.includes("20261122190000_escalas_december_cutover")) {
  throw new Error("Missing December 2026 calendar migration.");
}
if (!successors.includes("20261225050000_escalas_policy_calendar_periods")) {
  throw new Error("Missing Escalas calendar period migration.");
}
if (!successors.includes(operatorActions)) throw new Error("Missing scoped operator actions migration.");
if (!successors.includes(systemCatalog)) throw new Error("Missing system shift catalog migration.");
if (!successors.includes(municipalHolidays)) throw new Error("Missing municipal holiday settings migration.");
if (!successors.includes(payrollReferences)) throw new Error("Missing Escalas payroll reference migration.");
if (!successors.includes(payrollReferenceFullRange)) throw new Error("Missing Escalas payroll reference full-range migration.");
for (const version of [
  "20261123190000_escalas_global_workforce",
  "20261123200000_escalas_workforce_draft_state",
  "20261201231000_escalas_workforce_company_binding",
]) {
  if (!successors.includes(version)) throw new Error(`Missing global workforce migration: ${version}.`);
}
const sql = read(migrations, migration + "/migration.sql");
const firstChange = sql.indexOf('ALTER TABLE "EscalaModuleSession"');
const injectAfter = sql.indexOf(";", firstChange) + 1;
if (!old.length || !/^\s*BEGIN;/m.test(sql) || firstChange < 0 || !injectAfter) {
  throw new Error("Unexpected legacy migration chain or missing transactional DDL.");
}

function pg(program, args, input) {
  return execFileSync("docker", ["exec", "-i", container, program, "-U", "postgres", ...args], {
    input,
    timeout: 90_000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

const psql = (db, input) => pg("psql", ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-d", db, "-f", "-"], input).toString().trim();
const legacyDb = "escalas_access_test_" + runId + "_legacy";
const restoredDb = "escalas_access_test_" + runId + "_restored";
const legacyRows = String.raw`
INSERT INTO "User" ("id", "tenantId", "email", "name", "passwordHash", "role", "updatedAt")
VALUES ('upgrade-test-admin', 'escala-access-fixture-a', 'upgrade@example.invalid', 'Synthetic admin', 'TEST_ONLY_NON_LOGIN', 'ADMIN', CURRENT_TIMESTAMP);
INSERT INTO "EscalaWorkspace" ("id", "tenantId", "branchCode", "branchName", "startDate", "endDate", "revision", "status", "updatedAt")
VALUES ('upgrade-test-workspace', 'escala-access-fixture-a', '02', 'Synthetic branch', '2026-11-30', '2027-01-03', 1, 'PUBLISHED', CURRENT_TIMESTAMP);
INSERT INTO "EscalaRevision" ("id", "tenantId", "workspaceId", "revision", "status", "input", "createdById")
VALUES ('upgrade-test-revision', 'escala-access-fixture-a', 'upgrade-test-workspace', 1, 'PUBLISHED', '{"synthetic":true}', 'upgrade-test-admin');
INSERT INTO "CodigoJornada" ("id", "codigo", "horariosOriginal", "horariosNormalizado", "updatedAt")
VALUES ('upgrade-test-payroll-source', '0174', '06:04 12:04 00:00 00:00', '06:04 12:04 00:00 00:00', CURRENT_TIMESTAMP);
`;
const legacyPayrollReference = String.raw`
DO $$
BEGIN
  IF EXISTS (SELECT FROM "EscalaPayrollShiftReference") THEN
    RAISE EXCEPTION 'The payroll reference migration copied source data without confirmation';
  END IF;
  INSERT INTO "EscalaPayrollShiftReference" ("code", "markings", "source", "linkOnly")
  VALUES (1299, '07:02 11:00 12:00 16:24', 'VALIDATOR_COPY', true);
END;
$$;
`;
const payrollReferenceProof = String.raw`
BEGIN;
DO $$
DECLARE
  invalid record;
  actual_constraint text;
BEGIN
  IF (SELECT count(*) FROM "EscalaPayrollShiftReference") <> 1
    OR NOT EXISTS (SELECT FROM "EscalaPayrollShiftReference" WHERE "code" = 1299 AND "linkOnly"
      AND "source" = 'VALIDATOR_COPY' AND "markings" = '07:02 11:00 12:00 16:24') THEN
    RAISE EXCEPTION 'The full-range upgrade must preserve the legacy reference without copying source data';
  END IF;
  INSERT INTO "EscalaPayrollShiftReference" ("code", "markings", "source", "linkOnly")
  SELECT "codigo"::int, "horariosNormalizado", 'VALIDATOR_COPY', true
  FROM "CodigoJornada" WHERE "id" = 'upgrade-test-payroll-source';
  INSERT INTO "EscalaPayrollShiftReference" ("code", "markings", "source")
  VALUES (175, '07:00 11:00 12:00 16:24', 'ADMIN_CONFIRMED'),
         (1, '07:03 11:00 12:00 16:24', 'ADMIN_CONFIRMED'),
         (1300, '07:04 11:00 12:00 16:24', 'FPRE113');
  INSERT INTO "EscalaPayrollShiftReference" ("code", "markings", "source", "linkOnly")
  VALUES (1499, '07:05 11:00 12:00 16:24', 'FPRE113', true);
  DELETE FROM "CodigoJornada" WHERE "id" = 'upgrade-test-payroll-source';
  IF NOT EXISTS (SELECT FROM "EscalaPayrollShiftReference" WHERE "code" = 174 AND "linkOnly"
      AND "source" = 'VALIDATOR_COPY' AND "markings" = '06:04 12:04 00:00 00:00')
    OR NOT EXISTS (SELECT FROM "EscalaPayrollShiftReference" WHERE "code" = 175 AND NOT "linkOnly") THEN
    RAISE EXCEPTION 'Confirmed payroll references must survive source removal with their intended scope';
  END IF;
  FOR invalid IN SELECT * FROM (VALUES
    (174, '07:01 11:00 12:00 16:24', 'ADMIN_CONFIRMED', false, 'EscalaPayrollShiftReference_pkey'),
    (176, '07:00 11:00 12:00 16:24', 'ADMIN_CONFIRMED', false, 'EscalaPayrollShiftReference_markings_key'),
    (0, '07:01 11:00 12:00 16:24', 'ADMIN_CONFIRMED', false, 'escala_payroll_reference_code_check'),
    (1500, '07:01 11:00 12:00 16:24', 'ADMIN_CONFIRMED', false, 'escala_payroll_reference_code_check'),
    (176, '07:01 11:00 12:00 16:24', 'UNKNOWN', false, 'escala_payroll_reference_source_check'),
    (176, '07:01 11:00 12:00 16:24', 'ADMIN_CONFIRMED', true, 'escala_payroll_reference_link_only_check'),
    (176, '07:01 13:00 12:00 16:24', 'ADMIN_CONFIRMED', false, 'escala_payroll_reference_markings_check')
  ) AS checks(code, markings, source, link_only, constraint_name) LOOP
    BEGIN
      INSERT INTO "EscalaPayrollShiftReference" ("code", "markings", "source", "linkOnly")
      VALUES (invalid.code, invalid.markings, invalid.source, invalid.link_only);
      RAISE EXCEPTION 'Expected payroll constraint % to fail', invalid.constraint_name;
    EXCEPTION WHEN check_violation OR unique_violation THEN
      GET STACKED DIAGNOSTICS actual_constraint = CONSTRAINT_NAME;
      IF actual_constraint IS DISTINCT FROM invalid.constraint_name THEN RAISE; END IF;
    END;
  END LOOP;
END;
$$;
ROLLBACK;
`;
const decemberCalendarProof = String.raw`
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DO $$
DECLARE
  v_constraint text;
  approval jsonb := jsonb_build_object(
    'schemaVersion', 1,
    'configuration', '{"branchCode":"02","startDate":"2026-12-01","endDate":"2026-12-31","visibleMonth":"2026-12","planningWeekStartsOn":"SUNDAY"}'::jsonb,
    'seed', '{"employees":[{"id":"synthetic"}],"shifts":[],"assignments":[]}'::jsonb,
    'regimeModels', '[{"id":"synthetic-model"}]'::jsonb,
    'provenance', '{"tenantId":"escala-access-fixture-a","approvedById":"upgrade-test-admin","approvedAt":"2026-11-22T12:00:00.000Z","origin":null}'::jsonb);
BEGIN
  -- Synthetic SQL envelope; the application validates the full snapshot and its hash.
  INSERT INTO "EscalaBranchPolicyVersion" ("id", "tenantId", "branchCode", "startDate", "endDate",
    "visibleMonth", "version", "snapshotSchemaVersion", "snapshot", "snapshotHash", "approvedById", "approvedAt")
  VALUES ('upgrade-test-december-sunday', 'escala-access-fixture-a', '02', '2026-12-01', '2026-12-31',
    '2026-12', 1, 1, approval, repeat('a', 64), 'upgrade-test-admin', '2026-11-22 12:00:00');

  BEGIN
    INSERT INTO "EscalaBranchPolicyVersion" ("id", "tenantId", "branchCode", "startDate", "endDate",
      "visibleMonth", "version", "snapshotSchemaVersion", "snapshot", "snapshotHash", "approvedById", "approvedAt")
    SELECT 'upgrade-test-december-monday', "tenantId", "branchCode", "startDate", "endDate",
      "visibleMonth", 2, "snapshotSchemaVersion", jsonb_set("snapshot", '{configuration,planningWeekStartsOn}', '"MONDAY"'),
      "snapshotHash", "approvedById", "approvedAt"
    FROM "EscalaBranchPolicyVersion" WHERE "id" = 'upgrade-test-december-sunday';
    RAISE EXCEPTION 'Expected the December cutover to reject the Monday calendar';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint IS DISTINCT FROM 'EscalaPolicy_period' THEN RAISE; END IF;
  END;
END;
$$;
ROLLBACK;
`;
const calendarPeriodProof = String.raw`
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DO $$
DECLARE
  v_case record;
  v_constraint text;
  v_accepted boolean;
BEGIN
  -- Synthetic SQL envelopes: only the period rule is under test.
  FOR v_case IN SELECT * FROM (VALUES
    ('month', '2027-01-01', '2027-01-31', '{"planningWeekStartsOn":"SUNDAY"}'::jsonb, '2027-01', true),
    ('february', '2027-02-01', '2027-02-28', '{"planningWeekStartsOn":"SUNDAY"}'::jsonb, '2027-02', true),
    ('payroll', '2026-12-21', '2027-01-20', '{"planningWeekStartsOn":"SUNDAY","periodMode":"PAYROLL_21_20"}'::jsonb, NULL, true),
    ('cropped', '2027-03-01', '2027-03-30', '{"planningWeekStartsOn":"SUNDAY"}'::jsonb, NULL, false),
    ('payroll-civil', '2027-04-01', '2027-04-30', '{"planningWeekStartsOn":"SUNDAY","periodMode":"PAYROLL_21_20"}'::jsonb, NULL, false),
    ('monday-month', '2027-05-01', '2027-05-31', '{"planningWeekStartsOn":"MONDAY"}'::jsonb, '2027-05', false)
  ) AS cases(name, start_date, end_date, configuration, visible_month, accepted) LOOP
    v_accepted := true;
    BEGIN
      INSERT INTO "EscalaBranchPolicyVersion" ("id", "tenantId", "branchCode", "startDate", "endDate",
        "visibleMonth", "version", "snapshotSchemaVersion", "snapshot", "snapshotHash", "approvedById", "approvedAt")
      VALUES ('upgrade-test-period-' || v_case.name, 'escala-access-fixture-a', '02', v_case.start_date, v_case.end_date,
        v_case.visible_month, 1, 1, jsonb_build_object(
          'schemaVersion', 1,
          'configuration', v_case.configuration || jsonb_strip_nulls(jsonb_build_object('branchCode', '02',
            'startDate', v_case.start_date, 'endDate', v_case.end_date, 'visibleMonth', v_case.visible_month)),
          'seed', '{"employees":[{"id":"synthetic"}],"shifts":[],"assignments":[]}'::jsonb,
          'regimeModels', '[{"id":"synthetic-model"}]'::jsonb,
          'provenance', '{"tenantId":"escala-access-fixture-a","approvedById":"upgrade-test-admin","approvedAt":"2026-11-22T12:00:00.000Z","origin":null}'::jsonb),
        repeat('b', 64), 'upgrade-test-admin', '2026-11-22 12:00:00');
    EXCEPTION WHEN check_violation THEN
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint IS DISTINCT FROM 'EscalaPolicy_period' THEN RAISE; END IF;
      v_accepted := false;
    END;
    IF v_accepted IS DISTINCT FROM v_case.accepted THEN
      RAISE EXCEPTION 'Unexpected period rule result for case %', v_case.name;
    END IF;
  END LOOP;
END;
$$;
ROLLBACK;
`;
const fingerprint = db => {
  const result = psql(
    db,
    String.raw`
SELECT jsonb_build_array(
  to_jsonb(s) - ARRAY['operatorId', 'accessPolicyVersion', 'permissionVersion'],
  to_jsonb(w) - 'workforceState', to_jsonb(r) - ARRAY['approvedPolicyVersionId', 'restHiddenEmployeeIds', 'autosave'])
FROM "EscalaModuleSession" s, "EscalaWorkspace" w, "EscalaRevision" r
WHERE s.id='escala-access-fixture-legacy' AND w.id='upgrade-test-workspace' AND r.id='upgrade-test-revision';
`,
  );
  if (!result) throw new Error("A legacy session, workspace or revision was lost.");
  return createHash("sha256").update(result).digest("hex");
};

const created = [];
try {
  pg("createdb", [legacyDb]);
  created.push(legacyDb);
  for (const path of old) psql(legacyDb, read(migrations, path + "/migration.sql"));
  psql(legacyDb, read(fixtures, "escalas-access-foundation.fixture-before.sql"));
  psql(legacyDb, legacyRows);
  const before = fingerprint(legacyDb);
  const snapshot = pg("pg_dump", ["--format=custom", "--no-owner", "--no-acl", legacyDb]);
  let rollbackObserved = false;
  try {
    psql(legacyDb, sql.slice(0, injectAfter) + "\nSELECT 1 / 0;\n" + sql.slice(injectAfter));
  } catch (error) {
    if (error.status !== 3 || !/division by zero/.test(error.stderr?.toString() ?? "")) throw error;
    rollbackObserved = true;
  }
  if (
    !rollbackObserved ||
    fingerprint(legacyDb) !== before ||
    psql(
      legacyDb,
      String.raw`
SELECT NOT EXISTS (SELECT FROM information_schema.columns WHERE table_name='EscalaModuleSession' AND column_name='operatorId')
  AND to_regclass('"EscalaOperator"') IS NULL;`,
    ) !== "t"
  ) {
    throw new Error("The controlled failure left a partial change.");
  }

  pg("createdb", [restoredDb]);
  created.push(restoredDb);
  pg("pg_restore", ["--exit-on-error", "--no-owner", "--no-acl", "--dbname=" + restoredDb], snapshot);
  if (fingerprint(restoredDb) !== before) throw new Error("The restored legacy rows differ.");
  for (const db of [legacyDb, restoredDb]) {
    psql(db, sql);
    for (const path of successors) {
      const upgrade = read(migrations, path + "/migration.sql");
      if (path === operatorActions) psql(db, seedOperatorGrants);
      if (path === payrollReferenceFullRange) psql(db, legacyPayrollReference);
      psql(db, upgrade);
      if (path === operatorActions) {
        psql(db, verifyOperatorGrants);
        psql(db, upgrade);
        psql(db, verifyOperatorGrants);
        psql(db, removeOperatorGrantFixtures);
      }
    }
    if (
      fingerprint(db) !== before ||
      psql(db, 'SELECT "approvedPolicyVersionId" IS NULL AND NOT "autosave" FROM "EscalaRevision" WHERE id = \'upgrade-test-revision\';') !== "t"
    ) {
      throw new Error("The upgrade changed protected legacy data.");
    }
    // Verify additive columns separately from the legacy fingerprint.
    if (
      psql(
        db,
        String.raw`
SELECT NOT EXISTS (SELECT FROM "EscalaWorkspace" WHERE "workforceState" IS NOT NULL)
  AND NOT EXISTS (SELECT FROM "EscalaWorkforce");
`,
      ) !== "t"
    )
      throw new Error("The upgrade initialized workforce data without a confirmed import.");
    if (psql(db, 'SELECT NOT EXISTS (SELECT FROM "EscalaRevision" WHERE "restHiddenEmployeeIds" IS NOT NULL);') !== "t") {
      throw new Error("The upgrade initialized rest visibility for existing revisions.");
    }
    for (const check of [
      "escalas-access-foundation.verify.sql",
      "escalas-approved-policy.verify.sql",
      "escalas-workforce-company-binding.verify.sql",
      "escalas-municipal-holidays.verify.sql",
    ]) {
      psql(db, read(fixtures, check));
    }
    psql(db, decemberCalendarProof);
    psql(db, calendarPeriodProof);
    psql(db, payrollReferenceProof);
  }
  await verifySystemShiftCatalogMigration(
    input => psql(legacyDb, input),
    read(migrations, systemCatalog + "/migration.sql"),
    ["20261113041144_escala_shift_catalog", "20261130120000_escalas_catalog_archive"].map(path => read(migrations, path + "/migration.sql")),
    { freshSessionPerCommand: true },
  );
  console.log("Synthetic Escalas legacy upgrade, rollback, restore and constraint checks passed.");
} finally {
  for (const db of created.reverse()) pg("dropdb", ["--if-exists", db]);
}
