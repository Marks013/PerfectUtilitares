"use client";

import type { EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import { Rules, Shifts } from "../rules/configuration";
import { buttonClass } from "../controls";
import { Coverage } from "../rules/coverage-import";
import styles from "../escalas.module.css";
import { ApprovalAdministration } from "../shared/lazy-panels";
import type { EscalaRecoveryRequest } from "../workspace/recovery-navigation";
import { AreaContent } from "../shared/view-activity";
import type { Adjustment, Area, EscalasModel } from "./types";

export function AdjustmentsArea(props: {
  model: EscalasModel;
  input: EscalaInput;
  workspace: EscalaWorkspace;
  area: Area;
  unrestricted: boolean;
  canReadReports: boolean;
  referencesOnly: boolean;
  adjustments: readonly { id: Adjustment; label: string }[];
  shownAdjustment: Adjustment;
  setAdjustment: (adjustment: Adjustment) => void;
  reviewContext: EscalaRecoveryRequest | null;
}) {
  const {
    model,
    input,
    workspace,
    area,
    unrestricted,
    canReadReports,
    referencesOnly,
    adjustments,
    shownAdjustment,
    setAdjustment,
    reviewContext,
  } = props;
  return (
    <section
      hidden={area !== "adjustments"}
      inert={area !== "adjustments"}
      id="escala-area-adjustments"
      className={styles.stack}
      aria-labelledby="escala-adjustments-title"
    >
      <AreaContent active={area === "adjustments"}>
        <h2 id="escala-adjustments-title" className={styles.sectionTitle}>
          Ajustes desta escala
        </h2>
        <fieldset className={styles.planningChoices}>
          <legend className="sr-only">Assunto dos ajustes</legend>
          {adjustments.map((item) => (
            <button
              key={item.id}
              type="button"
              className={buttonClass}
              aria-pressed={shownAdjustment === item.id}
              onClick={() => setAdjustment(item.id)}
            >
              {item.label}
            </button>
          ))}
        </fieldset>
        <div id="escala-rules" tabIndex={-1} hidden={shownAdjustment !== "rules"}>
          <Rules
            input={input}
            draft={workspace.status === "DRAFT"}
            disabled={!model.canEdit}
            onChange={model.update}
            holidaysHref={unrestricted ? "/admin/escalas/feriados" : undefined}
          />
        </div>
        {canReadReports && !referencesOnly && (
          <div hidden={shownAdjustment !== "coverage"}>
            <Coverage
              input={input}
              disabled={!model.canEdit}
              onChange={model.update}
              review={reviewContext?.coverageView === "minima" ? reviewContext : undefined}
            />
          </div>
        )}
        <div id="escala-advanced" hidden={shownAdjustment !== "shifts"}>
          <Shifts input={input} disabled={!model.canEdit} onChange={model.update} />
        </div>
        {unrestricted && (
          <div hidden={shownAdjustment !== "approval"}>
            <ApprovalAdministration
              key={`${workspace.id}:${workspace.revision}`}
              workspace={workspace}
              disabled={Boolean(model.busy || model.dirty || model.recovery || model.generated)}
              prepare={model.flushDraft}
              rebase={model.rebaseApproved}
            />
          </div>
        )}
        <div className={styles.actions}>
          <button type="button" className={buttonClass} disabled={!model.canEdit} onClick={model.validate}>
            Conferir dados atuais
          </button>
          <button
            type="button"
            className={buttonClass}
            disabled={!model.dirty || Boolean(model.busy) || model.saveState === "saving"}
            onClick={model.discard}
          >
            Descartar alterações locais
          </button>
        </div>
      </AreaContent>
    </section>
  );
}
