"use client";

import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import type { BoundWorkforcePreview } from "../workspace/workspace-workforce-actions";
import { WorkforceSkippedPeople } from "../workforce/workforce-skipped-people";
import { Button } from "@/components/ui/button";

/** Copies only the Base Global's absences into the open draft; team, clocks and the grid are not touched. */
export function AbsencesSyncPanel({
  preview,
  disabled,
  onPreview,
  onApply,
  onCancel,
}: {
  preview: BoundWorkforcePreview | null;
  disabled: boolean;
  onPreview: () => void;
  onApply: () => void;
  onCancel: () => void;
}) {
  const absences = preview?.scope === "ABSENCES" ? preview : null;
  return (
    <section aria-labelledby="escala-absences-sync-title" className={layoutStyles.nextStep}>
      <h3 id="escala-absences-sync-title" className={textStyles.sectionTitle}>
        Atualizar só os afastamentos
      </h3>
      <p className={textStyles.muted}>
        Traz da Base Global os afastamentos novos, alterados ou encerrados e retira do rascunho os que a Base Global não lista, inclusive os lançados à mão
        (dias travados ficam). Equipe, horários, folgas e a grade continuam como estão.
      </p>
      <div className={layoutStyles.actions}>
        <Button type="button" disabled={disabled || Boolean(preview)} onClick={onPreview}>
          Conferir afastamentos
        </Button>
      </div>
      {absences && (
        <section className={layoutStyles.stackSmall} aria-label="Prévia dos afastamentos">
          <ul>
            <li>
              Dias de afastamento · {absences.addedAbsences} inclusões e {absences.removedAbsences} retiradas
            </li>
            <li>
              Marcações · {absences.changedDays} mudanças e {absences.pendingDays} novas pendências
            </li>
          </ul>
          <WorkforceSkippedPeople people={absences.skippedPeople} />
          <div className={layoutStyles.actions}>
            <Button type="button" variant="primary" disabled={disabled} onClick={onApply}>
              Aplicar afastamentos
            </Button>
            <Button type="button" onClick={onCancel}>
              Voltar
            </Button>
          </div>
        </section>
      )}
    </section>
  );
}
