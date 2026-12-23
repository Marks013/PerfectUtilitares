import { z } from "zod";
import type { FixedRestChanges } from "../rest/fixed-rest-summary";
import type { WorkbookIdentityChange } from "./schedule-workbook-identity";
import { isDate } from "../dates";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import { escalaAbsenceReasons } from "../types";

export const WORKBOOK_PAID_BREAK_MARKER = " [pausa remunerada]";
export const SCHEDULE_WORKBOOK_FORMAT = "Formato Escalas 2";
export const SCHEDULE_WORKBOOK_CLOCK_METADATA = "ESCALAS_CLOCK_V1:";
export const SCHEDULE_WORKBOOK_HOURS_APPENDIX = "Detalhes de horários (somente consulta)";
export const SCHEDULE_WORKBOOK_HOURS_APPENDIX_TITLES = new Set([
  SCHEDULE_WORKBOOK_HOURS_APPENDIX,
  "Horários complementares (somente consulta)",
  "Horários considerados (somente consulta)",
]);
export const SCHEDULE_WORKBOOK_HOURS_HEADERS = ["Setor", "Matrícula", "Colaborador", "Cargo", "Horário e código"] as const;

const target = {
  workspaceId: z.string().trim().min(1).max(100),
  expectedRevision: z.number().int().positive(),
};

const workbookDate = z.string().refine(isDate);
const workbookLine = z.number().int().min(5).max(100_000);
export const workbookManualClockChoicesSchema = z.array(
  z.object({
    line: workbookLine,
    days: z.number().int().positive(),
  }),
);
export const scheduleWorkbookAbsenceRequestSchema = z.strictObject({
  line: workbookLine,
  startDate: workbookDate,
  lastMarkedDate: workbookDate,
  registration: z.string().min(1).max(60),
  name: z.string().min(1).max(160),
});
export const scheduleWorkbookAbsenceConfirmationSchema = z.strictObject({
  line: workbookLine,
  markedStartDate: workbookDate,
  startDate: workbookDate,
  returnDate: workbookDate.nullable(),
  reason: z.enum(escalaAbsenceReasons),
});
export type ScheduleWorkbookAbsenceRequest = z.infer<typeof scheduleWorkbookAbsenceRequestSchema>;
export type ScheduleWorkbookAbsenceConfirmation = z.infer<typeof scheduleWorkbookAbsenceConfirmationSchema>;
const absenceConfirmations = z.array(scheduleWorkbookAbsenceConfirmationSchema).max(5_250).optional();
const replaceManualClockLines = z.array(workbookLine).max(250).optional();
const clockOptions = { clockChangeFrom: workbookDate.optional(), removeSavedClocks: z.boolean().optional(), allowPartial: z.boolean().optional() };

export const scheduleWorkbookCommandSchema = z.discriminatedUnion("action", [
  z.object({ ...target, action: z.literal("PREVIEW"), absenceConfirmations, replaceManualClockLines, ...clockOptions }).strict(),
  z
    .object({
      ...target,
      action: z.literal("APPLY"),
      previewId: z.string().regex(/^[a-f0-9]{64}$/),
      confirmNewShifts: z.boolean(),
      confirmIdentityChanges: z.boolean().optional(),
      absenceConfirmations,
      replaceManualClockLines,
      ...clockOptions,
    })
    .strict(),
]);

export type ScheduleWorkbookCommand = z.infer<typeof scheduleWorkbookCommandSchema>;

const timeMark = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const workbookIssueSource = z.enum(["FILE", "RULE", "HISTORY", "DRAFT"]);
const workbookConflict = z.object({
  source: workbookIssueSource,
  title: z.string(),
  message: z.string(),
  action: z.string().optional(),
  column: z.string().optional(),
  dates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
});
export const scheduleWorkbookDiagnosticsSchema = z
  .object({
    issues: z.array(
      z.object({
        line: z.number().int().positive(),
        registration: z.string().optional(),
        name: z.string().optional(),
        message: z.string(),
        source: workbookIssueSource.optional(),
        checks: z.array(workbookConflict).min(1).optional(),
        clock: z.tuple([timeMark, timeMark, timeMark, timeMark]).optional(),
        periods: z
          .array(
            z.object({
              period: z.enum(["BEFORE", "AFTER", "CONTINUOUS"]),
              start: timeMark,
              end: timeMark,
              minutes: z.number().int().positive(),
              maxMinutes: z.number().int().positive(),
            }),
          )
          .optional(),
        workMinutes: z.number().int().positive().optional(),
      }),
    ),
    general: z.array(workbookConflict).min(1).optional(),
  })
  .refine(value => value.issues.length > 0 || Boolean(value.general?.length), "Informe pelo menos um diagnóstico.");
export type ScheduleWorkbookDiagnostics = z.infer<typeof scheduleWorkbookDiagnosticsSchema>;
export type ScheduleWorkbookConflict = z.infer<typeof workbookConflict>;

export type ScheduleWorkbookPreview = {
  previewId: string;
  dateRanges: { from: string; to: string }[];
  newShifts: TurnoClockMarks[];
  registersNewShifts?: boolean;
  people: number;
  restChanges: number;
  holidayRestRemovals?: number;
  clockChanges: number;
  manualClockChoices?: z.infer<typeof workbookManualClockChoicesSchema>;
  preserved: number;
  /** Linhas com colaborador escondidas por filtro ou à mão no Excel: ficam fora, com aviso que não bloqueia. */
  ignoredHiddenRows?: number;
  ignoredHiddenSectors?: string[];
  fixed: { registration: string; days: string[] }[];
  /** Informational: changes to fixed weekday rest and holiday rest this file would make. Never blocks the import. */
  fixedRestChanges?: FixedRestChanges;
  legacyPrefix?: { cleared: number; protected: number; untouched?: number };
  /** Cargo ou setor da planilha diferente do cadastro. Só o administrador confirma a atualização; sem confirmação o cadastro não muda. */
  identityChanges?: { canConfirm: boolean; people: WorkbookIdentityChange[] };
  publicationIssues?: ScheduleWorkbookDiagnostics;
  markingWarnings?: ScheduleWorkbookDiagnostics;
  holidayRestWarnings?: ScheduleWorkbookDiagnostics;
  absenceWarnings?: ScheduleWorkbookDiagnostics;
  missingPeopleWarnings?: ScheduleWorkbookDiagnostics;
  /** Importação parcial: linhas com erro que ficam de fora, intactas no rascunho. */
  ignoredRows?: ScheduleWorkbookDiagnostics;
};
