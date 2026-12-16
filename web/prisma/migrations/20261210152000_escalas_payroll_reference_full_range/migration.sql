ALTER TABLE "EscalaPayrollShiftReference"
  DROP CONSTRAINT "escala_payroll_reference_code_check",
  DROP CONSTRAINT "escala_payroll_reference_source_check",
  DROP CONSTRAINT "escala_payroll_reference_link_only_check",
  ADD CONSTRAINT "escala_payroll_reference_code_check" CHECK ("code" BETWEEN 1 AND 1499),
  ADD CONSTRAINT "escala_payroll_reference_source_check" CHECK ("source" IN ('VALIDATOR_COPY', 'ADMIN_CONFIRMED', 'FPRE113')),
  ADD CONSTRAINT "escala_payroll_reference_link_only_check" CHECK (NOT "linkOnly" OR "source" IN ('VALIDATOR_COPY', 'FPRE113'));
