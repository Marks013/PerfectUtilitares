import { escalaDuration, operationalDates } from "../dates";
import { effectiveScheduleMode, fpre136WeekdayMinutes } from "../imports/fpre136-schedule";
import { HOURS_WITHOUT_DAILY_SCHEDULE_LABEL } from "../export/export-labels";
import { holidayCalendarFor, holidayLabel } from "../calendar/calendar";
import { compareProposedSchedules, sortEmployees, sortHoursEmployees, sortRestEntries } from "./order";
import { applyRestEligibility, isEscalaPlanningParticipant, isRestPlanningExcludedRole, operationalEscalaInput } from "../roster/eligibility";
import { isHoursReferenceOnly } from "../hours/hours-reference";
import { usesMixed42Week } from "../validation/labor-rules";
import { importedShiftReference } from "../generation/preparation";
import { WORKBOOK_PAID_BREAK_MARKER } from "../workbook/schedule-workbook-contracts";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift, EscalaWorkspace } from "../types";

import { effectiveReferenceChoices, indexEmployeeReferenceShifts } from "../shift-catalog/reference-choices";
import { latestClockChange } from "../imports/latest-clock";
const ESCALA_LEGEND =
  "F = Folga | FE = Feriado, loja fechada | T = Trabalho | ENC = Sem horário fixo | NP = Não processado | AF = Afastado ou desligado | FV = Fora do vínculo | X = Não incluído ou não considerado";
export const CARRIED_HOLIDAY_REST_LEGEND = "* na célula: feriado que coincide com folga mensal herdada";
export type EscalaExportMode = "rest" | "hours" | "both";
const weekdays = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];

export function escalaDateLabel(date: string): string {
  return `${date.slice(8)}/${date.slice(5, 7)} ${weekdays[new Date(`${date}T12:00:00Z`).getUTCDay()]}`;
}

/** Codes follow the persisted shift list, not a filtered view or the assignments selected for export. */
export function escalaShiftCodes(input: Pick<EscalaInput, "shifts">): Map<string, string> {
  return new Map(input.shifts.map((shift, index) => [shift.id, `T${String(index + 1).padStart(2, "0")}`]));
}

/** An exclusion is explicit; missing clocks alone never imply a manual exclusion or an exemption. */
export function exclusionPresentation(employee: EscalaEmployee) {
  const recorded = employee.planningExclusionReason?.trim();
  const reason = recorded || "Não inclusão registrada, sem motivo informado.";
  const guidance = /horário|turno|jornada/i.test(reason)
    ? "Confira o horário e os turnos permitidos deste colaborador; depois escolha incluí-lo e gere novamente."
    : "Confira a decisão no cadastro do colaborador; informe o motivo ou escolha incluí-lo e gere novamente.";
  return { code: "X" as const, reason, guidance };
}

export function assignmentPresentation(employee: EscalaEmployee, date: string, assignment: EscalaAssignment | undefined, codes: ReadonlyMap<string, string>) {
  if (employee.planningEnabled === false) return { code: "X", description: exclusionPresentation(employee).reason };
  // `outside` marks days with no employment: they never count as work, rest or absence, whatever code is shown.
  if (date < employee.activeFrom) return { code: "FV", description: "Fora do período de vínculo", outside: true as const };
  if (employee.activeUntil && date > employee.activeUntil)
    return { code: "AF", description: "Desligado: fora do vínculo a partir desta data", outside: true as const };
  if (!assignment) return { code: "NP", description: "Dia não processado: gere a proposta ou selecione um turno, uma folga ou um afastamento" };
  if (assignment.kind === "HOLIDAY" && assignment.holidayRestApproved)
    return { code: "F", description: "Folga aceita pelo administrador em feriado fechado", approvedHolidayRest: true as const };
  if (assignment.kind === "HOLIDAY")
    return assignment.carriedHolidayRest
      ? { code: "FE*", description: "Feriado — loja fechada; coincide com folga mensal herdada" }
      : { code: "FE", description: "Feriado — loja fechada" };
  if (assignment.kind === "OFF")
    return assignment.carriedHolidayRest ? { code: "F*", description: "Folga mensal herdada em feriado de loja aberta" } : { code: "F", description: "Folga" };
  if (assignment.kind === "ABSENCE") return { code: "AF", description: "Afastado; não conta como folga nem como presença na cobertura" };
  if (effectiveScheduleMode(employee) === "UNTIMED")
    return { code: "ENC", description: "Sem horário fixo: participa das folgas; não entra na contagem de pessoas por horário" };
  if (assignment.kind === "DUTY" || employee.scheduleMode === "MISSING")
    return {
      code: "NP",
      description: "Horário não processado: presença diária planejada sem horário informado; defina um horário para apurar horas e cobertura",
    };
  const code = codes.get(assignment.shiftId ?? "");
  return code
    ? { code, description: `Turno planejado ${code}` }
    : { code: "NP", description: "Horário não processado: turno não encontrado; selecione um turno válido" };
}

