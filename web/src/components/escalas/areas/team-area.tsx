"use client";

import type { ReactNode } from "react";
import type { EscalaEmployee, EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import { AbsenceImport } from "../absences/absence-import";
import { AbsencesSyncPanel } from "../absences/absences-sync-panel";
import { ApprovedEmployeeForm } from "../review/approved-forms";
import { primaryClass } from "../controls";
import { ImportEmployees } from "../rules/coverage-import";
import { Employees } from "../team/employees";
import { TeamEmployees } from "../team/employees-with-base";
import styles from "../escalas.module.css";
import { ManualAbsences } from "../absences/manual-absences";
import type { EscalaRecoveryRequest } from "../workspace/recovery-navigation";
import type { ReviewTarget } from "../review/validation-guidance";
import { AreaContent } from "../shared/view-activity";
import type { WorkforceTrainingStatus } from "../workforce/workforce-training-preview";
import { pruneMixed42Sectors } from "../workspace/workspace-model";
import type { Area, Can, EscalasModel } from "./types";

export function TeamArea(props: {
  model: EscalasModel;
  input: EscalaInput;
  workspace: EscalaWorkspace;
  area: Area;
  can: Can;
  unrestricted: boolean;
  manageSettings: boolean;
  importTeam: boolean;
  editTeam: boolean;
  globalTeam: boolean;
  needsWorkforceSync: boolean;
  canImportCompany: boolean;
  canSwapShift: boolean;
  swapDisabled: boolean;
  included: number;
  emptyTeamHelp: string;
  importButton: ReactNode;
  reviewContext: EscalaRecoveryRequest | null;
  teamRefresh: number;
  trainingStatus: WorkforceTrainingStatus | undefined;
  onTrainingStatus: (status: WorkforceTrainingStatus) => void;
  onBaseChanged: () => void;
  swapEditor: (employee: EscalaEmployee, done: () => void) => ReactNode;
  resolve: (target: ReviewTarget) => void;
}) {
  const {
    model,
    input,
    workspace,
    area,
    can,
    unrestricted,
    manageSettings,
    importTeam,
    editTeam,
    globalTeam,
    needsWorkforceSync,
    canImportCompany,
    canSwapShift,
    swapDisabled,
    included,
    emptyTeamHelp,
    importButton,
    reviewContext,
    teamRefresh,
    trainingStatus,
    onTrainingStatus,
    onBaseChanged,
    swapEditor,
    resolve,
  } = props;
  return (
    <section
      hidden={area !== "team"}
      inert={area !== "team"}
      id="escala-area-team"
      aria-labelledby="escala-team-title"
      className={styles.stackSmall}
    >
      <AreaContent active={area === "team"}>
        <div id="escala-team" tabIndex={-1}>
          <h2 id="escala-team-title" className={styles.sectionTitle}>
            Equipe da filial
          </h2>
          <p className={styles.muted}>
            {included
              ? `${included} ${included === 1 ? "colaborador incluído" : "colaboradores incluídos"}. Confira os dados antes de montar a escala.`
              : emptyTeamHelp}
          </p>
        </div>
        {!input.employees.length && importButton}
        {importTeam && !globalTeam && workspace.status === "DRAFT" && (
          <details className={styles.disclosure} open={(!canImportCompany && !included) || undefined}>
            <summary className={styles.disclosureTrigger}>Substituir arquivos apenas deste rascunho</summary>
            <div className={styles.stackSmall}>
              <ImportEmployees
                workspace={workspace}
                disabled={
                  workspace.status !== "DRAFT" ||
                  !workspace.canEdit ||
                  Boolean(model.recovery || model.generated || model.conflict)
                }
                operationPending={Boolean(model.busy)}
                pendingSave={model.dirty}
                onSave={model.save}
                replaceImport={model.replaceImport}
              />
              <AbsenceImport
                workspace={workspace}
                disabled={
                  workspace.status !== "DRAFT" ||
                  !workspace.canEdit ||
                  Boolean(model.recovery || model.generated || model.conflict)
                }
                operationPending={Boolean(model.busy)}
                pendingSave={model.dirty}
                onSave={model.save}
                replaceImport={model.replaceImport}
              />
            </div>
          </details>
        )}
        {(!globalTeam || Boolean(workspace.workforce?.legacyAbsenceDays?.length)) &&
          workspace.canEdit &&
          workspace.status === "DRAFT" &&
          can("workspace.save") &&
          can("employee.manage") && (
            <ManualAbsences
              key={`${workspace.id}:${workspace.revision}`}
              workspace={workspace}
              administrator={unrestricted}
              legacyOnly={globalTeam}
              disabled={Boolean(
                !model.canEdit || model.dirty || model.saveState !== "saved" || model.generated || model.conflict,
              )}
              changeAbsence={model.changeAbsence}
            />
          )}
        {input.employees.length > 0 && (
          <div id="escala-team-restrictions" className={styles.stackSmall}>
            <div
              id="escala-team-review"
              tabIndex={-1}
              className="scroll-mt-24 rounded-md p-2 focus:outline-2 focus:outline-app-action-blue"
            >
              {reviewContext?.target === "team" && (
                <p className={styles.muted}>
                  Confira as folgas fixas e os horários permitidos do colaborador indicado. Dias bloqueados e ausências
                  aparecem na área Escala. Nada será alterado apenas por abrir esta conferência.
                </p>
              )}
            </div>
            <TeamEmployees
              linked={globalTeam && can("employee.manage")}
              refreshKey={teamRefresh}
              onTrainingStatus={onTrainingStatus}
              trainingWritePending={trainingStatus?.phase === "pending"}
              onBaseChanged={onBaseChanged}
              input={input}
              disabled={!editTeam}
              managedTeam={globalTeam}
              swapDisabled={swapDisabled}
              onStandingHolidayRest={
                unrestricted && workspace.status === "DRAFT" ? model.changeStandingHolidayRest : undefined
              }
              onStandingHolidayRestAll={
                unrestricted && workspace.status === "DRAFT" ? model.changeStandingHolidayRestAll : undefined
              }
              standingHolidayRestDisabled={Boolean(
                !model.canEdit || model.dirty || model.saveState !== "saved" || model.generated || model.conflict,
              )}
              renderSwap={canSwapShift ? swapEditor : undefined}
              onRemoveEmployee={globalTeam ? undefined : model.removeEmployee}
              onChange={(next) => model.update(manageSettings ? pruneMixed42Sectors(next) : next)}
              review={reviewContext?.target === "team" ? reviewContext : undefined}
              headerAction={importButton}
            />
          </div>
        )}
        {globalTeam &&
          !needsWorkforceSync &&
          workspace.canEdit &&
          workspace.status === "DRAFT" &&
          can("workspace.save") &&
          can("employee.manage") && (
            <AbsencesSyncPanel
              preview={model.workforcePreview}
              disabled={Boolean(
                model.busy ||
                  model.dirty ||
                  model.recovery ||
                  model.generated ||
                  model.conflict ||
                  model.pendingOpen ||
                  model.saveState !== "saved",
              )}
              onPreview={model.previewAbsencesUpdate}
              onApply={model.applyWorkforceUpdate}
              onCancel={model.dismissWorkforceUpdate}
            />
          )}
        {input.employees.length === 0 && unrestricted && !globalTeam && (
          <Employees input={input} disabled={!editTeam} onChange={model.update} />
        )}
        {!globalTeam && can("employee.manage") && (
          <ApprovedEmployeeForm
            key={workspace.id}
            workspace={workspace}
            disabled={!editTeam || Boolean(model.generated)}
            add={model.addEmployee}
          />
        )}
        {included > 0 && (
          <div className={styles.inlineActions}>
            <button type="button" className={primaryClass} onClick={() => resolve("generate")}>
              Continuar para montar escala
            </button>
          </div>
        )}
      </AreaContent>
    </section>
  );
}
