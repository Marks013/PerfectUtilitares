import { buildCoverageReport } from "./coverage-report";
import type { CoverageReport, OperationalAnalysis } from "./coverage-report-contracts";
import { analyzeOperational } from "../staffing/operational-analysis";
import { buildCoveragePresence } from "../staffing/coverage-presence";
import { dayOfWeek, weekStart } from "../dates";
import { applyRestEligibility, operationalEscalaInput } from "../roster/eligibility";
import { EscalaError } from "../errors";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import { sortScheduleEntries } from "../presentation/order";
import { buildEscalaPresentation, escalaDuration } from "../presentation/presentation";
import { operationalReportOptionsSchema, validateOperationalReportSelection, type OperationalReportOptions } from "./operational-report-contracts";
import { operationalReportContext } from "./operational-report-context";
import { buildOperationalCoverageMaps, type OperationalClockBand } from "../staffing/operational-coverage-map";
import type { EscalaInput, EscalaWorkspace } from "../types";
import { planningWeekLabel, planningWeekStartsOn } from "../calendar/planning-calendar";

export { operationalReportContext } from "./operational-report-context";

/** Zero targets are not gaps. Keep one informative row only when no positive ruler exists. */
export function coverageReportRows(report: CoverageReport | null): CoverageReport["rows"] {
  if (!report) return [];
  const sectors = new Map<string, { hasReference: boolean; fallback: CoverageReport["rows"][number] }>();
  const keep = (row: CoverageReport["rows"][number]) => row.requiredPersonMinutes === null || row.requiredPersonMinutes > 0;
  for (const row of report.rows) {
    const sector = sectors.get(row.sector);
    if (!sector) sectors.set(row.sector, { hasReference: keep(row), fallback: row });
    else {
      sector.hasReference ||= keep(row);
      if (sector.fallback.status !== "UNKNOWN" && row.status === "UNKNOWN") sector.fallback = row;
    }
  }
  return report.rows.filter(row => {
    const sector = sectors.get(row.sector);
    return sector?.hasReference ? keep(row) : row === sector?.fallback;
  });
}

/** Describes observations at the peak; deliberately does not infer cause or propose moving people. */
export function coverageObservation(row: CoverageReport["rows"][number]): string {
  if (row.requiredPersonMinutes === 0) return row.status === "UNKNOWN" ? "Sem referência positiva; dados incompletos" : "Sem referência positiva";
  if (!row.peak) return row.status === "UNKNOWN" ? "Dados incompletos" : row.status === "NO_REFERENCE" ? "Sem referência positiva" : "Referência atendida";
  const peak = row.peak,
    facts: string[] = [];
  if (peak.roleMissing > peak.sectorMissing) {
    const role = peak.limitingRoles.length === 1 ? peak.limitingRoles[0] : null;
    facts.push(
      role ? `Função limitante: ${role.role} (referência ${role.required}; previstas ${role.present})` : `Limite por função (${peak.limitingRoles.length})`,
    );
  }
  if (peak.observed) {
    facts.push(
      `Pausa: ${peak.observed.pause}`,
      `OFF: ${peak.observed.off}`,
      `Afastados: ${peak.observed.absence}`,
      `Sem relógio: ${peak.observed.workWithoutClock + peak.observed.duty}`,
    );
  } else facts.push("Observação não apurada");
  if (peak.afterConfiguredClosing) facts.push("Após fechamento configurado");
  return facts.join("; ");
}

export type OperationalPresenceRow = {
  employeeId: string;
  sector: string;
  label: string;
  role: string;
  state: string;
  segments: OperationalClockBand[];
};

type OperationalReportSlice = { dates: readonly string[]; encOnly: boolean };

function mapPresenceBands(input: EscalaInput, date: string, sectors: readonly string[]) {
  const byEmployee = new Map<string, OperationalClockBand[]>();
  const validShifts = input.shifts.filter(
    shift =>
      shift.segments.length &&
      shift.segments.every(
        segment => Number.isInteger(segment.start) && Number.isInteger(segment.end) && segment.start >= 0 && segment.end <= 2880 && segment.end > segment.start,
      ),
  );
  for (const kind of ["WORK", "BREAK", "PAID_BREAK"] as const) {
    const shifts = validShifts.map(shift => ({
      ...shift,
      segments: shift.segments.map(segment => ({ ...segment, kind: segment.kind === kind ? ("WORK" as const) : ("BREAK" as const) })),
    }));
    const index = buildCoveragePresence({ ...input, shifts });
    for (const sector of sectors)
      for (const { start, end, employee } of index.get(`${date}\0${sector}`) ?? []) {
        const band = { start, end, kind };
        const bands = byEmployee.get(employee.id);
        if (bands) bands.push(band);
        else byEmployee.set(employee.id, [band]);
      }
  }
  return byEmployee;
}

