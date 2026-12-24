import type { RefObject } from "react";
import type { EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { buttonClass, primaryClass } from "../controls";
import editorStyles from "./roster-editor.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { RosterBulkAbsence } from "../absences/roster-cell-absence";
import { displayDate } from "../workspace/workspace-model";
import type { rosterBulkActions } from "./roster-bulk-actions";
import type { BulkSelection, RosterProps } from "./roster-types";

export function RosterBulkPanel({
  input,
  bulk,
  bulkBusy,
  bulkPerson,
  bulkOperationalErrors,
  actions: { startBulk, resetBulk, focusBulkStep, reviewBulk },
  canEditRosterDays,
  canBulkAbsence,
  managedTeam,
  changeAbsence,
  globalAbsenceChanged,
  apply,
  setBulkSelection,
  setBulkBusy,
  setNotice,
  rosterHeading,
  bulkWorkToggle,
  bulkAbsenceToggle,
  bulkReviewButton,
  bulkReviewHeading,
}: {
  input: EscalaInput;
  bulk: BulkSelection | null;
  bulkBusy: boolean;
  bulkPerson: EscalaEmployee | undefined;
  bulkOperationalErrors: NonNullable<BulkSelection["work"]>["impact"]["newErrors"];
  actions: ReturnType<typeof rosterBulkActions>;
  canEditRosterDays: boolean;
  canBulkAbsence: boolean;
  managedTeam: boolean;
  changeAbsence: RosterProps["changeAbsence"];
  globalAbsenceChanged: ((message: string) => void) | undefined;
  apply: (next: EscalaInput) => void;
  setBulkSelection: (next: BulkSelection | null) => void;
  setBulkBusy: (busy: boolean) => void;
  setNotice: (notice: string) => void;
  rosterHeading: { readonly current: HTMLHeadingElement | null };
  bulkWorkToggle: RefObject<HTMLButtonElement | null>;
  bulkAbsenceToggle: RefObject<HTMLButtonElement | null>;
  bulkReviewButton: RefObject<HTMLButtonElement | null>;
  bulkReviewHeading: RefObject<HTMLHeadingElement | null>;
}) {
  return (
    <section className={layoutStyles.stackSmall} aria-label="Marcação em lote pela grade" aria-busy={bulkBusy}>
      <div className={layoutStyles.actions}>
        {canEditRosterDays && (
          <button
            ref={bulkWorkToggle}
            type="button"
            className={buttonClass}
            disabled={bulkBusy}
            aria-pressed={bulk?.mode === "WORK"}
            onClick={() => startBulk("WORK")}
          >
            Selecionar dias de trabalho
          </button>
        )}
        {canBulkAbsence && (
          <button
            ref={bulkAbsenceToggle}
            type="button"
            className={buttonClass}
            disabled={bulkBusy}
            aria-pressed={bulk?.mode === "ABSENCE"}
            onClick={() => startBulk("ABSENCE")}
          >
            Selecionar dias de afastamento
          </button>
        )}
      </div>
      {bulk && (
        <>
          <p className={textStyles.muted}>
            {bulk.mode === "WORK"
              ? "Escolha dias sem marcação ou com folga ainda não fixada para usar o horário vigente do colaborador. Dias protegidos ficam fora da alteração."
              : "Clique no primeiro e no último dia do afastamento do mesmo colaborador: os dias entre eles, inclusive folgas e feriados, entram no período."}
          </p>
          <p role="status" aria-atomic="true">
            {bulkPerson
              ? `${bulkPerson.name} · ${bulk.dates.length} ${bulk.dates.length === 1 ? "dia selecionado" : "dias selecionados"}: ${bulk.dates.map(displayDate).join(", ")}.`
              : "Selecione pelo menos dois dias para um colaborador na grade."}
          </p>
          {bulk.error && (
            <p role="alert" className={textStyles.errorText}>
              {bulk.error}
            </p>
          )}
          {!bulk.review && (
            <div className={layoutStyles.actions}>
              <button ref={bulkReviewButton} type="button" className={primaryClass} disabled={bulk.dates.length < 2} onClick={reviewBulk}>
                Conferir dias selecionados
              </button>
              {bulk.dates.length > 0 && (
                <button type="button" className={buttonClass} onClick={() => resetBulk(true)}>
                  Limpar dias selecionados
                </button>
              )}
              <button type="button" className={buttonClass} onClick={() => resetBulk(false)}>
                Cancelar seleção
              </button>
            </div>
          )}
          {bulk.review && (
            <h3 ref={bulkReviewHeading} tabIndex={-1} className={`${textStyles.sectionTitle} ${feedbackStyles.feedbackFocus}`}>
              Confira os dias antes de aplicar
            </h3>
          )}
          {bulk.review && bulk.work && (
            <div className={layoutStyles.stackSmall}>
              {bulk.work.impact.newErrors.length ? (
                <>
                  <p role="alert" className={textStyles.errorText}>
                    Não foi possível aplicar estes dias. Confira as pendências da escala antes de tentar novamente.
                  </p>
                  {bulkOperationalErrors.length > 0 && (
                    <ul className={editorStyles.editorIssues}>
                      {bulkOperationalErrors.map(issue => (
                        <li key={JSON.stringify([issue.code, issue.employeeId, issue.date, issue.periodStart, issue.message])}>
                          {issue.date ? `${displayDate(issue.date)} · ` : ""}
                          {issue.message}
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              ) : (
                <>
                  <p>O rascunho receberá {bulk.work.impact.changedDays} marcações. Os demais dias não serão alterados.</p>
                  <button
                    type="button"
                    className={primaryClass}
                    onClick={() => {
                      if (!bulk.work || bulk.work.impact.newErrors.length || !canEditRosterDays) return;
                      apply(bulk.work.input);
                      setBulkSelection(null);
                    }}
                  >
                    Aplicar trabalho nos dias selecionados
                  </button>
                </>
              )}
            </div>
          )}
          {bulk.review && bulk.mode === "ABSENCE" && bulkPerson && (
            <RosterBulkAbsence
              input={input}
              person={bulkPerson}
              dates={bulk.dates}
              managed={managedTeam}
              onLocalChange={changeAbsence}
              onGlobalChange={globalAbsenceChanged}
              onBusyChange={setBulkBusy}
              onDone={() => {
                setBulkSelection(null);
                rosterHeading.current?.focus({ preventScroll: true });
                setNotice(
                  managedTeam
                    ? "Afastamento registrado na Base Global. Confira a atualização da equipe neste rascunho."
                    : "Afastamento salvo nos dias selecionados deste rascunho.",
                );
              }}
            />
          )}
          {bulk.review && (
            <button
              type="button"
              className={buttonClass}
              disabled={bulkBusy}
              onClick={() => {
                if (bulkBusy) return;
                setBulkSelection({ ...bulk, review: false, work: undefined });
                focusBulkStep(bulkReviewButton);
              }}
            >
              Voltar à seleção
            </button>
          )}
        </>
      )}
    </section>
  );
}
