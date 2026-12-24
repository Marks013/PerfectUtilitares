import { z } from "zod";
import { PAYROLL_REFERENCE_MAX_CODE } from "./domain";

const supplements = z
  .array(
    z
      .object({
        code: z.string().regex(/^\d{1,4}$/),
        markings: z.string().trim().min(1).max(48),
      })
      .strict(),
  )
  .max(20)
  .default([]);
const includeValidator = z.boolean().default(true);
export const FPRE113_MAX_TEXT_LENGTH = 256 * 1024;
const fpre113 = z.string().min(1).max(FPRE113_MAX_TEXT_LENGTH).optional();

export const previewPayrollReferencesCommand = z.strictObject({
  action: z.literal("PREVIEW_PAYROLL_REFERENCES"),
  supplements,
  includeValidator,
  fpre113,
});
export const applyPayrollReferencesCommand = z.strictObject({
  action: z.literal("APPLY_PAYROLL_REFERENCES"),
  supplements,
  includeValidator,
  fpre113,
  previewId: z.string().regex(/^[a-f0-9]{64}$/),
  confirm: z.literal(true),
});

const reference = z.object({
  code: z.number().int().min(1).max(PAYROLL_REFERENCE_MAX_CODE),
  markings: z.string(),
  source: z.enum(["VALIDATOR_COPY", "ADMIN_CONFIRMED", "FPRE113"]),
  linkOnly: z.boolean(),
});
export const payrollReferencePreviewSchema = z.object({
  previewId: z.string().regex(/^[a-f0-9]{64}$/),
  cutoverPaused: z.boolean(),
  existing: z.number().int().nonnegative(),
  additions: z.array(reference),
  confirmedEscalaCodes: z.array(z.number().int().min(1500).max(2_147_483_647)).optional(),
  rejected: z.array(
    z.object({
      code: z.string(),
      markings: z.string(),
      reason: z.enum(["INVALID_CODE", "INVALID_CLOCK", "CODE_CONFLICT", "CLOCK_CONFLICT", "ESCALAS_CLOCK_EXISTS", "ESCALAS_CODE_UNKNOWN"]),
    }),
  ),
});
export type PayrollReferencePreview = z.infer<typeof payrollReferencePreviewSchema>;
export type PayrollReferenceRow = z.infer<typeof reference>;
export type PayrollReferenceSupplement = z.infer<typeof supplements>[number];
export const payrollReferencesAppliedSchema = z.object({
  copied: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  confirmed: z.number().int().nonnegative().optional(),
});
