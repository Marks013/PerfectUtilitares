import { z } from "zod";
import { EscalaError } from "./errors";

const reasons = {
  BASE_UNCONFIRMED: "Confirme a equipe da filial na Base Global antes de atualizar.",
  DUPLICATE_EMPLOYMENT: "Em Equipe, confira os vínculos que usam a mesma matrícula e suas datas.",
  EMPLOYMENT_CONFLICT: "Compare a admissão ou o desligamento da Base Global com o vínculo e os dias protegidos no rascunho.",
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
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  rule: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/).optional(),
  field: z.string().regex(/^[a-zA-Z_][a-zA-Z_.0-9]{0,119}$/).optional(),
  condition: z.string().min(1).max(480).optional(),
});

export type WorkforceConflictContext = z.infer<typeof workforceConflictContext>;

export class WorkforceDraftConflict extends EscalaError {
  constructor(message: string, public readonly context: WorkforceConflictContext) {
    super(409, "ESCALA_WORKFORCE_DRAFT_CONFLICT", message);
  }
}

export function workforceConflictAction(reason: WorkforceConflictContext["reason"]): string {
  return reasons[reason];
}
