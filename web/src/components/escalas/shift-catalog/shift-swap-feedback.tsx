import type { TurnoClockMarks, TurnoSwapPreviewDto } from "@/lib/escalas/shift-catalog/contracts";
import { displayDate } from "../workspace/workspace-model";
import disclosureStyles from "../styles/disclosure.module.css";
import textStyles from "../styles/text.module.css";
import headerStyles from "../workspace/workspace-header.module.css";

export type CurrentPayrollReference = { code: string; markings: TurnoClockMarks };

export function shiftTimeLabel([start, firstEnd, secondStart, end]: TurnoClockMarks) {
  const first = `${start}–${firstEnd}`;
  return secondStart === "00:00" && end === "00:00" ? first : `${first} / ${secondStart}–${end}`;
}

export function ShiftSwapReviewFeedback({
  validationIssues,
  canApply,
  hasRemainingPlanErrors,
}: Pick<TurnoSwapPreviewDto, "validationIssues" | "canApply" | "hasRemainingPlanErrors">) {
  const reasons = new Map<string, Set<string>>();
  for (const issue of validationIssues) {
    const dates = reasons.get(issue.message) ?? new Set<string>();
    if (issue.date) dates.add(issue.date);
    reasons.set(issue.message, dates);
  }
  return (
    <>
      {!canApply && (
        <div role="alert" className={textStyles.errorText}>
          <p>
            <strong>A troca precisa de ajuste antes de salvar.</strong>
          </p>
          {reasons.size ? (
            <ul>
              {[...reasons].map(([message, dates]) => (
                <li key={message}>
                  {message}
                  {dates.size === 1 && <> · {displayDate([...dates][0])}</>}
                  {dates.size > 1 && (
                    <details>
                      <summary className={disclosureStyles.disclosureTrigger}>Conferir {dates.size} datas</summary>
                      <p>{[...dates].sort().map(displayDate).join(", ")}</p>
                    </details>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p>Confira os dias ou escolha outro horário.</p>
          )}
        </div>
      )}
      {hasRemainingPlanErrors && (
        <p className={textStyles.muted}>O planejamento ainda tem pendências anteriores à troca. Consulte a conferência da escala para ver os detalhes.</p>
      )}
    </>
  );
}

export function ShiftSwapSearchFeedback({
  validatorSearchAvailable,
  empty,
  searching,
  currentPayrollReference,
  quiet = false,
}: {
  validatorSearchAvailable?: boolean;
  empty: boolean;
  searching: boolean;
  currentPayrollReference?: CurrentPayrollReference;
  quiet?: boolean;
}) {
  return (
    <>
      {currentPayrollReference && (
        <p className={headerStyles.workflowTag} role="status">
          <strong>Código da folha do horário atual:</strong> {currentPayrollReference.code} · {shiftTimeLabel(currentPayrollReference.markings)}
          <span className="block">Apenas para consulta. Nenhum horário foi alterado.{empty && " Para trocar, busque outro turno."}</span>
        </p>
      )}
      {!quiet && validatorSearchAvailable === false && (
        <p className={textStyles.muted}>Novas escolhas de códigos da folha estão pausadas. A busca consulta os turnos próprios de Escalas.</p>
      )}
      {!quiet && validatorSearchAvailable === true && (
        <p className={textStyles.muted}>A busca também mostra horários da folha salvos em Escalas que têm a mesma duração da jornada.</p>
      )}
      {!quiet && empty && !currentPayrollReference && (
        <p role="status">
          {searching
            ? "Nenhum turno encontrado. Tente outro código ou horário."
            : validatorSearchAvailable
              ? "Escalas não tem turnos ativos nem horários da folha com essa duração."
              : "Não há turnos ativos no catálogo global."}
        </p>
      )}
    </>
  );
}
