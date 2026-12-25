import { createHash } from "node:crypto";
import type { Transaction } from "@/lib/db";
import { canonicalBranchCode } from "../branch/branch-code";
import { addDays } from "../dates";
import { knownSexKey, readKnownEmployeeSex } from "./global-workforce-known-sex";
import { EscalaError } from "../errors";
import { reviewFpre136JourneyCodes } from "../imports/fpre136-journey-codes";
import { dismissEscalaWorkforcePerson, type EscalaWorkforceSnapshot, maxEscalaWorkforcePeople } from "./global-workforce-domain";
import { applyEscalaWorkforceFpre136 } from "./global-workforce-team-import";
import { readFpre136WorkforceSource } from "../imports/import";
import type { EscalaImportPreview } from "../imports/import-preview-contracts";
import type { ImportOptions } from "../imports/import-preview-contracts";
import { lockGlobalTurnoCatalog } from "../shift-catalog/catalog";
import { partialFileBranches } from "./global-workforce-coverage";
import { employeeKey, type ImportCommand } from "./global-workforce-commands";
import type { loadSnapshot } from "./global-workforce-store";
import { companyMismatch, companyRequired, impactCounter } from "./global-workforce-import-shared";

/** Default last day for people the new file no longer lists: the final day of the month before the import. */
/** The month is read in São Paulo time: after 21:00 on the last day the UTC date is already next month. */
export function lastDayOfPreviousMonth(now: Date) {
  const part = (type: string) =>
    Number(
      new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit" }).formatToParts(now).find(item => item.type === type)
        ?.value,
    );
  return new Date(Date.UTC(part("year"), part("month") - 1, 0)).toISOString().slice(0, 10);
}

/** Lists leave the roster dismissed, with the history kept. Dates default to the suggestion and can be adjusted per person. */
export function dismissRemovedPeople(
  next: EscalaWorkforceSnapshot,
  removed: readonly { registration: string; suggestedLastDay: string }[],
  supplied: readonly { registration: string; lastDay: string }[] = [],
) {
  const known = new Set(removed.map(person => person.registration));
  if (supplied.some(item => !known.has(item.registration)) || new Set(supplied.map(item => item.registration)).size !== supplied.length) {
    throw new EscalaError(409, "ESCALA_WORKFORCE_PREVIEW_CHANGED", "A lista de saídas mudou. Confira o arquivo de novo.");
  }
  const dates = new Map(supplied.map(item => [item.registration, item.lastDay]));
  return removed.reduce((snapshot, person) => {
    const lastDay = dates.get(person.registration) ?? person.suggestedLastDay;
    const target = snapshot.people.find(item => item.employee.registration === person.registration);
    // dismissedFrom is the first day outside the company, so the chosen last day stays inside the employment.
    const dismissedFrom = addDays(lastDay, 1);
    if (target && dismissedFrom < target.employee.activeFrom) {
      throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_DISMISSAL", `${target.employee.name}: o último dia não pode ser anterior à admissão.`);
    }
    return dismissEscalaWorkforcePerson(snapshot, person.registration, dismissedFrom);
  }, next);
}

function completeImportedEmployees(
  previews: EscalaImportPreview[],
  snapshot: EscalaWorkforceSnapshot,
  details: NonNullable<ImportCommand["employeeDetails"]>,
  knownSex: ReadonlyMap<string, "M" | "F"> = new Map(),
) {
  const existing = new Set(snapshot.people.map(person => person.employee.registration));
  const supplied = new Map(details.map(value => [employeeKey(value.branchCode, value.registration), value]));
  const missing: { branchCode: string; registration: string; name: string; needsSex: boolean; needsAdmission: boolean }[] = [];
  const corrected = previews.map(preview => {
    const branchCode = canonicalBranchCode(preview.report?.branchCode ?? "");
    return {
      ...preview,
      employees: preview.employees.map(person => {
        if (existing.has(person.registration)) return person;
        const identity = employeeKey(branchCode, person.registration);
        const detail = supplied.get(identity);
        supplied.delete(identity);
        if (detail && ((detail.sex !== undefined && person.sex !== undefined) || (detail.activeFrom !== undefined && person.activeFrom))) {
          throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_COMMAND", "Preencha somente os campos que faltam no relatório.");
        }
        const sex = person.sex ?? detail?.sex ?? knownSex.get(knownSexKey(branchCode, person.registration));
        const activeFrom = person.activeFrom || detail?.activeFrom || "";
        if (!sex || !activeFrom)
          missing.push({
            branchCode,
            registration: person.registration,
            name: person.name,
            needsSex: !sex,
            needsAdmission: !activeFrom,
          });
        return { ...person, sex, activeFrom };
      }),
    };
  });
  if (supplied.size)
    throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_COMMAND", "Preencha os dados pendentes apenas para os novos colaboradores dessa planilha.");
  return { previews: corrected, missing };
}

