-- Empty at rollout: the administrator sees and confirms the copy separately.
CREATE TABLE "EscalaPayrollShiftReference" (
  "code" INTEGER NOT NULL,
  "markings" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "linkOnly" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EscalaPayrollShiftReference_pkey" PRIMARY KEY ("code"),
  CONSTRAINT "escala_payroll_reference_code_check" CHECK ("code" BETWEEN 1 AND 1299),
  CONSTRAINT "escala_payroll_reference_source_check" CHECK ("source" IN ('VALIDATOR_COPY', 'ADMIN_CONFIRMED')),
  CONSTRAINT "escala_payroll_reference_link_only_check" CHECK (NOT "linkOnly" OR "source" = 'VALIDATOR_COPY'),
  CONSTRAINT "escala_payroll_reference_markings_check" CHECK (
    "markings" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]( ([01][0-9]|2[0-3]):[0-5][0-9]){3}$'
    AND split_part("markings", ' ', 1) COLLATE "C" < split_part("markings", ' ', 2) COLLATE "C"
    AND (right("markings", 11) = '00:00 00:00' OR (
      split_part("markings", ' ', 2) COLLATE "C" <= split_part("markings", ' ', 3) COLLATE "C"
      AND split_part("markings", ' ', 3) COLLATE "C" < split_part("markings", ' ', 4) COLLATE "C"
    ))
  )
);

CREATE UNIQUE INDEX "EscalaPayrollShiftReference_markings_key" ON "EscalaPayrollShiftReference"("markings");
