import { z } from "zod";

const diaValidoSchema = z.enum(["util", "sabado", "domingo", "feriado"]);

const booleanishSchema = z.preprocess((value) => {
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}, z.boolean());

const limitePeriodoSchema = z.coerce.number().int().min(1).max(720);

const jornadaRuleObjectSchema = z.object({
  nome: z.string().trim().min(3).max(100),
  duracaoMinutos: z.coerce.number().int().min(1).max(720),
  horasSemanais: z.coerce.number().int().min(1).max(168),
  horasMensais: z.coerce.number().int().min(1).max(744),
  intervaloMin: z.coerce.number().int().min(0).max(720),
  intervaloMax: z.coerce.number().int().min(0).max(720),
  limitePeriodoMinutos: limitePeriodoSchema,
  diasValidos: z.array(diaValidoSchema).min(1),
  // No defaults here: they survive partial() and would overwrite saved values.
  active: booleanishSchema,
});

const jornadaRuleCreateObjectSchema = jornadaRuleObjectSchema.extend({
  limitePeriodoMinutos: limitePeriodoSchema.default(240),
  active: booleanishSchema.default(true),
});

function calcularHorasMensais(horasSemanais: number) {
  return horasSemanais * 5;
}

type JornadaRuleRelatedFields = Partial<Record<
  "intervaloMin" | "intervaloMax" | "horasSemanais" | "horasMensais", number
>>;

function crossFieldIssues(value: JornadaRuleRelatedFields) {
  const issues: Array<{ path: string; message: string }> = [];
  if (
    value.intervaloMin !== undefined &&
    value.intervaloMax !== undefined &&
    value.intervaloMax < value.intervaloMin
  ) {
    issues.push({
      path: "intervaloMax",
      message: "Intervalo máximo deve ser maior ou igual ao mínimo",
    });
  }

  if (
    value.horasSemanais !== undefined &&
    value.horasMensais !== undefined &&
    value.horasMensais !== calcularHorasMensais(value.horasSemanais)
  ) {
    issues.push({
      path: "horasMensais",
      message:
        "Horas mensais devem seguir a formula: horas semanais / 6 x 30",
    });
  }
  return issues;
}

/**
 * Checks a saved rule after a partial change. Only the pairs the change touched
 * are checked, so an older inconsistent rule can still be renamed or deactivated.
 */
export function mergedJornadaRuleIssues(
  saved: JornadaRuleRelatedFields,
  patch: JornadaRuleRelatedFields,
) {
  const interval = patch.intervaloMin !== undefined || patch.intervaloMax !== undefined;
  const hours = patch.horasSemanais !== undefined || patch.horasMensais !== undefined;
  return crossFieldIssues({
    ...(interval ? { intervaloMin: saved.intervaloMin, intervaloMax: saved.intervaloMax } : {}),
    ...(hours ? { horasSemanais: saved.horasSemanais, horasMensais: saved.horasMensais } : {}),
  });
}

function addCrossFieldIssues(value: JornadaRuleRelatedFields, context: z.RefinementCtx) {
  for (const issue of crossFieldIssues(value)) {
    context.addIssue({ code: "custom", path: [issue.path], message: issue.message });
  }
}

export const jornadaRuleSchema = jornadaRuleCreateObjectSchema
  .superRefine(addCrossFieldIssues)
  .transform((value) => ({
    ...value,
    diasValidos: [...new Set(value.diasValidos)],
  }));

export const jornadaRulePatchSchema = jornadaRuleObjectSchema
  .partial()
  .superRefine(addCrossFieldIssues);

export type JornadaRuleFormInput = z.input<typeof jornadaRuleSchema>;
export type JornadaRuleFormValues = z.output<typeof jornadaRuleSchema>;

export function zodIssueDetails(error: z.ZodError) {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}
