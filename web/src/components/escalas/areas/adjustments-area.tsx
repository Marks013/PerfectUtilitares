"use client";

import { Rules, Shifts } from "../rules/configuration";
import { Coverage } from "../rules/coverage-import";
import buttonsStyles from "@/components/ui/button.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { ApprovalAdministration } from "../shared/lazy-panels";
import type { EscalaRecoveryRequest } from "../workspace/recovery-navigation";
import { AreaContent } from "../shared/view-activity";
import type { Adjustment, AreaPermissions, AreaPlan } from "./types";
import { Button } from "@/components/ui/button";

export function AdjustmentsArea({
  model,
  input,
  workspace,
  area,
  permissions: { unrestricted, canReadReports },
  referencesOnly,
  subjects,
  reviewContext,
}: AreaPlan & {
  permissions: Pick<AreaPermissions, "unrestricted" | "canReadReports">;
  referencesOnly: boolean;
  subjects: { options: readonly { id: Adjustment; label: string }[]; shown: Adjustment; show: (adjustment: Adjustment) => void };
  reviewContext: EscalaRecoveryRequest | null;
}) {
  return (
    <section
      hidden={area !== "adjustments"}
      inert={area !== "adjustments"}
      id="escala-area-adjustments"
      className={layoutStyles.stack}
      aria-labelledby="escala-adjustments-title"
    >
      <AreaContent active={area === "adjustments"}>
        <h2 id="escala-adjustments-title" className={textStyles.sectionTitle}>
          Ajustes desta escala
        </h2>
        <fieldset className={buttonsStyles.planningChoices}>
          <legend className="sr-only">Assunto dos ajustes</legend>
          {subjects.options.map(item => (
            <Button key={item.id} type="button" aria-pressed={subjects.shown === item.id} onClick={() => subjects.show(item.id)}>
              {item.label}
            </Button>
          ))}
        </fieldset>
        <div id="escala-rules" tabIndex={-1} hidden={subjects.shown !== "rules"}>
          <Rules
            input={input}
            draft={workspace.status === "DRAFT"}
            disabled={!model.canEdit}
            onChange={model.update}
            holidaysHref={unrestricted ? "/admin/escalas/feriados" : undefined}
          />
        </div>
        {canReadReports && !referencesOnly && (
          <div hidden={subjects.shown !== "coverage"}>
            <Coverage
              input={input}
              disabled={!model.canEdit}
              onChange={model.update}
              review={reviewContext?.coverageView === "minima" ? reviewContext : undefined}
            />
          </div>
        )}
        <div id="escala-advanced" hidden={subjects.shown !== "shifts"}>
          <Shifts input={input} disabled={!model.canEdit} onChange={model.update} />
        </div>
        {unrestricted && (
          <div hidden={subjects.shown !== "approval"}>
            <ApprovalAdministration
              key={`${workspace.id}:${workspace.revision}`}
              workspace={workspace}
              disabled={Boolean(model.busy || model.dirty || model.recovery || model.generated)}
              prepare={model.flushDraft}
              rebase={model.rebaseApproved}
            />
          </div>
        )}
        <div className={layoutStyles.actions}>
          <Button type="button" disabled={!model.canEdit} onClick={model.validate}>
            Conferir dados atuais
          </Button>
          <Button type="button" disabled={!model.dirty || Boolean(model.busy) || model.saveState === "saving"} onClick={model.discard}>
            Descartar alterações locais
          </Button>
        </div>
      </AreaContent>
    </section>
  );
}
