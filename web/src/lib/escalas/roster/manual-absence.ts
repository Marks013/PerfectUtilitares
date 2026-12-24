import { stableEscalaJson } from "../stable-json";
import { assignmentKey } from "./assignment-key";
import { and, type Transaction } from "@/lib/db";
import type { EscalaAbsenceCommand } from "../access/access-contracts";
import { fixedBoundaryReservations } from "../calendar/boundary";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { addDays, dateRange, isDate, operationalDates } from "../dates";
import { EscalaError } from "../errors";
import { escalaInputSchema } from "../schema";
import type { EscalaInput } from "../types";

export { assignmentKey };

function conflict(date: string) {
  return new EscalaError(409, "ESCALA_ABSENCE_CONFLICT", `O dia ${date} tem feriado, fechamento, bloqueio ou publicação. Nenhum afastamento foi alterado.`);
}

export function editDraftAbsences(input: EscalaInput, command: EscalaAbsenceCommand, administrator: boolean) {
  return command.action === "UPDATE_ABSENCE" ? updateDraftAbsence(input, command, administrator) : changeDraftAbsence(input, command, administrator);
}

function updateDraftAbsence(input: EscalaInput, command: Extract<EscalaAbsenceCommand, { action: "UPDATE_ABSENCE" }>, administrator: boolean) {
  const { employeeId, previousStartDate, previousEndDate, startDate, endDate } = command;
  const removed = changeDraftAbsence(input, { action: "REMOVE_ABSENCE", employeeId, startDate: previousStartDate, endDate: previousEndDate }, administrator);
  if (removed.changedDates.size !== dateRange(previousStartDate, previousEndDate).length)
    throw new EscalaError(409, "ESCALA_ABSENCE_CHANGED", "O afastamento original mudou. Reabra o rascunho e confira o intervalo.");
  if (startDate === previousStartDate && endDate === previousEndDate) return { input, changedDates: new Set<string>(), registration: removed.registration };
  const reasons = new Set(input.assignments.filter(day => day.employeeId === employeeId && removed.changedDates.has(day.date)).map(day => day.absenceReason));
  if (reasons.size > 1)
    throw new EscalaError(409, "ESCALA_ABSENCE_CHANGED", "Este intervalo contém afastamentos com motivos diferentes. Edite cada período separadamente.");
  const [reason] = reasons;
  const added = changeDraftAbsence(removed.input, { action: "ADD_ABSENCE", employeeId, startDate, endDate }, administrator, "reject");
  if (reason)
    added.input = {
      ...added.input,
      assignments: added.input.assignments.map(day =>
        day.employeeId === employeeId && added.changedDates.has(day.date) ? { ...day, absenceReason: reason } : day,
      ),
    };
  return { ...added, changedDates: new Set([...removed.changedDates, ...added.changedDates]) };
}

