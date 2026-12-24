import type { RefObject } from "react";
import type { TurnoSwapPreviewDto } from "@/lib/escalas/shift-catalog/contracts";
import { buttonClass, primaryClass } from "../controls";
import disclosureStyles from "../styles/disclosure.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import { displayDate } from "../workspace/workspace-model";
import { ShiftSwapReviewFeedback, shiftTimeLabel } from "./shift-swap-feedback";
import { rangeLabel, type shiftTimeDetails, type SwapReview } from "./shift-swap-model";

/** Conferência da troca ou da remoção de uma alteração manual, antes de salvar. */
export function ShiftSwapReview({
  reviewHeading,
  currentPreview,
  restoreReview,
  details,
  from,
  until,
  busy,
  onApply,
  onBack,
}: {
  reviewHeading: RefObject<HTMLHeadingElement | null>;
  currentPreview: TurnoSwapPreviewDto;
  restoreReview: Extract<SwapReview, { kind: "restore" }> | null;
  details: ReturnType<typeof shiftTimeDetails>;
  from: string;
  until: string;
  busy: string;
  onApply: () => void;
  onBack: () => void;
}) {
  return (
    <div className={layoutStyles.stackSmall}>
      <h4 ref={reviewHeading} tabIndex={-1} className={feedbackStyles.feedbackFocus}>
        {restoreReview ? "Conferir remoção da alteração manual" : "Conferir troca de turno"}
      </h4>
      <p>
        {restoreReview
          ? "O horário de referência volta a valer nas datas editáveis desta vigência. Dias protegidos são preservados."
          : currentPreview.validationLevel === "NO_SCHEDULE"
            ? "Altera a referência de horário; não cria dias de trabalho nem folgas."
            : "Confira os dias afetados e preservados antes de salvar."}
      </p>
      <p>
        <strong>{restoreReview ? "Horário de referência:" : "Novo horário:"}</strong> {shiftTimeLabel(currentPreview.target.markings)}
        {details?.interval && ` · Intervalo ${details.interval}`}
        {details && ` · Total do dia ${details.total}`}
      </p>
      <p>
        <strong>Nesta grade:</strong>{" "}
        {restoreReview
          ? rangeLabel(restoreReview.range)
          : `${displayDate(from)} a ${displayDate(currentPreview.effectiveUntil ?? until)}. ${currentPreview.continues ? "O horário segue nos próximos planejamentos criados com os horários do planejamento anterior." : "A vigência respeita o fim do vínculo e as trocas já programadas."}`}
      </p>
      <p>
        {currentPreview.affected.length} {currentPreview.affected.length === 1 ? "dia" : "dias"} com troca · {currentPreview.preserved.length}{" "}
        {currentPreview.preserved.length === 1 ? "dia mantido" : "dias mantidos"}.
      </p>
      <ShiftSwapReviewFeedback {...currentPreview} />
      {!currentPreview.affected.length && currentPreview.validationLevel === "FULL_SCHEDULE" && currentPreview.canApply && (
        <p>
          {restoreReview
            ? "Nenhum dia trabalhado será alterado; apenas a vigência manual será removida."
            : "Nenhum dia trabalhado pode ser alterado nessa vigência. O novo horário ficará como referência para os dias editáveis."}
        </p>
      )}
      {currentPreview.affected.length > 0 && (
        <details>
          <summary className={disclosureStyles.disclosureTrigger}>Dias afetados</summary>
          <ul>
            {currentPreview.affected.map(day => (
              <li key={day.date}>
                {displayDate(day.date)} · {day.previousCatalogCode ?? "Referência local"} → {day.nextCatalogCode ?? "Horário da filial"}
              </li>
            ))}
          </ul>
        </details>
      )}
      {currentPreview.preserved.length > 0 && (
        <details>
          <summary className={disclosureStyles.disclosureTrigger}>Dias preservados</summary>
          <ul>
            {currentPreview.preserved.map(day => (
              <li key={`${day.date}:${day.reason}`}>
                {displayDate(day.date)} ·{" "}
                {
                  (
                    {
                      LOCKED: "Bloqueado",
                      MANUAL: "Ajuste manual",
                      ABSENCE: "Afastamento",
                      OFF: "Folga",
                      HOLIDAY: "Feriado",
                      NO_SHIFT: "Sem turno",
                    } as const
                  )[day.reason]
                }
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className={layoutStyles.actions}>
        <button type="button" className={primaryClass} disabled={Boolean(busy) || !currentPreview.canApply} onClick={onApply}>
          {restoreReview ? "Confirmar remoção da alteração manual" : "Salvar troca de turno"}
        </button>
        <button type="button" className={buttonClass} disabled={Boolean(busy)} onClick={onBack}>
          Voltar à escolha
        </button>
      </div>
    </div>
  );
}
