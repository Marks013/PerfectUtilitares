"use client";

import type { RefObject } from "react";
import type { EscalaInput } from "@/lib/escalas/types";
import { buttonClass, panelClass, primaryClass } from "../controls";
import styles from "../escalas.module.css";
import { WORKFORCE_UPDATE_REQUIRES_ACCESS } from "../workspace/workspace-feedback-model";
import { WorkforceEmploymentChanges } from "../workforce/workforce-employment-changes";
import { WorkforceSkippedPeople } from "../workforce/workforce-skipped-people";
import type { Area, EscalasModel } from "./types";

export function WorkforceSyncPanel({
  model,
  input,
  area,
  canSaveDraft,
  workforceReviewHeading,
  workforceUpdateButton,
}: {
  model: EscalasModel;
  input: EscalaInput;
  area: Area;
  canSaveDraft: boolean;
  workforceReviewHeading: RefObject<HTMLHeadingElement | null>;
  workforceUpdateButton: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <section
      id="escala-workforce-sync"
      hidden={area !== "team"}
      inert={area !== "team"}
      tabIndex={-1}
      aria-labelledby="escala-workforce-sync-title"
      className={panelClass}
    >
      <h2 id="escala-workforce-sync-title" className={styles.sectionTitle}>
        Atualização da equipe
      </h2>
      {canSaveDraft ? (
        <>
          <p className={styles.muted}>
            A Base Global mudou. Confira o impacto neste rascunho antes de calcular, publicar ou gerar arquivos.
          </p>
          <div className={styles.actions}>
            <button
              ref={workforceUpdateButton}
              type="button"
              className={buttonClass}
              disabled={Boolean(
                model.busy ||
                  model.dirty ||
                  model.recovery ||
                  model.generated ||
                  model.conflict ||
                  model.pendingOpen ||
                  model.workforcePreview,
              )}
              onClick={model.previewWorkforceUpdate}
            >
              Atualizar somente o necessário
            </button>
            <button
              type="button"
              className={buttonClass}
              disabled={Boolean(
                model.busy || model.dirty || model.recovery || model.generated || model.conflict || model.pendingOpen,
              )}
              onClick={model.keepWorkforceDraft}
            >
              Manter equipe do rascunho como está
            </button>
          </div>
          {model.workforcePreview && model.workforcePreview.scope !== "ABSENCES" && (
            <div className={styles.stackSmall}>
              <h3 ref={workforceReviewHeading} tabIndex={-1} className={styles.sectionTitle}>
                Confira antes de aplicar
              </h3>
              <p className={styles.muted}>
                Um novo horário padrão pode atualizar os dias de trabalho editáveis. Dias protegidos, seleções manuais e
                datas fora do recorte da planilha mantêm suas marcações. Dias antes da admissão ou depois do
                desligamento saem do rascunho, mesmo ajustados à mão.
              </p>
              <ul>
                <li>
                  Equipe · {model.workforcePreview.addedEmployees} inclusões, {model.workforcePreview.removedEmployees}{" "}
                  retiradas e {model.workforcePreview.updatedEmployees} atualizações
                </li>
                <li>
                  Dias de afastamento · {model.workforcePreview.addedAbsences} inclusões e{" "}
                  {model.workforcePreview.removedAbsences} retiradas
                </li>
                <li>
                  Marcações · {model.workforcePreview.changedDays} mudanças e {model.workforcePreview.pendingDays} novas
                  pendências
                </li>
              </ul>
              <WorkforceEmploymentChanges changes={model.workforcePreview.employmentChanges} people={input.employees} />
              <WorkforceSkippedPeople people={model.workforcePreview.skippedPeople} />
              <div className={styles.actions}>
                <button
                  type="button"
                  className={primaryClass}
                  disabled={Boolean(
                    model.busy ||
                      model.dirty ||
                      model.recovery ||
                      model.generated ||
                      model.conflict ||
                      model.pendingOpen,
                  )}
                  onClick={model.applyWorkforceUpdate}
                >
                  Aplicar atualização
                </button>
                <button
                  type="button"
                  className={buttonClass}
                  onClick={() => {
                    model.dismissWorkforceUpdate();
                    requestAnimationFrame(() => workforceUpdateButton.current?.focus());
                  }}
                >
                  Voltar
                </button>
              </div>
            </div>
          )}
        </>
      ) : (
        <p className={styles.muted}>{WORKFORCE_UPDATE_REQUIRES_ACCESS}</p>
      )}
    </section>
  );
}
