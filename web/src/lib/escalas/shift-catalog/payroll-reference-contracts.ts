import { z } from "zod";

const supplements = z.array(z.object({
  code: z.string().regex(/^\d{1,4}$/),
  markings: z.string().trim().min(1).max(48),
}).strict()).max(20).default([]);
const includeValidator = z.boolean().default(true);

export const previewPayrollReferencesCommand = z.strictObject({
  action: z.literal("PREVIEW_PAYROLL_REFERENCES"), supplements, includeValidator,
});
export const applyPayrollReferencesCommand = z.strictObject({
  action: z.literal("APPLY_PAYROLL_REFERENCES"), supplements, includeValidator,
  previewId: z.string().regex(/^[a-f0-9]{64}$/), confirm: z.literal(true),
});

const reference = z.object({ code: z.number().int().min(1).max(1299), markings: z.string(),
  source: z.enum(["VALIDATOR_COPY", "ADMIN_CONFIRMED"]), linkOnly: z.boolean() });
export const payrollReferencePreviewSchema = z.object({
  previewId: z.string().regex(/^[a-f0-9]{64}$/), cutoverPaused: z.boolean(),
  existing: z.number().int().nonnegative(), additions: z.array(reference),
  rejected: z.array(z.object({ code: z.string(), markings: z.string(), reason: z.enum([
    "INVALID_CODE", "INVALID_CLOCK", "CODE_CONFLICT", "CLOCK_CONFLICT", "ESCALAS_CLOCK_EXISTS",
  ]) })),
});
export type PayrollReferencePreview = z.infer<typeof payrollReferencePreviewSchema>;
export type PayrollReferenceRow = z.infer<typeof reference>;
export type PayrollReferenceSupplement = z.infer<typeof supplements>[number];
export const payrollReferencesAppliedSchema = z.object({
  copied: z.number().int().nonnegative(), skipped: z.number().int().nonnegative(),
});
