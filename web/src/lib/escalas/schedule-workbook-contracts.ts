import { z } from "zod";
import type { TurnoClockMarks } from "./shift-catalog/contracts";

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
export const scheduleWorkbookDiagnosticsSchema = z.object({
  issues: z.array(z.object({
    line: z.number().int().positive(),
    message: z.string(),
    clock: z.tuple([timeMark, timeMark, timeMark, timeMark]).optional(),
    periods: z.array(z.object({
      period: z.enum(["BEFORE", "AFTER", "CONTINUOUS"]),
      start: timeMark,
      end: timeMark,
      minutes: z.number().int().positive(),
      maxMinutes: z.number().int().positive(),
    })).optional(),
    workMinutes: z.number().int().positive().optional(),
  })).min(1),
});
export type ScheduleWorkbookDiagnostics = z.infer<typeof scheduleWorkbookDiagnosticsSchema>;

export type ScheduleWorkbookPreview = {
  previewId: string;
  dateRanges: { from: string; to: string }[];
  newShifts: TurnoClockMarks[];
  registersNewShifts?: boolean;
  people: number;
  restChanges: number;
  clockChanges: number;
  preserved: number;
  fixed: { registration: string; days: string[] }[];
};
