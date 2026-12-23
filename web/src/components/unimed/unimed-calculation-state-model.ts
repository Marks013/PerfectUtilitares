import type { UnimedCalculationInput } from "@/lib/unimed/types";
import { approximateUnimedAge } from "@/lib/unimed/pricing";
import type { UnimedBeneficiary, UnimedPricingContext } from "./unimed-beneficiary-search";
import type {
  DependentValues,
  FieldErrors,
  FormValues,
  UnimedCalculationRequest,
} from "./unimed-calculation-types";
import { dateInput, defaultMoney, formatCpf, MAX_DEPENDENTS, pricingIssue } from "./unimed-calculation-utils";

export const AUTOMATIC_CALCULATION_DEBOUNCE_MS = 450;

export function buildUnimedCalculationRequest(
  form: FormValues,
  beneficiaryId: string,
): UnimedCalculationRequest {
  const selectedDependents = form.dependents.filter(
    (dependent) => dependent.selected,
  );

  return {
    beneficiaryId,
    dependentIds: selectedDependents
      .filter((dependent) => dependent.source === "OFFICIAL")
      .map((dependent) => dependent.id),
    manualDependents: selectedDependents
      .filter((dependent) => dependent.source === "MANUAL")
      .map((dependent) => ({
        clientId: dependent.id,
        fullName: dependent.name.trim(),
        birthDate: dependent.birthDate ?? "",
        ...(dependent.inclusionDate
          ? { inclusionDate: dependent.inclusionDate }
          : {}),
        hasAddon: dependent.hasAddon,
      })),
    reasonCode: Number(form.reasonCode),
    exclusionDate: form.exclusionDate,
    planEnrollmentDate: form.planEnrollmentDate,
    billingClosure: form.billingClosure,
  };
}

export function buildAutomaticCalculationFingerprint(
  form: FormValues,
  beneficiaryId: string | null,
) {
  if (!beneficiaryId || !form.reasonCode || !form.exclusionDate) return null;

  const input = buildUnimedCalculationRequest(form, beneficiaryId);
  if (
    form.reasonCode === "1" &&
    input.dependentIds.length === 0 &&
    input.manualDependents.length === 0
  ) {
    return null;
  }

  return JSON.stringify({
    ...input,
    manualDependents: input.manualDependents.map((dependent) => ({
      clientId: dependent.clientId,
      fullName: dependent.fullName,
      birthDate: dependent.birthDate,
      inclusionDate: dependent.inclusionDate ?? form.planEnrollmentDate,
      hasAddon: dependent.hasAddon,
    })),
  });
}

export function mergeOfficialCalculationInput(
  current: FormValues,
  officialInput: UnimedCalculationInput,
): FormValues {
  const resolvedDependents = new Map(
    officialInput.dependents.flatMap((dependent) =>
      dependent.clientId ? [[dependent.clientId, dependent] as const] : [],
    ),
  );

  return {
    ...current,
    planEnrollmentDate: officialInput.planEnrollmentDate,
    billingClosure: officialInput.billingClosure,
    holder: {
      invoicePlanAmount: defaultMoney(officialInput.holder.invoicePlanAmount),
      payrollPlanAmount: defaultMoney(officialInput.holder.payrollPlanAmount),
      addonAmount: defaultMoney(officialInput.holder.addonAmount),
    },
    dependents: current.dependents.map((dependent) => {
      if (!dependent.selected) return dependent;
      const official = resolvedDependents.get(dependent.id);
      return {
        ...dependent,
        age:
          dependent.source === "MANUAL" && dependent.birthDate
            ? approximateUnimedAge(
                new Date(`${dependent.birthDate}T00:00:00.000Z`),
                new Date(`${officialInput.exclusionDate}T00:00:00.000Z`),
              )
            : dependent.age,
        inclusionDate:
          official?.planEnrollmentDate ?? dependent.inclusionDate,
        invoicePlanAmount: defaultMoney(official?.invoicePlanAmount),
        addonAmount: defaultMoney(official?.addonAmount),
      };
    }),
  };
}

