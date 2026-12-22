import { addDays, dateRange, escalaDuration, isDate, operationalDates, weekStart, workbookHistoryDates } from "../dates";
import { isAdministrativeEscalaSector, isEscalaPlanningParticipant } from "../eligibility";
import { EscalaError } from "../errors";
import { hasFpre136FortyHourWeek } from "../fpre136-schedule";
import { allowsSingleRestDecemberTransition, canUseSingleRestDecemberWeek, effectiveWeeklyHours, SUNDAY_RULE_START, usesMixed42Week } from "../labor-rules";
import { referenceNotices } from "../reference-notices";
import { paidMinutes, reducedClockMinutes } from "../reduced-clock";
import { fitsStoreClosing, storeClosingIssueMessage, storeClosingMinutes } from "../store-hours";
import { validateJourney, workJourney } from "../validation-time";
import { isSaturdayClockDay } from "../saturday-clock";
import { canStartShiftOnClosedSunday, manualCalendarProtection, manualRosterKey } from "../manual-roster-edit";
import type { EscalaEmployee, EscalaInput, EscalaIssue, EscalaManualShiftOverride, EscalaShift } from "../types";
import type { TurnoClockMarks } from "./contracts";
import { clockMinutes, markingKey, markingsFromShift } from "./domain";

export function resolveManualShiftWindow(input: Pick<EscalaInput, "startDate" | "endDate" | "scheduleWorkbookDates">,
  person: EscalaEmployee, effectiveFrom: string, requestedUntil?: string): Pick<EscalaManualShiftOverride, "effectiveFrom" | "effectiveUntil" | "continues"> {
  if (!isDate(effectiveFrom) || requestedUntil !== undefined && (!isDate(requestedUntil) || effectiveFrom > requestedUntil)) {
    throw new EscalaError(400, "TURNO_INVALID_DATES", "Confira a data de início e, se indicada, a data final.");
  }
  const available = input.scheduleWorkbookDates?.filter(date => !person.activeUntil || date <= person.activeUntil);
  if (available && (!available.includes(effectiveFrom) || requestedUntil !== undefined && !available.includes(requestedUntil))) {
    throw new EscalaError(400, "TURNO_DATES_OUTSIDE_PLAN", "Escolha datas que estejam no período da planilha importada.");
  }
  const end = available?.at(-1) ?? (person.activeUntil && person.activeUntil < input.endDate ? person.activeUntil : input.endDate);
  const next = requestedUntil === undefined
    ? (person.manualShiftOverrides ?? []).filter(choice => choice.effectiveFrom > effectiveFrom)
      .map(choice => choice.effectiveFrom).sort()[0]
    : undefined;
  const nextLimit = next ? addDays(next, -1) : end;
  const effectiveUntil = requestedUntil ?? (available && nextLimit > end ? end : nextLimit);
  if (effectiveFrom < input.startDate || effectiveUntil > end || effectiveFrom < person.activeFrom || effectiveFrom > effectiveUntil) {
    throw new EscalaError(400, "TURNO_DATES_OUTSIDE_PLAN", "A vigência precisa estar dentro do planejamento e do vínculo.");
  }
  return { effectiveFrom, effectiveUntil,
    ...(requestedUntil === undefined && !next && (!person.activeUntil || person.activeUntil > end) ? { continues: true } as const : {}) };
}

export function resolveCatalogShiftWindow(input: EscalaInput, person: EscalaEmployee, from: string, until?: string) {
  const dates = operationalDates(input);
  if (manualCalendarProtection(input).has(from)
    && !(until && until > from && canStartShiftOnClosedSunday(input, person.id, from))) {
    throw new EscalaError(422, "TURNO_PROTECTED_START", "Escolha um dia sem feriado ou fechamento. Para iniciar em um domingo fechado, a folga já deve estar na grade e a data final precisa ser posterior.");
  }
  return resolveManualShiftWindow({ ...input, scheduleWorkbookDates: dates }, person, from, until);
}