export function buildOperationalReport(workspace: EscalaWorkspace, rawOptions: OperationalReportOptions, slice?: OperationalReportSlice) {
  const options = operationalReportOptionsSchema.parse(rawOptions),
    context = operationalReportContext(workspace);
  const issues = validateOperationalReportSelection(options, context).filter(issue => !slice || issue.field !== "sectors"); // A sector may belong to just one source in the cycle.
  if (issues.length)
    throw new EscalaError(
      issues.some(issue => issue.field === "revision") ? 409 : 400,
      "ESCALA_INVALID_OPERATIONAL_SELECTION",
      issues.map(issue => issue.message).join(". "),
    );
  const operational = operationalEscalaInput(workspace.input);
  const employees = operational.employees.map(applyRestEligibility);
  const scopedPeople = slice
    ? employees.filter(person => slice.dates.some(day => person.activeFrom <= day && (!person.activeUntil || person.activeUntil >= day)))
    : employees;
  const input = {
    ...operational,
    employees: slice?.encOnly
      ? scopedPeople.filter(person => effectiveScheduleMode(person) === "UNTIMED").map(person => ({ ...person, scheduleMode: "UNTIMED" as const }))
      : employees,
  };
  const referencesOnly = !context.hasRoster;
  const sectors = context.sectors.filter(sector => !options.sectors.length || options.sectors.includes(sector));
  const selected = new Set(sectors);
  const coverageDay = !referencesOnly && options.sections.includes("coverage-map") ? options.date : undefined;
  const coverageMap = coverageDay ? buildOperationalCoverageMaps(workspace.input, coverageDay, sectors) : null;
  // A reference-only view never turns configured clocks into attendance, in any generation mode.
  // The canonical roster can be valid even if the selected dates or cohort contain no clocked work.
  const rosterInput = slice && !referencesOnly && input.generationMode === "HOURS_ONLY" ? { ...input, generationMode: "DAYS_AND_HOURS" as const } : input;
  const presentationInput = slice
    ? { ...rosterInput, employees: slice.encOnly ? input.employees : scopedPeople, scheduleWorkbookDates: [...slice.dates] }
    : input;
  const presentation = buildEscalaPresentation({
    ...workspace,
    input: referencesOnly
      ? { ...presentationInput, generationMode: "HOURS_ONLY", assignments: input.assignments.filter(day => day.kind === "ABSENCE" || day.kind === "HOLIDAY") }
      : presentationInput,
  });
  const reportPeople = options.sections.some(section => section === "journeys" || section === "variants")
    ? [...new Map([...presentation.people, ...presentation.hoursPeople].map(person => [person.employee.id, person])).values()]
    : presentation.people;
  const people = sortScheduleEntries(
    reportPeople
      .filter(person => selected.has(person.employee.sector))
      .map(person => ({ person, employee: person.employee, schedule: person.proposedSchedule })),
  ).map(row => row.person);
  const empty: OperationalAnalysis = {
    status: "UNAVAILABLE",
    branchCode: input.branchCode,
    visibleMonth: context.visibleMonth,
    dates: [],
    omittedDates: [],
    technicalPeriod: { startDate: input.startDate, endDate: input.endDate },
    limitations: ["NO_ROSTER_OR_SECTION_NOT_SELECTED"],
    days: [],
  };
  const operations =
    !referencesOnly && options.sections.some(section => section === "summary" || section === "presence")
      ? analyzeOperational(
          rosterInput,
          slice
            ? {
                dates: options.date && !options.sections.includes("summary") ? [options.date] : slice.dates,
                details: options.sections.includes("presence") && !coverageMap,
              }
            : coverageMap
              ? {
                  ...(options.sections.includes("summary") || !coverageDay ? {} : { dates: [coverageDay] }),
                }
              : { details: options.sections.includes("presence") },
        )
      : empty;
  const coverage =
    !referencesOnly && options.sections.includes("coverage")
      ? buildCoverageReport(input, input, {
          referenceOrigin: "PERSISTED",
          dates: options.date ? [options.date] : (slice?.dates ?? input.scheduleWorkbookDates),
          context: { revision: workspace.revision, kind: "SAVED" },
        })
      : null;
  const coverageDates = new Set(coverage?.context.dates ?? []);
  const targeted = new Set(input.demands.filter(demand => coverageDates.has(demand.date)).map(demand => demand.sector));
  const presence: OperationalPresenceRow[] = [];
  if (!referencesOnly && options.sections.includes("presence") && options.date) {
    const date = options.date;
    const employees = new Map(input.employees.map(person => [person.id, person]));
    const records = new Map<string, (typeof input.assignments)[number]>();
    for (const person of input.employees)
      for (const record of [...(person.planningHistory ?? []), ...person.history, ...(person.planningFuture ?? [])])
        records.set(`${record.date}\0${record.employeeId}`, record);
    for (const record of input.assignments) records.set(`${record.date}\0${record.employeeId}`, record);
    const clockBands = coverageMap?.bands ?? mapPresenceBands(input, date, sectors);
    for (const person of people) {
      const employee = employees.get(person.employee.id);
      if (!employee || employee.planningEnabled === false) continue;
      const cell = person.cells.find(cell => cell.date === date);
      const duty = records.get(`${date}\0${employee.id}`)?.kind === "DUTY";
      const segments = duty || employee.scheduleMode === "UNTIMED" || employee.scheduleMode === "MISSING" ? [] : (clockBands.get(employee.id) ?? []);
      presence.push({
        employeeId: employee.id,
        sector: employee.sector,
        label: `${employee.registration} - ${employee.name}`,
        role: employee.role,
        state: duty ? "Plantão (PL), sem horário informado" : (cell?.description ?? "Sem atribuição"),
        segments: segments.sort((a, b) => a.start - b.start || a.end - b.end),
      });
    }
  }
  const assignments = new Map(input.assignments.map(day => [`${day.employeeId}\0${day.date}`, day]));
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const calendarPeople = referencesOnly
    ? []
    : people
        .filter(person => person.employee.planningEnabled !== false)
        .map(person => {
          const cells = person.cells.map(cell => {
            const assignment = assignments.get(`${person.employee.id}\0${cell.date}`);
            const included = !cell.outside && cell.code !== "X";
            const kind = included ? (assignment?.kind ?? null) : null;
            const shift = kind === "WORK" && cell.shiftId ? shifts.get(cell.shiftId) : undefined;
            const validClock =
              !!shift?.segments.length &&
              shift.segments.every(
                segment =>
                  Number.isInteger(segment.start) && Number.isInteger(segment.end) && segment.start >= 0 && segment.end <= 2880 && segment.end > segment.start,
              );
            const code =
              kind === "OFF"
                ? person.employee.offMode !== "VARIABLE" && person.employee.fixedOffDays.includes(dayOfWeek(cell.date))
                  ? "FF"
                  : "FM"
                : kind === "DUTY"
                  ? "PL"
                  : kind === "WORK" && !validClock
                    ? (slice ? effectiveScheduleMode(person.employee) : person.employee.scheduleMode) === "UNTIMED"
                      ? "ENC"
                      : "SH"
                    : cell.code;
            return {
              date: cell.date,
              code,
              kind,
              ...(cell.outside ? { outside: true as const } : {}),
              timedWorkMinutes: validClock ? shift.segments.reduce((sum, segment) => sum + (segment.kind === "WORK" ? segment.end - segment.start : 0), 0) : 0,
            };
          });
          const count = (predicate: (cell: (typeof cells)[number]) => boolean) => cells.filter(predicate).length;
          return {
            employeeId: person.employee.id,
            fixedOffDays: person.employee.offMode === "VARIABLE" ? [] : [...person.employee.fixedOffDays],
            cells,
            totals: {
              sundayOff: count(cell => cell.kind === "OFF" && dayOfWeek(cell.date) === 6),
              saturdayOff: count(cell => cell.kind === "OFF" && dayOfWeek(cell.date) === 5),
              worked: count(cell => cell.kind === "WORK" || cell.kind === "DUTY"),
              duty: count(cell => cell.kind === "DUTY"),
              unassigned: count(cell => cell.code === "NP"),
              unknownSundays: count(cell => cell.code === "NP" && dayOfWeek(cell.date) === 6),
              unknownSaturdays: count(cell => cell.code === "NP" && dayOfWeek(cell.date) === 5),
              absence: count(cell => cell.kind === "ABSENCE"),
              holiday: count(cell => cell.kind === "HOLIDAY"),
              timedWorkMinutes: cells.reduce((sum, cell) => sum + cell.timedWorkMinutes, 0),
            },
          };
        });
  const dates = referencesOnly ? [] : presentation.dates;
  const restOmissions = new Set(workspace.workforce?.openEndedAbsenceEmployeeIds);
  const dailyCounts = new Map(
    dates.map(date => [
      date,
      {
        knownWorking: 0,
        duty: 0,
        knownOff: 0,
        absence: 0,
        holiday: 0,
        withoutClock: 0,
        unassigned: 0,
      },
    ]),
  );
  // Omit only named rest rows; daily totals still represent the full selected roster.
  for (const person of calendarPeople)
    for (const cell of person.cells) {
      const counts = dailyCounts.get(cell.date);
      if (!counts) continue;
      if (cell.kind === "WORK" || cell.kind === "DUTY") counts.knownWorking++;
      if (cell.kind === "DUTY") counts.duty++;
      if (cell.kind === "OFF") counts.knownOff++;
      if (cell.kind === "ABSENCE") counts.absence++;
      if (cell.kind === "HOLIDAY") counts.holiday++;
      if (cell.code === "ENC" || cell.code === "SH") counts.withoutClock++;
      if (cell.code === "NP") counts.unassigned++;
    }
  const calendar = {
    people: calendarPeople.filter(row => !restOmissions.has(row.employeeId)),
    weeks: [...new Set(dates.map(date => weekStart(date, input)))].map(start => ({ start, dates: dates.filter(date => weekStart(date, input) === start) })),
    days: [...dailyCounts].map(([date, counts]) => ({
      date,
      ...counts,
      working: counts.unassigned ? null : counts.knownWorking,
      off: counts.unassigned ? null : counts.knownOff,
      // Demands are simultaneous interval constraints, never distinct people per civil day.
      minimum: null,
      balance: null,
    })),
  };
  const points = [...new Set([0, 1440, ...presence.flatMap(row => row.segments.flatMap(segment => [segment.start, segment.end]))])].sort((a, b) => a - b);
  const presenceWindows = presence.length
    ? points.slice(0, -1).map((start, index) => ({
        start,
        end: points[index + 1],
        present: presence.filter(row => row.segments.some(segment => segment.kind === "WORK" && segment.start <= start && segment.end > start)).length,
        pause: presence.filter(
          row =>
            row.segments.some(segment => segment.kind !== "WORK" && segment.start <= start && segment.end > start) &&
            !row.segments.some(segment => segment.kind === "WORK" && segment.start <= start && segment.end > start),
        ).length,
      }))
    : [];
  const presenceByEmployee = new Map(presence.map(row => [row.employeeId, row]));
  const orderedPresence = sortScheduleEntries(
    people.flatMap(person => {
      const row = presenceByEmployee.get(person.employee.id);
      return row
        ? [
            {
              employee: person.employee,
              row,
              schedule: row.segments
                .filter(segment => segment.kind === "WORK")
                .map(segment => `${escalaDuration(segment.start)}-${escalaDuration(segment.end)}`)
                .join(" / "),
            },
          ]
        : [];
    }),
  ).map(entry => entry.row);
  return {
    options,
    referencesOnly,
    branch: presentation.branch,
    revision: workspace.revision,
    status: presentation.state,
    coverageMaps: coverageMap?.maps ?? [],
    planningWeekStartsOn: planningWeekStartsOn(input),
    planningWeekLabel: planningWeekLabel(input),
    workspaceId: workspace.id,
    updatedAt: workspace.updatedAt,
    period: presentation.period,
    calendar,
    presenceWindows,
    dates: referencesOnly ? [] : presentation.dates,
    sectors,
    people,
    excluded: presentation.excluded.filter(row => selected.has(row.employee.sector)),
    operations: { ...operations, days: operations.days.filter(day => selected.has(day.sector)) },
    coverage: coverage ? { ...coverage, rows: coverage.rows.filter(row => selected.has(row.sector) && targeted.has(row.sector)) } : null,
    presence: orderedPresence,
  };
}
export type OperationalReportModel = ReturnType<typeof buildOperationalReport>;
