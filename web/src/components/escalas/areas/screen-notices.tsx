import { buttonClass, panelClass } from "../controls";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import type { WorkforceTrainingStatus } from "../workforce/workforce-training-preview";
import { WORKFORCE_UPDATE_REQUIRES_ACCESS } from "../workspace/workspace-feedback-model";

export function TrainingStatusNotice({ status, onClose }: { status: WorkforceTrainingStatus; onClose: () => void }) {
  return (
    <div className={feedbackStyles.feedback} role={status.phase === "error" ? "alert" : "status"}>
      <p>{status.message}</p>
      {status.phase !== "pending" && (
        <button type="button" className={buttonClass} onClick={onClose}>
          Fechar aviso de treinamento
        </button>
      )}
    </div>
  );
}

export function AutomaticPreviewActions({ busy, onShow, onDismiss }: { busy: boolean; onShow: () => void; onDismiss: () => void }) {
  return (
    <section aria-label="Prévia automática do planejamento" className={layoutStyles.nextStep}>
      <button type="button" className={buttonClass} onClick={onShow}>
        Ver prévia na Grade
      </button>
      <button type="button" className={buttonClass} disabled={busy} onClick={onDismiss}>
        Descartar sugestão
      </button>
    </section>
  );
}

export function WorkforceSyncReminder({ canSaveDraft, onOpen }: { canSaveDraft: boolean; onOpen: () => void }) {
  return (
    <div className={layoutStyles.nextStep}>
      <p>{canSaveDraft ? "A equipe deste rascunho precisa de atualização." : WORKFORCE_UPDATE_REQUIRES_ACCESS}</p>
      {canSaveDraft && (
        <button type="button" className={buttonClass} onClick={onOpen}>
          Conferir atualização da equipe
        </button>
      )}
    </div>
  );
}

export function CalendarUpgradePanel({ needsCivilMonth, disabled, onUpgrade }: { needsCivilMonth: boolean; disabled: boolean; onUpgrade: () => void }) {
  return (
    <section className={panelClass} aria-label={needsCivilMonth ? "Limitar escala ao mês" : "Atualizar semana do planejamento"}>
      <p className={textStyles.muted}>
        {needsCivilMonth
          ? "Crie um rascunho do dia 1º ao último dia do mês. A escala original, os afastamentos e os bloqueios serão preservados."
          : "Para usar domingo como primeiro dia da semana, crie um novo rascunho a partir deste. O original, seus afastamentos e bloqueios serão preservados."}
      </p>
      <button type="button" className={buttonClass} disabled={disabled} onClick={onUpgrade}>
        {needsCivilMonth ? "Criar rascunho só deste mês" : "Usar semana de domingo a sábado"}
      </button>
    </section>
  );
}
