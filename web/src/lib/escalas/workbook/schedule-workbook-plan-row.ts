import { createHash } from "node:crypto";
import { dayOfWeek, visibleDates, weekStart } from "../dates";
import { applyRestEligibility, isEscalaPlanningParticipant } from "../roster/eligibility";
import { withFixedRestSlots } from "../rest/fixed-rest";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import { usesMixed42Week } from "../validation/labor-rules";
import { reducedClockMinutes } from "../hours/reduced-clock";
import { usesFixedWeekendProfile } from "../rest/rest-configuration";
import {
  changesProtectedSchedule,
  clockRangeCanContinue,
  explicitWorkbookWork,
  inferWorkbookFixedRest,
  nearestRowClock,
  resetSavedClocks,
} from "./schedule-workbook-planning-rules";
import type { WorkbookHolidayRestRemoval } from "./schedule-workbook-holiday-rest";
import { collectRowError, paidBreakError, rowError, type ScheduleWorkbookContentError, workBlockIssue } from "./schedule-workbook-errors";
import { fitsTurnoWorkBlockLimit, markingKey, minutesClock, planningMealContext, turnoClockMealIssue, turnoClockWorkMinutes } from "../shift-catalog/domain";
import { manualCatalogShift, withManualShiftOverride } from "../shift-catalog/manual-override";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import type { EscalaAssignment, EscalaInput } from "../types";
import { active, assignmentKey, label, weekdays, type WorkbookRow } from "./schedule-workbook-row";
import type { WorkbookPlanContext } from "./schedule-workbook-plan-context";

