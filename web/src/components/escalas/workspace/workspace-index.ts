import { z } from "zod";
import { requestWorkspaceJson } from "./workspace-client";
import { EscalaRequestError } from "./workspace-feedback-model";

const indexSchema = z.object({
  canCreate: z.boolean(),
  workspaces: z
    .array(
      z.object({
        id: z.string().trim().min(1),
        revision: z.number().int().positive(),
        status: z.enum(["DRAFT", "PUBLISHED"]),
        updatedAt: z.iso.datetime({ offset: true }),
        input: z
          .object({
            branchCode: z.string().trim().min(1),
            branchName: z.string().trim().min(1),
            startDate: z.iso.date(),
            endDate: z.iso.date(),
            periodMode: z.literal("PAYROLL_21_20").optional(),
            visibleMonth: z
              .string()
              .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
              .optional(),
            planningWeekStartsOn: z.enum(["SUNDAY", "MONDAY"]).optional(),
          })
          .refine(period => period.startDate <= period.endDate),
      }),
    )
    .refine(plans => new Set(plans.map(plan => plan.id)).size === plans.length),
});

export async function loadWorkspaceIndex(signal: AbortSignal) {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const raw = await requestWorkspaceJson<unknown>("/api/escalas", { signal: requestSignal });
  const result = indexSchema.safeParse(raw);
  if (!result.success) throw new EscalaRequestError("INVALID_RESPONSE", 200, "Não foi possível ler a lista de planejamentos.");
  return result.data;
}