export function errorsAfterFormEdit<K extends keyof FormValues>(errors: FieldErrors, field: K, value: FormValues[K]) {
  const next: FieldErrors = { ...errors };
  if (field in next) delete next[field as keyof FieldErrors];
  if (field === "reasonCode" || field === "dependents") delete next.dependents;
  if (field === "dependents") {
    const retained = new Set((value as DependentValues[]).map((item) => `dependent-${item.id}`));
    for (const key of Object.keys(next)) {
      if (key.startsWith("dependent-") && !retained.has(key)) delete next[key as `dependent-${string}`];
    }
  }
  return next;
}

export function errorsAfterDependentEdit(errors: FieldErrors, id: string, field: keyof Omit<DependentValues, "id">) {
  const next: FieldErrors = { ...errors };
  delete next[`dependent-${id}`];
  if (field === "selected") delete next.dependents;
  return next;
}

/** Fills the form with a searched holder; values are only taken when priced for the exclusion date. */
export function prefillFromBeneficiary(
  form: FormValues,
  beneficiary: UnimedBeneficiary,
  pricingContext: UnimedPricingContext,
  previous: UnimedBeneficiary | null,
  referenceDate = form.exclusionDate,
): { form: FormValues; warnings: string[] } {
  const warnings: string[] = [];
  const previousSelection = new Map(form.dependents.map((dependent) => [dependent.name.trim().toLocaleUpperCase("pt-BR"), dependent.selected]));
  const sameHolder = Boolean(
    previous &&
      ((previous.cpf && previous.cpf === beneficiary.cpf) || (previous.registration && previous.registration === beneficiary.registration)),
  );
  const pricingMatches = Boolean(referenceDate) && pricingContext.referenceDate === referenceDate;

  if (beneficiary.dependents.length > MAX_DEPENDENTS) {
    warnings.push(`Cadastro possui ${beneficiary.dependents.length} dependentes; somente os ${MAX_DEPENDENTS} primeiros foram carregados.`);
  }

  const holderResolved = pricingMatches && beneficiary.pricing.status === "RESOLVED";
  if (pricingMatches && !holderResolved) {
    warnings.push(`Titular: valores de plano não preenchidos (${pricingIssue(beneficiary.pricing.status)}).`);
  }

  function addonAmount(hasAddon: boolean, label: string) {
    if (!pricingMatches) return "";
    if (!hasAddon) return "0,00";
    if (pricingContext.addonPrices.length === 1) return defaultMoney(pricingContext.addonPrices[0].amount);
    warnings.push(`${label}: Acessório Funeral não preenchido porque não existe um único preço configurado.`);
    return "";
  }

  const holderAddonAmount = addonAmount(beneficiary.hasAddon, "Titular");
  const dependents: DependentValues[] = beneficiary.dependents.slice(0, MAX_DEPENDENTS).map((item) => {
    const resolved = pricingMatches && item.pricing.status === "RESOLVED";
    if (pricingMatches && !resolved) {
      warnings.push(`${item.fullName}: valor por idade não preenchido (${pricingIssue(item.pricing.status)}).`);
    }
    return {
      id: item.id,
      source: "OFFICIAL",
      selected: sameHolder ? (previousSelection.get(item.fullName.trim().toLocaleUpperCase("pt-BR")) ?? true) : true,
      name: item.fullName,
      cpf: "",
      birthDate: item.birthDate,
      inclusionDate: dateInput(item.inclusionDate) || dateInput(beneficiary.inclusionDate),
      planCode: item.planCode,
      age: item.pricing.age,
      hasAddon: item.hasAddon,
      invoicePlanAmount: resolved ? defaultMoney(item.pricing.companyAmount) : "",
      addonAmount: addonAmount(item.hasAddon, item.fullName),
    };
  });

  return {
    warnings,
    form: {
      ...form,
      employeeName: beneficiary.fullName,
      cpf: formatCpf(beneficiary.cpf ?? ""),
      planEnrollmentDate: dateInput(beneficiary.inclusionDate),
      billingClosure: pricingMatches && pricingContext.billingClosure ? pricingContext.billingClosure : form.billingClosure,
      holder: {
        invoicePlanAmount: holderResolved ? defaultMoney(beneficiary.pricing.companyAmount) : "",
        payrollPlanAmount: holderResolved ? defaultMoney(beneficiary.pricing.employeeAmount) : "",
        addonAmount: holderAddonAmount,
      },
      dependents,
    },
  };
}
