// Seed only the disposable database, while the old capability constraint is still in place.
export const seedOperatorGrants = String.raw`
INSERT INTO "EscalaOperator" ("id", "tenantId", "usernameNormalized", "displayName", "active", "permissionVersion", "updatedAt")
VALUES
  ('upgrade-actions-active', 'escala-access-fixture-a', 'upgrade-active', 'Synthetic active', true, 7, CURRENT_TIMESTAMP),
  ('upgrade-actions-inactive', 'escala-access-fixture-b', 'upgrade-inactive', 'Synthetic inactive', false, 7, CURRENT_TIMESTAMP),
  ('upgrade-actions-unassigned', 'escala-access-fixture-b', 'upgrade-unassigned', 'Synthetic unassigned', true, 7, CURRENT_TIMESTAMP);

INSERT INTO "EscalaOperatorBranchGrant" ("id", "tenantId", "operatorId", "branchCode", "active", "capabilities", "updatedAt")
VALUES
  ('upgrade-actions-edit-a', 'escala-access-fixture-a', 'upgrade-actions-active', '01', true, ARRAY['workspace.read', 'workspace.save'], CURRENT_TIMESTAMP),
  ('upgrade-actions-edit-b', 'escala-access-fixture-a', 'upgrade-actions-active', '02', true, ARRAY['workspace.read', 'employee.manage'], CURRENT_TIMESTAMP),
  ('upgrade-actions-read', 'escala-access-fixture-a', 'upgrade-actions-active', '03', true, ARRAY['workspace.read', 'export.schedule.pdf'], CURRENT_TIMESTAMP),
  ('upgrade-actions-disabled', 'escala-access-fixture-a', 'upgrade-actions-active', '04', false, ARRAY['workspace.read', 'workspace.save'], CURRENT_TIMESTAMP),
  ('upgrade-actions-inactive', 'escala-access-fixture-b', 'upgrade-actions-inactive', '01', true, ARRAY['workspace.read', 'workspace.save'], CURRENT_TIMESTAMP);
`;

export const verifyOperatorGrants = String.raw`
DO $proof$
DECLARE
  operational TEXT[] := ARRAY[
    'employee.manage', 'export.schedule.pdf', 'export.schedule.xlsx', 'import.schedule.xlsx',
    'schedule.apply', 'schedule.generate', 'shift.manage', 'workspace.create', 'workspace.publish',
    'workspace.read', 'workspace.save'
  ];
  blocked TEXT;
  violated TEXT;
BEGIN
  IF EXISTS (
    SELECT FROM (VALUES
      ('upgrade-actions-edit-a', 'escala-access-fixture-a', 'upgrade-actions-active', '01', true, operational),
      ('upgrade-actions-edit-b', 'escala-access-fixture-a', 'upgrade-actions-active', '02', true, operational),
      ('upgrade-actions-read', 'escala-access-fixture-a', 'upgrade-actions-active', '03', true, ARRAY['workspace.read', 'export.schedule.pdf']),
      ('upgrade-actions-disabled', 'escala-access-fixture-a', 'upgrade-actions-active', '04', false, ARRAY['workspace.read', 'workspace.save']),
      ('upgrade-actions-inactive', 'escala-access-fixture-b', 'upgrade-actions-inactive', '01', true, ARRAY['workspace.read', 'workspace.save'])
    ) AS expected(id, tenant, operator, branch, active, capabilities)
    LEFT JOIN "EscalaOperatorBranchGrant" actual ON actual."id" = expected.id
    WHERE (actual."tenantId", actual."operatorId", actual."branchCode", actual."active", actual."capabilities")
      IS DISTINCT FROM (expected.tenant, expected.operator, expected.branch, expected.active, expected.capabilities)
  ) OR (SELECT count(*) FROM "EscalaOperatorBranchGrant" WHERE "id" LIKE 'upgrade-actions-%') <> 5 THEN
    RAISE EXCEPTION 'The upgrade changed the wrong grants or did not persist the complete operational profile.';
  END IF;

  IF (SELECT "permissionVersion" FROM "EscalaOperator" WHERE "id" = 'upgrade-actions-active') IS DISTINCT FROM 8
    OR (SELECT count(*) FROM "EscalaOperator" WHERE "id" IN ('upgrade-actions-inactive', 'upgrade-actions-unassigned')
        AND "permissionVersion" = 7) <> 2 THEN
    RAISE EXCEPTION 'Only changed operators must have their session version incremented once.';
  END IF;

  FOREACH blocked IN ARRAY ARRAY['settings.manage', 'import.manage', 'report.analytics', 'export.integration',
    'access.manage', 'workspace.unlock', 'workspace.reopen', 'workspace.delete', 'future.action']
  LOOP
    BEGIN
      UPDATE "EscalaOperatorBranchGrant" SET "capabilities" = operational || ARRAY[blocked]
      WHERE "id" = 'upgrade-actions-edit-a';
      RAISE EXCEPTION 'The database admitted a capability outside the operator allowlist.';
    EXCEPTION WHEN check_violation THEN
      GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
      IF violated <> 'EscalaOperatorGrant_capabilities_check' THEN RAISE; END IF;
    END;
  END LOOP;
END
$proof$;
`;

export const removeOperatorGrantFixtures = String.raw`
DELETE FROM "EscalaOperatorBranchGrant" WHERE "id" LIKE 'upgrade-actions-%';
DELETE FROM "EscalaOperator" WHERE "id" LIKE 'upgrade-actions-%';
`;