export function manualCatalogShift(selection: EscalaManualShiftOverride): EscalaShift {
  const values = selection.markings.map(clockMinutes);
  const [start, firstEnd, secondStart, end] = values;
  if (values.some(value => value === null) || start === null || firstEnd === null || secondStart === null || end === null
    || firstEnd <= start || !((secondStart === 0 && end === 0) || secondStart >= firstEnd && end > secondStart)) {
    throw new EscalaError(422, "MANUAL_SHIFT_MARKINGS", "As quatro marcações do turno manual precisam formar períodos completos, ordenados e sem sobreposição.");
  }
  const segments: EscalaShift["segments"] = [{ start, end: firstEnd, kind: "WORK" }];
  if (secondStart !== 0 || end !== 0) {
    if (secondStart > firstEnd) segments.push({ start: firstEnd, end: secondStart, kind: "BREAK" });
    segments.push({ start: secondStart, end, kind: "WORK" });
  }
  const paid = segments.reduce((sum, segment) => sum + (segment.kind === "WORK" ? segment.end - segment.start : 0), 0);
  if (paid <= 0 || paid > 600 || (segments.at(-1) as (typeof segments)[number]).end - start > 1080) {
    throw new EscalaError(422, "MANUAL_SHIFT_MARKINGS", "O turno manual excede os limites estruturais de duração ou amplitude.");
  }
  return { id: selection.shiftId, name: selection.markings.join(" "), segments };
}

/**
 * An administrator may change the clock of a code after a plan was saved with it. That saved shift
 * stays as it is, and the new clock of the same code gets its own local id.
 */
export function catalogShiftId(source: "catalog" | "validator", code: number, markings: TurnoClockMarks, shifts: readonly EscalaShift[]) {
  const id = `${source}-${code}`;
  const taken = shifts.find(shift => shift.id === id);
  const previous = taken && markingsFromShift(taken);
  // Only a shift still named by its own clock came from a code; any other local shift keeps the collision guard.
  if (!previous?.ok || taken?.name !== previous.markings.join(" ") || markingKey(previous.markings) === markingKey(markings)) return id;
  return `${id}.${markings.join("").replaceAll(":", "")}`;
}

export function withManualShiftOverride(person: EscalaEmployee, selection: EscalaManualShiftOverride): EscalaEmployee {
  if (!isDate(selection.effectiveFrom) || !isDate(selection.effectiveUntil) || selection.effectiveUntil < selection.effectiveFrom) {
    throw new EscalaError(400, "TURNO_INVALID_DATES", "Confira o início e o fim da seleção de turno.");
  }
  const intervals: EscalaManualShiftOverride[] = [];
  for (const old of person.manualShiftOverrides ?? []) {
    if (old.effectiveUntil < selection.effectiveFrom || old.effectiveFrom > selection.effectiveUntil) intervals.push(old);
    else {
      if (old.effectiveFrom < selection.effectiveFrom) {
        const { continues: _continues, ...bounded } = old;
        intervals.push({ ...bounded, effectiveUntil: addDays(selection.effectiveFrom, -1) });
      }
      if (old.effectiveUntil > selection.effectiveUntil) intervals.push({ ...old, effectiveFrom: addDays(selection.effectiveUntil, 1) });
    }
  }
  intervals.push(selection);
  intervals.sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  const normalized: EscalaManualShiftOverride[] = [];
  for (const next of intervals) {
    const previous = normalized.at(-1);
    if (previous && previous.catalogCode === next.catalogCode && previous.shiftId === next.shiftId
      && previous.markings.join("|") === next.markings.join("|") && addDays(previous.effectiveUntil, 1) === next.effectiveFrom) {
      normalized[normalized.length - 1] = { ...previous, effectiveUntil: next.effectiveUntil, continues: next.continues };
    } else normalized.push({ ...next, markings: [...next.markings] });
  }
  if (normalized.length > 12) throw new EscalaError(422, "MANUAL_SHIFT_INTERVAL_LIMIT", "A seleção excede doze períodos por pessoa. Revise os períodos antes de aplicar.");
  return { ...person, scheduleMode: person.scheduleMode ?? "TIMED", manualShiftOverrides: normalized, manualShiftBaseIds: person.manualShiftBaseIds ?? [...person.shiftIds],
    originalShiftIds: person.originalShiftIds ?? [...person.shiftIds], manualShiftByDate: undefined };
}

