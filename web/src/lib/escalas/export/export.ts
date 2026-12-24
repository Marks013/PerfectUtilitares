import { decemberTransitionRestNotice, HOURS_WITHOUT_DAILY_SCHEDULE_LABEL } from "./export-labels";
import { operationalEscalaInput } from "../roster/eligibility";
import type { EscalaWorkspace } from "../types";
import { compareSectors, sortRestEntries, sortScheduleEntries, type EscalaDisplayOrder } from "../presentation/order";
import { escalaDateLabel, escalaDuration, type EscalaExportMode } from "../presentation/presentation";
import { compareDisplayRank, hourEntries, reportPeriod } from "./export-hour-rows";
import { lastChangeLine, latestClockOf, withoutSaturdayClock } from "../imports/latest-clock";
import { storeClosingLabel } from "../hours/store-hours";
import { operationalDates } from "../dates";
import { isHoursReferenceOnly } from "../hours/hours-reference";
import { planningWeekLabel } from "../calendar/planning-calendar";
import { SCHEDULE_WORKBOOK_CLOCK_METADATA, SCHEDULE_WORKBOOK_FORMAT, WORKBOOK_PAID_BREAK_MARKER } from "../workbook/schedule-workbook-contracts";
import { approvedHolidayRestCell, durationCell, spreadsheetText, writeWorkbook, type SpreadsheetCell, type Worksheet } from "./export-xlsx-writer";
import { vacationSuggestionSheets } from "./export-vacation-sheet";
import { trainingDayCode, workbookTraining, workbookTrainingClocks, type WorkbookIdentity } from "./export-training";
import {
  displayRank,
  exportDay,
  HOLIDAY_WORK_CATEGORY_LABELS,
  holidayWorkDurationLabel,
  mixed42ExportNotice,
  reportLegend,
  scheduleForExport,
  type EscalaExportView,
} from "./export-view";
export { exportEscalaPdf } from "./export-pdf";
export { escalaExportSource, HOLIDAY_WORK_CATEGORY_LABELS, holidayWorkDurationLabel, type EscalaExportView, type HolidayWorkReportRow } from "./export-view";

// Calendar columns: about 1.43 cm (54 px at 96 dpi), stored in OOXML units
// for the workbook's Normal style (Calibri 10, maximum digit width 7 px).
const calendarDayColumnWidth = 7.7109375;

