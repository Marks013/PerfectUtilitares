"use client";

import type { ReactNode } from "react";
import { isHoursReferenceOnly } from "@/lib/escalas/hours-reference";
import type { EscalaDisplayOrder } from "@/lib/escalas/order";
import type { EscalaEmployee, EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import { buttonClass, panelClass } from "../controls";
import styles from "../escalas.module.css";
import { hasHourReferences } from "../rules/generation-mode-option";
import { HoursReferencePreview } from "../roster/hours-reference-preview";
import type { EscalaRecoveryRequest } from "../workspace/recovery-navigation";
import { Proposals } from "../review/results";
import { Roster } from "../roster/roster";
import { TrainingRosterNotice } from "../workforce/training-roster-notice";
import type { ReviewTarget } from "../review/validation-guidance";
import { AreaContent } from "../shared/view-activity";
import type { WorkforceTrainingStatus } from "../workforce/workforce-training-preview";
import type { Area, Can, EscalasModel } from "./types";

export function RosterArea(props: {
  model: EscalasModel;
  input: EscalaInput;
  workspace: EscalaWorkspace;
  area: Area;
  setArea: (area: Area) => void;
  onImportWorkbook: () => void;
  can: Can;
  unrestricted: boolean;
  globalTeam: boolean;
  editRoster: boolean;
  editTeam: boolean;
  needsWorkforceSync: boolean;
  canImportWorkbook: boolean;
  canImportTeam: boolean;
  canAddApprovedEmployee: boolean;
  canSwapShift: boolean;
  swapDisabled: boolean;
  catalogDisabled: boolean;
  hasRoster: boolean;
  included: number;
  emptyTeamHelp: string;
  order: EscalaDisplayOrder;
  setOrder: (order: EscalaDisplayOrder) => void;
  reviewContext: EscalaRecoveryRequest | null;
  resolve: (target: ReviewTarget, context?: { employeeId: string }) => void;
  trainingStatus: WorkforceTrainingStatus | undefined;
  onTrainingStatus: (status: WorkforceTrainingStatus) => void;
  hoursConsultation: { workspaceId: string; date: string } | null;
  setHoursConsultation: (value: { workspaceId: string; date: string }) => void;
  shiftEditor: ReactNode;
  onSwap: (person: EscalaEmployee, date: string) => void;
  onGlobalAbsenceChanged: () => void;
}) {
  const {
    model,
    input,
    workspace,
    area,
    setArea,
    onImportWorkbook,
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
    swapDisabled,
    catalogDisabled,
    hasRoster,
    included,
    emptyTeamHelp,
    order,
    setOrder,
    reviewContext,
    resolve,
    trainingStatus,
    onTrainingStatus,
    hoursConsultation,
    setHoursConsultation,
    shiftEditor,
    onSwap,
    onGlobalAbsenceChanged,
  } = props;
  const generationMode = input.generationMode ?? "DAYS_AND_HOURS";
  const rosterActive = area === "roster" || area === "hours";
  const rosterMode = area === "hours" ? "hours" : "rest";
  const referencesOnly = isHoursReferenceOnly(input);
  return (
    <section
      hidden={!rosterActive}
      inert={!rosterActive}
      id="escala-area-roster"
      className={styles.stackSmall}
      aria-labelledby="escala-grade-title"
    >
      <AreaContent active={rosterActive}>
        <header className={styles.areaHeading}>
          <h2 id="escala-grade-title" className={styles.sectionTitle}>
            Grade de folgas e horários
          </h2>
          {!referencesOnly && (
            <fieldset className={styles.planningChoices}>
              <legend className="sr-only">Visualização da grade</legend>
              <button
                type="button"
                className={buttonClass}
                aria-pressed={rosterMode === "rest"}
                onClick={() => setArea("roster")}
              >
                Folgas
              </button>
              <button
                type="button"
                className={buttonClass}
                aria-pressed={rosterMode === "hours"}
                onClick={() => setArea("hours")}
              >
                Horários
              </button>
            </fieldset>
          )}
          {canImportWorkbook && (
            <button type="button" className={buttonClass} onClick={onImportWorkbook}>
              Importar planilha
            </button>
          )}
        </header>
        {model.outdated && hasRoster && (
          <div role="status" className="app-radius-lg border border-app-border bg-app-warning-soft p-4 text-sm">
            <strong>Proposta desatualizada.</strong> Equipe, horários, regras ou calendário mudaram depois da última
            proposta. A grade salva foi preservada e o PDF do rascunho serve para conferência. A planilha XLSX e a
            aprovação interna são liberadas depois de gerar e aplicar uma nova proposta.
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
          disabled={Boolean(
            catalogDisabled || model.conflict || model.pendingOpen || trainingStatus?.phase === "pending",
          )}
          onTrainingStatus={(status) => {
            onTrainingStatus(status);
          }}
        />
        <div id="escala-roster" tabIndex={-1} className={styles.stackSmall}>
          {hasRoster && (
            <p className={styles.muted}>
              Grade atual · revisão salva {workspace.revision}
              {model.dirty ? " · alterações aguardando salvamento" : ""}
              {model.generated ? " · a candidata acima ainda não foi aplicada" : ""}.
            </p>
          )}
          <div className={shiftEditor ? styles.editorColumns : styles.stackSmall}>
            {referencesOnly && hasHourReferences(input) ? (
              <HoursReferencePreview input={input} />
            ) : hasRoster ? (
              <Roster
                active={rosterActive}
                mode={rosterMode}
                order={order}
                onOrderChange={setOrder}
                key={`${workspace.id}:${generationMode}`}
                input={input}
                managedTeam={globalTeam}
                published={workspace.status === "PUBLISHED"}
                openEndedAbsenceEmployeeIds={workspace.workforce?.openEndedAbsenceEmployeeIds}
                review={reviewContext?.target === "roster" ? reviewContext : undefined}
                onReviewEmployee={(employeeId) => resolve("team", { employeeId })}
                validation={model.validation}
                disabled={!editRoster}
                workforceSyncRequired={needsWorkforceSync}
                hoursDate={hoursConsultation?.workspaceId === workspace.id ? hoursConsultation.date : ""}
                onHoursDateChange={(date) => setHoursConsultation({ workspaceId: workspace.id, date })}
                canSetFixedRest={editTeam}
                canUnlock={can("workspace.unlock")}
                onUndo={model.undoRoster}
                onChange={model.update}
                swapDisabled={swapDisabled}
                onSwap={canSwapShift ? onSwap : undefined}
                changeAbsence={model.changeAbsence}
                legacyAbsenceDays={workspace.workforce?.legacyAbsenceDays}
                workspaceId={workspace.id}
                revision={workspace.revision}
                changeClosedHolidayRest={model.changeClosedHolidayRest}
                holidayHoursEditDisabled={Boolean(
                  model.dirty || model.saveState !== "saved" || model.generated || model.conflict,
                )}
                absenceEditDisabled={Boolean(
                  !model.canEdit || model.dirty || model.saveState !== "saved" || model.generated || model.conflict,
                )}
                onGlobalAbsenceChanged={onGlobalAbsenceChanged}
              />
            ) : (
              !model.generated && (
                <div className={`${panelClass} ${styles.emptyState}`}>
                  <h2 className={styles.sectionTitle}>Seu resultado aparecerá aqui</h2>
                  <p className="mt-2 text-sm text-app-muted">
                    {included ? "Gere uma proposta com as regras deste planejamento." : emptyTeamHelp}
                  </p>
                  {!included && (canImportTeam || canAddApprovedEmployee) && (
                    <button type="button" className={`${buttonClass} mt-4`} onClick={() => setArea("team")}>
                      {canImportTeam ? "Importar equipe" : "Cadastrar colaboradores"}
                    </button>
                  )}
                </div>
              )
            )}
            {shiftEditor}
          </div>
        </div>
      </AreaContent>
    </section>
  );
}
