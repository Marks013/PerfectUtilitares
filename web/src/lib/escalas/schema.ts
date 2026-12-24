import { z } from "zod";
import { fixedRestConfigurationError } from "./rest/fixed-rest";
import { isPlanningClosedHoliday } from "./calendar/calendar";
import { addDays, dateRange, isDate, monthBounds, visibleDates } from "./dates";
import { canonicalBranchCode } from "./branch/branch-code";
import { branchProfileSchema } from "./branch/branch-profile";
import { hasLegacyReducedExclusion } from "./roster/eligibility";
import { isDecember2026Cutover, planningWeeks } from "./calendar/planning-calendar";
import { escalaAbsenceReasons } from "./types";
import { PAYROLL_REFERENCE_MAX_CODE } from "./shift-catalog/domain";

import { manualCatalogShift } from "./shift-catalog/manual-override";
const identifier = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[\p{L}\p{N}_.:-]+$/u, "Identificador inválido");
const label = z.string().trim().min(1).max(160);
const date = z.string().refine(isDate, "Informe uma data real no formato AAAA-MM-DD, entre 1900 e 2099");
const planningDate = date.refine(value => value >= "2000-01-01", "O período de planejamento deve estar entre 2000 e 2099");
const weeklyHours = z.union([z.literal(40), z.literal(42), z.literal(44)]);
const days = z
  .array(z.number().int().min(0).max(6))
  .max(7)
  .refine(value => new Set(value).size === value.length, "Dias duplicados");

const assignment = z
  .strictObject({
    employeeId: identifier,
    date,
    kind: z.enum(["WORK", "DUTY", "OFF", "ABSENCE", "HOLIDAY"]),
    shiftId: identifier.optional(),
    locked: z.boolean().optional(),
    absenceSource: z.literal("MANUAL").optional(),
    absenceReason: z.enum(escalaAbsenceReasons).optional(),
    monthlyCarry: z.literal(true).optional(),
    carriedHolidayRest: z.literal(true).optional(),
    holidayRestApproved: z.literal(true).optional(),
  })
  .superRefine((value, context) => {
    if ((value.kind === "WORK") !== (value.shiftId !== undefined)) {
      context.addIssue({ code: "custom", path: ["shiftId"], message: "Somente trabalho deve ter um turno, e todo trabalho exige turno" });
    }
    if (value.absenceSource && value.kind !== "ABSENCE") {
      context.addIssue({ code: "custom", path: ["absenceSource"], message: "A origem manual exige afastamento" });
    }
    if (value.absenceReason && value.kind !== "ABSENCE") {
      context.addIssue({ code: "custom", path: ["absenceReason"], message: "O motivo exige uma marcação de afastamento" });
    }
    if (value.carriedHolidayRest && ((value.kind !== "OFF" && value.kind !== "HOLIDAY") || !value.monthlyCarry)) {
      context.addIssue({ code: "custom", path: ["carriedHolidayRest"], message: "A coincidência com feriado exige uma folga herdada" });
    }
    if (value.monthlyCarry && value.kind === "ABSENCE") {
      context.addIssue({ code: "custom", path: ["monthlyCarry"], message: "Afastamentos não são herdados da escala anterior" });
    }
    if (value.holidayRestApproved && value.kind !== "HOLIDAY") {
      context.addIssue({ code: "custom", path: ["holidayRestApproved"], message: "A exceção individual exige um feriado fechado." });
    }
  });

const shift = z
  .strictObject({
    id: identifier,
    name: label,
    segments: z
      .array(
        z.strictObject({
          start: z.number().int().min(0).max(2879),
          end: z.number().int().min(1).max(2880),
          kind: z.enum(["WORK", "PAID_BREAK", "BREAK"]),
        }),
      )
      .min(1)
      .max(12),
  })
  .superRefine((value, context) => {
    let previousEnd = -1;
    let paid = 0;
    for (const [index, segment] of value.segments.entries()) {
      if (segment.end <= segment.start || (index > 0 && segment.start !== previousEnd)) {
        context.addIssue({ code: "custom", path: ["segments", index], message: "Períodos devem ser positivos, consecutivos e sem lacunas ou sobreposição" });
      }
      if (segment.kind !== "BREAK") paid += segment.end - segment.start;
      previousEnd = segment.end;
    }
    if (value.segments[0].start >= 1440 || paid <= 0 || paid > 600 || previousEnd - value.segments[0].start > 1080) {
      context.addIssue({ code: "custom", path: ["segments"], message: "Turno deve conter até 10 horas computáveis e amplitude de até 18 horas" });
    }
    if (value.segments[0].kind === "BREAK" || value.segments.at(-1)?.kind === "BREAK") {
      context.addIssue({
        code: "custom",
        path: ["segments"],
        message: "Intervalos não remunerados devem ficar entre períodos de trabalho ou presença remunerada",
      });
    }
  });

