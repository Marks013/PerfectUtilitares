import { isEscalaPlanningParticipant } from "@/lib/escalas/eligibility";
import { escalaEmployeeSchema } from "@/lib/escalas/schema";
import { currentLeadership } from "@/lib/escalas/leadership";
import type { EscalaEmployee } from "@/lib/escalas/types";

/** Keep server schema rules and editor-only required fields in one submission path. */
export function validateEmployeeForm(draft: EscalaEmployee, team: EscalaEmployee[]) {
  const errors: Record<string, string> = {};
  const result = escalaEmployeeSchema.safeParse({ ...draft, leadership: currentLeadership(draft) });
  if (!result.success) for (const issue of result.error.issues) {
    const field = String(issue.path[0] ?? "form");
    errors[field] ??= issue.message;
  }
  for (const [field, label] of [["registration", "a matrícula"], ["name", "o nome"], ["sector", "o setor"], ["role", "o cargo"]] as const) {
    if (!draft[field].trim()) errors[field] = `Informe ${label}.`;
  }
  if (!team.some(person => person.id === draft.id)) {
    if (!draft.activeFrom) errors.activeFrom = "Informe a data real de admissão.";
    if (!draft.sex) errors.sex = "Informe o sexo cadastral.";
  }
  if (team.some(person => person.id !== draft.id && person.registration.trim() === draft.registration.trim()))
    errors.registration = "Essa matrícula já está cadastrada nesta filial.";
  // The dated clock choices need a timed employee inside the employment; changing either orphans them and the server refuses the save.
  const choices = draft.manualShiftOverrides ?? [];
  if (choices.length && draft.scheduleMode !== undefined && draft.scheduleMode !== "TIMED")
    errors.scheduleMode = "Há horários salvos com data para esta pessoa. Remova-os em Trocar horário antes de mudar para horário não informado ou sem horário fixo.";
  if (choices.some(choice => choice.effectiveFrom < draft.activeFrom))
    errors.activeFrom = "Há horários salvos anteriores a esta admissão. Remova-os em Trocar horário antes de mudar a data.";
  if (draft.activeUntil && choices.some(choice => choice.effectiveUntil > (draft.activeUntil as string)))
    errors.activeUntil = "Há horários salvos depois deste fim de vínculo. Remova-os em Trocar horário antes de mudar a data.";
  if (isEscalaPlanningParticipant(draft) && draft.scheduleMode !== "UNTIMED" && draft.scheduleMode !== "MISSING" && !draft.shiftIds.length)
    errors.shiftIds = "Escolha ao menos um turno autorizado para quem tem horário informado.";
  return { employee: result.success && !Object.keys(errors).length ? result.data : null, errors };
}
