"use client";

import { type RefObject, useEffect, useRef } from "react";
import { CreateApprovedPlan } from "../review/approved-forms";
import { buttonClass, panelClass, primaryClass } from "../controls";
import { CreatePlan } from "./create-plan";
import { PlanSelector, planPeriod } from "./plan-selector";
import type { useEscalasWorkspace, WorkspaceSummary } from "../workspace/use-escalas-workspace";
import periodStyles from "./planning-period.module.css";
import buttonsStyles from "../styles/button.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";

type PeriodAction = "open" | "create";
type PickerModel = Pick<
  ReturnType<typeof useEscalasWorkspace>,
  | "indexFailed"
  | "retryIndex"
  | "busy"
  | "error"
  | "createMonth"
  | "dirty"
  | "recovery"
  | "generated"
  | "conflict"
  | "pendingOpen"
  | "saveState"
  | "canEdit"
  | "saveAndOpen"
  | "open"
  | "setPendingOpen"
>;

export function WorkspacePlanPicker({
  model,
  plans,
  currentId,
  picker,
  show,
  canClose,
  canCreate,
  canSaveDraft,
  unrestricted,
  showEmptySelection,
  action,
  onAction,
  onClose,
  onRequest,
}: {
  model: PickerModel;
  plans: readonly WorkspaceSummary[];
  currentId?: string;
  picker: RefObject<HTMLElement | null>;
  show: boolean;
  canClose: boolean;
  canCreate: boolean;
  canSaveDraft: boolean;
  unrestricted: boolean;
  showEmptySelection: boolean;
  action: PeriodAction;
  onAction: (action: PeriodAction) => void;
  onClose: () => void;
  onRequest: (id: string | null) => void;
}) {
  const switchTitle = useRef<HTMLHeadingElement>(null);
  const pendingId = canClose ? model.pendingOpen : null;
  const destination = pendingId ? plans.find(plan => plan.id === pendingId) : undefined;
  const busy = Boolean(model.busy);
  const createDisabled = Boolean(
    busy || model.dirty || model.recovery || model.generated || model.conflict || model.pendingOpen || model.saveState === "saving",
  );
  useEffect(() => {
    if (pendingId) switchTitle.current?.focus();
  }, [pendingId]);

  function cancelSwitch() {
    onRequest(null);
    model.setPendingOpen(null);
    requestAnimationFrame(() => {
      const panel = picker.current;
      (panel?.querySelector<HTMLElement>('button[type="submit"]:not(:disabled)') ?? panel)?.focus();
    });
  }

  return (
    <section
      ref={picker}
      id="escala-plan-picker"
      tabIndex={-1}
      hidden={!show}
      inert={!show}
      className={`${panelClass} ${periodStyles.periodPanel} ${feedbackStyles.feedbackFocus}`}
      aria-labelledby="escala-list-title"
      onKeyDown={event => {
        if (event.key !== "Escape" || !canClose) return;
        event.preventDefault();
        if (pendingId) {
          if (!busy) cancelSwitch();
        } else onClose();
      }}
    >
      <h2 id="escala-list-title" className={textStyles.sectionTitle}>
        Selecionar planejamento
      </h2>
      {canCreate && (
        <fieldset className={buttonsStyles.planningChoices} disabled={Boolean(pendingId)}>
          <legend className="sr-only">Como selecionar o planejamento</legend>
          <button type="button" className={buttonClass} aria-pressed={action === "open"} onClick={() => onAction("open")}>
            Abrir existente
          </button>
          <button type="button" className={buttonClass} aria-pressed={action === "create"} onClick={() => onAction("create")}>
            Criar planejamento
          </button>
        </fieldset>
      )}
      {action === "create" && show ? (
        unrestricted ? (
          <CreatePlan disabled={createDisabled} createMonth={model.createMonth} plans={plans} openId={currentId} />
        ) : (
          <CreateApprovedPlan embedded disabled={createDisabled} createMonth={model.createMonth} plans={plans} openId={currentId} />
        )
      ) : (
        action === "open" &&
        (plans.length > 0 || showEmptySelection ? (
          <PlanSelector
            plans={plans}
            selectedId={currentId}
            disabled={Boolean(busy || pendingId)}
            onSelect={id => {
              onRequest(id);
              model.open(id);
            }}
            showSummary={!currentId}
          />
        ) : (
          <p className={textStyles.muted}>
            {busy
              ? "Carregando planejamentos…"
              : model.error
                ? "Não foi possível carregar os planejamentos. Confira a orientação abaixo."
                : "Nenhum planejamento disponível para este acesso."}
          </p>
        ))
      )}
      {model.indexFailed && !busy && (
        <button type="button" className={buttonClass} onClick={model.retryIndex}>
          Carregar planejamentos novamente
        </button>
      )}
      {pendingId && (
        <section className={feedbackStyles.feedback} data-tone="warning" aria-labelledby="escala-switch-title">
          <h3 id="escala-switch-title" ref={switchTitle} tabIndex={-1} className={`${textStyles.sectionTitle} ${feedbackStyles.feedbackFocus}`}>
            Confirme a troca de planejamento
          </h3>
          {destination ? (
            <p>
              <strong>Destino</strong> · Filial {destination.input.branchCode} · {destination.input.branchName} · {planPeriod(destination).label} · revisão{" "}
              {destination.revision}
            </p>
          ) : (
            <p>O planejamento escolhido não está mais disponível para este acesso.</p>
          )}
          {model.dirty && <p>Há alterações ainda não salvas.</p>}
          {model.generated && <p>A proposta ainda não foi aplicada. Ao trocar de planejamento, ela será descartada.</p>}
          <div className={layoutStyles.actions}>
            <button type="button" className={buttonClass} disabled={busy} onClick={cancelSwitch}>
              Permanecer neste planejamento
            </button>
            {destination && model.dirty && canSaveDraft && (
              <button
                type="button"
                className={primaryClass}
                disabled={busy || !model.canEdit || model.saveState === "saving"}
                onClick={() => model.saveAndOpen(destination.id)}
              >
                {model.generated ? "Salvar edição e abrir sem a proposta" : "Salvar e abrir"}
              </button>
            )}
            {destination && (
              <button type="button" className={buttonClass} disabled={busy} onClick={() => model.open(destination.id, true)}>
                {model.generated ? (model.dirty ? "Descartar edição e proposta e abrir" : "Descartar proposta e abrir") : "Descartar alterações e abrir"}
              </button>
            )}
          </div>
        </section>
      )}
    </section>
  );
}