export { escalaDuration } from "../dates";

function escalaRestWorkCode(input: EscalaInput, employee: EscalaEmployee, date: string, shift: EscalaShift): "T" | "T8h" | "T9h" {
  if (!usesMixed42Week(input, employee, date)) return "T";
  const minutes = shift.segments.reduce((total, segment) => total + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0);
  return minutes === 480 ? "T8h" : minutes === 540 ? "T9h" : "T";
}

function scheduleText(shift: EscalaShift, breaks: boolean) {
  return shift.segments
    .filter(segment => (breaks ? segment.kind !== "WORK" : segment.kind === "WORK"))
    .map(segment => `${escalaDuration(segment.start)}-${escalaDuration(segment.end)}${segment.kind === "PAID_BREAK" ? " (pausa remunerada)" : ""}`)
    .join(" / ");
}

type ScheduleVariant = { shiftId: string; code: string; schedule: string; interval: string; daily: string; dates: string[]; importedReference?: true };
const noTimedWork = "Sem trabalho com horário neste período";

function consultativeFpre136(employee: EscalaEmployee, dates: readonly string[]): ScheduleVariant | undefined {
  if (employee.sourceSchedule?.report !== "FPRE136" || effectiveScheduleMode(employee) === "UNTIMED" || employee.scheduleMode === "MISSING") return;
  const minutes = fpre136WeekdayMinutes(employee.sourceSchedule.weekday);
  if (
    minutes === null ||
    !dates.some(
      date =>
        date >= employee.activeFrom &&
        (!employee.activeUntil || date <= employee.activeUntil) &&
        !employee.manualShiftOverrides?.some(choice => date >= choice.effectiveFrom && date <= choice.effectiveUntil),
    )
  )
    return;
  const shift = importedShiftReference(employee);
  if (!shift) return;
  return {
    shiftId: `fpre136-reference:${shift.id}`,
    code: "—",
    schedule: `${scheduleText(shift, false)} — Horário original desconsiderado no planejamento`,
    interval: scheduleText(shift, true) || "Sem intervalo informado",
    daily: escalaDuration(minutes),
    dates: [],
    importedReference: true,
  };
}

