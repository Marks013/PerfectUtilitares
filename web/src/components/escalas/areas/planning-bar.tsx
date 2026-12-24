"use client";

import type { RefObject } from "react";
import { operationalDates } from "@/lib/escalas/dates";
import type { EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import { buttonClass } from "../controls";
import { DeletePlan } from "../plan/delete-plan";
import { SAVE_LABEL } from "../plan/draft-persistence";
import barStyles from "./planning-bar.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import textStyles from "../styles/text.module.css";
import { displayDate } from "../workspace/workspace-model";
import type { Can, EscalasModel } from "./types";

export function PlanningBar(props: {
  model: EscalasModel;
  input: EscalaInput;
  workspace: EscalaWorkspace;
  can: Can;
  unrestricted: boolean;
  scenarioTitle: RefObject<HTMLHeadingElement | null>;
  periodTrigger: RefObject<HTMLButtonElement | null>;
  showPeriodPanel: boolean;
  confirmingSwitch: boolean;
  onTogglePeriodPanel: () => void;
}) {
  const { model, input, workspace, can, unrestricted, scenarioTitle, periodTrigger, showPeriodPanel, confirmingSwitch, onTogglePeriodPanel } = props;
  const activeDates = operationalDates(input);
  return (
    <section className={barStyles.planningBar} aria-labelledby="escala-scenario-title">
      <div className={barStyles.planningContext}>
        <h2 ref={scenarioTitle} id="escala-scenario-title" tabIndex={-1} className={`${barStyles.scenarioTitle} ${feedbackStyles.feedbackFocus}`}>
          Filial {input.branchCode} · {input.branchName}
        </h2>
        <p className={textStyles.muted}>
          {input.periodMode === "PAYROLL_21_20" && "Ciclo 21–20 · "}
          {input.scheduleWorkbookDates && "Recorte importado · "}
          {displayDate(activeDates[0] ?? input.startDate)} a {displayDate(activeDates.at(-1) ?? input.endDate)}
        </p>
      </div>
      <span role="status" className={barStyles.saveStatus} data-state={model.saveState}>
        {workspace.status === "PUBLISHED" ? "Publicada" : "Rascunho"} · revisão {workspace.revision} · {SAVE_LABEL[model.saveState]}
      </span>
      <button
        type="button"
        ref={periodTrigger}
        className={buttonClass}
        aria-expanded={showPeriodPanel}
        aria-controls="escala-plan-picker"
        disabled={confirmingSwitch}
        onClick={onTogglePeriodPanel}
      >
        Trocar planejamento
      </button>
      {unrestricted && can("workspace.delete") && (
        <DeletePlan
          key={`${workspace.id}:${workspace.revision}`}
          workspace={workspace}
          dirty={model.dirty}
          busy={Boolean(model.busy) || model.saveState === "saving"}
          onDelete={model.deleteWorkspace}
        />
      )}
    </section>
  );
}
