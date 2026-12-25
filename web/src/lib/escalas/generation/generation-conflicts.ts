import { assignmentKey } from "../roster/assignment-key";
import { isEscalaPlanningParticipant, operationalEscalaInput } from "../roster/eligibility";
import { addDays, dateRange, dayOfWeek, operationalDates, weekStart, workbookHistoryDates } from "../dates";
import {
  canUseSingleRestDecemberWeek,
  dailyMinuteCeiling,
  effectiveWeeklyMinutes,
  isMixed42LongShift,
  minimumMealMinutes,
  SUPERMARKET_CCT,
  usesMixed42Week,
} from "../validation/labor-rules";
import { isDecember2026Cutover, planningWeekEnd } from "../calendar/planning-calendar";
import { isPreservedImportedPartialClock } from "../hours/reduced-clock";
import { usesEntryOnlyClockProfile, usesFixedWeekendProfile } from "../rest/rest-configuration";
import type { EscalaGenerationConflict, EscalaInput } from "../types";
import { trainingCoverageLookup } from "../training/training-coverage";
type EscalaDemand = EscalaInput["demands"][number];

type Budget = { sector: string; role?: string; week: string; demands: EscalaDemand[] };
const duration = (minutes: number) => `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
const displayDate = (date: string) => date.split("-").reverse().join("/");

function requiredPartialMealConflicts(input: EscalaInput): EscalaGenerationConflict[] {
  if (input.generationMode !== "REST_ONLY" || !usesEntryOnlyClockProfile(input) || minimumMealMinutes(input.policy, 360, input.simulation) === 0) return [];
  const unavailable = new Set([...input.policy.closedDates, ...input.policy.holidayDates, ...(input.policy.paidHolidayDates ?? [])]);
  const saved = new Map(input.assignments.map(day => [assignmentKey(day), day]));
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const fixedWeekend = usesFixedWeekendProfile(input);
  const candidates = operationalDates(input).filter(day => (!fixedWeekend || dayOfWeek(day) < 5) && !unavailable.has(day));
  return input.employees.flatMap(person => {
    if (!isEscalaPlanningParticipant(person)) return [];
    const fixed = shifts.get(person.fixedImportedShiftId ?? "");
    const date = candidates.find(date => {
      if (date < person.activeFrom || (person.activeUntil && date > person.activeUntil)) return false;
      if (person.fixedOffDays.includes(dayOfWeek(date))) return false;
      const day = saved.get(`${person.id}\0${date}`);
      if (day?.kind === "ABSENCE" || day?.kind === "HOLIDAY" || (day?.locked && day.kind !== "WORK")) return false;
      const chosen = shifts.get(person.manualShiftByDate?.[date] ?? (day?.locked ? day.shiftId : undefined) ?? fixed?.id ?? "");
      return chosen && isPreservedImportedPartialClock(person, chosen, fixed, date);
    });
    if (!date) return [];
    return [
      {
        code: "IMPORTED_PARTIAL_MEAL_REQUIRED",
        target: "rules" as const,
        employeeId: person.id,
        date,
        message: `Matrícula ${person.registration}: o horário parcial importado não registra pausa em ${displayDate(date)}. Confira o intervalo real; para uma prévia sem pausa, use “Intervalos de jornadas curtas” somente na simulação. O horário importado não foi alterado.`,
      },
    ];
  });
}

/** A fixed OFF and a rule forbidding OFF on the same active date cannot both hold. */
export function findFixedHolidayRestConflicts(input: EscalaInput): EscalaGenerationConflict[] {
  const { policy } = input;
  if (policy.holidayRestAllowed && policy.normativeProfile !== SUPERMARKET_CCT) return [];
  const closed = new Set(policy.closedDates);
  const workbookHistory = workbookHistoryDates(input);
  const unavailable = new Set(input.assignments.filter(day => day.kind === "ABSENCE" || day.kind === "HOLIDAY").map(assignmentKey));
  const conflicts: EscalaGenerationConflict[] = [];
  for (const date of [...new Set(policy.holidayDates)].sort()) {
    if (date < input.startDate || date > input.endDate || closed.has(date) || workbookHistory.has(date)) continue;
    const weekday = dayOfWeek(date);
    if (weekday === 6 || (weekday === 5 && usesFixedWeekendProfile(input))) continue;
    for (const person of input.employees) {
      if (
        !isEscalaPlanningParticipant(person) ||
        date < person.activeFrom ||
        (person.activeUntil && date > person.activeUntil) ||
        !person.fixedOffDays.includes(weekday) ||
        unavailable.has(`${person.id}\0${date}`)
      )
        continue;
      conflicts.push({
        code: "FIXED_REST_ON_OPEN_HOLIDAY",
        target: "team",
        employeeId: person.id,
        date,
        message: `${person.name}: a folga fixa de ${displayDate(date)} coincide com um feriado aberto em que a política veda folga. Revise a folga fixa ou a configuração do calendário; nada foi alterado automaticamente.`,
      });
      if (conflicts.length === 20) return conflicts;
    }
  }
  return conflicts;
}

/** Integrate the strongest concurrent requirement, without charging overlapping minima twice. */
function requiredMinutes(demands: EscalaDemand[]): number {
  let minutes = 0;
  for (const date of new Set(demands.map(demand => demand.date))) {
    const rows = demands.filter(demand => demand.date === date);
    const edges = [...new Set(rows.flatMap(demand => [demand.start, demand.end]))].sort((a, b) => a - b);
    for (let index = 0; index + 1 < edges.length; index++) {
      minutes +=
        (edges[index + 1] - edges[index]) *
        Math.max(0, ...rows.filter(demand => demand.start <= edges[index] && demand.end >= edges[index + 1]).map(demand => demand.minimum));
    }
  }
  return minutes;
}

/** Necessary-condition proof only. It never changes settings or claims to identify every possible conflict. */
export function findGenerationConflicts(rawInput: EscalaInput): EscalaGenerationConflict[] {
  const input = operationalEscalaInput(rawInput);
  const isTraining = trainingCoverageLookup(input);
  const individual: EscalaGenerationConflict[] = requiredPartialMealConflicts(input);
  const employees = new Map(input.employees.map(person => [person.id, person]));
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  for (const assignment of input.assignments) {
    const person = employees.get(assignment.employeeId);
    if (!assignment.locked || (assignment.kind !== "WORK" && assignment.kind !== "DUTY") || !person || person.planningEnabled === false) continue;
    if (person.offMode !== "VARIABLE" && person.fixedOffDays.includes(dayOfWeek(assignment.date)))
      individual.push({
        code: "LOCKED_WORK_ON_FIXED_REST",
        target: "team",
        employeeId: person.id,
        date: assignment.date,
        message: `Há trabalho bloqueado em ${displayDate(assignment.date)}, mas esse dia também é uma folga fixa do colaborador. Confira qual condição deve ser mantida; nenhuma será retirada automaticamente.`,
      });
    if (
      assignment.kind !== "WORK" ||
      !assignment.shiftId ||
      assignment.date < person.activeFrom ||
      (person.activeUntil && assignment.date > person.activeUntil)
    )
      continue;
    const shift = shifts.get(assignment.shiftId);
    if (
      !shift ||
      !isMixed42LongShift(shift) ||
      usesMixed42Week(input, person, assignment.date) ||
      Math.min(input.policy.dailyLimitMinutes, dailyMinuteCeiling(assignment.date)) >= 540
    )
      continue;
    const canRestoreMixed = usesMixed42Week({ ...input, mixed42Sectors: [person.sector] }, person, assignment.date);
    individual.push({
      code: "LOCKED_9H_SHIFT_OVER_DAILY_LIMIT",
      target: "team",
      employeeId: person.id,
      date: assignment.date,
      message:
        `${person.name} tem um horário de 9h bloqueado em ${displayDate(assignment.date)}, acima do limite deste cenário. ` +
        (canRestoreMixed ? `Se quiser manter esse horário, reative a jornada mista no setor ${person.sector}. Caso contrário, ` : "") +
        "peça a um aprovador para revisar o bloqueio antes de gerar novamente. O horário não foi alterado.",
    });
  }
  const groups = new Map<string, Budget>();
  for (const demand of input.demands) {
    if (demand.estimated === true || demand.minimum <= 0 || demand.date < input.startDate || demand.date > input.endDate) continue;
    const week = weekStart(demand.date, input),
      key = JSON.stringify([demand.sector, demand.role ?? "", week]);
    const group = groups.get(key) ?? { sector: demand.sector, ...(demand.role ? { role: demand.role } : {}), week, demands: [] };
    group.demands.push(demand);
    groups.set(key, group);
  }
  const closed = new Set(input.policy.closedDates);
  const assignments = new Map(input.assignments.map(item => [JSON.stringify([item.employeeId, item.date]), item]));
  const repeated = new Map<string, { group: Budget; required: number; capacity: number; weeks: string[] }>();
  for (const group of groups.values()) {
    const first = group.week < input.startDate ? input.startDate : group.week;
    const weekEnd = planningWeekEnd(group.week, input);
    const last = weekEnd > input.endDate ? input.endDate : weekEnd;
    const opening = isDecember2026Cutover(input) && first === input.startDate;
    const dates = dateRange(first, last);
    let capacity = 0;
    for (const person of input.employees) {
      if (person.planningEnabled === false || person.sector !== group.sector || (group.role && person.role !== group.role)) continue;
      const timed = person.scheduleMode !== "MISSING" && person.scheduleMode !== "UNTIMED";
      const previousDate = addDays(group.week, -1);
      const previous =
        assignments.get(JSON.stringify([person.id, previousDate])) ??
        person.history.find(item => item.date === previousDate) ??
        person.planningHistory?.find(item => item.date === previousDate);
      const extraIds = input.assignments
        .filter(item => item.employeeId === person.id && item.locked && item.kind === "WORK" && item.date >= first && item.date <= last)
        .map(item => item.shiftId);
      const allowed = [...new Set([...person.shiftIds, ...extraIds, previous?.kind === "WORK" ? previous.shiftId : undefined])].flatMap(id => {
        const shift = id ? shifts.get(id) : undefined;
        return shift ? [shift] : [];
      });
      const maximumWork = !timed
        ? 0
        : Math.max(0, ...allowed.map(shift => shift.segments.reduce((sum, segment) => sum + (segment.kind === "WORK" ? segment.end - segment.start : 0), 0)));
      const available = dates.filter(date => {
        if (
          date < person.activeFrom ||
          (person.activeUntil && date > person.activeUntil) ||
          closed.has(date) ||
          isTraining(person.id, date) ||
          (person.offMode !== "VARIABLE" && person.fixedOffDays.includes(dayOfWeek(date)))
        )
          return false;
        const assignment = assignments.get(JSON.stringify([person.id, date]));
        return assignment?.kind !== "ABSENCE" && !(assignment?.kind === "OFF" && assignment.locked);
      }).length;
      const fullOpening =
        opening &&
        person.activeFrom <= first &&
        (!person.activeUntil || person.activeUntil >= last) &&
        dates.every(date => assignments.get(JSON.stringify([person.id, date]))?.kind !== "ABSENCE");
      const singleRest = canUseSingleRestDecemberWeek(input, person, dates, date => {
        const kind = assignments.get(JSON.stringify([person.id, date]))?.kind;
        return closed.has(date) || kind === "ABSENCE" || kind === "HOLIDAY";
      });
      const trained = dates.filter(date => isTraining(person.id, date));
      const trainingMinutes = trained.reduce((total, date) => {
        const shiftId = assignments.get(JSON.stringify([person.id, date]))?.shiftId;
        const shift = shiftId ? shifts.get(shiftId) : undefined;
        return total + (shift?.segments.reduce((sum, segment) => sum + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0) ?? 0);
      }, 0);
      const maxWorkDays = Math.max(0, (fullOpening ? 3 : singleRest ? 6 : 5) - trained.length);
      capacity += Math.min(Math.max(0, effectiveWeeklyMinutes(person, group.week, input) - trainingMinutes), Math.min(maxWorkDays, available) * maximumWork);
      // Civil coverage can arrive from the previous Sunday's journey. Overestimate uncertain carry rather than invent an impossibility.
      if (
        !opening &&
        !isTraining(person.id, previousDate) &&
        (timed || previous?.kind === "WORK") &&
        (!previous || previous.kind === "WORK") &&
        person.activeFrom <= previousDate
      ) {
        const previousShift = previous?.shiftId ? shifts.get(previous.shiftId) : undefined;
        const carryShifts = previousShift ? [previousShift] : allowed;
        capacity += Math.max(
          0,
          ...carryShifts.map(shift =>
            shift.segments.reduce(
              (sum, segment) => sum + (segment.kind === "WORK" ? Math.max(0, Math.min(2880, segment.end) - Math.max(1440, segment.start)) : 0),
              0,
            ),
          ),
        );
      }
    }
    const required = requiredMinutes(group.demands);
    if (required <= capacity) continue;
    const key = JSON.stringify([group.sector, group.role ?? "", required, capacity]);
    const repeat = repeated.get(key);
    if (repeat) {
      repeat.weeks.push(group.week);
      if (input.visibleMonth && group.week.slice(0, 7) === input.visibleMonth && repeat.group.week.slice(0, 7) !== input.visibleMonth) repeat.group = group;
    } else repeated.set(key, { group, required, capacity, weeks: [group.week] });
  }
  const coverage: EscalaGenerationConflict[] = [...repeated.values()]
    .sort((a, b) => b.required - b.capacity - (a.required - a.capacity))
    .slice(0, 20)
    .map(({ group, required, capacity, weeks }) => ({
      code: "COVERAGE_WEEKLY_CAPACITY",
      target: "coverage",
      sector: group.sector,
      ...(group.role ? { role: group.role } : {}),
      date: [...group.demands].sort((a, b) => a.date.localeCompare(b.date))[0].date,
      message:
        `${group.sector + (group.role ? ` / ${group.role}` : "")}: os mínimos exigem ${duration(required)} de atendimento na ` +
        `semana de ${displayDate(group.week)} a ${displayDate(planningWeekEnd(group.week, input))}, mas a equipe com horário tem ` +
        `capacidade de, no máximo, ${duration(capacity)}` +
        `. ${weeks.length > 1 ? `O conflito se repete em ${weeks.length} semanas do horizonte. ` : ""}Revise os mínimos ` +
        `obrigatórios ou escolha a cobertura automática estimada.`,
    }));
  return [...individual, ...coverage].slice(0, 20);
}
