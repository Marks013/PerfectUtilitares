import { z } from "zod";
import { isDate } from "@/lib/escalas/dates";

export const id = z.string().trim().min(1).max(100);
export const version = { id, expectedRevision: z.number().int().min(1).max(2_000_000_000) };
const civilDate = z.string().refine(isDate);
const absenceTarget = { ...version, employeeId: id, startDate: civilDate, endDate: civilDate };
export const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("CREATE"), input: z.unknown() }).strict(),
  z.object({ action: z.literal("UPGRADE_CALENDAR"), ...version }).strict(),
  z.strictObject({ action: z.literal("CREATE_APPROVED"), approvedPolicyVersionId: id }),
  z.strictObject({
    action: z.literal("CREATE_MONTH"),
    branchCode: z.string().trim().min(1).max(40),
    month: z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])$/),
    periodMode: z.enum(["CALENDAR_MONTH", "PAYROLL_21_20"]).optional(),
    branchName: z.string().trim().min(1).max(160).optional(),
    approvedPolicyVersionId: id.optional(),
    clockOrigin: z.enum(["BASE", "PREVIOUS"]).optional(),
  }),
  z.strictObject({ action: z.literal("APPLY_PROPOSAL"), ...version, input: z.unknown(), proposalProof: z.string().min(1).max(4096) }),
  z
    .strictObject({
      action: z.literal("ADD_EMPLOYEE"),
      ...version,
      regimeModelId: id,
      name: z.string().trim().min(1).max(160),
      registration: z.string().trim().min(1).max(160),
      sex: z.enum(["M", "F"]).optional(),
      activeFrom: civilDate.optional(),
    })
    .refine(data => (data.sex === undefined) === (data.activeFrom === undefined), "Preencha sexo cadastral e data de admissão juntos."),
  z.strictObject({ action: z.literal("REMOVE_EMPLOYEE"), ...version, employeeId: z.string().trim().min(1).max(160) }),
  z.strictObject({ action: z.literal("ADD_ABSENCE"), ...absenceTarget }),
  z.strictObject({ action: z.literal("REMOVE_ABSENCE"), ...absenceTarget }),
  z.strictObject({ action: z.literal("UPDATE_ABSENCE"), ...absenceTarget, previousStartDate: civilDate, previousEndDate: civilDate }),
  z.strictObject({ action: z.literal("SET_CLOSED_HOLIDAY_REST"), ...version, employeeId: id, date: civilDate, approved: z.boolean() }),
  z.strictObject({ action: z.literal("SET_STANDING_HOLIDAY_REST"), ...version, employeeId: id, enabled: z.boolean() }),
  z.strictObject({ action: z.literal("SET_STANDING_HOLIDAY_REST_ALL"), ...version, enabled: z.boolean(), employeeIds: z.array(id).min(1).max(250).optional() }),
  z.strictObject({ action: z.literal("ADMIN_REBASE"), ...version, approvedPolicyVersionId: id }),
  z.object({ action: z.literal("SAVE"), ...version, input: z.unknown() }).strict(),
  z.object({ action: z.literal("VALIDATE"), input: z.unknown(), id: id.optional(), expectedRevision: version.expectedRevision.optional() }).strict(),
  z.object({ action: z.literal("GENERATE"), ...version, operationId: z.uuid().optional(), comparisonReference: z.unknown().optional() }).strict(),
  z.object({ action: z.literal("START_GENERATION"), ...version }).strict(),
  z.object({ action: z.literal("CANCEL_GENERATION"), operationId: z.uuid() }).strict(),
  z.object({ action: z.literal("GENERATION_STATUS"), operationId: z.uuid() }).strict(),
  z.object({ action: z.literal("PUBLISH"), ...version }).strict(),
  z.strictObject({ action: z.literal("REOPEN_PUBLICATION"), ...version }),
  z.strictObject({ action: z.literal("PREVIEW_WORKFORCE_SYNC"), ...version, scope: z.enum(["ALL", "ABSENCES"]).optional() }),
  z.strictObject({ action: z.literal("KEEP_WORKFORCE_DRAFT"), ...version }),
  z.strictObject({ action: z.literal("SYNC_WORKFORCE"), ...version, previewProof: z.string().min(1).max(4096), scope: z.enum(["ALL", "ABSENCES"]).optional() }),
]);

export type EscalaCommand = z.infer<typeof command>;
