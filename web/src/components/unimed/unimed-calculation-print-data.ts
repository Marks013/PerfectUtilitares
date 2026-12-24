import type { UnimedCalculationResult } from "@/lib/unimed/types";
import type { UnimedBeneficiary, UnimedPricingContext } from "./unimed-beneficiary-search";
import type { FormValues, UnimedExclusionReasonOption } from "./unimed-calculation-types";
import type { UnimedPayrollLoanSummary, UnimedPrintSummaryData } from "./unimed-print-summary";

type PrintSource = {
  result: UnimedCalculationResult | null;
  form: FormValues;
  selectedBeneficiary: UnimedBeneficiary | null;
  selectedReason: UnimedExclusionReasonOption | undefined;
  dataCompetency: UnimedPricingContext["dataCompetency"];
  includePayrollLoans: boolean;
  payrollLoans: UnimedPayrollLoanSummary | null;
};

/** Dados das duas vias impressas; sem cálculo não há o que imprimir. */
export function buildUnimedPrintData({
  result,
  form,
  selectedBeneficiary,
  selectedReason,
  dataCompetency,
  includePayrollLoans,
  payrollLoans,
}: PrintSource): UnimedPrintSummaryData | null {
  if (!result) return null;
  return {
    employeeName: form.employeeName,
    cpf: form.cpf,
    registration: selectedBeneficiary?.registration,
    reasonCode: Number(form.reasonCode),
    reason: selectedReason ? `${selectedReason.code}. ${selectedReason.label}` : "",
    competency: dataCompetency ? `${dataCompetency.year}-${String(dataCompetency.month).padStart(2, "0")}` : form.exclusionDate.slice(0, 7),
    exclusionDate: form.exclusionDate,
    planEnrollmentDate: form.planEnrollmentDate,
    billingClosure: form.billingClosure,
    branchCode: selectedBeneficiary?.branch?.name ?? selectedBeneficiary?.branch?.code ?? null,
    holder: {
      id: selectedBeneficiary?.id ?? "holder",
      registration: selectedBeneficiary?.registration ?? null,
      name: form.employeeName,
      birthDate: selectedBeneficiary?.birthDate ?? null,
      age: selectedBeneficiary?.pricing.age ?? null,
      planCode: selectedBeneficiary?.planCode ?? null,
      hasFuneral: selectedBeneficiary?.hasAddon ?? false,
      invoicePlanAmount: form.holder.invoicePlanAmount,
      payrollPlanAmount: form.holder.payrollPlanAmount,
      funeralAmount: form.holder.addonAmount,
    },
    dependents: form.dependents.map(dependent => ({
      id: dependent.id,
      selected: dependent.selected,
      registration: null,
      name: dependent.name,
      birthDate: dependent.birthDate,
      age: dependent.age,
      planCode: dependent.planCode,
      hasFuneral: dependent.hasAddon,
      invoicePlanAmount: dependent.invoicePlanAmount,
      payrollPlanAmount: null,
      funeralAmount: dependent.addonAmount,
    })),
    includePayrollLoans,
    payrollLoans,
    result,
  };
}
