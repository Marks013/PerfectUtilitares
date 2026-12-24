import { weeklyLoadText } from "@/lib/escalas/hours/journey";
import { addDays } from "@/lib/escalas/dates";
import { latestClockLabel } from "@/lib/escalas/imports/latest-clock";
import { escalaAbsenceReasonLabels, type EscalaEmployee, type EscalaInput } from "@/lib/escalas/types";
import { savedEmployeeClocks } from "./saved-employee-clocks";
import { displayDate } from "../workspace/workspace-model";

const WEEKDAYS = ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"];
type Section = { title: string; lines: string[] };

/** Consecutive absence days of one person, grouped by reason, source and consecutive dates. */
function absencePeriods(input: Pick<EscalaInput, "assignments">, employeeId: string) {
  const days = input.assignments.filter(day => day.employeeId === employeeId && day.kind === "ABSENCE").sort((a, b) => a.date.localeCompare(b.date));
  const periods: { from: string; to: string; reason: string }[] = [];
  for (const day of days) {
    const reason = `${day.absenceReason ? escalaAbsenceReasonLabels[day.absenceReason] : "Afastamento"}${day.absenceSource === "MANUAL" ? " (lançado à mão)" : ""}`;
    const last = periods.at(-1);
    if (last && last.reason === reason && addDays(last.to, 1) === day.date) last.to = day.date;
    else periods.push({ from: day.date, to: day.date, reason });
  }
  return periods;
}

const period = (from: string, to: string) => (from === to ? displayDate(from) : `${displayDate(from)} a ${displayDate(to)}`);

/** One read-only record per person: data, clocks, rests, authorizations and absences, in the same order everywhere. */
export function personCardSections(input: EscalaInput, person: EscalaEmployee): Section[] {
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift.name]));
  const { current } = savedEmployeeClocks(person, new Map(input.shifts.map(shift => [shift.id, shift])), input);
  const clocks = current
    ? []
    : (person.manualShiftOverrides ?? []).map(
        choice =>
          `${period(choice.effectiveFrom, choice.effectiveUntil)}: ${choice.markings.join(" ")}${choice.catalogCode === null ? "" : ` (código ${choice.catalogCode})`}`,
      );
  const fixed = person.fixedOffDays.map(day => WEEKDAYS[day]).join(", ");
  const absences = absencePeriods(input, person.id).map(item => `${period(item.from, item.to)}: ${item.reason}`);
  return [
    {
      title: "Dados",
      lines: [
        `Matrícula ${person.registration} · ${person.sector || "setor em branco"} · ${person.role || "cargo em branco"}`,
        `Sexo cadastral: ${person.sex ?? "não informado"} · Carga semanal: ${weeklyLoadText(person)}${!person.journey && person.weeklyHoursMode === "INDIVIDUAL" ? " (individual)" : ""}`,
        `Vínculo: ${person.activeFrom ? `desde ${displayDate(person.activeFrom)}` : "admissão não informada"}${person.activeUntil ? ` · até ${displayDate(person.activeUntil)}` : ""}`,
        person.planningEnabled === false
          ? `Fora do planejamento${person.planningExclusionReason ? `: ${person.planningExclusionReason}` : ""}`
          : "Participa do planejamento",
      ],
    },
    {
      title: "Horários",
      lines: [
        person.scheduleMode === "UNTIMED"
          ? "ENC · sem horário fixo"
          : person.scheduleMode === "MISSING"
            ? "Horário não informado"
            : current
              ? current.since
                ? latestClockLabel({ schedule: current.schedule, since: current.since })
                : current.schedule
              : person.shiftIds.map(id => shifts.get(id) ?? id).join(" | ") || "Sem horário de referência",
        ...(person.sourceSchedule ? [`Origem FPRE136: ${person.sourceSchedule.code} · ${person.sourceSchedule.description}`] : []),
        ...clocks.map(line => `Horário manual ${line}`),
      ],
    },
    {
      title: "Folgas",
      lines: [
        person.offMode === "VARIABLE"
          ? "Folgas variáveis"
          : person.offMode === "MIXED"
            ? `Uma folga fixa: ${fixed || "dia não escolhido"}`
            : `Duas folgas fixas: ${fixed || "dias não escolhidos"}`,
      ],
    },
    {
      title: "Autorizações do administrador",
      lines: [
        person.holidayRestStanding === true ? "Folga permanente em feriado fechado: liberada" : "Folga permanente em feriado fechado: não liberada",
        person.allowTwoConsecutiveSundays === true
          ? "Dois domingos seguidos: liberado (o terceiro continua bloqueado)"
          : "Dois domingos seguidos: não liberado",
      ],
    },
    { title: "Afastamentos", lines: absences.length ? absences : ["Nenhum afastamento no planejamento"] },
  ];
}