const manualShiftOverride = z
  .strictObject({
    catalogCode: z.union([z.number().int().min(1500).max(2_000_000_000), z.number().int().min(1).max(PAYROLL_REFERENCE_MAX_CODE)]).nullable(),
    shiftId: identifier,
    markings: z.tuple([z.string().max(5), z.string().max(5), z.string().max(5), z.string().max(5)]),
    effectiveFrom: date,
    effectiveUntil: date,
    continues: z.literal(true).optional(),
  })
  .superRefine((value, context) => {
    if (value.effectiveUntil < value.effectiveFrom) context.addIssue({ code: "custom", path: ["effectiveUntil"], message: "Vigência manual invertida" });
    if (value.catalogCode === null && value.continues)
      context.addIssue({ code: "custom", path: ["continues"], message: "Horário local exige vigência limitada a este planejamento" });
    try {
      manualCatalogShift(value);
    } catch {
      context.addIssue({ code: "custom", path: ["markings"], message: "Marcações manuais inválidas" });
    }
  });

export const escalaEmployeeSchema = z
  .strictObject({
    id: identifier,
    registration: label,
    name: label,
    sex: z.enum(["M", "F"]).optional(),
    sector: z.string().trim().max(160),
    role: z.string().trim().max(160),
    weeklyHours,
    leadership: z
      .strictObject({
        role: z.enum(["SECTOR", "BRANCH", "NONE"]),
        source: z.enum(["INFERRED", "MANUAL"]),
        sectors: z
          .array(label)
          .max(250)
          .refine(values => new Set(values).size === values.length, "Setores de responsabilidade duplicados"),
      })
      .refine(value => value.role !== "NONE" || value.sectors.length === 0, "Sem liderança não deve conter setores de responsabilidade")
      .optional(),
    weeklyHoursMode: z.enum(["BRANCH", "INDIVIDUAL"]).optional(),
    journey: z.enum(["40H", "35H", "24H"]).optional(),
    simulationDailyMinutes: z.number().int().min(1).max(600).optional(),
    shiftIds: z.array(identifier).max(12),
    activeFrom: z.union([date, z.literal("")]),
    activeUntil: date.optional(),
    originalShiftIds: z
      .array(identifier)
      .min(1)
      .max(12)
      .refine(ids => new Set(ids).size === ids.length, "Referências de horários duplicadas")
      .optional(),
    fixedImportedShiftId: identifier.optional(),
    planningEnabled: z.boolean().optional(),
    scheduleMode: z.enum(["TIMED", "MISSING", "UNTIMED"]).optional(),
    manualShiftOverrides: z.array(manualShiftOverride).min(1).max(12).optional(),
    manualShiftBaseIds: z
      .array(identifier)
      .min(1)
      .max(12)
      .refine(ids => new Set(ids).size === ids.length, "Referências base duplicadas")
      .optional(),
    manualShiftByDate: z
      .record(date, identifier)
      .refine(map => Object.keys(map).length <= 42, "Vigência manual excede o horizonte")
      .optional(),
    planningExclusionReason: z.string().trim().max(240).optional(),
    sourceSchedule: z
      .strictObject({
        report: z.literal("FPRE136"),
        code: z.string().trim().max(40),
        description: z.string().trim().max(180),
        weekday: z.string().trim().max(180),
        saturday: z.string().trim().max(180),
      })
      .optional(),
    offMode: z.enum(["VARIABLE", "MIXED", "FIXED"]),
    fixedOffDays: days,
    fixedRestSlots: z
      .tuple([
        z.strictObject({ enabled: z.boolean(), weekday: z.number().int().min(0).max(6).nullable() }),
        z.strictObject({ enabled: z.boolean(), weekday: z.number().int().min(0).max(6).nullable() }),
      ])
      .optional(),
    offPattern: z.enum(["ANY", "CONSECUTIVE", "PREFER_CONSECUTIVE"]),
    maxConsecutiveSundays: z.union([z.literal(1), z.literal(2)]),
    preferredOffDays: days,
    allowTwoConsecutiveSundays: z.boolean().optional(),
    holidayRestStanding: z.boolean().optional(),
    sundayRestRule: z.enum(["PROTECTIVE", "UNREVIEWED", "CLT_386", "COMMERCE"]).optional(),
    historyKnown: z.boolean(),
    history: z.array(assignment).max(56),
    planningHistory: z.array(assignment).max(56).optional(),
    planningFuture: z.array(assignment).max(21).optional(),
  })
  .superRefine((value, context) => {
    const configurationError = fixedRestConfigurationError(value);
    if (configurationError) context.addIssue({ code: "custom", path: ["fixedRestSlots"], message: configurationError });
    const expected = { VARIABLE: 0, MIXED: 1, FIXED: 2 }[value.offMode];
    if (value.fixedOffDays.length !== expected)
      context.addIssue({ code: "custom", path: ["fixedOffDays"], message: `Este modo exige ${expected} dia(s) fixo(s)` });
    if (value.activeUntil && value.activeUntil < value.activeFrom)
      context.addIssue({ code: "custom", path: ["activeUntil"], message: "Desligamento anterior à admissão" });
    if (new Set(value.shiftIds).size !== value.shiftIds.length) context.addIssue({ code: "custom", path: ["shiftIds"], message: "Turnos duplicados" });
  });

