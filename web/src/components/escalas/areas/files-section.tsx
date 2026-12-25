"use client";

import { isHoursReferenceOnly } from "@/lib/escalas/hours/hours-reference";
import type { EscalaDisplayOrder } from "@/lib/escalas/presentation/order";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import type { WorkspaceSummary } from "../workspace/workspace-summary";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { FilesArea, type FilesTab } from "../reports/files-area";
import filesStyles from "../reports/files-area.module.css";
import { hasHourReferences } from "../rules/generation-mode-option";
import { OperationalReports, PeriodReport, ScheduleWorkbookArea, VacationReportDownload } from "../shared/lazy-panels";
import { Publication } from "../review/results";
import { AreaContent } from "../shared/view-activity";
import type { Area, AreaPermissions, AreaPlan } from "./types";

export function FilesSection({
  model,
  input,
  workspace,
  area,
  setArea,
  permissions: { can, approvalRevoked, canReadReports, canSaveDraft, canImportWorkbook, editRoster },
  tabs,
  plans,
  order,
  hasRoster,
  generate,
  blocked,
  exports,
  onWorkbookImported,
}: AreaPlan & {
  setArea: (area: Area) => void;
  permissions: Pick<AreaPermissions, "can" | "approvalRevoked" | "canReadReports" | "canSaveDraft" | "canImportWorkbook" | "editRoster">;
  tabs: { current: FilesTab; set: (tab: FilesTab) => void };
  plans: readonly WorkspaceSummary[];
  order: EscalaDisplayOrder;
  hasRoster: boolean;
  generate: boolean;
  blocked: { reports: string | undefined; vacationReport: string | undefined };
  exports: { inProgress: boolean; onStateChange: (request: symbol, active: boolean) => void };
  onWorkbookImported: (saved: EscalaWorkspace) => boolean;
}) {
  const generationMode = input.generationMode ?? "DAYS_AND_HOURS";
  const referencesOnly = isHoursReferenceOnly(input);
  return (
    <section
      hidden={area !== "files"}
      inert={area !== "files"}
      id="escala-area-files"
      className={`${layoutStyles.stackSmall} ${filesStyles.section}`}
      aria-labelledby="escala-files-title"
    >
      <AreaContent active={area === "files"}>
        <h2 id="escala-files-title" className={textStyles.sectionTitle}>
          Arquivos da escala
        </h2>
        <FilesArea
          tab={tabs.current}
          onTab={tabs.set}
          downloads={
            <>
              {(hasRoster || (referencesOnly && hasHourReferences(input)) || workspace.status === "PUBLISHED") && !approvalRevoked && (
                <Publication
                  view="files"
                  workforceUpdateInWorkspace
                  key={`${workspace.id}:${generationMode}`}
                  workspace={workspace}
                  order={order}
                  validation={model.validation}
                  dirty={model.dirty}
                  outdated={model.outdated}
                  busy={Boolean(model.busy || model.recovery || exports.inProgress)}
                  onPublish={model.publish}
                  onRegenerate={generate ? () => setArea("generate") : undefined}
                  onPrepare={model.flushDraft}
                  isCurrent={model.isCurrentRevision}
                  candidatePending={Boolean(model.generated)}
                  canUseCandidate={editRoster && Boolean(model.generated?.validation.valid)}
                  onUseCandidate={model.applyGenerated}
                  onExportStateChange={exports.onStateChange}
                />
              )}
              {(can("export.schedule.pdf") || (!approvalRevoked && (canReadReports || can("export.schedule.xlsx")))) && (
                <section id="escala-area-reports" aria-labelledby="escala-reports-title" className={layoutStyles.stackSmall}>
                  <h3 id="escala-reports-title" className={textStyles.sectionTitle}>
                    Relatórios
                  </h3>
                  <div className={filesStyles.reports}>
                    {area === "files" && can("export.schedule.pdf") && (
                      <VacationReportDownload
                        key={workspace.id}
                        workspace={workspace}
                        blockedReason={blocked.vacationReport}
                        isCurrent={model.isCurrentRevision}
                      />
                    )}
                    {canReadReports && !approvalRevoked && (
                      <OperationalReports
                        key={`operational:${workspace.id}:${workspace.revision}`}
                        workspace={workspace}
                        blockedReason={blocked.reports}
                        canUpdateTeam={canSaveDraft}
                        workforceUpdateInWorkspace
                      />
                    )}
                    {area === "files" && !approvalRevoked && (
                      <PeriodReport
                        key={`period:${workspace.id}`}
                        workspace={workspace}
                        plans={plans}
                        disabled={Boolean(blocked.reports)}
                        onExportStateChange={exports.onStateChange}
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
                <ScheduleWorkbookArea
                  key={workspace.id}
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