/**
 * The dated clock choices follow the employment. A changed admission or a dismissal date trims the choices to the
 * employment (the rest is meaningless) instead of leaving choices the schema refuses. The map by date is dropped so
 * the next materialization recalculates it; without any choice left, the base reference becomes the plain clock again.
 */
export function withManualShiftsInsideEmployment(person: EscalaEmployee): EscalaEmployee {
  if (!person.manualShiftOverrides?.length) return person;
  const kept: EscalaManualShiftOverride[] = [];
  let changed = false;
  for (const choice of person.manualShiftOverrides) {
    const from = choice.effectiveFrom < person.activeFrom ? person.activeFrom : choice.effectiveFrom;
    const endsEarly = person.activeUntil !== undefined && choice.effectiveUntil > person.activeUntil;
    const until = endsEarly ? person.activeUntil as string : choice.effectiveUntil;
    if (from > until) { changed = true; continue; }
    if (from === choice.effectiveFrom && until === choice.effectiveUntil) { kept.push(choice); continue; }
    changed = true;
    const { continues: _continues, ...bounded } = choice;
    kept.push({ ...(endsEarly ? bounded : choice), effectiveFrom: from, effectiveUntil: until });
  }
  if (!changed) return person;
  const { manualShiftOverrides: _overrides, manualShiftByDate: _byDate, manualShiftBaseIds: base, ...rest } = person;
  return kept.length ? { ...rest, manualShiftOverrides: kept, ...(base ? { manualShiftBaseIds: base } : {}) }
    : { ...rest, shiftIds: [...(base ?? person.shiftIds)] };
}

export function manualShiftSelectionAt(person: EscalaEmployee, date: string): EscalaManualShiftOverride | undefined {
  return person.manualShiftOverrides?.find(choice => date >= choice.effectiveFrom && date <= choice.effectiveUntil);
}

export function manualShiftAt(person: EscalaEmployee, date: string): string | undefined {
  return manualShiftSelectionAt(person, date)?.shiftId;
}

/** An exact saved interval is removed, never a substring or another change with the same clock. */
export function restoreManualShiftReference(input: EscalaInput, person: EscalaEmployee, from: string, until: string) {
  const selections = person.manualShiftOverrides ?? [];
  const matching = selections.filter(choice => choice.effectiveFrom === from && choice.effectiveUntil === until);
  if (matching.length !== 1) {
    throw new EscalaError(409, "TURNO_RESTORE_PERIOD_CHANGED", "A alteração manual não tem essa vigência. Abra novamente os horários do colaborador.");
  }
  const removed = matching[0];
  const remaining = selections.filter(choice => choice !== removed);
  if (remaining.some(choice => choice.effectiveFrom <= until && choice.effectiveUntil >= from)) {
    throw new EscalaError(409, "TURNO_RESTORE_PERIOD_CHANGED", "Há alterações manuais sobrepostas. Confira as vigências antes de remover.");
  }
  resolveManualShiftWindow({ ...input, scheduleWorkbookDates: operationalDates(input) }, person, from, until);
  const manualIds = new Set(selections.map(choice => choice.shiftId));
  const baseIds = [...new Set(person.manualShiftBaseIds ?? person.originalShiftIds ?? person.shiftIds.filter(id => !manualIds.has(id)))];
  if (baseIds.length !== 1) {
    throw new EscalaError(422, "TURNO_RESTORE_BASE_AMBIGUOUS", "Não há um único horário de referência para restaurar. Confira o horário padrão deste colaborador.");
  }
  const baseShift = input.shifts.find(shift => shift.id === baseIds[0]);
  if (!baseShift) throw new EscalaError(422, "TURNO_RESTORE_BASE_MISSING", "O horário de referência original não está disponível nesta revisão.");
  const { manualShiftOverrides: _overrides, manualShiftBaseIds: _base, manualShiftByDate: _dates, ...rest } = person;
  const employee: EscalaEmployee = { ...rest, shiftIds: baseIds,
    ...(remaining.length ? { manualShiftOverrides: remaining, manualShiftBaseIds: baseIds } : {}) };
  return { employee, baseShift, removed };
}