const policy = z
  .strictObject({
    source: z.string().trim().max(1000),
    validFrom: date,
    validUntil: date,
    reviewed: z.boolean(),
    reviewedBy: z.string().trim().max(160),
    weeklyLimit: weeklyHours,
    dailyLimitMinutes: z.number().int().min(1).max(600),
    compensationAuthorized: z.boolean(),
    normativeProfile: z.enum(["CUSTOM", "SINDECOMU_SUPERMARKETS_2026_2027"]).optional(),
    planningProfile: z.literal("FIXED_WEEKEND_ENTRY_ONLY").optional(),
    transitionWeekAccepted: z.boolean().optional(),
    allowSingleRestDec2026Transition: z.boolean().optional(),
    coverageReview: z.enum(["SUGGESTED", "CONFIRMED"]).optional(),
    collectiveAgreement: z
      .strictObject({
        source: z.string().trim().max(1000),
        validFrom: z.union([date, z.literal("")]),
        validUntil: z.union([date, z.literal("")]),
        reviewedBy: z.string().trim().max(160),
        reviewed: z.boolean(),
      })
      .refine(value => !value.validFrom || !value.validUntil || value.validUntil >= value.validFrom, "Vigência do acordo inválida")
      .optional(),
    mealIntervalAgreement: z
      .strictObject({
        source: z.string().trim().max(1000),
        validFrom: z.union([date, z.literal("")]),
        validUntil: z.union([date, z.literal("")]),
        reviewedBy: z.string().trim().max(160),
        reviewed: z.boolean(),
        maximumMinutes: z.number().int().min(121).max(360),
      })
      .refine(value => !value.validFrom || !value.validUntil || value.validUntil >= value.validFrom, "Vigência do acordo de intervalo inválida")
      .optional(),
    operationalCertificate: z
      .strictObject({
        identifier: z.string().trim().max(160),
        validFrom: z.union([date, z.literal("")]),
        validUntil: z.union([date, z.literal("")]),
        reviewedBy: z.string().trim().max(160),
        reviewed: z.boolean(),
        sundays: z.boolean(),
        holidays: z.boolean(),
        after20: z.boolean(),
      })
      .refine(value => !value.validFrom || !value.validUntil || value.validUntil >= value.validFrom, "Vigência da certidão inválida")
      .optional(),
    minInterShiftMinutes: z.number().int().min(660).max(1440),
    minWeeklyRestMinutes: z.number().int().min(2100).max(4320),
    minMealMinutes: z.number().int().min(30).max(180),
    // Six remains readable for legacy records; generation and validation always cap the model at five.
    maxConsecutiveWorkDays: z.number().int().min(1).max(6),
    allowShortMealSimulation: z.boolean().optional(),
    limitContinuousWorkBlocks: z.boolean().default(false),
    closedDates: z.array(date).max(100),
    holidayDates: z.array(date).max(100),
    calendarMode: z.enum(["LOCAL", "MANUAL"]).optional(),
    calendarProvenance: z
      .strictObject({
        version: z.string().max(60),
        municipality: z.enum(["UMUARAMA", "ICARAIMA"]),
        dates: z.array(date).max(100),
        closedDates: z.array(date).max(100),
      })
      .optional(),
    paidHolidayDates: z.array(date).max(100).optional(),
    authorizedHolidayDates: z.array(date).max(100),
    holidayRestAllowed: z.boolean(),
    nightWorkReviewed: z.boolean(),
  })
  .superRefine((value, context) => {
    if (value.validUntil < value.validFrom) context.addIssue({ code: "custom", path: ["validUntil"], message: "Fim de vigência anterior ao início" });
    if (value.paidHolidayDates?.some(day => !isPlanningClosedHoliday(day)))
      context.addIssue({
        code: "custom",
        path: ["paidHolidayDates"],
        message: "Feriado fechado automático só pode ser Ano Novo, Dia do Trabalhador ou Natal. Outros fechamentos não criam abono de jornada.",
      });
    if (value.paidHolidayDates?.some(day => !value.closedDates.includes(day) || !value.holidayDates.includes(day)))
      context.addIssue({ code: "custom", path: ["paidHolidayDates"], message: "Feriado fechado deve constar no calendário e nos fechamentos" });
    if (value.authorizedHolidayDates.some(day => !value.holidayDates.includes(day)))
      context.addIssue({ code: "custom", path: ["authorizedHolidayDates"], message: "Autorizações devem corresponder a feriados cadastrados" });
  });

