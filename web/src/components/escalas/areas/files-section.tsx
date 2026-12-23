"use client";

import { isHoursReferenceOnly } from "@/lib/escalas/hours-reference";
import type { EscalaDisplayOrder } from "@/lib/escalas/order";
import type { EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import type { WorkspaceSummary } from "../workspace/use-escalas-workspace";
import styles from "../escalas.module.css";
import { FilesArea, type FilesTab } from "../reports/files-area";
import filesStyles from "../reports/files-area.module.css";
import { hasHourReferences } from "../rules/generation-mode-option";
import { OperationalReports, PeriodReport, ScheduleWorkbookImport, VacationReportDownload } from "../shared/lazy-panels";
import { Publication } from "../review/results";
import { AreaContent } from "../shared/view-activity";
import type { Area, Can, EscalasModel } from "./types";

export function FilesSection(props: {
  model: EscalasModel;
  input: EscalaInput;
  workspace: EscalaWorkspace;
  area: Area;
  setArea: (area: Area) => void;
  filesTab: FilesTab;
  setFilesTab: (tab: FilesTab) => void;
  can: Can;
  plans: readonly WorkspaceSummary[];
  order: EscalaDisplayOrder;
  hasRoster: boolean;
  approvalRevoked: boolean;
  canReadReports: boolean;
  canSaveDraft: boolean;
  canImportWorkbook: boolean;
  editRoster: boolean;
  generate: boolean;
  reportBlockedReason: string | undefined;
  vacationReportBlockedReason: string | undefined;
  exportInProgress: boolean;
  onExportStateChange: (request: symbol, active: boolean) => void;
  onWorkbookImported: (saved: EscalaWorkspace) => boolean;
}) {
  const {
    model,
    input,
    workspace,
    area,
    setArea,
    filesTab,
    setFilesTab,
    can,
    plans,
    order,
    hasRoster,
    approvalRevoked,
    canReadReports,
    canSaveDraft,
    canImportWorkbook,
    editRoster,
    generate,
    reportBlockedReason,
    vacationReportBlockedReason,
    exportInProgress,
    onExportStateChange,
    onWorkbookImported,
  } = props;
  const generationMode = input.generationMode ?? "DAYS_AND_HOURS";
  const referencesOnly = isHoursReferenceOnly(input);
  return (
    <section
      hidden={area !== "files"}
      inert={area !== "files"}
      id="escala-area-files"
      className={`${styles.stackSmall} ${filesStyles.section}`}
      aria-labelledby="escala-files-title"
    >
      <AreaContent active={area === "files"}>
        <h2 id="escala-files-title" className={styles.sectionTitle}>
          Arquivos da escala
        </h2>
        <FilesArea
          tab={filesTab}
          onTab={setFilesTab}
          downloads={
            <>
              {(hasRoster || (referencesOnly && hasHourReferences(input)) || workspace.status === "PUBLISHED") &&
                !approvalRevoked && (
                  <Publication
                    view="files"
                    workforceUpdateInWorkspace
                    key={`${workspace.id}:${generationMode}`}
                    workspace={workspace}
                    order={order}
                    validation={model.validation}
                    dirty={model.dirty}
                    outdated={model.outdated}
                    busy={Boolean(model.busy || model.recovery || exportInProgress)}
                    onPublish={model.publish}
                    onRegenerate={generate ? () => setArea("generate") : undefined}
                    onPrepare={model.flushDraft}
                    isCurrent={model.isCurrentRevision}
                    candidatePending={Boolean(model.generated)}
                    canUseCandidate={editRoster && Boolean(model.generated?.validation.valid)}
                    onUseCandidate={model.applyGenerated}
                    onExportStateChange={onExportStateChange}
                  />
                )}
              {(can("export.schedule.pdf") ||
                (!approvalRevoked && (canReadReports || can("export.schedule.xlsx")))) && (
                <section id="escala-area-reports" aria-labelledby="escala-reports-title" className={styles.stackSmall}>
                  <h3 id="escala-reports-title" className={styles.sectionTitle}>
                    Relatórios
                  </h3>
                  <div className={filesStyles.reports}>
                    {area === "files" && can("export.schedule.pdf") && (
                      <VacationReportDownload
                        key={workspace.id}
                        workspace={workspace}
                        blockedReason={vacationReportBlockedReason}
                        isCurrent={model.isCurrentRevision}
                      />
                    )}
                    {canReadReports && !approvalRevoked && (
                      <OperationalReports
                        key={`operational:${workspace.id}:${workspace.revision}`}
                        workspace={workspace}
                        blockedReason={reportBlockedReason}
                        canUpdateTeam={canSaveDraft}
                        workforceUpdateInWorkspace
                      />
                    )}
                    {area === "files" && !approvalRevoked && (
                      <PeriodReport
                        key={`period:${workspace.id}`}
                        workspace={workspace}
                        plans={plans}
                        disabled={Boolean(reportBlockedReason)}
                        onExportStateChange={onExportStateChange}
                      />
                    )}
                  </div>
                </section>
              )}
            </>
          }
          importer={
            canImportWorkbook && (
              <section aria-label="Importar planilha de escala">
                <ScheduleWorkbookImport
                  key={`${workspace.id}:${workspace.revision}`}
                  workspace={workspace}
                  active={area === "files"}
                  disabled={!editRoster || model.dirty || Boolean(model.generated || model.conflict)}
                  onApplied={onWorkbookImported}
                />
              </section>
            )
          }
        />
      </AreaContent>
    </section>
  );
}
