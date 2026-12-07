import { z } from "zod";
import type { TurnoClockMarks } from "./shift-catalog/contracts";

export const WORKBOOK_PAID_BREAK_MARKER = " [pausa remunerada]";
export const SCHEDULE_WORKBOOK_FORMAT = "Formato Escalas 2";
export const SCHEDULE_WORKBOOK_CLOCK_METADATA = "ESCALAS_CLOCK_V1:";
export const SCHEDULE_WORKBOOK_HOURS_APPENDIX = "Horários complementares (somente consulta)";
export const SCHEDULE_WORKBOOK_HOURS_HEADERS = ["Setor", "Matrícula", "Colaborador", "Cargo", "Horário e código"] as const;

const target = {
  workspaceId: z.string().trim().min(1).max(100),
  expectedRevision: z.number().int().positive(),
};

export const scheduleWorkbookCommandSchema = z.discriminatedUnion("action", [
  z.object({ ...target, action: z.literal("PREVIEW") }).strict(),
  z.object({ ...target, action: z.literal("APPLY"), previewId: z.string().regex(/^[a-f0-9]{64}$/),
    confirmNewShifts: z.boolean() }).strict(),
]);

export type ScheduleWorkbookCommand = z.infer<typeof scheduleWorkbookCommandSchema>;

const timeMark = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const workbookIssueSource = z.enum(["FILE", "RULE", "HISTORY", "DRAFT"]);
const workbookConflict = z.object({
  source: workbookIssueSource,
  title: z.string(),
  message: z.string(),
  action: z.string().optional(),
  dates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
});
export const scheduleWorkbookDiagnosticsSchema = z.object({
  issues: z.array(z.object({
    line: z.number().int().positive(),
    message: z.string(),
    source: workbookIssueSource.optional(),
    checks: z.array(workbookConflict).min(1).optional(),
    clock: z.tuple([timeMark, timeMark, timeMark, timeMark]).optional(),
    periods: z.array(z.object({
      period: z.enum(["BEFORE", "AFTER", "CONTINUOUS"]),
      start: timeMark,
      end: timeMark,
      minutes: z.number().int().positive(),
      maxMinutes: z.number().int().positive(),
    })).optional(),
    workMinutes: z.number().int().positive().optional(),
  })),
  general: z.array(workbookConflict).min(1).optional(),
}).refine(value => value.issues.length > 0 || Boolean(value.general?.length), "Informe pelo menos um diagnóstico.");
export type ScheduleWorkbookDiagnostics = z.infer<typeof scheduleWorkbookDiagnosticsSchema>;
export type ScheduleWorkbookConflict = z.infer<typeof workbookConflict>;

export type ScheduleWorkbookPreview = {
  previewId: string;
  dateRanges: { from: string; to: string }[];
  newShifts: TurnoClockMarks[];
  registersNewShifts?: boolean;
  people: number;
  restChanges: number;
  clockChanges: number;
  preserved: number;
  ignoredHiddenRows?: number;
  fixed: { registration: string; days: string[] }[];
  legacyPrefix?: { cleared: number; protected: number; untouched?: number };
  publicationIssues?: ScheduleWorkbookDiagnostics;
  coverageWarnings?: ScheduleWorkbookDiagnostics;
  markingWarnings?: ScheduleWorkbookDiagnostics;
  holidayRestWarnings?: ScheduleWorkbookDiagnostics;
};
