import { NextResponse } from "next/server";
import { z } from "zod";
import { enforcePersistentRateLimit, jsonError, methodNotAllowed } from "@/lib/api/security";
import { and, db, or } from "@/lib/db";
import { fromNullableDateOnly } from "@/lib/db-values";
import { requireUnimedAccess } from "@/lib/unimed/access.server";
import { isValidUnimedBeneficiaryQuery } from "@/lib/unimed/beneficiary-search-query";
import { findWithPreviousCompetencyFallback } from "@/lib/unimed/competency-fallback";
import { getUnimedConfiguration } from "@/lib/unimed/configuration";
import { resolveUnimedPlanPrice } from "@/lib/unimed/pricing";
import { dateOnlySchema, zodIssueDetails } from "@/lib/unimed/schema";

export const runtime = "nodejs";

const searchSchema = z.object({
  q: z.string().trim().max(100).refine(isValidUnimedBeneficiaryQuery, {
    message: "Informe uma matrícula numérica ou ao menos dois caracteres do nome.",
  }),
  referenceDate: dateOnlySchema.optional(),
});

type BeneficiarySearchMode = "NAME" | "CPF" | "REGISTRATION";

export function classifyBeneficiarySearch(query: string): {
  mode: BeneficiarySearchMode;
  value: string;
} {
  const trimmed = query.trim();
  const digits = trimmed.replace(/\D/g, "");
  const numericQuery = /^[\d.()\-/\s]+$/.test(trimmed);

  if (numericQuery && digits.length === 11) {
    return { mode: "CPF", value: digits };
  }
  if (numericQuery && digits.length > 0) {
    return { mode: "REGISTRATION", value: digits };
  }
  return { mode: "NAME", value: trimmed };
}

function currentUtcDate() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** A competência mais recente com beneficiários; `excludedId` pede a anterior. */
function findCompetency(tenantId: string, excludedId?: string) {
  const published = db.orm.public.UnimedCompetency.where(competency =>
    and(competency.tenantId.eq(tenantId), competency.status.in(["ACTIVE", "PREVIOUS"]), competency.beneficiaries.some()),
  );
  return (excludedId ? published.where(competency => competency.id.neq(excludedId)) : published)
    .select("id", "year", "month")
    .orderBy([competency => competency.year.desc(), competency => competency.month.desc()])
    .first();
}

function withPersonDates<T extends { birthDate: string | null; inclusionDate: string | null }>(person: T) {
  return { ...person, birthDate: fromNullableDateOnly(person.birthDate), inclusionDate: fromNullableDateOnly(person.inclusionDate) };
}

async function findBeneficiaries(tenantId: string, competencyId: string, search: ReturnType<typeof classifyBeneficiarySearch>) {
  const holders = db.orm.public.UnimedBeneficiary.where({ tenantId, competencyId, category: "HOLDER" });
  const pattern = `%${search.value}%`;
  const matching = holders.where(beneficiary => {
    if (search.mode === "CPF")
      return or(
        beneficiary.cpf.eq(search.value),
        beneficiary.dependents.some(dependent => dependent.cpf.eq(search.value)),
      );
    // A matrícula corporativa é autoridade do cadastro de
    // endereço. O vínculo existe somente após conciliação por CPF.
    if (search.mode === "REGISTRATION") return and(beneficiary.registration.eq(search.value), beneficiary.address.some());
    return or(
      beneficiary.fullName.ilike(pattern),
      beneficiary.dependents.some(dependent => dependent.fullName.ilike(pattern)),
    );
  });
  const rows = await matching
    .select(
      "id",
      "registration",
      "fullName",
      "cpf",
      "birthDate",
      "inclusionDate",
      "category",
      "relationship",
      "planCode",
      "planName",
      "accommodation",
      "hasAddon",
    )
    .include("branch", branch => branch.select("code", "name"))
    .include("holder", holder => holder.select("id", "fullName"))
    .include("dependents", dependents =>
      dependents
        .select("id", "fullName", "birthDate", "inclusionDate", "category", "relationship", "planCode", "planName", "hasAddon")
        .orderBy(dependent => dependent.fullName.asc()),
    )
    .include("address", address => address.select("addressLine", "number", "complement", "district", "postalCode", "city", "state"))
    .orderBy(beneficiary => beneficiary.fullName.asc())
    .limit(20)
    .all();
  return rows.map(row => ({ ...withPersonDates(row), dependents: row.dependents.map(withPersonDates) }));
}

export async function GET(request: Request) {
  const access = await requireUnimedAccess("VIEW");
  if (!access.ok) return access.response;

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "unimed-beneficiary-search",
    limit: 60,
    windowMs: 60_000,
  });
  if (limited) return limited;

  const url = new URL(request.url);
  const parsed = searchSchema.safeParse({
    q: url.searchParams.get("q"),
    referenceDate: url.searchParams.get("referenceDate") || undefined,
  });
  if (!parsed.success) {
    return jsonError(400, "UNIMED_SEARCH_INVALID", "Informe uma matrícula numérica ou ao menos dois caracteres do nome.", zodIssueDetails(parsed.error));
  }

  const search = classifyBeneficiarySearch(parsed.data.q);
  const referenceDate = parsed.data.referenceDate ? new Date(`${parsed.data.referenceDate}T00:00:00.000Z`) : currentUtcDate();
  const [initialCompetency, configuration] = await Promise.all([findCompetency(access.tenantId), getUnimedConfiguration(access.tenantId, referenceDate)]);
  const { competency, items: beneficiaries } = await findWithPreviousCompetencyFallback(
    initialCompetency,
    competencyId => findBeneficiaries(access.tenantId, competencyId, search),
    currentCompetency => findCompetency(access.tenantId, currentCompetency.id),
  );
  const ageBrackets = configuration.ageBrackets.map(bracket => ({
    code: bracket.code,
    minAge: bracket.minAge,
    maxAge: bracket.maxAge,
  }));
  const prices = configuration.planPrices.map(price => ({
    planCode: price.planCode,
    ageBracketCode: price.ageBracket.code,
    companyAmount: price.companyAmount.toFixed(2),
    employeeAmount: price.employeeAmount.toFixed(2),
  }));
  const pricingFor = (beneficiary: { birthDate: Date | null; planCode: string | null }) =>
    resolveUnimedPlanPrice({
      birthDate: beneficiary.birthDate,
      referenceDate,
      planCode: beneficiary.planCode,
      ageBrackets,
      prices,
    });

  const response = NextResponse.json({
    searchMode: search.mode,
    beneficiaries: beneficiaries.map(beneficiary => ({
      ...beneficiary,
      pricing: pricingFor(beneficiary),
      dependents: beneficiary.dependents.map(dependent => ({
        ...dependent,
        pricing: pricingFor(dependent),
      })),
    })),
    pricingContext: {
      referenceDate: referenceDate.toISOString().slice(0, 10),
      dataCompetency: competency ? { year: competency.year, month: competency.month } : null,
      billingClosure: configuration.billing?.closure ?? null,
      addonPrices: configuration.addonPrices.map(price => ({
        code: price.code,
        label: price.label,
        amount: price.amount.toFixed(2),
      })),
    },
  });
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export function POST() {
  return methodNotAllowed(["GET"]);
}
