"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import type { UnimedCalculationResult } from "@/lib/unimed/types";
import type { UnimedBeneficiary, UnimedPricingContext } from "./unimed-beneficiary-search";
import { buildAutomaticCalculationFingerprint, errorsAfterDependentEdit, errorsAfterFormEdit } from "./unimed-calculation-state-model";
import type { DependentValues, FieldErrors, FormValues, MoneyField } from "./unimed-calculation-types";
import { formatMoneyInput, INITIAL_FORM, PAYROLL_LOANS_PRINT_STORAGE_KEY } from "./unimed-calculation-utils";
import type { UnimedExclusionReasonOption } from "./unimed-calculation-workspace-model";
import type { UnimedPayrollLoanSummary } from "./unimed-print-summary";
import type { useUnimedCalculationRequest } from "./use-unimed-calculation-request";
import type { useUnimedDocument } from "./use-unimed-document";
import type { useUnimedEmail } from "./use-unimed-email";

function usePayrollLoansPrintPreference() {
  const [include, setInclude] = useState(true);
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(PAYROLL_LOANS_PRINT_STORAGE_KEY);
      if (stored === "true" || stored === "false") setInclude(stored === "true");
    } catch {
      // The preference is optional; private browsing may deny storage access.
    }
  }, []);

  function update(value: boolean) {
    setInclude(value);
    try {
      window.localStorage.setItem(PAYROLL_LOANS_PRINT_STORAGE_KEY, String(value));
    } catch {
      // Keep the in-memory preference when persistent storage is unavailable.
    }
  }

  return [include, update] as const;
}

type Requests = {
  reasons: readonly UnimedExclusionReasonOption[];
  calculation: ReturnType<typeof useUnimedCalculationRequest>;
  document: ReturnType<typeof useUnimedDocument>;
  email: ReturnType<typeof useUnimedEmail>;
};

/** The form and its answer. Every edit discards whatever no longer matches it. */
export function useUnimedCalculationState({ reasons, calculation, document, email }: Requests) {
  const formId = useId();
  const formApi = useForm<FormValues>({ defaultValues: INITIAL_FORM });
  const form = useWatch({ control: formApi.control }) as FormValues;
  const [errors, setErrors] = useState<FieldErrors>({});
  const [result, setResult] = useState<UnimedCalculationResult | null>(null);
  const [payrollLoans, setPayrollLoans] = useState<UnimedPayrollLoanSummary | null>(null);
  const [includePayrollLoans, updatePayrollLoansPrintPreference] = usePayrollLoansPrintPreference();
  const [apiError, setApiError] = useState<string | null>(null);
  const [selectedBeneficiary, setSelectedBeneficiary] = useState<UnimedBeneficiary | null>(null);
  const [dataCompetency, setDataCompetency] = useState<UnimedPricingContext["dataCompetency"]>(null);
  const lastAutomaticCalculationFingerprint = useRef<string | null>(null);
  // Muda a cada "Limpar formulário" para a busca de beneficiário recomeçar vazia.
  const [searchVersion, setSearchVersion] = useState(0);

  const selectedReason = useMemo(() => reasons.find(reason => reason.code === Number(form.reasonCode)), [form.reasonCode, reasons]);
  const automaticCalculationFingerprint = useMemo(
    () => buildAutomaticCalculationFingerprint(form, selectedBeneficiary?.id ?? null),
    [form, selectedBeneficiary?.id],
  );

  const setForm = (change: (current: FormValues) => FormValues) => formApi.setValues(change(formApi.getValues()));

  function invalidateCalculation() {
    calculation.cancel();
    lastAutomaticCalculationFingerprint.current = null;
    setPayrollLoans(null);
  }

  function discardAnswer() {
    setResult(null);
    email.clearOutcome();
  }

  function updateForm<K extends keyof FormValues>(field: K, value: FormValues[K]) {
    invalidateCalculation();
    setForm(current => ({ ...current, [field]: value }));
    discardAnswer();
    setApiError(null);
    if (field === "reasonCode" || field === "employeeName" || field === "cpf" || field === "exclusionDate") {
      document.invalidate();
    }
    if (field === "employeeName" || field === "cpf") {
      setSelectedBeneficiary(null);
      setDataCompetency(null);
    }
    setErrors(current => errorsAfterFormEdit(current, field, value));
  }

  function updateHolder(field: MoneyField, value: string) {
    invalidateCalculation();
    setForm(current => ({ ...current, holder: { ...current.holder, [field]: value } }));
    setErrors(current => ({ ...current, [field]: undefined }));
    discardAnswer();
  }

  function updateDependent(id: string, field: keyof Omit<DependentValues, "id">, value: DependentValues[keyof Omit<DependentValues, "id">]) {
    // CPF is required for the document, but is not a pricing input.
    // Cancelling here would leave no new fingerprint to restart the request.
    const affectsCalculation = field !== "cpf";
    if (affectsCalculation) invalidateCalculation();
    document.invalidate();
    setForm(current => ({
      ...current,
      dependents: current.dependents.map(dependent => (dependent.id === id ? { ...dependent, [field]: value } : dependent)),
    }));
    setErrors(current => errorsAfterDependentEdit(current, id, field));
    if (affectsCalculation) {
      setApiError(null);
      setResult(null);
    }
    email.clearOutcome();
  }

  function blurMoney(field: MoneyField) {
    const value = formApi.getValues().holder[field];
    if (!value) return;
    const formattedValue = formatMoneyInput(value);
    if (formattedValue !== value) updateHolder(field, formattedValue);
  }

  function blurDependentMoney(dependent: DependentValues, field: "invoicePlanAmount" | "addonAmount") {
    const value = dependent[field];
    if (!value) return;
    const formattedValue = formatMoneyInput(value);
    if (formattedValue !== value) updateDependent(dependent.id, field, formattedValue);
  }

  function resetWorkspace() {
    invalidateCalculation();
    formApi.reset(INITIAL_FORM);
    setErrors({});
    discardAnswer();
    setApiError(null);
    setSelectedBeneficiary(null);
    setDataCompetency(null);
    setSearchVersion(current => current + 1);
    document.invalidate();
    email.setDialogOpen(false);
  }

  return {
    formId,
    form,
    getForm: formApi.getValues,
    setForm,
    errors,
    setErrors,
    result,
    setResult,
    payrollLoans,
    setPayrollLoans,
    includePayrollLoans,
    updatePayrollLoansPrintPreference,
    apiError,
    setApiError,
    selectedBeneficiary,
    setSelectedBeneficiary,
    dataCompetency,
    setDataCompetency,
    selectedReason,
    automaticCalculationFingerprint,
    lastAutomaticCalculationFingerprint,
    invalidateCalculation,
    updateForm,
    updateHolder,
    updateDependent,
    blurMoney,
    blurDependentMoney,
    resetWorkspace,
    searchVersion,
  };
}