export async function prepareFpre136(
  tx: Transaction,
  tenantId: string,
  current: Awaited<ReturnType<typeof loadSnapshot>>,
  file: Buffer,
  command: ImportCommand,
) {
  const boundCompany = current.snapshot.sourceCompanyCode;
  const expectedCompany = boundCompany ?? command.sourceCompanyCode;
  if (expectedCompany === undefined) throw companyRequired();
  const { branchCodes, companyCode, previewBranches } = readFpre136WorkforceSource(file);
  if (companyCode !== expectedCompany || (command.sourceCompanyCode !== undefined && command.sourceCompanyCode !== expectedCompany)) throw companyMismatch();
  const corrections = command.registrationCorrections;
  const registrationCorrections = new Map(corrections?.map(item => [item.line, item.registration]));
  const options: ImportOptions = {
    registrationCorrections,
    defaultWeeklyHours: 42,
    startDate: "",
    fpre136WorkforceEmployeeLimit: maxEscalaWorkforcePeople,
  };
  const previews = previewBranches(options);
  const missingRegistrations = previews
    .flatMap(preview =>
      (preview.replacement?.missingRegistrations ?? []).map(item => ({
        ...item,
        branchCode: preview.report?.branchCode,
      })),
    )
    .sort((first, second) => first.line - second.line);
  if (corrections?.some(item => !missingRegistrations.some(missing => missing.line === item.line && missing.resolved))) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_COMMAND", "Corrija somente as linhas sem matrícula indicadas pela prévia.");
  }
  const completed = completeImportedEmployees(previews, current.snapshot, command.employeeDetails ?? [], await readKnownEmployeeSex(tx, tenantId));
  const missingEmployeeDetails = completed.missing;
  if (command.action === "IMPORT_APPLY") await lockGlobalTurnoCatalog(tx);
  const journeyCodes = await reviewFpre136JourneyCodes(
    completed.previews.flatMap(preview => preview.employees),
    tx,
  );
  const missingJourneyCodes = journeyCodes.filter(reference => reference.code === null).map(reference => reference.markings);
  const creatableJourneyCodes = journeyCodes.filter(reference => reference.canCreate).map(reference => reference.markings);
  const canApply = missingRegistrations.every(item => item.resolved) && !missingEmployeeDetails.length && !missingJourneyCodes.length;
  const rowCount = previews[0].report?.sourceEmployees ?? 0;
  if (current.revision === 0 && !rowCount) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_INCOMPLETE_TEAM", "A primeira importação precisa conter pelo menos uma pessoa.");
  }
  const linked = boundCompany === undefined ? { ...current.snapshot, sourceCompanyCode: expectedCompany } : current.snapshot;
  const next = canApply ? applyEscalaWorkforceFpre136(linked, completed.previews, branchCodes) : current.snapshot;
  const impact = impactCounter();
  const before = new Map(current.snapshot.people.map(person => [person.employee.registration, person]));
  for (const person of next.people) {
    const previous = before.get(person.employee.registration);
    if (previous?.branchCode && previous.branchCode !== person.branchCode) {
      impact.branch(person.branchCode).transferredIn++;
      if (previous.listed !== false) impact.branch(previous.branchCode).transferredOut++;
    } else if (person.listed === false && previous && previous.listed !== false) impact.branch(person.branchCode).removed++;
    else if (person.listed !== false && (!previous || previous.listed === false)) impact.branch(person.branchCode).added++;
  }
  const impactByBranch = impact.result();
  const suggestedLastDay = lastDayOfPreviousMonth(new Date());
  const removedPeople = next.people
    .flatMap(person => {
      const previous = before.get(person.employee.registration);
      if (person.listed !== false || !previous || previous.listed === false || person.dismissedFrom !== null) return [];
      return [
        {
          branchCode: person.branchCode,
          registration: person.employee.registration,
          name: person.employee.name,
          activeFrom: person.employee.activeFrom,
          suggestedLastDay: suggestedLastDay < person.employee.activeFrom ? person.employee.activeFrom : suggestedLastDay,
        },
      ];
    })
    .sort((a, b) => a.branchCode.localeCompare(b.branchCode) || a.name.localeCompare(b.name));
  const roleSectorChanges = next.people
    .flatMap(person => {
      const previous = before.get(person.employee.registration);
      if (!previous || person.listed === false || previous.listed === false) return [];
      if (previous.employee.sector === person.employee.sector && previous.employee.role === person.employee.role) return [];
      return [
        {
          branchCode: person.branchCode,
          registration: person.employee.registration,
          name: person.employee.name,
          before: { sector: previous.employee.sector, role: previous.employee.role },
          after: { sector: person.employee.sector, role: person.employee.role },
        },
      ];
    })
    .sort((a, b) => a.branchCode.localeCompare(b.branchCode) || a.name.localeCompare(b.name));
  const requiresRemovalConfirmation = impactByBranch.some(branch => branch.removed > 0 || branch.transferredOut > 0);
  const listedBefore = new Map<string, number>();
  for (const person of before.values()) if (person.listed !== false) listedBefore.set(person.branchCode, (listedBefore.get(person.branchCode) ?? 0) + 1);
  const partialBranches = partialFileBranches(new Map(impactByBranch.map(branch => [branch.branchCode, branch.removed])), listedBefore);
  const fileHash = createHash("sha256").update(file).digest("hex");
  const impactHash = createHash("sha256")
    .update(JSON.stringify([tenantId, current.revision, expectedCompany, fileHash, canApply, impactByBranch, next, journeyCodes]))
    .digest("hex");
  return {
    next,
    summary: {
      revision: current.revision,
      impactHash,
      branchCodes,
      missingRegistrations,
      ...(missingEmployeeDetails.length ? { missingEmployeeDetails } : {}),
      ...(missingJourneyCodes.length ? { missingJourneyCodes } : {}),
      ...(creatableJourneyCodes.length ? { creatableJourneyCodes } : {}),
      canApply,
      rowCount,
      changed: next !== current.snapshot,
      impactByBranch,
      requiresRemovalConfirmation,
      ...(removedPeople.length ? { removedPeople } : {}),
      ...(partialBranches.length ? { partialFileBranches: partialBranches } : {}),
      ...(roleSectorChanges.length ? { roleSectorChanges } : {}),
    },
  };
}