function changeDraftAbsence(
  input: EscalaInput,
  command: Exclude<EscalaAbsenceCommand, { action: "UPDATE_ABSENCE" }>,
  administrator: boolean,
  overlap: "keep" | "reject" = "keep",
) {
  const { action, employeeId, startDate, endDate } = command;
  const visible = operationalDates(input);
  const first = visible[0],
    last = visible.at(-1);
  if (!first || !last || !isDate(startDate) || !isDate(endDate) || startDate > endDate || startDate < first || endDate > last) {
    throw new EscalaError(422, "ESCALA_ABSENCE_PERIOD", "Informe um intervalo dentro das datas exibidas no rascunho.");
  }
  const dates = dateRange(startDate, endDate);
  const shown = new Set(visible);
  if (dates.some(date => !shown.has(date))) throw new EscalaError(422, "ESCALA_ABSENCE_PERIOD", "Escolha apenas datas visíveis neste rascunho.");
  const person = input.employees.find(person => person.id === employeeId);
  if (!person || (action === "ADD_ABSENCE" && (startDate < person.activeFrom || (person.activeUntil && endDate > person.activeUntil)))) {
    throw new EscalaError(422, "ESCALA_ABSENCE_EMPLOYEE", "O colaborador não pertence à equipe atual durante todo o período.");
  }
  const selected = input.assignments.filter(day => day.employeeId === employeeId && day.date >= startDate && day.date <= endDate);
  const before = new Map(selected.map(day => [day.date, day]));
  const changedDates = new Set<string>();
  if (action === "ADD_ABSENCE") {
    const calendar = applyLocalHolidayCalendar(input).policy;
    const closed = new Set(calendar.closedDates);
    for (const date of dates) {
      const existing = before.get(date);
      if (existing?.kind === "ABSENCE") {
        if (overlap === "reject")
          throw new EscalaError(409, "ESCALA_ABSENCE_CONFLICT", `Já existe outro afastamento em ${date}. Escolha datas livres para editar este lançamento.`);
        continue;
      }
      if (closed.has(date) || existing?.kind === "HOLIDAY" || existing?.locked === true || (!administrator && existing && existing.locked !== false))
        throw conflict(date);
      changedDates.add(date);
    }
  } else {
    for (const day of selected)
      if (day.kind === "ABSENCE") {
        if (day.locked === true) throw conflict(day.date);
        if (!administrator && day.absenceSource !== "MANUAL") {
          throw new EscalaError(403, "ESCALA_ABSENCE_IMPORT_PROTECTED", "Somente a administração pode excluir afastamentos importados ou históricos.");
        }
        changedDates.add(day.date);
      }
  }
  if (!changedDates.size) return { input, changedDates, registration: person.registration };
  const assignments = input.assignments.filter(day => day.employeeId !== employeeId || !changedDates.has(day.date));
  if (action === "ADD_ABSENCE")
    for (const date of changedDates) {
      assignments.push({ employeeId, date, kind: "ABSENCE", absenceSource: "MANUAL" });
    }
  return {
    input: { ...input, assignments, needsRegeneration: true, generationBasis: undefined, coverageBasis: undefined },
    changedDates,
    registration: person.registration,
  };
}

/** Only the server-calculated mutation and the confirmed import may change manually recorded days. */
export function preserveManualAbsences(previous: EscalaInput, next: EscalaInput) {
  const manual = (input: EscalaInput) =>
    input.assignments
      .filter(day => day.absenceSource === "MANUAL" || day.absenceReason !== undefined)
      .sort((a, b) => assignmentKey(a).localeCompare(assignmentKey(b)));
  if (stableEscalaJson(manual(previous)) !== stableEscalaJson(manual(next))) {
    throw new EscalaError(403, "ESCALA_PROTECTED_INPUT", "Use o lançamento dedicado para alterar os afastamentos manuais.");
  }
}

export async function assertNoPublishedAbsenceChanges(
  tx: Transaction,
  tenantId: string,
  workspaceId: string,
  input: EscalaInput,
  edit: ReturnType<typeof editDraftAbsences>,
) {
  const dates = [...edit.changedDates].sort();
  const first = dates[0],
    last = dates.at(-1);
  if (!first || !last) return;
  const lockKey = `escalas-publication:${JSON.stringify([tenantId, input.branchCode])}`;
  await tx.execute(tx.raw.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.affectedCount().build());
  const firstDate = addDays(first, -1);
  // Reopening keeps our publication immutable; only other workspaces still published constrain this new draft.
  const peers = await tx.orm.public.EscalaWorkspace.where({ tenantId, branchCode: input.branchCode, status: "PUBLISHED" })
    .where(peer => and(peer.id.neq(workspaceId), peer.startDate.lte(last), peer.endDate.gte(firstDate), peer.revisions.some({ tenantId, status: "PUBLISHED" })))
    .select("id")
    .include("revisions", revisions =>
      revisions
        .where({ tenantId, status: "PUBLISHED" })
        .orderBy(row => row.revision.desc())
        .limit(1)
        .select("input"),
    )
    .all();
  for (const peer of peers) {
    const parsed = escalaInputSchema.safeParse(peer.revisions[0]?.input);
    if (!parsed.success || parsed.data.branchCode !== input.branchCode) throw conflict(first);
    const ids = new Set(parsed.data.employees.filter(person => person.registration === edit.registration).map(person => person.id));
    for (const day of [...parsed.data.assignments, ...fixedBoundaryReservations(parsed.data)]) {
      if (ids.has(day.employeeId) && edit.changedDates.has(day.date)) throw conflict(day.date);
    }
  }
}
