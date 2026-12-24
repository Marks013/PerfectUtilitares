import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { EscalaError, type EscalaActor } from "../access/access";
import { inputWithoutEscalaEmployee } from "./employee-removal";
import type { EscalaInput } from "../types";
import { requireEscalaCapability } from "../access/access";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { addEmployeeFromEscalaApprovedModel } from "../policy/approved-policy";
import { stableEscalaJson } from "../policy/operational-input-policy";
import type { EscalaAbsenceCommand, EscalaEmployeeEnrollment } from "../access/access-contracts";
import { editDraftAbsences } from "../roster/manual-absence";
import { withMunicipalHolidays } from "../holidays/municipal-holiday-projection.server";
import { applyFixedWeekendProfile } from "../rest/rest-configuration";
import { assertRevision, parseEscalaInput } from "./service-shared";
import { getEscala } from "./service-read";
import { saveEscala } from "./service-save";

export async function addEscalaEmployee(actor: EscalaActor, id: string, expectedRevision: number, enrollment: EscalaEmployeeEnrollment) {
  const current = await getEscala(actor, id);
  assertRevision(current, expectedRevision);
  await requireEscalaCapability(actor, "employee.manage", current.input.branchCode);
  if (!current.approvedPolicyVersionId) throw new EscalaError(409, "ESCALA_CONFIG_APPROVAL_REQUIRED", "Selecione uma aprovação administrativa.");
  const approved = await loadEscalaApproval(actor, current.approvedPolicyVersionId, db, current.input);
  const registration = enrollment.registration.trim();
  // A registration remains unique in the roster, even when its admission date is known.
  if (current.input.employees.some(person => person.registration === registration)) {
    throw new EscalaError(422, "ESCALA_DUPLICATE_REGISTRATION", "Esta matrícula já está cadastrada na equipe desta escala.");
  }
  const personId = randomUUID();
  const enrollmentResult = addEmployeeFromEscalaApprovedModel(
    approved.row.snapshot,
    approved.row.snapshotHash,
    {
      id: personId,
      regimeModelId: enrollment.regimeModelId,
      name: enrollment.name,
      registration,
      activeFrom: enrollment.activeFrom ?? "",
      sex: enrollment.sex,
      preferredOffDays: [],
    },
    current.input,
  );
  if (!enrollmentResult.ok) throw new EscalaError(422, "ESCALA_CONFIG_APPROVAL_REQUIRED", "Modelo ou matrícula não permitido nesta aprovação.");
  return saveEscala(actor, id, expectedRevision, applyFixedWeekendProfile(enrollmentResult.value), false, {
    serverEnrollment: { employeeId: personId, regimeModelId: enrollment.regimeModelId },
  });
}

export async function removeEscalaEmployee(actor: EscalaActor, id: string, expectedRevision: number, employeeId: string) {
  const current = await getEscala(actor, id);
  assertRevision(current, expectedRevision);
  await requireEscalaCapability(actor, "workspace.save", current.input.branchCode);
  await requireEscalaCapability(actor, "employee.manage", current.input.branchCode);
  return saveEscala(actor, id, expectedRevision, inputWithoutEscalaEmployee(current.input, employeeId), false, { serverRemoval: { employeeId } });
}

export async function changeEscalaAbsence(actor: EscalaActor, id: string, expectedRevision: number, command: EscalaAbsenceCommand) {
  const current = await getEscala(actor, id);
  assertRevision(current, expectedRevision);
  await requireEscalaCapability(actor, "employee.manage", current.input.branchCode);
  if (current.status !== "DRAFT")
    throw new EscalaError(409, "ESCALA_ABSENCE_DRAFT_REQUIRED", "Ajuste afastamentos em um rascunho, não em uma escala publicada.");
  return saveEscala(actor, id, expectedRevision, editDraftAbsences(current.input, command, actor.admin).input, false, { manualAbsence: command });
}

export async function rebaseEscalaApproval(actor: EscalaActor, id: string, expectedRevision: number, approvalId: string) {
  const current = await getEscala(actor, id);
  await requireEscalaCapability(actor, "settings.manage");
  const approved = await loadEscalaApproval(actor, approvalId);
  const protectedPeople = (people: EscalaInput["employees"]) =>
    people.map(person => {
      const copy = structuredClone(person) as Partial<typeof person>;
      delete copy.name;
      delete copy.preferredOffDays;
      delete copy.planningHistory;
      delete copy.planningFuture;
      delete copy.offMode;
      delete copy.fixedOffDays;
      delete copy.fixedRestSlots;
      if (current.workforce?.needsSync === false) delete copy.sex;
      return copy;
    });
  if (stableEscalaJson(protectedPeople(current.input.employees)) !== stableEscalaJson(protectedPeople(approved.snapshot.seed.employees))) {
    throw new EscalaError(409, "ESCALA_CONFIG_APPROVAL_REQUIRED", "A aprovação precisa incluir os dados protegidos da equipe atual antes da vinculação.");
  }
  const { carriedApproval: _inherited, ...configuration } = approved.snapshot.configuration;
  const input = parseEscalaInput({
    ...configuration,
    planningCalendarSource: current.input.planningCalendarSource,
    // An approval never carries training links; dropping them would refuse the whole save.
    trainingTransfers: current.input.trainingTransfers,
    scheduleWorkbookDates: current.input.scheduleWorkbookDates,
    scheduleWorkbookLegacyPrefixOmitted: current.input.scheduleWorkbookLegacyPrefixOmitted,
    employees: current.input.employees,
    shifts: current.input.shifts,
    assignments: current.input.assignments,
    needsRegeneration: true,
  });
  return saveEscala(actor, id, expectedRevision, await withMunicipalHolidays(actor.tenantId, input), false, { rebaseId: approvalId });
}
