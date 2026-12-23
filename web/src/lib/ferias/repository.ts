import { createHash } from "node:crypto";
import { and, db, or } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";
import { fromDateOnly, fromNullableDateOnly, toDateOnly } from "@/lib/db-values";
import { unimedPricesWithAgeBracketSnapshot } from "@/lib/unimed/configuration";
import type { FeriasSnapshot } from "./contracts";
import { FeriasError } from "./errors";

const MAX_SOURCE_ROWS = 20_000;

function previousCompetency(year: number, month: number) {
  const date = new Date(Date.UTC(year, month - 2, 1));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, value: `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}` };
}

export async function readFeriasSnapshot(tenantId: string, competency: string): Promise<FeriasSnapshot> {
  if (!tenantId || !/^\d{4}-(0[1-9]|1[0-2])$/.test(competency)) {
    throw new FeriasError("FERIAS_REFERENCE_INVALID", "A competência informada é inválida.");
  }
  const [year, month] = competency.split("-").map(Number);
  const previous = previousCompetency(year, month);
  const referenceDate = new Date(`${competency}-01T00:00:00Z`);
  const referenceDay = toDateOnly(referenceDate);
  return db.transaction(
    async tx => {
      const competencies = await tx.orm.public.UnimedCompetency.where(row =>
        and(row.tenantId.eq(tenantId), or(and(row.year.eq(year), row.month.eq(month)), and(row.year.eq(previous.year), row.month.eq(previous.month)))),
      )
        .select("id", "year", "month", "status")
        .all();
      const byPeriod = new Map(competencies.map(item => [`${item.year}-${String(item.month).padStart(2, "0")}`, item]));
      const currentCompetence = byPeriod.get(competency);
      const previousCompetence = byPeriod.get(previous.value);
      const competencyIds = competencies.map(item => item.id);
      const snapshots = await tx.orm.public.UnimedImportSnapshot.where(row =>
        and(row.tenantId.eq(tenantId), row.competencyId.in(competencyIds), row.source.in(["BENEFICIARIES", "INVOICES"])),
      )
        .select("competencyId", "source", "checksum", "rowCount", "updatedAt")
        .orderBy(row => row.source.asc())
        .all();
      const publications = await tx.orm.public.UnimedImportBatch.where(batch =>
        and(
          batch.tenantId.eq(tenantId),
          batch.competencyId.in(competencyIds),
          batch.status.eq("PUBLISHED"),
          batch.sourceResults.some(result => result.source.in(["BENEFICIARIES", "INVOICES", "PAYROLL_LOANS"])),
        ),
      )
        .select("id", "competencyId", "publishedAt", "updatedAt")
        .include("sourceResults", results =>
          results
            .where(result => result.source.in(["BENEFICIARIES", "INVOICES", "PAYROLL_LOANS"]))
            .select("source", "checksum", "rowCount")
            .orderBy(result => result.source.asc()),
        )
        .orderBy(batch => batch.id.asc())
        .all();
      const sourceReady = (competence: typeof currentCompetence, source: "BENEFICIARIES" | "INVOICES" | "PAYROLL_LOANS") => {
        if (!competence || competence.status === "REJECTED") return false;
        const published = publications.some(batch => batch.competencyId === competence.id && batch.sourceResults.some(result => result.source === source));
        return published && (source === "PAYROLL_LOANS" || snapshots.some(snapshot => snapshot.competencyId === competence.id && snapshot.source === source));
      };
      const currentUnimedReady = sourceReady(currentCompetence, "BENEFICIARIES") && sourceReady(currentCompetence, "INVOICES");
      const unimedCompetence = currentUnimedReady ? currentCompetence : previousCompetence;
      const unimedCompetency = currentUnimedReady ? competency : previous.value;
      const unimedFallback = !currentUnimedReady;
      const unimedScope = { tenantId, competencyId: unimedCompetence?.id ?? "" };
      const loanScope = { tenantId, competencyId: currentCompetence?.id ?? "" };
      const branches = await tx.orm.public.UnimedBranch.where({ tenantId })
        .select("code", "cnpj")
        .orderBy(row => row.id.asc())
        .limit(MAX_SOURCE_ROWS + 1)
        .all();
      const storedBeneficiaries = await tx.orm.public.UnimedBeneficiary.where(unimedScope)
        .select("id", "holderId", "registration", "fullName", "cpf", "branchId", "category", "birthDate", "planCode")
        .include("branch", branch => branch.select("code", "name"))
        .orderBy(row => row.id.asc())
        .limit(MAX_SOURCE_ROWS + 1)
        .all();
      // A revisão é o hash deste JSON: a ordem das chaves é parte dela, e a relação viria por último.
      const beneficiaries = storedBeneficiaries.map(row => ({
        id: row.id,
        holderId: row.holderId,
        registration: row.registration,
        fullName: row.fullName,
        cpf: row.cpf,
        branchId: row.branchId,
        branch: row.branch,
        category: row.category,
        birthDate: fromNullableDateOnly(row.birthDate),
        planCode: row.planCode,
      }));
      const invoices = await tx.orm.public.UnimedInvoiceItem.where(item =>
        and(
          item.competencyId.eq(unimedScope.competencyId),
          item.competency.some(row => row.tenantId.eq(tenantId)),
        ),
      )
        .select("id", "beneficiaryId", "branchId", "beneficiaryName", "holderName", "category", "itemDescription", "amount")
        .orderBy(row => row.id.asc())
        .limit(MAX_SOURCE_ROWS + 1)
        .all();
      const loans = await tx.orm.public.UnimedPayrollLoan.where(loanScope)
        .select(
          "id",
          "beneficiaryId",
          "registration",
          "employeeName",
          "cpfNormalized",
          "contractNumber",
          "installmentAmount",
          "competence",
          "startCompetence",
          "endCompetence",
          "bankCode",
          "companyCnpj",
        )
        .orderBy(row => row.id.asc())
        .limit(MAX_SOURCE_ROWS + 1)
        .all();
      const priceRows = await tx.orm.public.UnimedPlanPriceVersion.where(row =>
        and(row.tenantId.eq(tenantId), row.validFrom.lte(referenceDay), or(row.validTo.isNull(), row.validTo.gte(referenceDay))),
      )
        .select("id", "planCode", "employeeAmount", "companyAmount", "validFrom", "validTo", "updatedAt")
        .include("ageBracket", bracket => bracket.select("code", "minAge", "maxAge"))
        .orderBy(row => row.id.asc())
        .limit(MAX_SOURCE_ROWS + 1)
        .all();
      // Sobrescrever a chave no spread mantém a posição dela no JSON.
      const storedPrices = priceRows.map(row => ({
        ...row,
        validFrom: fromDateOnly(row.validFrom),
        validTo: fromNullableDateOnly(row.validTo),
        ageBracket: requireRecord(row.ageBracket),
      }));
      const pricingPeriod = storedPrices.length
        ? await tx.orm.public.UnimedBillingSetting.where(row =>
            and(row.tenantId.eq(tenantId), row.validFrom.lte(referenceDay), or(row.validTo.isNull(), row.validTo.gte(referenceDay))),
          )
            .select("ageBracketSnapshot")
            .orderBy(row => row.validFrom.desc())
            .first()
        : null;
      // O JSON do Prisma 8 é o mesmo valor com listas somente leitura no tipo.
      const bracketSnapshot = pricingPeriod?.ageBracketSnapshot as Parameters<typeof unimedPricesWithAgeBracketSnapshot>[1];
      const prices = unimedPricesWithAgeBracketSnapshot(storedPrices, bracketSnapshot);
      if ([branches, beneficiaries, invoices, loans, prices].some(rows => rows.length > MAX_SOURCE_ROWS)) {
        throw new FeriasError("FERIAS_SOURCE_LIMIT", "A base excede o limite desta conferência. Solicite a revisão do limite ao administrador.", 413);
      }
      const revision = createHash("sha256")
        .update(
          JSON.stringify({
            tenantId,
            competency,
            previous: previous.value,
            competencies,
            snapshots,
            publications,
            unimedCompetency,
            branches,
            beneficiaries,
            invoices,
            loans,
            prices,
          }),
        )
        .digest("hex");
      return {
        revision,
        branches,
        sources: [
          { name: "Cadastro Unimed", ready: sourceReady(unimedCompetence, "BENEFICIARIES"), competency: unimedCompetency, fallback: unimedFallback },
          { name: "Fatura e coparticipação", ready: sourceReady(unimedCompetence, "INVOICES"), competency: unimedCompetency, fallback: unimedFallback },
          { name: "Consignado Digital", ready: sourceReady(currentCompetence, "PAYROLL_LOANS"), competency, fallback: false },
        ],
        beneficiaries: beneficiaries.map(({ branch, ...row }) => ({
          ...row,
          branchCode: branch?.code,
          branchLabel: branch ? `${branch.code} - ${branch.name}` : undefined,
          birthDate: row.birthDate?.toISOString().slice(0, 10) ?? null,
        })),
        invoices: invoices.map(row => ({ ...row, amount: row.amount.toFixed(2) })),
        loans: loans.map(row => ({ ...row, installmentAmount: row.installmentAmount.toFixed(2) })),
        prices: prices.map(row => ({
          ...row,
          employeeAmount: row.employeeAmount.toFixed(2),
          companyAmount: row.companyAmount.toFixed(2),
          validFrom: row.validFrom.toISOString().slice(0, 10),
          validTo: row.validTo?.toISOString().slice(0, 10) ?? null,
        })),
      };
    },
    { isolationLevel: "RepeatableRead", timeout: 20_000 },
  );
}