export function materializeManualShiftOverrides(input: EscalaInput): EscalaInput {
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const history = workbookHistoryDates(input);
  const signature = (shift: EscalaShift) => JSON.stringify(shift.segments.map(({ start, end, kind }) => ({ start, end, kind })));
  const employees = input.employees.map(person => {
    if (isAdministrativeEscalaSector(person.sector) || !person.manualShiftOverrides?.length) return person;
    const base = person.manualShiftBaseIds ?? person.shiftIds;
    const selections = [...person.manualShiftOverrides].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
    const byDate: Record<string, string> = {};
    const activeStart = person.activeFrom > input.startDate ? person.activeFrom : input.startDate;
    const activeEnd = person.activeUntil && person.activeUntil < input.endDate ? person.activeUntil : input.endDate;
    for (const choice of selections) {
      const shift = manualCatalogShift(choice), existing = shifts.get(shift.id);
      if (existing && signature(existing) !== signature(shift)) throw new EscalaError(409, "TURNO_LOCAL_ID_CONFLICT", "O turno manual conflita com uma definição local. Revise a seleção; os dados foram preservados.");
      if (!existing) shifts.set(shift.id, shift);
      if (!isEscalaPlanningParticipant(person)) continue;
      const from = choice.effectiveFrom > activeStart ? choice.effectiveFrom : activeStart;
      const until = choice.effectiveUntil < activeEnd ? choice.effectiveUntil : activeEnd;
      for (const day of dateRange(from, until)) {
        if (!history.has(day)) byDate[day] = choice.shiftId;
      }
    }
    const shiftIds = [...new Set(base)];
    if (shiftIds.length > 12) throw new EscalaError(422, "ESCALA_SHIFT_OPTIONS_LIMIT", "Referências, seleções manuais e bloqueios excedem doze horários por pessoa.");
    return { ...person, shiftIds, manualShiftOverrides: selections, manualShiftBaseIds: [...base], manualShiftByDate: byDate };
  });
  if (shifts.size > 120) throw new EscalaError(422, "ESCALA_SHIFT_LIMIT", "As seleções manuais excedem o limite de horários da proposta.");
  return { ...input, employees, shifts: [...shifts.values()] };
}

