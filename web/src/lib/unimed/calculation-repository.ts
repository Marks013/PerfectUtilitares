import Decimal from "decimal.js";
import { and, db } from "@/lib/db";
import { fromDbDecimal, fromNullableDateOnly } from "@/lib/db-values";
import { getUnimedCalculationConfiguration } from "./configuration";
import type { UnimedCalculationRequest } from "./calculation-request";

function normalizeCpf(value: string | null) {
  return value?.replace(/\D/g, "") ?? "";
}

function withPersonDates<T extends { birthDate: string | null; inclusionDate: string | null }>(person: T) {
  return { ...person, birthDate: fromNullableDateOnly(person.birthDate), inclusionDate: fromNullableDateOnly(person.inclusionDate) };
}

async function findHolder(tenantId: string, input: UnimedCalculationRequest) {
  const holder = await db.orm.public.UnimedBeneficiary.where(beneficiary =>
    and(
      beneficiary.id.eq(input.beneficiaryId),
      beneficiary.tenantId.eq(tenantId),
      beneficiary.competency.some(competency => competency.status.in(["ACTIVE", "PREVIOUS"])),
      beneficiary.category.eq("HOLDER"),
    ),
  )
    .select("cpf", "birthDate", "inclusionDate", "planCode", "hasAddon")
    .include("dependents", dependents =>
      dependents
        .where(dependent => dependent.id.in(input.dependentIds))
        .orderBy(dependent => dependent.sourceKey.asc())
        .select("id", "birthDate", "inclusionDate", "planCode", "hasAddon"),
    )
    .first();
  return holder ? { ...withPersonDates(holder), dependents: holder.dependents.map(withPersonDates) } : null;
}

export async function loadUnimedCalculationContext(tenantId: string, input: UnimedCalculationRequest, referenceDate: Date) {
  const [reason, configuration, beneficiary] = await Promise.all([
    db.orm.public.UnimedExclusionReason.select("documentKind").first({ tenantId, code: input.reasonCode, active: true }),
    getUnimedCalculationConfiguration(tenantId, referenceDate),
    findHolder(tenantId, input),
  ]);
  return { reason, configuration, beneficiary };
}

export async function loadUnimedPayrollLoans(tenantId: string, cpf: string | null, exclusionDate: string) {
  let payrollLoans: {
    competence: string;
    totalAmount: string;
    contracts: Array<{
      contractNumber: string;
      installmentAmount: string;
      startCompetence: string;
      endCompetence: string;
      bankCode: string;
      bankName: string;
    }>;
  } | null = null;

  const cpfNormalized = normalizeCpf(cpf);
  if (cpfNormalized) {
    const requestedCompetence = exclusionDate.slice(0, 7);
    const availableCompetence = await db.orm.public.UnimedPayrollLoan.where(loan =>
      and(loan.tenantId.eq(tenantId), loan.cpfNormalized.eq(cpfNormalized), loan.competence.lte(requestedCompetence)),
    )
      .select("competence")
      .orderBy(loan => loan.competence.desc())
      .first();
    if (availableCompetence) {
      const contracts = await db.orm.public.UnimedPayrollLoan.where(loan =>
        and(
          loan.tenantId.eq(tenantId),
          loan.cpfNormalized.eq(cpfNormalized),
          loan.competence.eq(availableCompetence.competence),
          loan.startCompetence.lte(requestedCompetence),
          loan.endCompetence.gte(requestedCompetence),
        ),
      )
        .select("contractNumber", "installmentAmount", "startCompetence", "endCompetence", "bankCode", "bankName")
        .orderBy([loan => loan.bankCode.asc(), loan => loan.contractNumber.asc()])
        .all();
      const totalAmount = contracts.reduce((total, contract) => total.plus(fromDbDecimal(contract.installmentAmount)), new Decimal(0));
      payrollLoans = {
        competence: availableCompetence.competence,
        totalAmount: totalAmount.toFixed(2),
        contracts: contracts.map(contract => ({
          ...contract,
          installmentAmount: fromDbDecimal(contract.installmentAmount).toFixed(2),
        })),
      };
    }
  }

  return payrollLoans;
}
