import { EscalaError } from "../errors";

export function payrollReferenceCutoverPaused() {
  return process.env.ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED === "1";
}

export function requirePayrollReferenceCutoverComplete() {
  if (payrollReferenceCutoverPaused()) {
    throw new EscalaError(
      409,
      "TURNO_PAYROLL_CUTOVER_PAUSED",
      "Os códigos da folha estão em conferência pela administração. Tente novamente depois da liberação.",
    );
  }
}