/** Reference checks do not fabricate attendance or approve documentary evidence. */
export function manualShiftIssues(input: EscalaInput, flexibleDays = false): EscalaIssue[] {
  const issues: EscalaIssue[] = [];
  const history = workbookHistoryDates(input);
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const closing = storeClosingMinutes(input);
  const transitionDays = allowsSingleRestDecemberTransition(input, SUNDAY_RULE_START)
    ? dateRange(SUNDAY_RULE_START, addDays(SUNDAY_RULE_START, 6)) : [];
  const closed = new Set(input.policy.closedDates);
  let assignments: Map<string, EscalaInput["assignments"][number]> | undefined;
  for (const person of input.employees) {
    if (!isEscalaPlanningParticipant(person)) continue;
    const reduced = reducedClockMinutes(person, shifts);
    const fixedForty = hasFpre136FortyHourWeek(person);
    const hours = fixedForty ? 40 : person.weeklyHoursMode === "BRANCH" ? input.defaultWeeklyHours : person.weeklyHours;
    for (const choice of person.manualShiftOverrides ?? []) {
      const issue = (code: string, message: string, date?: string, referenceMinutes?: number, actualMinutes?: number) =>
        issues.push({ code, message, severity: "ERROR", employeeId: person.id, ...(date ? { date } : {}),
          ...(referenceMinutes === undefined ? {} : { referenceMinutes }), ...(actualMinutes === undefined ? {} : { actualMinutes }) });
      if (person.scheduleMode === "MISSING" || person.scheduleMode === "UNTIMED") {
        issue("MANUAL_SHIFT_SCHEDULE_MODE", "A seleção manual exige uma referência de horário controlado; não foi criado horário para ENC ou cadastro sem horário."); continue;
      }
      if (choice.effectiveFrom < input.startDate || choice.effectiveUntil > input.endDate || choice.effectiveFrom < person.activeFrom || person.activeUntil && choice.effectiveUntil > person.activeUntil) {
        issue("MANUAL_SHIFT_DATES", "A vigência manual precisa estar dentro do planejamento e do vínculo."); continue;
      }
      const shift = shifts.get(choice.shiftId);
      if (!shift) { issue("MANUAL_SHIFT_MISSING", "O turno manual não foi materializado nesta revisão."); continue; }
      const paid = paidMinutes(shift);
      if (!assignments) {
        assignments = new Map();
        for (const day of input.assignments) {
          const key = `${day.employeeId}\0${day.date}`;
          // Keep the same result as the former first-match lookup.
          if (!assignments.has(key)) assignments.set(key, day);
        }
      }
      for (const date of dateRange(choice.effectiveFrom, choice.effectiveUntil)) {
        if (history.has(date)) continue;
        const old = assignments.get(`${person.id}\0${date}`);
        if (old?.kind === "WORK" && old.locked && old.shiftId !== choice.shiftId && !isSaturdayClockDay(person, old, shifts)) {
          issue("MANUAL_SHIFT_LOCK_CONFLICT", "Há trabalho bloqueado com outro turno na vigência. Revise o bloqueio; a seleção não foi aplicada.", date); continue;
        }
        // This clock is conditional WORK, never attendance. Non-work records stay intact.
        if (old && ["ABSENCE", "HOLIDAY", "OFF"].includes(old.kind)) continue;
        if (reduced !== undefined && paid !== reduced) {
          issue("MANUAL_SHIFT_WEEKLY_HOURS", `O novo horário soma ${escalaDuration(paid)}. Mude as marcações sem alterar a duração da jornada reduzida de ${escalaDuration(reduced)}.`, date, reduced, paid);
          continue;
        }
        if (input.generationMode !== "HOURS_ONLY" && (!old || flexibleDays && !old.locked)) continue;
        if (!fitsStoreClosing(shift, closing)) issue("STORE_CLOSING_EXCEEDED", storeClosingIssueMessage(input, shift), date);
        const weeklyHours = effectiveWeeklyHours({ weeklyHours: hours }, addDays(weekStart(date, input), 6), input);
        const expected = weeklyHours * 12;
        const mixedWeek = !fixedForty && reduced === undefined && usesMixed42Week(input, person, date);
        const required = Math.min(expected, reduced ?? person.simulationDailyMinutes ?? Infinity);
        const sixDays = reduced === undefined && !mixedWeek && paid !== required && required * 5 % 6 === 0 && choice.continues !== true
          && transitionDays.includes(choice.effectiveFrom) && transitionDays.includes(choice.effectiveUntil)
          && canUseSingleRestDecemberWeek(input, person, transitionDays, day => {
            const kind = assignments?.get(`${person.id}\0${day}`)?.kind;
            return closed.has(day) || kind === "ABSENCE" || kind === "HOLIDAY";
          });
        const alternate = sixDays ? required * 5 / 6 : undefined;
        if (mixedWeek ? paid !== 480 && paid !== 540 : paid !== required && paid !== alternate) {
          const duration = mixedWeek ? "08:00 ou 09:00 na jornada mista" : alternate === undefined
            ? escalaDuration(required) : `${escalaDuration(required)} ou ${escalaDuration(alternate)} para distribuir a carga em seis dias`;
          issue("MANUAL_SHIFT_WEEKLY_HOURS", `O horário soma ${escalaDuration(paid)} de trabalho. A duração prevista para esta jornada é ${duration}.`, date, mixedWeek || alternate !== undefined ? undefined : required, paid);
        }
        try {
          const checks = validateJourney(input, workJourney({ employeeId: person.id, date, kind: "WORK", shiftId: shift.id }, shift), undefined, mixedWeek,
            { person, fixedClock: shifts.get(person.fixedImportedShiftId ?? "") });
          issues.push(...referenceNotices(checks).filter(entry => entry.severity === "ERROR" && !["CLOSED_DATE", "HOLIDAY_WORK", "CCT_SUNDAY_CERTIFICATE", "CCT_HOLIDAY_CERTIFICATE", "CCT_NIGHT_CERTIFICATE"].includes(entry.code)));
        } catch { issue("CIVIL_TIME_INVALID", "O turno manual não pôde ser conferido no fuso desta data.", date); }
      }
    }
  }
  return [...new Map(issues.map(issue => [JSON.stringify([issue.code, issue.employeeId, issue.date]), issue])).values()];
}

