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
export type ScheduleWorkbookPreview = {
  previewId: string;
  dateRanges: { from: string; to: string }[];
  newShifts: TurnoClockMarks[];
  people: number;
  restChanges: number;
  clockChanges: number;
  preserved: number;
  fixed: { registration: string; days: string[] }[];
};
