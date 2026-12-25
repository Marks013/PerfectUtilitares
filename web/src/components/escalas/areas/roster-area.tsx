"use client";

import type { ReactNode } from "react";
import { isHoursReferenceOnly } from "@/lib/escalas/hours/hours-reference";
import type { EscalaDisplayOrder } from "@/lib/escalas/presentation/order";
import type { EscalaEmployee } from "@/lib/escalas/types";
import { panelClass } from "../controls";
import editorStyles from "../roster/roster-editor.module.css";
import buttonsStyles from "@/components/ui/button.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { hasHourReferences } from "../rules/generation-mode-option";
import { HoursReferencePreview } from "../roster/hours-reference-preview";
import type { EscalaRecoveryRequest } from "../workspace/recovery-navigation";
import { Proposals } from "../review/results";
import { Roster } from "../roster/roster";
import { TrainingRosterNotice } from "../workforce/training-roster-notice";
import type { ReviewTarget } from "../review/review-target";
import { AreaContent } from "../shared/view-activity";
import type { Area, AreaPermissions, AreaPlan, AreaTeamSummary, AreaTraining } from "./types";
import { Button } from "@/components/ui/button";

export function RosterArea({
  model,
  input,
  workspace,
  area,
  setArea,
  permissions: {
    can,
    unrestricted,
    globalTeam,
    editRoster,
    editTeam,
    needsWorkforceSync,
    canImportWorkbook,
    canImportTeam,
    canAddApprovedEmployee,
    canSwapShift,
  },
  team: { hasRoster, included, emptyTeamHelp },
  view: { order, setOrder, reviewContext, hoursConsultation, setHoursConsultation },
  training,
  swap,
  catalogDisabled,
  resolve,
  onImportWorkbook,
  onGlobalAbsenceChanged,
}: AreaPlan & {
  setArea: (area: Area) => void;
  permissions: Pick<
    AreaPermissions,
    | "can"
    | "unrestricted"
    | "globalTeam"
    | "editRoster"
    | "editTeam"
    | "needsWorkforceSync"
    | "canImportWorkbook"
    | "canImportTeam"
    | "canAddApprovedEmployee"
    | "canSwapShift"
  >;
  team: AreaTeamSummary;
  view: {
    order: EscalaDisplayOrder;
    setOrder: (order: EscalaDisplayOrder) => void;
    reviewContext: EscalaRecoveryRequest | null;
    hoursConsultation: { workspaceId: string; date: string } | null;
    setHoursConsultation: (value: { workspaceId: string; date: string }) => void;
  };
  training: AreaTraining;
  swap: { editor: ReactNode; disabled: boolean; onSwap: (person: EscalaEmployee, date: string) => void };
  catalogDisabled: boolean;
  resolve: (target: ReviewTarget, context?: { employeeId: string }) => void;
  onImportWorkbook: () => void;
  onGlobalAbsenceChanged: () => void;
}) {
  const generationMode = input.generationMode ?? "DAYS_AND_HOURS";
  const rosterActive = area === "roster" || area === "hours";
  const rosterMode = area === "hours" ? "hours" : "rest";
  const referencesOnly = isHoursReferenceOnly(input);
  return (
    <section hidden={!rosterActive} inert={!rosterActive} id="escala-area-roster" className={layoutStyles.stackSmall} aria-labelledby="escala-grade-title">
      <AreaContent active={rosterActive}>
        <header className={layoutStyles.areaHeading}>
          <h2 id="escala-grade-title" className={textStyles.sectionTitle}>
            Grade de folgas e horários
          </h2>
          {!referencesOnly && (
            <fieldset className={buttonsStyles.planningChoices}>
              <legend className="sr-only">Visualização da grade</legend>
              <Button type="button" aria-pressed={rosterMode === "rest"} onClick={() => setArea("roster")}>
                Folgas
              </Button>
              <Button type="button" aria-pressed={rosterMode === "hours"} onClick={() => setArea("hours")}>
                Horários
              </Button>
            </fieldset>
          )}
          {canImportWorkbook && (
            <Button type="button" onClick={onImportWorkbook}>
              Importar planilha
            </Button>
          )}
        </header>
        {model.outdated && hasRoster && (
          <div role="status" className="app-radius-lg border border-app-border bg-app-warning-soft p-4 text-sm">
            <strong>Proposta desatualizada.</strong> Equipe, horários, regras ou calendário mudaram depois da última proposta. A grade salva foi preservada e o
            PDF do rascunho serve para conferência. A planilha XLSX e a aprovação interna são liberadas depois de gerar e aplicar uma nova proposta.
          </div>
        )}
        <Proposals
          active={rosterActive}
          input={input}
          generated={model.generated}
          disabled={!editRoster}
          onGenerated={model.applyGenerated}
          onDismiss={model.dismissProposals}
        />
        <TrainingRosterNotice
          key={`${workspace.id}:${workspace.revision}`}
          input={input}
          canManage={unrestricted && workspace.status === "DRAFT"}
          disabled={Boolean(catalogDisabled || model.conflict || model.pendingOpen || training.status?.phase === "pending")}
          onTrainingStatus={status => {
            training.onStatus(status);
          }}
        />
        <div id="escala-roster" tabIndex={-1} className={layoutStyles.stackSmall}>
          {hasRoster && (
            <p className={textStyles.muted}>
              Grade atual · revisão salva {workspace.revision}
              {model.dirty ? " · alterações aguardando salvamento" : ""}
              {model.generated ? " · a candidata acima ainda não foi aplicada" : ""}.
            </p>
          )}
          <div className={swap.editor ? editorStyles.editorColumns : layoutStyles.stackSmall}>
            {referencesOnly && hasHourReferences(input) ? (
              <HoursReferencePreview input={input} />
            ) : hasRoster ? (
              <Roster
                key={`${workspace.id}:${generationMode}`}
                active={rosterActive}
                input={input}
                validation={model.validation}
                disabled={!editRoster}
                onChange={model.update}
                onUndo={model.undoRoster}
                onReviewEmployee={employeeId => resolve("team", { employeeId })}
                permissions={{
                  canUnlock: can("workspace.unlock"),
                  canSetFixedRest: editTeam,
                  managedTeam: globalTeam,
                  published: workspace.status === "PUBLISHED",
                  workforceSyncRequired: needsWorkforceSync,
                }}
                display={{
                  mode: rosterMode,
                  order,
                  onOrderChange: setOrder,
                  hoursDate: hoursConsultation?.workspaceId === workspace.id ? hoursConsultation.date : "",
                  onHoursDateChange: date => setHoursConsultation({ workspaceId: workspace.id, date }),
                  review: reviewContext?.target === "roster" ? reviewContext : undefined,
                }}
                absences={{
                  openEnded: workspace.workforce?.openEndedAbsenceEmployeeIds,
                  legacyDays: workspace.workforce?.legacyAbsenceDays,
                  change: model.changeAbsence,
                  editDisabled: Boolean(!model.canEdit || model.dirty || model.saveState !== "saved" || model.generated || model.conflict),
                  onGlobalChanged: onGlobalAbsenceChanged,
                }}
                holidays={{
                  workspaceId: workspace.id,
                  revision: workspace.revision,
                  hoursEditDisabled: Boolean(model.dirty || model.saveState !== "saved" || model.generated || model.conflict),
                  changeClosedRest: model.changeClosedHolidayRest,
                }}
                shifts={{ onSwap: canSwapShift ? swap.onSwap : undefined, swapDisabled: swap.disabled }}
              />
            ) : (
              !model.generated && (
                <div className={`${panelClass} ${layoutStyles.emptyState}`}>
                  <h2 className={textStyles.sectionTitle}>Seu resultado aparecerá aqui</h2>
                  <p className="mt-2 text-sm text-app-muted">{included ? "Gere uma proposta com as regras deste planejamento." : emptyTeamHelp}</p>
                  {!included && (canImportTeam || canAddApprovedEmployee) && (
                    <Button type="button" className="mt-4" onClick={() => setArea("team")}>
                      {canImportTeam ? "Importar equipe" : "Cadastrar colaboradores"}
                    </Button>
                  )}
                </div>
              )
            )}
            {swap.editor}
          </div>
        </div>
      </AreaContent>
    </section>
  );
}