/** Independent check before and after solver selection; never patches the returned roster. */
export function manualAssignmentIssues(input: EscalaInput, previous: readonly EscalaInput["assignments"][number][] = input.assignments): EscalaIssue[] {
  const issues: EscalaIssue[] = [];
  const history = workbookHistoryDates(input);
  const locks = new Map(previous.filter(day => day.locked).map(day => [`${day.employeeId}\0${day.date}`, day]));
  const people = new Map(input.employees.map(person => [person.id, person]));
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  for (const day of input.assignments) {
    if (history.has(day.date)) continue;
    const person = people.get(day.employeeId);
    if (!person?.manualShiftOverrides?.length || !isEscalaPlanningParticipant(person) || day.kind !== "WORK"
      || isSaturdayClockDay(person, day, shifts)) continue;
    const selected = manualShiftAt(person, day.date);
    const locked = locks.get(`${person.id}\0${day.date}`);
    if (day.locked && !(locked?.kind === day.kind && locked.shiftId === day.shiftId)) issues.push({
      code: "MANUAL_SHIFT_LOCK_CREATED", severity: "ERROR", employeeId: person.id, date: day.date,
      message: "A escolha manual de turno não autoriza criar bloqueios na proposta calculada." });
    if (selected && day.shiftId !== selected) issues.push({ code: "MANUAL_SHIFT_MISMATCH", severity: "ERROR", employeeId: person.id, date: day.date,
      message: "O horário de trabalho não respeita a seleção manual vigente. Gere novamente sem alterar os dias protegidos." });
    if (!selected && !day.locked && !person.shiftIds.includes(day.shiftId ?? "")) issues.push({
      code: "MANUAL_SHIFT_OUTSIDE_RANGE", severity: "ERROR", employeeId: person.id, date: day.date,
      message: "Um turno exclusivo da seleção manual foi usado fora da vigência. A seleção não amplia seu período." });
  }
  return issues;
}

export function newDraftManualShiftIssues(before: EscalaInput, after: EscalaInput, manualEdits?: ReadonlySet<string>): EscalaIssue[] {
  const key = (issue: EscalaIssue) => JSON.stringify([issue.code, issue.employeeId, issue.date, issue.message]);
  const issues = (input: EscalaInput) => [...manualShiftIssues(input), ...manualAssignmentIssues(input, before.assignments)];
  const baseline = new Set(issues({ ...before, scheduleWorkbookDates: after.scheduleWorkbookDates }).map(key));
  return issues(after).filter(issue => !baseline.has(key(issue))
    && !(issue.code === "MANUAL_SHIFT_LOCK_CREATED" && issue.employeeId && issue.date
      && manualEdits?.has(manualRosterKey({ employeeId: issue.employeeId, date: issue.date }))));
}