export const escalaInputSchema = z
  .strictObject({
    trainingTransfers: z
      .array(
        z.strictObject({
          id: identifier,
          direction: z.enum(["OUTBOUND", "INBOUND"]),
          peerWorkspaceId: identifier,
          peerBranchCode: label.transform(canonicalBranchCode),
          employeeId: identifier,
          registration: label,
          employeeName: label,
          startDate: planningDate,
          endDate: planningDate,
          days: z
            .array(
              z.strictObject({
                date: planningDate,
                kind: z.enum(["WORK", "DUTY", "OFF", "HOLIDAY"]),
                clockLabel: z.string().min(1).max(160).optional(),
                paidMinutes: z.number().int().min(1).max(1440).optional(),
                overnight: z.literal(true).optional(),
                previousLocked: z.boolean().optional(),
              }),
            )
            .min(1)
            .max(42),
        }),
      )
      .max(250)
      .optional(),
    planningWeekStartsOn: z.enum(["MONDAY", "SUNDAY"]).optional(),
    planningCalendarSource: z.strictObject({ workspaceId: identifier, revision: z.number().int().min(1).max(2_000_000_000) }).optional(),
    simulation: z.boolean().optional(),
    generationMode: z.enum(["REST_ONLY", "DAYS_AND_HOURS", "HOURS_ONLY"]).optional(),
    needsRegeneration: z.boolean().optional(),
    generationBasis: z
      .string()
      .regex(/^generation-v1:[a-f0-9]{16}$/)
      .optional(),
    coverageBasis: z
      .string()
      .regex(/^coverage-v\d+:[a-f0-9]{16}$/)
      .max(48)
      .optional(),
    storeClosingMinutes: z.number().int().min(1).max(1440).optional(),
    schemaVersion: z.literal(1),
    branchCode: label.transform(canonicalBranchCode),
    branchName: label,
    branchProfile: branchProfileSchema.optional(),
    startDate: planningDate,
    endDate: planningDate,
    restRulesVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
    visibleMonth: z
      .string()
      .regex(/^20\d{2}-(0[1-9]|1[0-2])$/)
      .optional(),
    periodMode: z.literal("PAYROLL_21_20").optional(),
    scheduleWorkbookDates: z.array(date).min(1).max(42).optional(),
    scheduleWorkbookLegacyPrefixOmitted: z.literal(true).optional(),
    defaultWeeklyHours: weeklyHours,
    timeZone: z.literal("America/Sao_Paulo"),
    policy,
    mixed42Sectors: z
      .array(label)
      .max(250)
      .refine(sectors => new Set(sectors).size === sectors.length, "Setores duplicados na jornada mista")
      .optional(),
    movementPriorities: z
      .array(
        z
          .strictObject({ startDate: date, endDate: date, sector: label.optional(), level: z.enum(["LOW", "NORMAL", "HIGH"]) })
          .refine(value => value.endDate >= value.startDate, "Fim da prioridade anterior ao início"),
      )
      .max(250)
      .optional(),
    employees: z.array(escalaEmployeeSchema).max(250),
    shifts: z.array(shift).max(120),
    demands: z
      .array(
        z.strictObject({
          id: identifier,
          date,
          sector: label,
          role: label.optional(),
          start: z.number().int().min(0).max(1439),
          end: z.number().int().min(1).max(1440),
          minimum: z.number().int().min(0).max(250),
          estimated: z.boolean().optional(),
        }),
      )
      .max(12000),
    assignments: z.array(assignment).max(10500),
  })
  .superRefine((value, context) => {
    if (!isDate(value.startDate) || !isDate(value.endDate)) return;
    if (value.trainingTransfers?.length) {
      const links = new Set<string>(),
        slots = new Set<string>();
      for (const link of value.trainingTransfers) {
        const key = JSON.stringify([link.id, link.peerWorkspaceId, link.direction]);
        if (
          links.has(key) ||
          link.peerBranchCode === value.branchCode ||
          link.startDate < value.startDate ||
          link.endDate > value.endDate ||
          link.startDate !== link.days[0]?.date ||
          link.endDate !== link.days.at(-1)?.date
        ) {
          context.addIssue({ code: "custom", path: ["trainingTransfers"], message: "Realocação vinculada inválida" });
          break;
        }
        links.add(key);
        for (const [index, day] of link.days.entries()) {
          const slot = JSON.stringify([link.registration, day.date]);
          const clockInvalid =
            day.kind === "WORK"
              ? day.clockLabel === undefined || day.paidMinutes === undefined
              : day.clockLabel !== undefined || day.paidMinutes !== undefined || day.overnight === true;
          if (
            slots.has(slot) ||
            day.date !== addDays(link.startDate, index) ||
            clockInvalid ||
            (link.direction === "INBOUND" && day.previousLocked !== undefined)
          ) {
            context.addIssue({ code: "custom", path: ["trainingTransfers"], message: "Dias de treinamento duplicados ou inconsistentes" });
            break;
          }
          slots.add(slot);
        }
      }
    }
    try {
      planningWeeks(value);
    } catch {
      context.addIssue({
        code: "custom",
        path: ["endDate"],
        message: value.periodMode
          ? "O período de folha deve ir do dia 21 ao dia 20 do mês seguinte"
          : value.planningWeekStartsOn === "SUNDAY"
            ? "Selecione de 1 a 6 semanas completas, de domingo a sábado"
            : "Selecione de 1 a 6 semanas completas, de segunda a domingo",
      });
      if (value.periodMode) return;
    }
    if (value.planningCalendarSource && value.planningWeekStartsOn !== "SUNDAY")
      context.addIssue({ code: "custom", path: ["planningCalendarSource"], message: "A origem de atualização exige semana de domingo a sábado" });
    if (value.policy.allowSingleRestDec2026Transition && !isDecember2026Cutover(value))
      context.addIssue({
        code: "custom",
        path: ["policy", "allowSingleRestDec2026Transition"],
        message: "A opção de uma folga de 13 a 19/12/2026 vale apenas no rascunho civil de dezembro de 2026, com semana de domingo a sábado.",
      });
    if (value.periodMode && value.visibleMonth) {
      context.addIssue({ code: "custom", path: ["visibleMonth"], message: "O período de folha usa a competência da data de encerramento" });
    } else if (value.visibleMonth && /^20\d{2}-(0[1-9]|1[0-2])$/.test(value.visibleMonth)) {
      const month = monthBounds(value.visibleMonth);
      if (month.startDate < value.startDate || month.endDate > value.endDate)
        context.addIssue({ code: "custom", path: ["visibleMonth"], message: "O horizonte técnico deve conter todo o mês selecionado" });
    }
    const workbookHistory = new Set<string>();
    if (
      value.scheduleWorkbookLegacyPrefixOmitted &&
      (!isDecember2026Cutover(value) ||
        !value.scheduleWorkbookDates?.length ||
        value.scheduleWorkbookDates.some(day => day < "2026-12-13" || day > "2026-12-31"))
    ) {
      context.addIssue({
        code: "custom",
        path: ["scheduleWorkbookLegacyPrefixOmitted"],
        message: "A dispensa do histórico 6×1 vale apenas para a planilha de dezembro de 2026 com datas a partir de 13/12",
      });
    }
    if (
      value.scheduleWorkbookDates &&
      (!value.periodMode || !value.visibleMonth) &&
      (!value.visibleMonth || /^20\d{2}-(0[1-9]|1[0-2])$/.test(value.visibleMonth))
    ) {
      const month = value.visibleMonth ? monthBounds(value.visibleMonth) : value;
      if (month.startDate >= value.startDate && month.endDate <= value.endDate) {
        const dates = new Set(visibleDates(value));
        if (value.scheduleWorkbookDates.some((day, index, ordered) => !dates.has(day) || (index > 0 && day <= ordered[index - 1])))
          context.addIssue({
            code: "custom",
            path: ["scheduleWorkbookDates"],
            message: "As datas da planilha devem estar em ordem e pertencer ao período do rascunho",
          });
        const editableDates = new Set(value.scheduleWorkbookDates);
        for (const day of dates) if (!editableDates.has(day)) workbookHistory.add(day);
      }
    }
    for (const field of ["employees", "shifts", "demands"] as const) {
      const seen = new Set<string>();
      value[field].forEach((item, index) => {
        if (seen.has(item.id)) context.addIssue({ code: "custom", path: [field, index, "id"], message: "Identificador duplicado" });
        seen.add(item.id);
      });
    }
    const employeeIds = new Set(value.employees.map(person => person.id));
    const shiftIds = new Set(value.shifts.map(item => item.id));
    const checkAssignments = (entries: z.infer<typeof assignment>[], path: (string | number)[], personId?: string, future = false) => {
      const seen = new Set<string>();
      entries.forEach((entry, index) => {
        const key = `${entry.employeeId}\0${entry.date}`;
        if (seen.has(key)) context.addIssue({ code: "custom", path: [...path, index], message: "Mais de uma atribuição para a pessoa na data" });
        seen.add(key);
        if (!employeeIds.has(entry.employeeId) || (personId && personId !== entry.employeeId))
          context.addIssue({ code: "custom", path: [...path, index, "employeeId"], message: "Colaborador inválido" });
        if (entry.shiftId && !shiftIds.has(entry.shiftId))
          context.addIssue({ code: "custom", path: [...path, index, "shiftId"], message: "Turno inexistente" });
        if (!personId && (entry.date < value.startDate || entry.date > value.endDate))
          context.addIssue({ code: "custom", path: [...path, index, "date"], message: "Data fora da escala" });
        if (
          personId &&
          (future
            ? entry.date <= value.endDate || entry.date > addDays(value.endDate, 21)
            : entry.date >= value.startDate || entry.date < addDays(value.startDate, -56))
        )
          context.addIssue({
            code: "custom",
            path: [...path, index, "date"],
            message: future ? "Continuidade posterior deve estar nos 21 dias após a escala" : "Histórico deve estar nos 56 dias anteriores à escala",
          });
      });
    };
    checkAssignments(value.assignments, ["assignments"]);
    value.employees.forEach((person, index) => {
      if (person.shiftIds.some(id => !shiftIds.has(id)))
        context.addIssue({ code: "custom", path: ["employees", index, "shiftIds"], message: "Turno permitido inexistente" });
      if (person.originalShiftIds?.some(id => !shiftIds.has(id)))
        context.addIssue({ code: "custom", path: ["employees", index, "originalShiftIds"], message: "Referência original de horário inexistente" });
      checkAssignments(person.history, ["employees", index, "history"], person.id);
      checkAssignments(person.planningHistory ?? [], ["employees", index, "planningHistory"], person.id);
      if (person.manualShiftBaseIds?.some(id => !shiftIds.has(id)))
        context.addIssue({ code: "custom", path: ["employees", index, "manualShiftBaseIds"], message: "Referência base inexistente" });
      const intervals = [...(person.manualShiftOverrides ?? [])].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
      if (!intervals.length && (person.manualShiftBaseIds || person.manualShiftByDate))
        context.addIssue({ code: "custom", path: ["employees", index, "manualShiftOverrides"], message: "Metadados manuais exigem uma seleção persistida" });
      if (intervals.length && person.scheduleMode !== "TIMED")
        context.addIssue({
          code: "custom",
          path: ["employees", index, "manualShiftOverrides"],
          message: "Seleção manual exige empregado com horário controlado",
        });
      intervals.forEach((selection, position) => {
        if (
          selection.effectiveFrom < value.startDate ||
          selection.effectiveUntil > value.endDate ||
          selection.effectiveFrom < person.activeFrom ||
          (person.activeUntil && selection.effectiveUntil > person.activeUntil)
        )
          context.addIssue({ code: "custom", path: ["employees", index, "manualShiftOverrides"], message: "Seleção manual fora do planejamento ou vínculo" });
        if (position && intervals[position - 1].effectiveUntil >= selection.effectiveFrom)
          context.addIssue({ code: "custom", path: ["employees", index, "manualShiftOverrides"], message: "Seleções manuais sobrepostas" });
      });
      if (person.manualShiftByDate) {
        const expected: Record<string, string> = {};
        // Legacy reduced rows may store an empty map until they receive a new dated selection.
        const projectsManualChoices =
          person.planningEnabled !== false || (hasLegacyReducedExclusion(person) && Object.keys(person.manualShiftByDate).length > 0);
        if (projectsManualChoices && isDate(value.startDate) && isDate(value.endDate))
          for (const day of dateRange(value.startDate, value.endDate)) {
            // Older revisions may still store a correct, redundant projection for
            // a workbook history date. Such a choice is never applied to that date.
            if (workbookHistory.has(day) && !Object.hasOwn(person.manualShiftByDate, day)) continue;
            const selection = intervals.find(entry => day >= entry.effectiveFrom && day <= entry.effectiveUntil);
            if (selection && day >= person.activeFrom && (!person.activeUntil || day <= person.activeUntil)) expected[day] = selection.shiftId;
          }
        const ordered = (map: Record<string, string>) => JSON.stringify(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)));
        if (
          !intervals.length ||
          ordered(expected) !== ordered(person.manualShiftByDate) ||
          Object.values(person.manualShiftByDate).some(id => !shiftIds.has(id))
        )
          context.addIssue({ code: "custom", path: ["employees", index, "manualShiftByDate"], message: "Mapa manual divergente da seleção persistida" });
      }
      checkAssignments(person.planningFuture ?? [], ["employees", index, "planningFuture"], person.id, true);
      const duplicate = value.employees
        .slice(0, index)
        .some(
          previous =>
            previous.registration === person.registration &&
            previous.activeFrom <= (person.activeUntil ?? "2099-12-31") &&
            person.activeFrom <= (previous.activeUntil ?? "2099-12-31"),
        );
      if (duplicate)
        context.addIssue({
          code: "custom",
          path: ["employees", index, "registration"],
          message: "Matrícula duplicada com períodos de vínculo sobrepostos na filial",
        });
    });
    value.demands.forEach((demand, index) => {
      if (demand.end <= demand.start || demand.date < value.startDate || demand.date > value.endDate)
        context.addIssue({ code: "custom", path: ["demands", index], message: "Faixa de cobertura inválida ou fora do período" });
    });
    const movementSectors = new Set([...value.employees.map(person => person.sector), ...value.demands.map(demand => demand.sector)]);
    value.movementPriorities?.forEach((priority, index) => {
      if (priority.startDate < value.startDate || priority.endDate > value.endDate)
        context.addIssue({ code: "custom", path: ["movementPriorities", index], message: "Prioridade de movimento fora do período da escala" });
      if (priority.sector && !movementSectors.has(priority.sector))
        context.addIssue({
          code: "custom",
          path: ["movementPriorities", index, "sector"],
          message: "Setor de movimento não encontrado. Escolha um setor da equipe ou da cobertura.",
        });
    });
  });
