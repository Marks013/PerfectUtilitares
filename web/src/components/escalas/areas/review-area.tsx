"use client";

import { isHoursReferenceOnly } from "@/lib/escalas/hours-reference";
import type { EscalaDisplayOrder } from "@/lib/escalas/order";
import type { EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import { isEscalaAdministrator, useEscalaClientAccess } from "../access-context";
import { buttonClass, panelClass } from "../controls";
import { CoverageTimeline } from "../roster/coverage-timeline";
import { DraftHolidayUpdate } from "../holidays/draft-holiday-update";
import styles from "../escalas.module.css";
import { hasHourReferences } from "../rules/generation-mode-option";
import { RevisionHistory } from "../shared/lazy-panels";
import type { EscalaRecoveryContext, EscalaRecoveryRequest } from "../workspace/recovery-navigation";
import { RestDistributionSummary } from "../roster/rest-distribution-summary";
import { Publication, ValidationResults, type ReviewSection } from "../review/results";
import type { ReviewTarget } from "../review/validation-guidance";
import { AreaContent } from "../shared/view-activity";
import type { Area, Can, EscalasModel } from "./types";

export function ReviewArea(props: {
  model: EscalasModel;
  input: EscalaInput;
  workspace: EscalaWorkspace;
  area: Area;
  setArea: (area: Area) => void;
  can: Can;
  manageSettings: boolean;
  canReadReports: boolean;
  canSaveDraft: boolean;
  needsWorkforceSync: boolean;
  approvalRevoked: boolean;
  generate: boolean;
  hasRoster: boolean;
  order: EscalaDisplayOrder;
  exportInProgress: boolean;
  reviewSection: ReviewSection | undefined;
  setReviewSection: (section: ReviewSection) => void;
  reviewContext: EscalaRecoveryRequest | null;
  coverageVisited: boolean;
  onCoverageVisited: () => void;
  resolve: (target: ReviewTarget, context?: EscalaRecoveryContext) => void;
  onHolidaysApplied: (before: EscalaWorkspace, saved: EscalaWorkspace) => boolean;
}) {
  const {
    model,
    input,
    workspace,
    area,
    setArea,
    can,
    manageSettings,
    canReadReports,
    canSaveDraft,
    needsWorkforceSync,
    approvalRevoked,
    generate,
    hasRoster,
    order,
    exportInProgress,
    reviewSection,
    setReviewSection,
    reviewContext,
    coverageVisited,
    onCoverageVisited,
    resolve,
    onHolidaysApplied,
  } = props;
  const access = useEscalaClientAccess();
  const generationMode = input.generationMode ?? "DAYS_AND_HOURS";
  const reviewActive = area === "review" || area === "coverage";
  const referencesOnly = isHoursReferenceOnly(input);
  return (
    <section
      hidden={!reviewActive}
      inert={!reviewActive}
      id="escala-area-review"
      className={styles.stackSmall}
      aria-labelledby="escala-review-title"
    >
      <AreaContent active={reviewActive}>
        <h2 id="escala-review-title" className={styles.sectionTitle}>
          Conferência da escala
        </h2>
        <div className={styles.sectionList}>
          <ValidationResults
            active={reviewActive}
            section={reviewSection}
            onSectionChange={setReviewSection}
            input={input}
            validation={model.validation}
            onResolve={model.canEdit ? resolve : undefined}
            onOpenRoster={hasRoster ? resolve : undefined}
          />
          {(hasRoster || (referencesOnly && hasHourReferences(input)) || workspace.status === "PUBLISHED") &&
            !approvalRevoked && (
              <Publication
                view="review"
                key={`${workspace.id}:${generationMode}`}
                workspace={workspace}
                order={order}
                validation={model.validation}
                dirty={model.dirty}
                outdated={model.outdated}
                busy={Boolean(model.busy || model.recovery || exportInProgress)}
                onPublish={model.publish}
                onReopen={() => model.publish("REOPEN_PUBLICATION")}
                onRegenerate={generate ? () => setArea("generate") : undefined}
                candidatePending={Boolean(model.generated)}
              />
            )}
          <h3 className={styles.sectionTitle}>Consultas e ferramentas</h3>
          <details className={panelClass}>
            <summary className={styles.disclosureTrigger}>Distribuição das folgas</summary>
            <RestDistributionSummary input={input} />
          </details>
          {canReadReports && !referencesOnly && (
            <details
              className={panelClass}
              id="escala-coverage"
              open={area === "coverage" || undefined}
              onToggle={(event) => {
                if (event.currentTarget.open) onCoverageVisited();
              }}
            >
              <summary className={styles.disclosureTrigger}>Pessoas por horário</summary>
              {(coverageVisited || area === "coverage") && (
                <CoverageTimeline
                  key={workspace.id}
                  input={input}
                  review={reviewContext?.target === "coverage" ? reviewContext : undefined}
                />
              )}
              {manageSettings && model.canEdit && (
                <button
                  type="button"
                  className={buttonClass}
                  onClick={() => resolve("coverage", { coverageView: "minima" })}
                >
                  Ajustar mínimos e prioridades
                </button>
              )}
            </details>
          )}
          <DraftHolidayUpdate
            workspace={workspace}
            applyDisabledReason={
              !canSaveDraft || !can("schedule.apply")
                ? "Seu acesso permite consultar, mas não atualizar os feriados deste rascunho."
                : needsWorkforceSync
                  ? "Atualize a equipe deste rascunho antes de aplicar os feriados."
                  : model.busy ||
                      model.dirty ||
                      model.recovery ||
                      model.generated ||
                      model.conflict ||
                      model.pendingOpen ||
                      model.workforcePreview ||
                      model.saveState !== "saved"
                    ? "Conclua as alterações ou a revisão em andamento antes de atualizar os feriados."
                    : undefined
            }
            onApplied={onHolidaysApplied}
          />
          {isEscalaAdministrator(access) && can("workspace.reopen") && (
            <RevisionHistory
              workspace={workspace}
              onRestore={model.restoreRevision}
              disabledReason={
                model.busy ||
                model.dirty ||
                model.recovery ||
                model.generated ||
                model.conflict ||
                model.saveState !== "saved"
                  ? "Conclua ou salve as alterações em andamento antes de restaurar uma revisão."
                  : undefined
              }
            />
          )}
        </div>
      </AreaContent>
    </section>
  );
}
