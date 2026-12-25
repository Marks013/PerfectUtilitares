import { assignmentKey } from "../roster/assignment-key";
import { withoutCoverageAdvisories } from "../staffing/coverage-advisories";
import type { EscalaInput, EscalaIssue, EscalaValidation } from "../types";
import { applyBranchRestCalendar, variableRestIssues } from "../rest/rest-configuration";
import { isHoursReferenceOnly, validateHoursReferences } from "../hours/hours-reference";
import { absoluteMinute, dateRange, dayOfWeek, operationalDates, weekStart, workbookHistoryDates } from "../dates";
import { escalaInputSchema } from "../schema";
import { sortEmployees } from "../presentation/order";
import { applyRestEligibility, isEscalaPlanningParticipant, operationalEscalaInput } from "../roster/eligibility";
import { hasPreparedReducedClock, reducedClockMinutes } from "../hours/reduced-clock";
import { fixedBoundaryReservations } from "../calendar/boundary";
import { withEffectiveFpre136Reference } from "../imports/fpre136-schedule";
import { validateEmployee } from "./validation-employee";
import { validateCoverage, validateJourney, validateUntimedDuty, workJourney, type WorkJourney } from "./validation-time";
import { CCT_FROM, CCT_UNTIL, SUPERMARKET_CCT, transitionWeeks, usesMixed42, usesMixed42Week } from "./labor-rules";
import { storeClosingIssueMessage, workAfterStoreClosing } from "../hours/store-hours";
import { referenceExpiryNotice, referenceNotices } from "../hours/reference-notices";
import { inheritedOpenHolidayRestKeys, usesSoftMonthlyCarry } from "../monthly/monthly-carry-guard";
import { requiredMonthlyBoundaryRests } from "../monthly/monthly-boundary-rest";
import { trainingJourneyIssues } from "../training/training-journey-guard";
import type { RestProtection } from "./rest-protection";

/** Use the trusted source for rest checks while retaining the saved lock flags. */
export function protectedRestFrom(source: EscalaInput, implicitLocks: "NONE" | "OPERATOR" | "SAVED_REST" = "NONE"): RestProtection {
  const lockedDays = new Set<string>(),
    saturdayRests = new Set<string>();
  const history = workbookHistoryDates(source),
    inherited = inheritedOpenHolidayRestKeys(source);
  const hardCarry = !usesSoftMonthlyCarry(source),
    hoursOnly = source.generationMode === "HOURS_ONLY";
  for (const day of source.assignments) {
    const key = assignmentKey(day);
    const legacy = day.locked === undefined && (implicitLocks === "OPERATOR" || (implicitLocks === "SAVED_REST" && day.kind === "OFF"));
    const pinned = day.locked === true || history.has(day.date) || inherited.has(key) || (hardCarry && day.monthlyCarry) || legacy;
    if (pinned) lockedDays.add(key);
    if ((pinned || hoursOnly) && day.kind === "OFF" && dayOfWeek(day.date) === 5) saturdayRests.add(key);
  }
  for (const rest of requiredMonthlyBoundaryRests(source)) saturdayRests.add(assignmentKey(rest));
  return { lockedDays, saturdayRests };
}

function addEmployeeEntry<T>(index: Map<string, T[]>, employeeId: string, value: T) {
  const entries = index.get(employeeId);
  if (entries) entries.push(value);
  else index.set(employeeId, [value]);
}