/** Exact schedule interpretation shared by screen, PDF and Excel; no clock rounding or role inference. */
export function buildEscalaSchedule(
  raw: EscalaInput,
  openEndedAbsenceEmployeeIds?: readonly string[],
  publishedSnapshot = false,
  selectedDates?: readonly string[],
) {
  const input = operationalEscalaInput(raw);
  const referencesOnly = isHoursReferenceOnly(input);
  const references = indexEmployeeReferenceShifts(input);
  const { dates: operational, shifts: byShift } = references;
  const dates = referencesOnly ? [] : (selectedDates ?? operational),
    codes = escalaShiftCodes(input);
  const calendarLabel = referencesOnly ? "" : input.policy.calendarMode !== "LOCAL" ? "Calendário: manual" : `Calendário: ${holidayCalendarFor(input).label}`;
  const holidayNotes = dates.flatMap(date => {
    const label = holidayLabel(input, date);
    return label ? [`${date.slice(8)}/${date.slice(5, 7)} ${label}${input.policy.closedDates?.includes(date) ? " (fechado)" : ""}`] : [];
  });
  const assignments = new Map(input.assignments.map(assignment => [`${assignment.employeeId}\0${assignment.date}`, assignment]));
  const employees = input.employees.map(employee =>
    !publishedSnapshot && employee.planningEnabled === false && isEscalaPlanningParticipant(employee) ? applyRestEligibility(employee) : employee,
  );
  const allPeople = sortEmployees(employees).map(employee => {
    const cells = dates.map(date => {
      const assignment = assignments.get(`${employee.id}\0${date}`);
      const label = assignmentPresentation(employee, date, assignment, codes);
      const shift = /^T\d+$/.test(label.code) ? byShift.get(assignment?.shiftId ?? "") : undefined;
      const dailyMinutes = shift?.segments.reduce((total, segment) => total + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0);
      return {
        date,
        ...label,
        restCode: shift ? escalaRestWorkCode(input, employee, date, shift) : label.code,
        shiftId: shift?.id,
        schedule: shift ? scheduleText(shift, false) : label.description,
        interval: shift ? scheduleText(shift, true) || "Sem intervalo informado" : "Não se aplica",
        daily: dailyMinutes === undefined ? "Não apurada" : escalaDuration(dailyMinutes),
      };
    });
    const variants = new Map<string, ScheduleVariant>();
    for (const cell of cells)
      if (cell.shiftId) {
        const entry = variants.get(cell.shiftId) ?? {
          shiftId: cell.shiftId,
          code: cell.code,
          schedule: cell.schedule,
          interval: cell.interval,
          daily: cell.daily,
          dates: [],
        };
        entry.dates.push(cell.date);
        variants.set(cell.shiftId, entry);
      }
    const untimed = effectiveScheduleMode(employee) === "UNTIMED";
    const work = untimed ? [] : references.work(employee);
    const choices = untimed ? [] : effectiveReferenceChoices(employee, references.activeDates(employee), work, byShift);
    if (!variants.size) {
      // A dedicated hours-only result shows its own options, rather than fallback clocks for a daily grid.
      const consultFpre136 = !referencesOnly && employee.sourceSchedule?.report === "FPRE136" && !choices.some(choice => choice.source === "WORK");
      for (const choice of choices) {
        if (consultFpre136 && choice.source === "BASE") continue;
        const shift = byShift.get(choice.shiftId) as NonNullable<ReturnType<typeof byShift.get>>;
        const minutes = shift.segments.reduce((total, segment) => total + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0);
        const annotated = employee.manualShiftOverrides?.length || employee.planningEnabled === false || !referencesOnly;
        const actualDates = choice.source === "WORK" && !referencesOnly ? work.filter(day => day.shiftId === shift.id).map(day => day.date) : [];
        const label = consultFpre136 ? choice.label.replace(/ \| Referência base: .+$/, "") : choice.label;
        variants.set(shift.id, {
          shiftId: shift.id,
          code: codes.get(shift.id) ?? "",
          schedule: annotated ? label : scheduleText(shift, false),
          interval: scheduleText(shift, true) || "Sem intervalo informado",
          daily: escalaDuration(minutes),
          dates: actualDates,
        });
      }
      const original = consultFpre136 ? consultativeFpre136(employee, operational) : undefined;
      if (original) variants.set(original.shiftId, original);
    } else if (employee.manualShiftOverrides?.length)
      for (const choice of choices) {
        const variant = variants.get(choice.shiftId);
        if (variant) variant.schedule = choice.label;
      }
    const proposedVariants = [...variants.values()].sort((left, right) => compareProposedSchedules(left.schedule, right.schedule));
    const proposedSchedule =
      proposedVariants.length === 1
        ? proposedVariants[0].schedule
        : proposedVariants.length > 1
          ? (referencesOnly ? "Referências: " : "Varia no mês: ") + proposedVariants.map(entry => `${entry.code} ${entry.schedule}`).join(" | ")
          : referencesOnly
            ? effectiveScheduleMode(employee) === "UNTIMED"
              ? "ENC — Sem horário fixo"
              : "NP — horário ainda não informado"
            : cells.some(cell => cell.code === "ENC")
              ? "ENC — Sem horário fixo"
              : cells.some(cell => cell.code === "NP")
                ? "NP — horário ainda não processado"
                : noTimedWork;
    // The workbook must carry application dates even if exported without the Horarios tab.
    const labelsByShift = new Map(choices.filter(choice => choice.source === "WORK").map(choice => [choice.shiftId, choice.label]));
    const editableVariants = proposedVariants.filter(entry => !entry.importedReference);
    const workbookSchedule = editableVariants[0]?.schedule ?? proposedSchedule;
    const hasDatedVariants = editableVariants.every(entry => labelsByShift.has(entry.shiftId));
    const hasUndatedWorkbookVariants = !hasDatedVariants && editableVariants.length > 1 && !referencesOnly;
    const hasPaidBreak = (shiftId: string) => byShift.get(shiftId)?.segments.some(segment => segment.kind === "PAID_BREAK");
    const workbookProposedSchedule =
      hasDatedVariants && editableVariants.length > 1
        ? `Varia no mês: ${editableVariants
            .map(entry => entry.code + (hasPaidBreak(entry.shiftId) ? WORKBOOK_PAID_BREAK_MARKER : "") + " " + labelsByShift.get(entry.shiftId))
            .join(" | ")}`
        : hasUndatedWorkbookVariants || (!editableVariants.length && proposedVariants.length > 0)
          ? noTimedWork
          : editableVariants.some(entry => hasPaidBreak(entry.shiftId))
            ? workbookSchedule + WORKBOOK_PAID_BREAK_MARKER
            : workbookSchedule;
    const baseReferenceOnly = proposedVariants.length > 0 && choices.every(choice => choice.source === "BASE");
    // Sem grade (só horários), a mudança vem das vigências salvas; com grade, das próprias células.
    const base = employee.manualShiftBaseIds ?? employee.shiftIds;
    const latestReference =
      cells.length || !employee.manualShiftOverrides?.length
        ? undefined
        : latestClockChange(
            references.activeDates(employee).map(date => {
              const chosen = employee.manualShiftOverrides?.find(choice => date >= choice.effectiveFrom && date <= choice.effectiveUntil);
              const shift = byShift.get(chosen?.shiftId ?? (base.length === 1 ? base[0] : ""));
              return { date, shiftId: shift?.id, schedule: shift ? scheduleText(shift, false) : "" };
            }),
          );
    return { employee, cells, proposedSchedule, workbookProposedSchedule, hasUndatedWorkbookVariants, proposedVariants, baseReferenceOnly, latestReference };
  });
  const people = allPeople.filter(person => person.employee.planningEnabled !== false);
  const excluded = sortEmployees(employees.filter(employee => employee.planningEnabled === false)).map(employee => ({
    employee,
    ...exclusionPresentation(employee),
  }));
  const byEmployee = new Map(allPeople.map(person => [person.employee.id, person]));
  const hoursPeople = sortHoursEmployees(input).flatMap(employee => {
    const person = byEmployee.get(employee.id);
    return person && (person.employee.planningEnabled !== false || person.proposedVariants.length) ? [person] : [];
  });
  const restOmissions = new Set(openEndedAbsenceEmployeeIds);
  const restPeople = referencesOnly
    ? []
    : sortRestEntries(people.filter(person => !restOmissions.has(person.employee.id) && !isRestPlanningExcludedRole(person.employee.role)));
  const hasCarriedHolidayRest = restPeople.some(person => person.cells.some(cell => cell.code === "FE*" || cell.code === "F*"));
  const hasMixedWork = restPeople.some(person => person.cells.some(cell => cell.restCode === "T8h" || cell.restCode === "T9h"));
  const legend = referencesOnly
    ? `${HOURS_WITHOUT_DAILY_SCHEDULE_LABEL}. Nenhum dia de trabalho ou folga foi atribuído.`
    : [
        ESCALA_LEGEND,
        hasMixedWork && "T8h = Trabalho de 8h | T9h = Trabalho de 9h",
        hasCarriedHolidayRest && CARRIED_HOLIDAY_REST_LEGEND,
        restPeople.some(person => person.cells.some(cell => cell.approvedHolidayRest)) && "F laranja: folga aceita em feriado fechado",
      ]
        .filter(Boolean)
        .join(" | ");
  return { dates, codes, people, hoursPeople, restPeople, excluded, legend, calendarLabel, holidayNotes };
}

/** One immutable interpretation for screen cells, PDF and Excel. Technical boundary days remain in input. */
export function buildEscalaPresentation(workspace: EscalaWorkspace, selectedDates?: readonly string[]) {
  const { input } = workspace;
  const base = buildEscalaSchedule(input, workspace.workforce?.openEndedAbsenceEmployeeIds, workspace.status === "PUBLISHED", selectedDates);
  const dates = selectedDates ? [...selectedDates] : operationalDates(input);
  return {
    ...base,
    branch: `Filial ${input.branchCode} - ${input.branchName}`,
    period: `${dates[0] ?? input.startDate} a ${dates.at(-1) ?? input.endDate}`,
    state: workspace.status === "PUBLISHED" ? "PUBLICADA" : "RASCUNHO",
  };
}
