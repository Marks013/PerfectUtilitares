import type { Prisma } from "@/generated/prisma/client";
import { addDays, operationalDates } from "../dates";
import { EscalaError } from "../errors";
import { assertExtendedEscalaSnapshotWritable } from "../extended-snapshot-writes";
import { stableEscalaJson } from "../operational-input-policy";
import { manualShiftSelectionAt } from "../shift-catalog/manual-override";
import { matchesTrainingManualShift } from "./training-assignment-plan";
import { trainingJourneyIssues } from "./training-journey-guard";
import type { EscalaEmployee, EscalaInput, EscalaTrainingTransfer } from "../types";

export function assertNoTrainingOnCreation(input: EscalaInput) {
  if (hasTrainingTransfers(input))
    throw new EscalaError(409, "ESCALA_TRAINING_PROTECTED", "Vincule a realocação pelo fluxo de treinamento depois de criar o rascunho.");
  assertExtendedEscalaSnapshotWritable(input);
}

function hasTrainingTransfers(input: Pick<EscalaInput, "trainingTransfers">): boolean {
  return Boolean(input.trainingTransfers?.length);
}

export async function assertCanDeleteTrainingDraft(tx: Prisma.TransactionClient, tenantId: string, id: string, revision: number) {
  const current = await tx.escalaRevision.findUnique({
    where: { tenantId_workspaceId_revision: { tenantId, workspaceId: id, revision } },
    select: { input: true },
  });
  const snapshot = current?.input;
  if (
    snapshot &&
    typeof snapshot === "object" &&
    "trainingTransfers" in snapshot &&
    Array.isArray(snapshot.trainingTransfers) &&
    snapshot.trainingTransfers.length
  ) {
    const peer = snapshot.trainingTransfers[0] as { peerBranchCode?: unknown };
    const branch = typeof peer?.peerBranchCode === "string" ? ` com a filial ${peer.peerBranchCode}` : "";
    throw new EscalaError(
      409,
      "ESCALA_TRAINING_PROTECTED",
      `O planejamento participa de uma realocação${branch}. Em Base de pessoal, abra a pessoa realocada e use “Desfazer realocação”; depois exclua o rascunho.`,
    );
  }
}

function trainingPolicy(input: EscalaInput, link: EscalaTrainingTransfer) {
  const dates = new Set(
    link.days.filter(day => day.kind === "WORK" || day.kind === "DUTY").flatMap(day => [day.date, ...(day.overnight ? [addDays(day.date, 1)] : [])]),
  );
  const { closedDates, holidayDates, authorizedHolidayDates, paidHolidayDates, calendarProvenance: _, coverageReview: _review, ...rules } = input.policy;
  const relevant = (values: string[] = []) => values.filter(date => dates.has(date)).sort();
  return {
    rules,
    closed: relevant(closedDates),
    holidays: relevant(holidayDates),
    authorized: relevant(authorizedHolidayDates),
    paid: relevant(paidHolidayDates),
  };
}

function manualClockOnDay(person: EscalaEmployee | undefined, date: string) {
  const selection = person && manualShiftSelectionAt(person, date);
  return selection && [selection.shiftId, selection.catalogCode, selection.markings];
}

/** Ordinary updates, even as administrator, cannot change either side of a realocação. */
export function assertTrainingDraftUnchanged(previous: EscalaInput, next: EscalaInput) {
  assertExtendedEscalaSnapshotWritable(next, previous);
  const denied = () => {
    throw new EscalaError(
      409,
      "ESCALA_TRAINING_PROTECTED",
      "Há uma realocação de treinamento protegida. Mantenha a jornada registrada ou revise o treinamento com a administração.",
    );
  };
  const same = (a: unknown, b: unknown) => stableEscalaJson(a) === stableEscalaJson(b);
  if (!same(previous.trainingTransfers ?? [], next.trainingTransfers ?? [])) denied();
  if (!hasTrainingTransfers(previous)) return;
  const overnight = trainingJourneyIssues(next)[0];
  if (overnight) throw new EscalaError(422, overnight.code, overnight.message);
  const people = new Map(next.employees.map(person => [person.id, person]));
  const previousPeople = new Map(previous.employees.map(person => [person.id, person]));
  const indexed = (input: EscalaInput) => new Map(input.assignments.map(day => [JSON.stringify([day.employeeId, day.date]), day]));
  const oldDays = indexed(previous),
    newDays = indexed(next);
  const oldShifts = new Map(previous.shifts.map(shift => [shift.id, shift.segments]));
  const newShifts = new Map(next.shifts.map(shift => [shift.id, shift]));
  const visible = new Set(operationalDates(next));
  for (const transfer of previous.trainingTransfers ?? []) {
    if (transfer.days.some(day => !visible.has(day.date))) denied();
    if (transfer.direction === "INBOUND") {
      if (
        !same(trainingPolicy(previous, transfer), trainingPolicy(next, transfer)) ||
        previous.storeClosingMinutes !== next.storeClosingMinutes ||
        previous.branchName !== next.branchName ||
        previous.restRulesVersion !== next.restRulesVersion ||
        previous.planningWeekStartsOn !== next.planningWeekStartsOn
      )
        denied();
      if (
        next.employees.some(
          person =>
            person.registration === transfer.registration &&
            person.planningEnabled !== false &&
            person.activeFrom <= transfer.endDate &&
            (!person.activeUntil || person.activeUntil >= transfer.startDate),
        )
      )
        denied();
      continue;
    }
    const employee = people.get(transfer.employeeId);
    const old = previousPeople.get(transfer.employeeId);
    if (
      !employee ||
      employee.registration !== transfer.registration ||
      employee.planningEnabled === false ||
      employee.activeFrom > transfer.startDate ||
      (employee.activeUntil && employee.activeUntil < transfer.endDate) ||
      !same(old?.weeklyHours, employee.weeklyHours) ||
      !same(old?.simulationDailyMinutes, employee.simulationDailyMinutes) ||
      !same(old?.scheduleMode, employee.scheduleMode)
    )
      denied();
    for (const day of transfer.days) {
      const key = JSON.stringify([transfer.employeeId, day.date]);
      const before = oldDays.get(key),
        after = newDays.get(key);
      const shift = newShifts.get(before?.shiftId ?? "");
      if (!before || after?.locked !== true || !same(before, after) || (before.shiftId && !same(oldShifts.get(before.shiftId), shift?.segments))) denied();
      if (
        before?.kind === "WORK" &&
        employee &&
        (!same(manualClockOnDay(old, day.date), manualClockOnDay(employee, day.date)) || !matchesTrainingManualShift(employee, before, shift))
      )
        denied();
    }
  }
}