/** Recalculates from assignments, without trusting optimizer totals or feasibility. */
export function validateEscala(
  rawInput: EscalaInput,
  options: {
    publishedSnapshot?: boolean;
    solverProposal?: boolean;
    workbookReview?: boolean;
    restProtection?: RestProtection;
  } = {},
): EscalaValidation {
  const parsed = escalaInputSchema.safeParse(rawInput);
  if (!parsed.success)
    return {
      valid: false,
      readyToPublish: false,
      summaries: [],
      minimumCoverageMargin: null,
      issues: parsed.error.issues
        .slice(0, 50)
        .map(entry => ({ code: "INPUT_INVALID", severity: "ERROR", message: `${entry.path.join(".")}: ${entry.message}` })),
    };
  const raw = operationalEscalaInput(parsed.data);
  const shiftsById = new Map(raw.shifts.map(shift => [shift.id, shift]));
  // A published snapshot is read with the same operational preparation used when it was published, so the
  // screen can never show impediments that publication did not see. Only the checks added after publication stay off.
  const operational = {
    ...raw,
    employees: raw.employees.map(person => {
      if (!isEscalaPlanningParticipant(person)) return person;
      const reference = withEffectiveFpre136Reference(person);
      const eligible = reference.planningEnabled === false ? applyRestEligibility(reference) : reference;
      const minutes = reducedClockMinutes(eligible, shiftsById);
      return minutes === undefined || minutes === eligible.simulationDailyMinutes ? eligible : { ...eligible, simulationDailyMinutes: minutes };
    }),
  };
  const input = applyBranchRestCalendar(operational);
  if (isHoursReferenceOnly(input)) return validateHoursReferences(input);
  const visible = new Set(operationalDates(input));
  const excludedByWorkbook = (date: string) => Boolean(input.scheduleWorkbookDates && !visible.has(date));
  const restProtection = options.restProtection ?? (options.solverProposal ? protectedRestFrom(input) : undefined);
  // Repeated rest days only reject generated proposals; drafts, imports, grid edits and publication accept them silently.
  const issues: EscalaIssue[] = options.publishedSnapshot
    ? []
    : [...(options.solverProposal ? variableRestIssues(input, restProtection?.lockedDays) : []), ...trainingJourneyIssues(input)];
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  if (!options.publishedSnapshot)
    for (const day of workAfterStoreClosing(input))
      issues.push({
        code: "STORE_CLOSING_EXCEEDED",
        severity: "ERROR",
        employeeId: day.employeeId,
        date: day.date,
        message: storeClosingIssueMessage(input, shifts.get(day.shiftId ?? "")),
      });
  const mixedPeople = new Map(input.employees.filter(person => usesMixed42(input, person)).map(person => [person.id, person]));
  const peopleById = new Map(input.employees.map(person => [person.id, person]));
  if (input.defaultWeeklyHours === 42 && input.mixed42Sectors?.length)
    issues.push({
      code: "MIXED_42_SIMULATION",
      severity: "PENDING",
      message:
        "Jornada mista para negociação: 3 dias de 8h e 2 de 9h com intervalo de 3h nos dias longos. Use como rascunho; esta opção não confirma o acordo nem libera a publicação.",
    });
  if (input.policy.maxConsecutiveWorkDays > 5)
    issues.push({
      code: "FIVE_BY_TWO_POLICY_OUTDATED",
      severity: "PENDING",
      message:
        "Este planejamento usa o limite antigo de 6 dias consecutivos. O modelo 5×2 agora permite no máximo 5, inclusive entre semanas e meses. Gere e aplique uma nova proposta para atualizar a grade; os dias salvos não foram alterados.",
    });
  if (input.needsRegeneration)
    issues.push({
      code: "SCENARIO_OUTDATED",
      severity: "PENDING",
      message: "A proposta está desatualizada. Gere e aplique uma nova proposta para liberar a planilha XLSX e a aprovação interna.",
    });
  if (!input.employees.length) issues.push({ code: "EMPLOYEES_PENDING", severity: "PENDING", message: "Cadastre os colaboradores da filial." });
  else if (
    !input.employees.some(
      person => person.planningEnabled !== false && person.activeFrom <= input.endDate && (!person.activeUntil || person.activeUntil >= input.startDate),
    )
  )
    issues.push({ code: "ACTIVE_EMPLOYEES_PENDING", severity: "PENDING", message: "Nenhum colaborador está incluído na geração neste período." });
  if (
    !input.shifts.length &&
    input.employees.some(person => person.planningEnabled !== false && person.scheduleMode !== "UNTIMED" && person.scheduleMode !== "MISSING")
  )
    issues.push({ code: "SHIFTS_PENDING", severity: "PENDING", message: "Cadastre os horários permitidos antes de gerar a escala." });
  if (!input.policy.reviewed || !input.policy.source || !input.policy.reviewedBy)
    issues.push({
      code: "POLICY_PENDING",
      severity: "PENDING",
      message: "Confira a norma aplicável, sua fonte e o responsável pela validação antes da publicação.",
    });
  if (input.policy.validFrom > input.startDate || input.policy.validUntil < input.endDate)
    issues.push({ code: "POLICY_VALIDITY", severity: "PENDING", message: "A vigência da norma não abrange todo o período da escala." });
  if (input.policy.coverageReview === "SUGGESTED")
    issues.push({
      code: "COVERAGE_REVIEW_PENDING",
      severity: "WARNING",
      message:
        "Cobertura sugerida, inclusive faixas com mínimo zero: confira a necessidade real da filial. A estimativa da equipe não comprova demanda operacional e não bloqueia, sozinha, a publicação interna; mínimos obrigatórios e restrições operacionais continuam valendo.",
    });
  for (const date of transitionWeeks(input)) {
    if (!input.policy.transitionWeekAccepted)
      issues.push({
        code: "TRANSITION_WEEK_PENDING",
        severity: "PENDING",
        date,
        message:
          "Esta semana atravessa uma redução legal da carga. Confirme a adoção antecipada do menor limite para a semana completa; não foi inventado rateio diário.",
      });
  }
  if (input.policy.normativeProfile === SUPERMARKET_CCT) {
    if (input.startDate < CCT_FROM || input.endDate > CCT_UNTIL)
      issues.push({
        code: "CCT_VALIDITY",
        severity: "PENDING",
        message: "A CCT PR003084/2026 vale de 01/06/2026 a 31/05/2027. Cadastre o instrumento sucessor antes de publicar fora dessa vigência.",
      });
    if (input.policy.holidayRestAllowed)
      issues.push({ code: "CCT_HOLIDAY_REST", severity: "ERROR", message: "A cláusula 29 da CCT de supermercados veda compensar o DSR em feriado." });
  }
  // Employees sharing a shift on the same date use the same timezone conversions.
  const civilMinutes = new Map<string, number>();
  const toAbsoluteMinute: typeof absoluteMinute = (date, minute) => {
    const key = `${date}:${minute}`;
    const cached = civilMinutes.get(key);
    if (cached !== undefined) return cached;
    const instant = absoluteMinute(date, minute);
    civilMinutes.set(key, instant);
    return instant;
  };
  const journeysByEmployee = new Map<string, WorkJourney[]>();
  const prior = input.employees.flatMap(person => {
    const records = new Map([...(person.planningHistory ?? []), ...person.history, ...(person.planningFuture ?? [])].map(item => [item.date, item]));
    return [...records.values()];
  });
  const assignments = [...prior, ...input.assignments];
  for (const assignment of assignments) {
    if (assignment.kind === "DUTY" && assignment.date >= input.startDate && assignment.date <= input.endDate && !excludedByWorkbook(assignment.date))
      issues.push(...validateUntimedDuty(input, assignment));
    if (assignment.kind !== "WORK") continue;
    const shift = shifts.get(assignment.shiftId ?? "");
    if (!shift) continue; // Schema reports every unresolved reference.
    try {
      const journey = workJourney(assignment, shift, toAbsoluteMinute);
      addEmployeeEntry(journeysByEmployee, assignment.employeeId, journey);
      if (assignment.date >= input.startDate && assignment.date <= input.endDate && !excludedByWorkbook(assignment.date)) {
        const mixed = mixedPeople.get(assignment.employeeId);
        const person = peopleById.get(assignment.employeeId);
        issues.push(
          ...validateJourney(input, journey, toAbsoluteMinute, Boolean(mixed && usesMixed42Week(input, mixed, assignment.date)), {
            person,
            fixedClock: shifts.get(person?.fixedImportedShiftId ?? ""),
          }),
        );
      } else if (
        (assignment.date < input.startDate || excludedByWorkbook(assignment.date)) &&
        journey.occupiedDates.some(day => day >= input.startDate && day <= input.endDate && !excludedByWorkbook(day))
      ) {
        issues.push(
          ...validateJourney(input, journey, toAbsoluteMinute).filter(
            issue =>
              (issue.code === "CLOSED_DATE" || issue.code === "HOLIDAY_WORK") &&
              issue.date &&
              issue.date >= input.startDate &&
              issue.date <= input.endDate &&
              !excludedByWorkbook(issue.date),
          ),
        );
      }
    } catch {
      issues.push({
        code: "CIVIL_TIME_INVALID",
        severity: "ERROR",
        employeeId: assignment.employeeId,
        date: assignment.date,
        message: "Horário inválido na transição do fuso; confira as datas e os horários reais.",
      });
    }
  }
  const boundaryReservations = fixedBoundaryReservations(input);
  const assignmentsByEmployee = new Map<string, EscalaInput["assignments"]>();
  const reservationsByEmployee = new Map<string, EscalaInput["assignments"]>();
  for (const assignment of input.assignments) addEmployeeEntry(assignmentsByEmployee, assignment.employeeId, assignment);
  for (const reservation of boundaryReservations) addEmployeeEntry(reservationsByEmployee, reservation.employeeId, reservation);
  const days = dateRange(input.startDate, input.endDate);
  const weekByDate = new Map(days.map(day => [day, weekStart(day, input)]));
  const results = sortEmployees(input.employees).map(person =>
    validateEmployee(input, person, {
      current: assignmentsByEmployee.get(person.id) ?? [],
      journeys: journeysByEmployee.get(person.id) ?? [],
      reservations: reservationsByEmployee.get(person.id) ?? [],
      days,
      visible,
      weekByDate,
      enforceRestSpacing: !options.publishedSnapshot,
      enforceCutWeek: !options.publishedSnapshot,
      enforceSaturdayRest: options.solverProposal === true,
      allowMissingDays: options.solverProposal === true && input.generationMode === "HOURS_ONLY" && hasPreparedReducedClock(person),
      acceptLegacyWorkbookSundays: !options.solverProposal && options.workbookReview === true,
      restProtection,
    }),
  );
  issues.push(...results.flatMap(result => result.issues));
  if (input.simulation) {
    const evidencePending = new Set([
      "COMPENSATION_REQUIRED",
      "COLLECTIVE_AGREEMENT_REQUIRED",
      "HOLIDAY_WORK",
      "CCT_SUNDAY_CERTIFICATE",
      "CCT_HOLIDAY_CERTIFICATE",
      "CCT_NIGHT_CERTIFICATE",
    ]);
    for (const issue of issues) if (evidencePending.has(issue.code) && issue.severity === "ERROR") issue.severity = "PENDING";
  }
  for (const person of input.employees)
    if (person.planningEnabled !== false && person.simulationDailyMinutes !== undefined)
      issues.push({
        code: "SHORT_REFERENCE_PRESERVED",
        severity: "WARNING",
        employeeId: person.id,
        message: "Horário reduzido mantido. A sugestão automática ajusta as folgas. Alterações de horário são feitas manualmente ou por importação.",
      });
  const coverage = validateCoverage(input, undefined, input.scheduleWorkbookDates);
  issues.push(...coverage.issues);
  issues.push(...referenceExpiryNotice(input));
  const reviewedIssues = withoutCoverageAdvisories(referenceNotices(issues));
  return {
    valid: !reviewedIssues.some(issue => issue.severity === "ERROR"),
    readyToPublish: !reviewedIssues.some(issue => issue.severity !== "WARNING"),
    issues: reviewedIssues,
    summaries: results.map(result => result.summary),
    minimumCoverageMargin: coverage.minimumCoverageMargin,
    boundaryReservations,
  };
}

export function validateEscalaProposal(input: EscalaInput, restProtection?: RestProtection): EscalaValidation {
  return validateEscala(input, { solverProposal: true, restProtection });
}

/** Reading or publishing a saved draft evaluates the same legacy rests for every role. */
export function validateSavedEscala(input: EscalaInput, publishedSnapshot = false): EscalaValidation {
  return validateEscala(input, {
    publishedSnapshot,
    workbookReview: Boolean(input.scheduleWorkbookDates),
    restProtection: protectedRestFrom(input, "SAVED_REST"),
  });
}
