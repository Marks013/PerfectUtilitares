BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Sunday schedules follow the calendar month or the 21-20 payroll period, with cropped edge weeks.
-- Whole Sunday-Saturday horizons stay valid. The previous rule only allowed December 2026 to be cropped,
-- so approving (or inheriting) any later month failed. No row is changed.
ALTER TABLE "EscalaBranchPolicyVersion"
  DROP CONSTRAINT "EscalaPolicy_period",
  ADD CONSTRAINT "EscalaPolicy_period" CHECK (
    "startDate" ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$'
    AND "endDate" ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$'
    AND "startDate"::date <= "endDate"::date
    AND "endDate"::date - "startDate"::date BETWEEN 6 AND 41
    AND CASE
      WHEN NOT (("snapshot"->'configuration') ? 'planningWeekStartsOn')
        OR "snapshot"#>>'{configuration,planningWeekStartsOn}' = 'MONDAY'
        THEN extract(isodow FROM "startDate"::date) = 1 AND extract(isodow FROM "endDate"::date) = 7
      WHEN "snapshot"#>>'{configuration,planningWeekStartsOn}' = 'SUNDAY'
        THEN (extract(isodow FROM "startDate"::date) = 7 AND extract(isodow FROM "endDate"::date) = 6)
          OR CASE "snapshot"#>>'{configuration,periodMode}'
            WHEN 'PAYROLL_21_20'
              THEN extract(day FROM "endDate"::date) = 20
                AND "startDate"::date = ("endDate"::date - interval '1 month' + interval '1 day')::date
            ELSE NOT (("snapshot"->'configuration') ? 'periodMode')
              AND extract(day FROM "startDate"::date) = 1
              AND "endDate"::date = ("startDate"::date + interval '1 month - 1 day')::date
          END
      ELSE false
    END
    AND ("visibleMonth" IS NULL OR (
      "visibleMonth" ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$'
      AND ("visibleMonth" || '-01')::date >= "startDate"::date
      AND (("visibleMonth" || '-01')::date + interval '1 month - 1 day')::date <= "endDate"::date)));

COMMIT;
