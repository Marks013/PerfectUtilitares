import { z } from "zod";
import { EscalaError } from "../errors";

const reasons = {
  BASE_UNCONFIRMED: "Confirme a equipe da filial na Base Global antes de atualizar.",
  DUPLICATE_EMPLOYMENT: "Em Equipe, confira os vínculos que usam a mesma matrícula e suas datas.",
  EMPLOYMENT_CONFLICT:
    "Na Base Global, confira a filial e preencha a data de desligamento para o ajuste ser automático. Se houver realocação de treinamento, revise-a antes.",
  SHIFT_REFERENCE_MISSING: "Confira o horário padrão da matrícula na Base Global e a referência cadastrada na filial.",
  SHIFT_ID_CONFLICT: "Confira a referência do horário na Base Global. O mesmo identificador aponta para marcações diferentes no rascunho.",
  MANUAL_SHIFT_CONFLICT: "No cadastro do colaborador, compare o horário manual e sua vigência com o horário padrão na Base Global.",
  PROTECTED_WORK: "Na grade, confira o dia indicado e compare o horário existente com o novo padrão da equipe.",
  PROTECTED_ABSENCE: "Compare o afastamento importado com a marcação e o bloqueio do dia indicado na grade.",
  OVERNIGHT_CONFLICT: "Confira o horário que termina no dia seguinte e a data em que começa o afastamento ou encerramento do vínculo.",
  INVALID_PROJECTED_DRAFT: "Confira o campo indicado no rascunho. Se a referência continuar inválida, encaminhe o código e a etapa ao suporte.",
  NEW_RULE_VIOLATION: "Confira na grade o dia, a regra indicada e o novo horário em Equipe antes de repetir a prévia.",
} as const;

export const workforceConflictContext = z.strictObject({
  reason: z.enum(Object.keys(reasons) as [keyof typeof reasons, ...(keyof typeof reasons)[]]),
  registration: z.string().min(1).max(100).optional(),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  /** Every day of this person that hit the same conflict, so the manual fix is not found one day at a time. */
  dates: z
    .array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/))
    .max(62)
    .optional(),
  rule: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,79}$/)
    .optional(),
  field: z
    .string()
    .regex(/^[a-zA-Z_][a-zA-Z_.0-9]{0,119}$/)
    .optional(),
  condition: z.string().min(1).max(480).optional(),
});

export type WorkforceConflictContext = z.infer<typeof workforceConflictContext>;

export class WorkforceDraftConflict extends EscalaError {
  constructor(
    message: string,
    public readonly context: WorkforceConflictContext,
  ) {
    super(409, "ESCALA_WORKFORCE_DRAFT_CONFLICT", message);
  }
}

export function workforceConflictAction(reason: WorkforceConflictContext["reason"]): string {
  return reasons[reason];
}

export type SkippedWorkforcePerson = {
  registration: string;
  reason: WorkforceConflictContext["reason"];
  date?: string;
  dates?: string[];
  name?: string;
  message: string;
  action: string;
};

const MAX_SKIPPED_PEOPLE = 40;

/**
 * One person's conflict must not hold the whole branch. Re-runs `run` without that person (their draft data
 * stays as saved) and reports them as pending with an action. A conflict that does not name a person is
 * systemic and is thrown as before.
 */
export async function isolateWorkforceConflicts<T>(
  run: (skip: ReadonlySet<string>) => Promise<T> | T,
): Promise<{ value: T; skipped: SkippedWorkforcePerson[] }> {
  const skip = new Set<string>();
  const skipped: SkippedWorkforcePerson[] = [];
  for (;;) {
    try {
      return { value: await run(skip), skipped };
    } catch (error) {
      const registration = error instanceof WorkforceDraftConflict ? error.context.registration : undefined;
      if (!(error instanceof WorkforceDraftConflict) || !registration || skip.has(registration) || skip.size >= MAX_SKIPPED_PEOPLE) throw error;
      skip.add(registration);
      const { date, dates } = error.context;
      skipped.push({
        registration,
        reason: error.context.reason,
        ...(date ? { date } : {}),
        ...(dates ? { dates } : date ? { dates: [date] } : {}),
        message: error.message,
        action: workforceConflictAction(error.context.reason),
      });
    }
  }
}
