"use client";

import { canDisplayEscalaAction, useEscalaClientAccess } from "../access-context";
import { buttonClass, panelClass, primaryClass } from "../controls";
import styles from "../escalas.module.css";
import { clock } from "../workspace/workspace-model";
import type { EscalasModel } from "./types";

export function DraftNotices({
  model,
  canSaveDraft,
  needsWorkforceSync,
}: {
  model: EscalasModel;
  canSaveDraft: boolean;
  needsWorkforceSync: boolean;
}) {
  const { input, workspace, conflict } = model;
  const access = useEscalaClientAccess();
  return (
    <>
      {conflict && input && canDisplayEscalaAction(access, "workspace.read", conflict.input.branchCode) && (
        <section className={panelClass} role="alert" aria-label="Comparar conflito de revisão">
          <h2 className={styles.sectionTitle}>Escolha como continuar sem sobrescrever em silêncio</h2>
          <p>
            Servidor: revisão {conflict.revision}, {conflict.input.employees.length} colaboradores,{" "}
            {conflict.input.defaultWeeklyHours}h. Sua edição: {input.employees.length} colaboradores,{" "}
            {input.defaultWeeklyHours}h.
          </p>
          <p>
            Usar sua edição substituirá o conteúdo do rascunho salvo na próxima revisão. A versão anterior permanece no
            histórico; bloqueios continuam protegidos pelo servidor.
          </p>
          <details>
            <summary className={styles.disclosureTrigger}>Conferir equipe e horários da revisão salva</summary>
            <div className={styles.reviewScroller}>
              <ul>
                {conflict.input.employees.map((person) => (
                  <li key={person.id}>
                    {person.registration} · {person.name} · {person.sector} / {person.role} · {person.weeklyHours}h ·{" "}
                    {person.planningEnabled === false ? "não incluído" : "incluído"}
                    <span className="block">
                      Horários:{" "}
                      {person.shiftIds
                        .map((id) =>
                          conflict?.input.shifts
                            .find((shift) => shift.id === id)
                            ?.segments.map(
                              (segment) =>
                                `${clock(segment.start)}–${clock(segment.end)}${segment.kind === "BREAK" ? " (intervalo)" : ""}`,
                            )
                            .join(" / "),
                        )
                        .join("; ") || "Sem horário fixo"}
                      . Folgas fixas:{" "}
                      {person.fixedOffDays.length
                        ? person.fixedOffDays
                            .map((day) => ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"][day])
                            .join(", ")
                        : "nenhuma"}
                      .{" "}
                      {
                        conflict.input.assignments.filter(
                          (day) => day.employeeId === person.id && day.kind === "ABSENCE",
                        ).length
                      }{" "}
                      dias de ausência;{" "}
                      {conflict.input.assignments.filter((day) => day.employeeId === person.id && day.locked).length}{" "}
                      dias bloqueados.
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </details>
          <div className={styles.actions}>
            <button type="button" className={buttonClass} onClick={model.closeConflict}>
              Manter edição aberta sem substituir
            </button>
            <button type="button" className={buttonClass} onClick={model.acceptServerRevision}>
              Usar revisão do servidor e descartar edição local
            </button>
            <button type="button" className={primaryClass} disabled={!conflict.canEdit} onClick={model.rebaseDraft}>
              Usar minha edição sobre a revisão {conflict.revision}
            </button>
          </div>
        </section>
      )}
      {!model.localBackup && model.dirty && (
        <p role="alert" className={styles.errorText}>
          O navegador não conseguiu guardar uma cópia temporária. Não recarregue nem feche esta aba antes da confirmação
          do salvamento.
        </p>
      )}
      {model.deferredRecovery && workspace && (
        <p role="status" className={styles.feedback}>
          Uma edição local foi preservada nesta aba.{" "}
          {workspace.status === "PUBLISHED"
            ? "A publicação não será alterada. Para recuperar a edição, reabra o planejamento como rascunho com uma conta autorizada."
            : "Para recuperá-la, confira o acesso de edição e a atualização da equipe e abra o rascunho novamente."}
        </p>
      )}
      {model.recovery && workspace && canSaveDraft && !needsWorkforceSync && (
        <section className={panelClass} role="alert" aria-label="Rascunho recuperável">
          <h2 className={styles.sectionTitle}>Há um rascunho preservado neste navegador</h2>
          <p>
            Originado na revisão {model.recovery.baseRevision}; a revisão salva atual é {workspace.revision}.{" "}
            {model.recovery.baseRevision !== workspace.revision
              ? "Restaurar usará seu rascunho como conteúdo da próxima revisão, substituindo o conteúdo atual após o salvamento. Confira antes de escolher. O histórico será mantido."
              : "Você pode retomar a edição sem refazer a importação."}
          </p>
          <div className={styles.actions}>
            <button type="button" className={primaryClass} disabled={Boolean(model.busy)} onClick={model.recoverDraft}>
              Restaurar meu rascunho sobre a revisão {workspace.revision}
            </button>
            <button type="button" className={buttonClass} onClick={model.ignoreRecovery}>
              Manter somente a revisão salva
            </button>
          </div>
        </section>
      )}
    </>
  );
}