export function planWorkbookRow(context: WorkbookPlanContext, row: WorkbookRow): void {
  const {
    input,
    dates,
    visible,
    fullWeeks,
    activeWeeks,
    closed,
    holidays,
    closedHolidays,
    saved,
    employees,
    bindingOf,
    local,
    legacyPaidClocks,
    missing,
    usedClocks,
    additionalShifts,
    issues,
    markingWarnings,
    holidayRestRemovals,
    acceptedRows,
    stats,
    protectedAssignment,
    shiftsById,
    catalog,
    clockOptions,
  } = context;
  if (row.training?.changes.length)
    markingWarnings.push({
      line: row.line,
      source: "DRAFT",
      message: "As marcações de treinamento foram mantidas. Para mudar folga ou horário nestes dias, use a Gestão da realocação.",
      checks: [
        {
          source: "DRAFT",
          title: "Realocação preservada",
          column: "Dias da escala",
          dates: [...row.training.changes],
          message: "Estes dias estão vinculados a outra filial e não mudam por planilha.",
        },
      ],
    });
  if (row.training?.only) {
    stats.people++;
    stats.preserved += row.training.days.size;
    acceptedRows.push(row);
    return;
  }
  const issueStart = issues.length;
  const addIssue = (error: ScheduleWorkbookContentError) => collectRowError(error, issues, row.line);
  let preserved = 0,
    restChanges = 0,
    clockChanges = 0;
  const assignmentChanges = new Map<string, EscalaAssignment>();
  const rowHolidayRestRemovals: WorkbookHolidayRestRemoval[] = [];
  const shiftChanges = new Map<string, EscalaInput["shifts"][number]>();
  const registered = bindingOf(row);
  if (!registered) throw rowError(row.line, "Matrícula fora da equipe ativa. Confira a matrícula e a equipe da filial.", undefined, "DRAFT");
  if (!isEscalaPlanningParticipant(registered)) {
    throw rowError(
      row.line,
      "A matrícula está no rascunho, mas a pessoa não está incluída na escala. Retire esta linha do arquivo ou confira a inclusão em Equipe.",
      undefined,
      "DRAFT",
    );
  }
  const eligible = registered.planningEnabled === false ? applyRestEligibility(registered) : registered;
  // Optional clean start: drop the clocks already saved for the imported days so none is duplicated.
  const wantsClock = (date: string) => !row.rests.has(date) && !row.duties.has(date) && (row.clocks.has(date) || row.paidBreakDates?.has(date));
  const savedDay = (date: string) => saved.get(assignmentKey({ employeeId: eligible.id, date }));
  const reset = clockOptions.removeSavedClocks
    ? resetSavedClocks(
        eligible,
        row,
        savedDay,
        date => Boolean(protectedAssignment(savedDay(date)) || row.training?.days.has(date)),
        date => Boolean(wantsClock(date)),
      )
    : undefined;
  const original = reset?.person ?? eligible;
  const untimed = effectiveScheduleMode(original) === "UNTIMED";
  const reduced = reducedClockMinutes(original, shiftsById);
  const partial = row.dates.length < dates.length;
  const rosterDay = (date: string) => saved.get(assignmentKey({ employeeId: original.id, date }));
  const manualAt = (date: string) => original.manualShiftOverrides?.find(choice => date >= choice.effectiveFrom && date <= choice.effectiveUntil);
  const explicitWork = (date: string) => explicitWorkbookWork(row, date, untimed);
  // Neither the AF cell nor its companion folgas prove a weekly rest pattern.
  const absenceWeeks = new Set(
    dates
      .filter(date => active(original, date) && (rosterDay(date)?.kind === "ABSENCE" || (row.absenceMarks?.has(date) && !closed.has(date))))
      .map(date => weekStart(date, input)),
  );
  const fixed = inferWorkbookFixedRest(input, original.fixedOffDays, row.dates, partial, fullWeeks, date => {
    if (
      !visible.has(date) ||
      !active(original, date) ||
      holidays.has(date) ||
      closed.has(date) ||
      row.held.has(date) ||
      absenceWeeks.has(weekStart(date, input))
    )
      return;
    const old = rosterDay(date);
    if (old?.kind === "ABSENCE" || old?.kind === "HOLIDAY") return;
    const keepsAssignment = protectedAssignment(old);
    if (row.rests.has(date) && (!keepsAssignment || old?.kind === "OFF")) return partial || activeWeeks.has(date) ? "OFF" : "UNKNOWN";
    return !protectedAssignment(old) && explicitWork(date) ? "WORK" : "UNKNOWN";
  });
  const warn = (date: string, message: string) => markingWarnings.push({ line: row.line, source: "FILE", message: `${label(date)}: ${message}` });
  const resumedManualShifts = new Map<string, string>();
  const editableDates = row.dates.filter(date => {
    if (!visible.has(date)) return false;
    const old = rosterDay(date);
    const held = row.heldMarks?.get(date);
    if (held === "AF" && active(original, date) && old?.kind !== "ABSENCE") {
      warn(
        date,
        old?.kind === "HOLIDAY" || closed.has(date)
          ? "AF em feriado ou dia fechado não cria afastamento. A marcação do rascunho será mantida."
          : "O AF não corresponde a um afastamento lançado para esta data.",
      );
    } else if (held === "FE" && old?.kind !== "HOLIDAY" && !closedHolidays.has(date)) {
      warn(date, "FE não cria feriado. Confira o calendário da filial.");
    } else if (held === "FV" && active(original, date)) {
      warn(date, "FV não altera o vínculo. Confira as datas de vigência da pessoa.");
    }
    if (!active(original, date)) return false;
    if (held === "FE" && old?.kind === "HOLIDAY" && old.holidayRestApproved && closedHolidays.has(date) && !row.training?.days.has(date)) {
      // FE withdraws only the exception. The holiday, locks and inherited fields stay intact.
      const { holidayRestApproved: _approval, ...holiday } = old;
      assignmentChanges.set(assignmentKey(old), holiday);
      rowHolidayRestRemovals.push({ employeeId: old.employeeId, date });
      restChanges++;
    }
    if (row.held.has(date)) return false;
    const weekday = dayOfWeek(date);
    if (row.rests.has(date) && closedHolidays.has(date) && old?.kind !== "ABSENCE") {
      if (!old?.holidayRestApproved) {
        const fill = old?.kind === "HOLIDAY" ? "" : " Preencha primeiro o feriado na grade.";
        addIssue(
          rowError(
            row.line,
            `${label(date)}: há F em um feriado fechado.${fill} Na Grade de folgas, o administrador pode escolher “Aceitar folga neste feriado” para esta pessoa e data. Depois, confira a planilha novamente. Se não for folga, use FE.`,
            undefined,
            "DRAFT",
          ),
        );
      }
      return false;
    }
    if (row.rests.has(date) && (closed.has(date) || old?.kind === "HOLIDAY")) {
      if (old?.kind !== "ABSENCE" && old?.kind !== "HOLIDAY") {
        const kind = weekday === 6 ? "OFF" : undefined;
        if (kind && old?.kind !== kind) {
          if (protectedAssignment(old)) {
            if (kind === "OFF")
              addIssue(rowError(row.line, `${label(date)} está bloqueado. Confira o bloqueio no rascunho antes de importar a folga.`, undefined, "DRAFT"));
          } else {
            assignmentChanges.set(assignmentKey({ employeeId: original.id, date }), {
              employeeId: original.id,
              date,
              kind,
              locked: false,
            });
            if (kind === "OFF") restChanges++;
            return false;
          }
        }
      }
      if (old?.kind !== "OFF") preserved++;
      return false;
    }
    if (old?.kind === "ABSENCE" || old?.kind === "HOLIDAY" || closed.has(date)) {
      if (row.rests.has(date) || row.works.has(date) || wantsClock(date) || row.duties.has(date)) {
        warn(date, "O dia está protegido pelo afastamento, feriado ou fechamento da filial. Nenhuma marcação ou horário foi alterado.");
        preserved++;
      }
      return false;
    }
    if (row.duties.has(date) && !untimed) {
      warn(date, "ENC só vale para quem trabalha sem horário fixo. O dia foi mantido; confira o cadastro.");
      return false;
    }
    if (row.duties.has(date) && (row.clocks.has(date) || row.paidBreakDates?.has(date))) {
      addIssue(rowError(row.line, "Essa pessoa não tem controle de horário. Alterne somente as folgas."));
      return false;
    }
    if (row.works.has(date) && !row.duties.has(date) && !wantsClock(date)) {
      warn(date, "O código de turno não traz um horário. O dia foi mantido; preencha o “Horário proposto”.");
      return false;
    }
    const fixedWeekendSaturday = usesFixedWeekendProfile(input) && weekday === 5;
    if (row.rests.has(date) && holidays.has(date) && weekday !== 6 && !fixedWeekendSaturday && !input.policy.holidayRestAllowed) {
      if (!fixed.includes(weekday)) {
        addIssue(rowError(row.line, `${label(date)} está cadastrado como feriado. Mantenha a marcação do rascunho para esse dia.`, undefined, "RULE"));
      }
      preserved++;
      return false;
    }
    const overridesFixedPreference = original.fixedOffDays.includes(weekday) && explicitWork(date);
    if (protectedAssignment(old)) {
      const oldShift = old?.shiftId ? shiftsById.get(old.shiftId) : undefined;
      if (changesProtectedSchedule(old?.kind, oldShift, row.rests.has(date), row.duties.has(date), wantsClock(date), row.clocks.get(date))) {
        if (!partial) addIssue(rowError(row.line, `${label(date)} está bloqueado. Mantenha a marcação do rascunho para esse dia.`, undefined, "DRAFT"));
        else warn(date, "Dia bloqueado no rascunho. Nenhuma marcação ou horário foi alterado.");
        preserved++;
      }
      return false;
    }
    if (original.fixedOffDays.includes(weekday) && !overridesFixedPreference && !row.rests.has(date)) return false;
    const manual = manualAt(date);
    const manualShiftId = original.manualShiftByDate?.[date] ?? manual?.shiftId;
    const requested = row.clocks.get(date);
    // A saved clock is not a lock on attendance. Reuse its exact shift when an editable rest becomes work.
    if (
      old?.kind === "OFF" &&
      manualShiftId &&
      requested &&
      wantsClock(date) &&
      row.works.has(date) &&
      local.get(markingKey(requested))?.some(shift => shift.id === manualShiftId)
    ) {
      resumedManualShifts.set(date, manualShiftId);
      return true;
    }
    // Real locks, absences, holidays and out-of-scope cells were handled above.
    // An earlier manual clock is not a lock on an explicit workbook change.
    return true;
  });
  const editable = new Set(editableDates);
  const plannedKind = (date: string) => {
    const prior = assignmentChanges.get(assignmentKey({ employeeId: original.id, date })) ?? rosterDay(date);
    if (!editable.has(date)) return prior?.kind;
    if (row.rests.has(date)) return "OFF";
    if (row.duties.has(date) && untimed) return "DUTY";
    return row.clocks.has(date) ? "WORK" : prior?.kind;
  };
  // Days whose removed saved clock the sheet does not restate are rewritten together with the marked ones.
  const restated = new Set(reset?.restated.filter(date => visible.has(date)));
  const activeDates = [...new Set([...editableDates, ...restated])].sort();
  const importedDays = new Set(row.dates);
  const neutralClockDay = (date: string) =>
    importedDays.has(date) &&
    visible.has(date) &&
    active(original, date) &&
    ((row.rests.has(date) && plannedKind(date) === "OFF") ||
      (rosterDay(date)?.kind === "HOLIDAY" && (row.heldMarks?.get(date) === "FE" || (row.rests.has(date) && rosterDay(date)?.holidayRestApproved))) ||
      (rosterDay(date)?.kind === "ABSENCE" && row.heldMarks?.get(date) === "AF"));
  const clockDates = activeDates.filter(wantsClock);
  const weeks = new Map<string, Set<string>>();
  for (const date of clockDates) {
    if (row.paidBreakDates?.has(date)) {
      addIssue(paidBreakError(row.line, date));
      continue;
    }
    const marks = row.clocks.get(date);
    if (!marks) continue;
    const key = markingKey(marks),
      dated = manualAt(date);
    // A saved exception does not introduce another ordinary weekly clock.
    if (dated && markingKey(dated.markings) === key) continue;
    const start = weekStart(date, input),
      kinds = weeks.get(start) ?? new Set<string>();
    kinds.add(key);
    weeks.set(start, kinds);
  }
  const variableWeeks = new Set([...weeks].filter(([, kinds]) => kinds.size > 1).map(([start]) => start));
  if (reduced === undefined && clockDates.some(date => variableWeeks.has(weekStart(date, input)) && !usesMixed42Week(input, original, date))) {
    addIssue(rowError(row.line, "Use um horário por pessoa, exceto nas semanas já configuradas com horários de 8h e 9h."));
  }
  let person = original;
  const schedules = new Map<string, { shiftId: string; marks: TurnoClockMarks; code: number | null }>();
  const checkedClocks = new Set<string>();
  for (const date of clockDates) {
    const marks = row.clocks.get(date);
    if (!marks) continue;
    const key = markingKey(marks),
      real = catalog.get(key);
    const paidIds = legacyPaidClocks.get(key);
    const existingShift = rosterDay(date)?.shiftId ?? "";
    const confirmedUnpaid = row.paidBreakDates && local.get(key)?.some(shift => shift.id === existingShift);
    if (row.paidBreak || (paidIds && (paidIds.has(existingShift) || (!confirmedUnpaid && person.shiftIds.some(id => paidIds.has(id)))))) {
      addIssue(paidBreakError(row.line, date));
      continue;
    }
    if (checkedClocks.has(key)) continue;
    checkedClocks.add(key);
    if (real?.archived) {
      const label = real.code === null ? "O horário informado" : `O turno de código ${real.code}`;
      addIssue(rowError(row.line, `${label} foi retirado. Restaure-o no catálogo ou escolha outro horário.`, marks, "DRAFT"));
      continue;
    }
    const aliases = local.get(key) ?? [];
    const same =
      aliases.find(shift => activeDates.some(day => saved.get(assignmentKey({ employeeId: person.id, date: day }))?.shiftId === shift.id)) ??
      aliases.find(shift => person.shiftIds.includes(shift.id)) ??
      aliases[0];
    const shiftId = same?.id ?? `xlsx-${createHash("sha256").update(key).digest("hex").slice(0, 20)}`;
    const changingWork = clockDates.some(
      day =>
        markingKey(row.clocks.get(day) ?? ["", "", "", ""]) === key &&
        (!same || saved.get(assignmentKey({ employeeId: person.id, date: day }))?.shiftId !== same.id),
    );
    if ((!real?.code || changingWork) && !fitsTurnoWorkBlockLimit(marks)) {
      issues.push(workBlockIssue(row.line, marks));
      continue;
    }
    if (!real?.code || changingWork) {
      // A clock without a code is registered in the global catalog on apply, and the catalog stays strict.
      const mealIssue = turnoClockMealIssue(marks, real?.code ? planningMealContext(input) : undefined);
      if (mealIssue) {
        addIssue(rowError(row.line, real?.code ? mealIssue : `${mealIssue} Horário novo entra no catálogo global, que não dispensa o intervalo.`, marks));
        continue;
      }
    }
    if (reduced !== undefined && changingWork) {
      const [first, second] = turnoClockWorkMinutes(marks);
      if (first + second !== reduced) {
        addIssue(rowError(row.line, `Esse horário precisa manter a jornada cadastrada de ${minutesClock(reduced)}.`, marks, "RULE"));
        continue;
      }
    }
    schedules.set(key, { shiftId, marks, code: real?.code ?? null });
  }
  if (issues.length > issueStart) return;
  if (schedules.size && effectiveScheduleMode(person) === "UNTIMED")
    throw rowError(row.line, "Esta pessoa está cadastrada sem horário fixo. Retire o horário da coluna “Horário proposto” e altere somente as folgas.");
  if (schedules.size && effectiveScheduleMode(person) === "MISSING") {
    if (partial) throw rowError(row.line, "Cadastre primeiro o horário desta pessoa, sem alterar os dias fora da planilha.");
    // The workbook is an explicit choice of a known clock, not inferred attendance.
    person = { ...person, scheduleMode: "TIMED" };
  }
  let reuse: { schedule: NonNullable<ReturnType<typeof schedules.get>>; from: string; until: string } | undefined;
  let lastRunEnd = "";
  const lastImported = row.dates.at(-1) ?? "";
  const planEnd = visibleDates(input).at(-1);
  const flush = (final = false) => {
    if (!reuse) return;
    const { schedule, from } = reuse;
    let { until } = reuse;
    if (
      final &&
      lastImported === planEnd &&
      lastImported > until &&
      (!person.activeUntil || person.activeUntil > lastImported) &&
      row.dates.every(day => day <= until || (!wantsClock(day) && rosterDay(day)?.kind !== "ABSENCE" && !manualAt(day)))
    ) {
      // The clock the person ends the imported period with keeps going into the next planning.
      until = lastImported;
    }
    // Only a clock that is still in force on the last day of the planning goes on into the next one.
    const reachesEnd = until === lastImported && until === planEnd && (!person.activeUntil || person.activeUntil > until);
    person = withManualShiftOverride(person, {
      catalogCode: schedule.code,
      shiftId: schedule.shiftId,
      markings: schedule.marks,
      effectiveFrom: from,
      effectiveUntil: until,
      ...(reachesEnd && schedule.code !== null ? { continues: true as const } : {}),
    });
    lastRunEnd = until;
    reuse = undefined;
  };
  const clockChangeStart = (date: string, schedule: { shiftId: string; marks: TurnoClockMarks }) => {
    const wanted = clockOptions.clockChangeFrom;
    if (!wanted || wanted >= date) return date;
    const start = row.dates.find(day => day >= wanted && active(person, day)) ?? date;
    if (start >= date) return date;
    const key = markingKey(schedule.marks);
    // The new clock starts on the chosen day, folga or holiday included, unless another clock was asked for before this date.
    const blocked = row.dates.some(
      day =>
        day >= start &&
        day < date &&
        (lastRunEnd >= day ||
          (wantsClock(day) && markingKey(row.clocks.get(day) ?? ["", "", "", ""]) !== key) ||
          (manualAt(day) && manualAt(day)?.shiftId !== schedule.shiftId)),
    );
    return blocked ? date : start;
  };
  for (const date of activeDates) {
    const id = assignmentKey({ employeeId: person.id, date });
    const old = saved.get(id),
      marks = wantsClock(date) ? row.clocks.get(date) : restated.has(date) ? nearestRowClock(date, clockDates, row.clocks) : undefined;
    const checkedSchedule = marks && schedules.get(markingKey(marks));
    const resumedShift = resumedManualShifts.get(date);
    const schedule = checkedSchedule && resumedShift ? { ...checkedSchedule, shiftId: resumedShift } : checkedSchedule;
    const datedShift = resumedShift ?? manualAt(date)?.shiftId;
    if (schedule && !row.rests.has(date) && !datedShift && reduced === undefined && variableWeeks.has(weekStart(date, input))) {
      flush();
      if (partial && !(person.manualShiftBaseIds ?? person.shiftIds).includes(schedule.shiftId)) {
        addIssue(rowError(row.line, `Em ${label(date)}, use um dos horários já autorizados para essa jornada mista.`, schedule.marks));
        continue;
      }
      const option = manualCatalogShift({
        catalogCode: schedule.code,
        shiftId: schedule.shiftId,
        markings: schedule.marks,
        effectiveFrom: date,
        effectiveUntil: date,
      });
      if (!shiftsById.has(option.id)) shiftChanges.set(option.id, option);
      const allowed = [...new Set([...person.shiftIds, schedule.shiftId])];
      person = {
        ...person,
        shiftIds: allowed,
        manualShiftBaseIds: person.manualShiftBaseIds ? [...new Set([...person.manualShiftBaseIds, schedule.shiftId])] : undefined,
      };
    } else if (schedule && ((datedShift ?? original.fixedImportedShiftId) !== schedule.shiftId || (old?.kind === "WORK" && old.shiftId !== schedule.shiftId))) {
      if (reuse?.schedule !== schedule || !clockRangeCanContinue(reuse.until, date, neutralClockDay, manualAt, schedule.shiftId)) flush();
      if (!reuse) reuse = { schedule, from: clockChangeStart(date, schedule), until: date };
      else reuse.until = date;
    } else if (!neutralClockDay(date)) flush();
    const off = row.rests.has(date);
    // Cells without an explicit rest or a proposed clock never create attendance.
    const duty = row.duties.has(date) && effectiveScheduleMode(person) === "UNTIMED";
    // Without any clock in the row, a removed saved choice goes back to the base reference.
    const baseShiftId = restated.has(date) && !schedule ? reset?.baseShiftId : undefined;
    if (!off && !schedule && !duty && !baseShiftId) continue;
    const kind = off ? "OFF" : duty ? "DUTY" : "WORK";
    if (kind === "DUTY" && person.scheduleMode !== "UNTIMED") person = { ...person, scheduleMode: "UNTIMED" };
    const shiftId = kind === "WORK" ? (schedule?.shiftId ?? baseShiftId ?? old?.shiftId) : undefined;
    if (old?.kind === kind && old.shiftId === shiftId) continue;
    if (!off && kind === "WORK" && !shiftId) {
      addIssue(rowError(row.line, `Falta um horário para ${label(date)}. Preencha a coluna “Horário proposto”.`));
      continue;
    }
    if (off !== (old?.kind === "OFF")) restChanges++;
    if (kind === "WORK" && shiftId !== old?.shiftId) clockChanges++;
    assignmentChanges.set(id, { employeeId: person.id, date, kind, ...(shiftId ? { shiftId } : {}), locked: false });
  }
  if (issues.length > issueStart) return;
  flush(true);
  if (JSON.stringify(fixed) !== JSON.stringify(person.fixedOffDays)) {
    stats.fixed.push({ registration: person.registration, days: fixed.map(day => weekdays[day]) });
    person = withFixedRestSlots({ ...person, preferredOffDays: person.preferredOffDays.filter(day => !fixed.includes(day)) }, [
      { enabled: fixed[0] !== undefined, weekday: fixed[0] ?? null },
      { enabled: fixed[1] !== undefined, weekday: fixed[1] ?? null },
    ]);
  }
  employees.set(person.id, person);
  for (const [id, day] of assignmentChanges) saved.set(id, day);
  for (const [id, shift] of shiftChanges) additionalShifts.set(id, shift);
  for (const [key, { marks, code }] of schedules) {
    if (!code) missing.set(key, marks);
    usedClocks.set(key, marks);
  }
  stats.preserved += preserved;
  stats.restChanges += restChanges;
  stats.clockChanges += clockChanges;
  if (rowHolidayRestRemovals.length) {
    holidayRestRemovals.push(...rowHolidayRestRemovals);
    stats.holidayRestRemovals = (stats.holidayRestRemovals ?? 0) + rowHolidayRestRemovals.length;
  }
  stats.people++;
  acceptedRows.push(row);
}
