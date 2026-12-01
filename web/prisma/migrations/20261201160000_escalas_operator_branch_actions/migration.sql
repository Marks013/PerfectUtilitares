-- Extend established operational grants in place. Read-only, inactive and
-- unassigned accounts stay outside this operational profile.
WITH changed AS (
  UPDATE "EscalaOperatorBranchGrant" AS grant_row
  SET "capabilities" = ARRAY(
        SELECT DISTINCT capability
        FROM unnest(grant_row."capabilities" || ARRAY[
          'workspace.create', 'workspace.save', 'workspace.publish',
          'schedule.generate', 'schedule.apply', 'employee.manage', 'shift.manage',
          'import.schedule.xlsx', 'export.schedule.pdf', 'export.schedule.xlsx'
        ]) AS requested(capability)
        ORDER BY capability
      ),
      "updatedAt" = CURRENT_TIMESTAMP
  FROM "EscalaOperator" AS operator_row
  WHERE operator_row."id" = grant_row."operatorId"
    AND operator_row."tenantId" = grant_row."tenantId"
    AND operator_row."active" AND grant_row."active"
    AND grant_row."capabilities" @> ARRAY['workspace.read']
    AND grant_row."capabilities" && ARRAY['workspace.save', 'schedule.apply', 'employee.manage', 'shift.manage']
    AND NOT (grant_row."capabilities" @> ARRAY[
      'workspace.create', 'workspace.save', 'workspace.publish',
      'schedule.generate', 'schedule.apply', 'employee.manage', 'shift.manage',
      'import.schedule.xlsx', 'export.schedule.pdf', 'export.schedule.xlsx'
    ])
  RETURNING grant_row."tenantId", grant_row."operatorId"
)
UPDATE "EscalaOperator" AS operator_row
SET "permissionVersion" = operator_row."permissionVersion" + 1,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE EXISTS (
  SELECT 1 FROM changed
  WHERE changed."tenantId" = operator_row."tenantId"
    AND changed."operatorId" = operator_row."id"
);