export function exportEscalaXlsx(
  raw: EscalaWorkspace,
  mode: EscalaExportMode = "both",
  omittedHourShifts?: ReadonlySet<string>,
  order?: EscalaDisplayOrder,
  view?: EscalaExportView,
): Uint8Array {
  const workspace = { ...raw, input: operationalEscalaInput(raw.input) };
  const referencesOnly = view?.referencesOnly ?? isHoursReferenceOnly(workspace.input);
  if (referencesOnly) mode = "hours";
  const model = view?.model ?? scheduleForExport(workspace, omittedHourShifts);
  const rank = displayRank(workspace.input, order);
  const training = view ? undefined : workbookTraining(workspace.input, model.dates.length ? model.dates : operationalDates(workspace.input));
  const incoming = training?.incoming;
  const outgoing = training?.outgoing;
  const roster = model.restPeople.filter(({ employee, cells }) => {
    const away = outgoing?.get(employee.registration);
    return !away?.size || incoming?.has(employee.registration) || cells.some(cell => !cell.outside && cell.restCode !== "FV" && !away.has(cell.date));
  });
  const rosterRegistrations = new Set(roster.map(person => person.employee.registration));
  const hiddenLocals = new Set(model.restPeople.filter(({ employee }) => !rosterRegistrations.has(employee.registration)).map(({ employee }) => employee.id));
  const includeHoursSheet = mode === "hours" || Boolean(view && mode === "both");
  const hourly = includeHoursSheet
    ? (view?.hourly ??
      hourEntries(model, workspace.input, "xlsx", rank).filter(row => !hiddenLocals.has(row.employee.id) && (referencesOnly || !row.baseReferenceOnly)))
    : [];
  const weekly = hourly.some(row => row.application);
  const simulation =
    workspace.input.simulation && workspace.input.policy.allowShortMealSimulation ? " | Simulação: pausa de 15 min dispensada entre mais de 4h e até 6h" : "";
  const mixedNotice = referencesOnly ? "" : mixed42ExportNotice(workspace.input);
  const transitionNotice = referencesOnly ? "" : decemberTransitionRestNotice(workspace.input);
  const trainingNotice =
    incoming?.size || outgoing?.size ? "Treinamento não conta para a cobertura. Edite em Gerenciar realocação e baixe outra planilha depois de alterar." : "";
  const trainingCodes =
    incoming?.size || outgoing?.size
      ? ["FV", ...[...(incoming?.values() ?? [])].flatMap(({ days }) => [...days.values()].map(day => trainingDayCode[day.kind]))]
      : [];
  const legend = [reportLegend(model, true, trainingCodes), trainingNotice].filter(Boolean).join(" | ");
  const metadata = (title: string, description = ""): SpreadsheetCell[][] => [
    [model.branch],
    [
      `${title}. ${reportPeriod(model.period)}. ${view?.sources ?? `Jornada escolhida: ${workspace.input.defaultWeeklyHours}h. Revisão ${workspace.revision}. ${model.state}${simulation}`}`,
    ],
    [
      [
        ...(view ? [] : [`Fechamento da loja: ${storeClosingLabel(workspace.input)}`, `Semana: ${planningWeekLabel(workspace.input)}`]),
        model.calendarLabel,
        model.holidayNotes.length ? `* Feriados: ${model.holidayNotes.join("; ")}` : "",
        ...(view ? [] : [mixedNotice, transitionNotice]),
        description,
      ]
        .filter(Boolean)
        .join(" | "),
    ],
  ];
  const main = [
    ...metadata("Escala de folgas", view ? `${legend} | Relatório para consulta; não importar como escala mensal.` : `${legend} | ${SCHEDULE_WORKBOOK_FORMAT}`),
    [
      "Setor",
      "Matrícula",
      "Colaborador",
      "Cargo",
      "Horário proposto",
      ...model.dates.map(date => `${exportDay(date, workspace.input, view)}\n${escalaDateLabel(date).split(" ")[1]}`),
    ],
  ];
  const hours = [
    ...metadata(
      referencesOnly ? HOURS_WITHOUT_DAILY_SCHEDULE_LABEL : "Escala de horários",
      referencesOnly ? legend : ["Horários propostos por colaborador.", trainingNotice].filter(Boolean).join(" "),
    ),
    ["Setor", "Matrícula", "Colaborador", "Cargo", "Código", "Horário", "Intervalo", "Jornada diária", ...(weekly ? ["Aplicação nas semanas"] : [])],
  ];
  const clocks = new Map(
    workspace.input.shifts.map(shift => [
      shift.id,
      shift.segments
        .filter(segment => segment.kind === "WORK")
        .map(segment => `${escalaDuration(segment.start)}-${escalaDuration(segment.end)}`)
        .join(" / "),
    ]),
  );
  const restRows = [
    ...roster.map(person => ({ employee: person.employee, person })),
    ...[...(incoming?.values() ?? [])]
      .filter(({ employee }) => !rosterRegistrations.has(employee.registration))
      .map(({ employee }) => ({ employee, person: undefined })),
  ];
  const restPeople = rank
    ? restRows.sort((left, right) => compareSectors(left.employee.sector, right.employee.sector) || compareDisplayRank(rank, left, right))
    : sortRestEntries(restRows);
  let hasClockMetadata = false;
  for (const { employee, person } of restPeople) {
    const { cells = [], proposedVariants = [], hasUndatedWorkbookVariants, workbookProposedSchedule: reference = "" } = person ?? {};
    // Só o horário atual fica à vista; as datas de cada horário seguem nos dados ocultos para a reimportação.
    const latest = person && !hasUndatedWorkbookVariants && (view || reference.startsWith("Varia no mês: ")) ? latestClockOf(person) : undefined;
    const editable = view || hasUndatedWorkbookVariants ? [] : proposedVariants.filter(variant => !variant.importedReference);
    const clocksOf = (variants: typeof editable) => [...new Set(variants.map(({ shiftId }) => clocks.get(shiftId)).filter(Boolean))];
    const options = clocksOf(editable);
    // O horário de sábado fica fora da célula à vista; os dados ocultos o mantêm para a reimportação.
    const weekOnly = withoutSaturdayClock(proposedVariants);
    const period = view && weekOnly.length < proposedVariants.length ? [...new Set(weekOnly.map(variant => variant.schedule))].join("\n") : "";
    const display = latest
      ? [latest.schedule, lastChangeLine(latest.since)].join("\n")
      : clocksOf(withoutSaturdayClock(editable)).join("\n") || period || reference;
    const arrival = incoming?.get(employee.registration);
    const away = outgoing?.get(employee.registration);
    const trainingDates = model.dates.filter(date => arrival?.days.has(date) || away?.has(date));
    const trainingClock = arrival ? workbookTrainingClocks(arrival.days.values()) : "";
    const schedule = person
      ? [display, trainingClock ? `Treinamento: ${trainingClock}` : ""].filter(Boolean).join("\n")
      : trainingClock ||
        (arrival && [...arrival.days.values()].some(day => day.kind === "DUTY") ? "ENC — Sem horário fixo" : "Sem trabalho com horário neste período");
    const codes = model.dates.map((date, index) => {
      const day = arrival?.days.get(date);
      return day
        ? trainingDayCode[day.kind]
        : away?.has(date)
          ? "FV"
          : cells[index]?.approvedHolidayRest
            ? approvedHolidayRestCell
            : (cells[index]?.restCode ?? "FV");
    });
    const row = [employee.sector, employee.registration, employee.name, employee.role, schedule, ...codes];
    // A ordenação das colunas visíveis pode mover a linha sem mover os metadados.
    if (
      !view &&
      (trainingDates.length ||
        options.length > 1 ||
        (options.length === 1 && person?.employee.manualShiftOverrides?.length) ||
        reference.includes(WORKBOOK_PAID_BREAK_MARKER))
    ) {
      hasClockMetadata = true;
      row.push(
        SCHEDULE_WORKBOOK_CLOCK_METADATA +
          JSON.stringify({ registration: employee.registration, display, reference, ...(trainingDates.length ? { trainingDates } : {}) }),
      );
    }
    main.push(row);
  }
  const filterRows = main.length;
  const trainingHours = new Map(mode === "hours" ? incoming : undefined);
  const hoursRows: { employee: WorkbookIdentity; schedule: string; cells: SpreadsheetCell[] }[] = [];
  for (const row of hourly) {
    const { employee, schedule } = row;
    const identity = [employee.sector, employee.registration, employee.name, employee.role];
    const trainingDays = trainingHours.get(employee.registration)?.days;
    const trainingClock = trainingDays ? workbookTrainingClocks(trainingDays.values()) : "";
    trainingHours.delete(employee.registration);
    const shown = row.changedOn ? `${schedule}\n${lastChangeLine(row.changedOn)}` : schedule;
    hoursRows.push({
      employee,
      schedule,
      cells: [
        ...identity,
        row.code,
        trainingClock ? `${shown}\nTreinamento: ${trainingClock}` : shown,
        row.interval,
        durationCell(row.daily),
        ...(weekly ? [row.application] : []),
      ],
    });
  }
  for (const { employee, days } of trainingHours.values()) {
    const schedule = workbookTrainingClocks(days.values()) || "Sem trabalho com horário neste período";
    const durations = new Set([...days.values()].flatMap(day => (day.paidMinutes === undefined ? [] : [day.paidMinutes])));
    const [minutes] = durations;
    hoursRows.push({
      employee,
      schedule,
      cells: [
        employee.sector,
        employee.registration,
        employee.name,
        employee.role,
        "—",
        schedule,
        "Não informado",
        durations.size === 0 ? "Não apurada" : durations.size === 1 ? durationCell(escalaDuration(minutes)) : "Variável",
        ...(weekly ? [""] : []),
      ],
    });
  }
  const orderedHours = trainingHours.size
    ? rank
      ? hoursRows.sort((left, right) => compareSectors(left.employee.sector, right.employee.sector) || compareDisplayRank(rank, left, right))
      : sortScheduleEntries(hoursRows)
    : hoursRows;
  hours.push(...orderedHours.map(({ cells }) => cells));
  const exclusionRows = model.excluded.filter(({ employee }) => !incoming?.has(employee.registration));
  const excluded = [
    ...metadata("Colaboradores não incluídos", "Relação separada: não entram na grade nem na cobertura."),
    ["Situação", "Setor", "Matrícula", "Colaborador", "Cargo", "Motivo da não inclusão"],
  ];
  for (const { employee, code, reason } of exclusionRows) {
    excluded.push([code, employee.sector, employee.registration, employee.name, employee.role, reason]);
  }
  const sheets: Worksheet[] = [
    ...(mode !== "hours"
      ? [
          {
            name: "Escala",
            identityColumns: 5,
            rows: main,
            widths: [16, 10, 30, 22, 24, ...model.dates.map(() => calendarDayColumnWidth), ...(hasClockMetadata ? [1] : [])],
            grid: true,
            filterRows,
            hiddenLastColumn: hasClockMetadata,
          },
        ]
      : []),
    ...(includeHoursSheet
      ? [{ name: "Horarios", identityColumns: 4, rows: hours, widths: [16, 10, 30, 22, 10, 30, 22, 13, ...(weekly ? [32] : [])], grid: false }]
      : []),
    ...(exclusionRows.length ? [{ name: "Excluidos", identityColumns: 4, rows: excluded, widths: [9, 16, 11, 34, 25, 40], grid: false }] : []),
  ];
  if (view?.holidayWorkRows.length)
    sheets.push({
      name: "Trabalho em feriados",
      identityColumns: 3,
      grid: false,
      widths: [22, 12, 34, 16, 16, 20],
      rows: [
        ...metadata("Trabalho em feriado fechado", "Lançamentos separados da grade e da cobertura. Não é apuração da folha."),
        ["Setor", "Matrícula", "Nome", "Categoria", "Data", "Horas trabalhadas"],
        ...view.holidayWorkRows.map(({ employee, category, date, workedMinutes }) => [
          employee.sector,
          employee.registration,
          employee.name,
          HOLIDAY_WORK_CATEGORY_LABELS[category],
          reportPeriod(date),
          durationCell(holidayWorkDurationLabel(workedMinutes)),
        ]),
      ],
    });
  // A sugestão de férias acompanha só a planilha que volta pela importação.
  const vacation =
    !view && mode !== "hours"
      ? vacationSuggestionSheets(
          workspace.input,
          model.dates,
          model.branch,
          main.slice(4, filterRows).map(([sector, registration, name, role, , ...cells]) => ({
            sector: String(sector),
            registration: String(registration),
            name: String(name),
            role: String(role),
            codes: cells.slice(0, model.dates.length).map(spreadsheetText),
          })),
        )
      : undefined;
  return writeWorkbook(sheets, vacation);
}
