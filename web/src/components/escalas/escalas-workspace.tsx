"use client";

import { isAdministrativeEscalaSector, isEscalaPlanningParticipant } from "@/lib/escalas/roster/eligibility";
import { fpre136ClockPolicy } from "@/lib/escalas/imports/fpre136-clock-policy";
import { CalendarDays } from "lucide-react";
import feedbackStyles from "./styles/feedback.module.css";
import layoutStyles from "./styles/layout.module.css";
import textStyles from "./styles/text.module.css";
import headerStyles from "./workspace/workspace-header.module.css";
import { useEffect, useRef } from "react";
import { canUpgradePlanningCalendar } from "@/lib/escalas/calendar/calendar-upgrade";
import { isCivilMonthPeriod } from "@/lib/escalas/calendar/planning-calendar";
import type { EscalaEmployee } from "@/lib/escalas/types";
import { BranchWorkforce } from "./areas/branch-workforce";
import { DraftNotices } from "./areas/draft-notices";
import { GenerateArea } from "./areas/generate-area";
import { PlanningBar } from "./areas/planning-bar";
import { StepNavigation } from "./areas/step-navigation";
import { TeamArea } from "./areas/team-area";
import type { Area } from "./areas/types";
import { WorkforceSyncPanel } from "./areas/workforce-sync-panel";
import { AdjustmentsArea, FilesSection, ReviewArea, RosterArea, ShiftSwap } from "./shared/lazy-areas";
import { buttonClass } from "./controls";
import type { EscalaRecoveryContext } from "./workspace/recovery-navigation";
import { WorkspacePlanPicker } from "./plan/workspace-plan-picker";
import { useEscalasWorkspace } from "./workspace/use-escalas-workspace";
import { EscalasStatus } from "./workspace/escalas-status";
import { MissingClockPanel } from "./roster/missing-clock-prompt";
import { WORKFORCE_UPDATE_REQUIRES_ACCESS, reportSaveBlockReason, type EscalaRecoveryAction } from "./workspace/workspace-feedback-model";
import { canDisplayEscalaAction, canReadEscalaCoverage, isEscalaAdministrator, useEscalaClientAccess } from "./access-context";
import { escalaCatalogActions, type EscalaWorkspaceAccessMetadata } from "@/lib/escalas/access/access-contracts";
import { WorkforcePendingPeople } from "./workforce/workforce-skipped-people";
import { AutomaticPreviewActions, CalendarUpgradePanel, TrainingStatusNotice, WorkforceSyncReminder } from "./areas/screen-notices";
import { useWorkspaceScreen } from "./areas/use-workspace-screen";

export function EscalasWorkspace() {
  const model = useEscalasWorkspace();
  const { input, workspace, readOnlyDraft } = model;
  const needsCivilMonth = Boolean(!input?.periodMode && input?.visibleMonth && !isCivilMonthPeriod(input));
  const access = useEscalaClientAccess();
  const can = (capability: Parameters<typeof canDisplayEscalaAction>[1]) => canDisplayEscalaAction(access, capability, input?.branchCode);
  const readable = Boolean(input && workspace && can("workspace.read"));
  const needsWorkforceSync = workspace?.status === "DRAFT" && workspace.workforce?.needsSync === true;
  const workforceReviewHeading = useRef<HTMLHeadingElement>(null);
  const workforceUpdateButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (model.workforcePreview) workforceReviewHeading.current?.focus();
  }, [model.workforcePreview]);
  const manageSettings = can("settings.manage");
  const importTeam = can("import.manage");
  const canReadReports = canReadEscalaCoverage(access, input?.branchCode);
  const officialFpre136EmployeeIds =
    workspace?.status === "DRAFT" && workspace.workforce?.needsSync === false ? workspace.workforce.officialFpre136EmployeeIds : undefined;
  const importedClocksActive = Boolean(input && fpre136ClockPolicy(input, officialFpre136EmployeeIds).preserveAll);
  const importedHoursOnly = importedClocksActive && input?.generationMode === "HOURS_ONLY";
  const generate = model.canGenerate && can("schedule.generate") && !importedHoursOnly;
  const canSaveDraft = Boolean(workspace?.status === "DRAFT" && workspace.canEdit && can("workspace.save"));
  const editRoster = model.canEdit && can("schedule.apply") && can("workspace.save");
  const editTeam = model.canEdit && can("employee.manage") && can("workspace.save");
  const unrestricted = isEscalaAdministrator(access);
  const approvalRevoked = (workspace as Partial<EscalaWorkspaceAccessMetadata> | null)?.approvedPolicyRevoked === true;
  const catalog = access ? escalaCatalogActions(access, input?.branchCode ?? "") : { canDefine: false, canAssign: false };
  const canSwapShift = readable && !readOnlyDraft && !approvalRevoked && catalog.canAssign && can("workspace.save");
  const globalTeam = Boolean(workspace?.workforce);
  const canImportCompany = unrestricted && importTeam;
  const canImportTeam = importTeam && model.canEdit && !globalTeam;
  const canAddApprovedEmployee =
    editTeam && !globalTeam && Boolean((workspace as Partial<EscalaWorkspaceAccessMetadata> | null)?.approvedPolicyVersionId) && !model.generated;
  const emptyTeamHelp = canImportCompany
    ? "Para preparar a equipe, importe o relatório na Base Global da empresa."
    : canImportTeam
      ? "Importe a equipe desta filial para o rascunho."
      : canAddApprovedEmployee
        ? "Cadastre os colaboradores usando um modelo aprovado."
        : "Peça ao administrador para preparar a equipe desta filial.";
  const swapDisabled = !model.canEdit || model.dirty || model.saveState !== "saved" || Boolean(model.generated);
  const allowedPlans = unrestricted
    ? model.workspaces
    : model.workspaces.filter(plan => canDisplayEscalaAction(access, "workspace.read", plan.input.branchCode));
  const workforceBranches = [...new Set([...(access?.branches.map(branch => branch.code) ?? []), ...allowedPlans.map(plan => plan.input.branchCode)])]
    .filter(code => canDisplayEscalaAction(access, "employee.manage", code))
    .sort();
  const {
    order,
    setOrder,
    area,
    setArea,
    filesTab,
    setFilesTab,
    lastGradeArea,
    setPeriodPanelOpen,
    setPeriodAction,
    activeExports,
    setActiveExports,
    trainingStatus,
    setTrainingStatus,
    rosterActive,
    visited,
    setAdjustment,
    swap,
    setSwap,
    hoursConsultation,
    setHoursConsultation,
    planPicker,
    periodTrigger,
    scenarioTitle,
    requestedPlan,
    generateAction,
    generateTitle,
    focusAfterModeSelection,
    discardTarget,
    setDiscardTarget,
    discardButton,
    reviewSection,
    setReviewSection,
    coverageVisited,
    setCoverageVisited,
    hoursOnly,
    visibleAssignments,
    referencesOnly,
    steps,
    adjustments,
    shownAdjustment,
    selectedArea,
    currentPeriodAction,
    confirmingSwitch,
    showPeriodPanel,
    reviewContext,
    errorRef,
    resolve,
    effectiveWorkforceBranch,
    setWorkforceBranch,
    workforceOpen,
    setWorkforceOpen,
    clockPromptEpoch,
    setClockPromptEpoch,
    workforceRefresh,
    setWorkforceRefresh,
    teamRefresh,
    setTeamRefresh,
    showEmptySelection,
    canCreate,
  } = useWorkspaceScreen({
    model,
    access,
    editTeam,
    unrestricted,
    workforceBranches,
    allowedPlans,
    readable,
    importedHoursOnly,
    manageSettings,
    canReadReports,
  });
  function recover(action: EscalaRecoveryAction, context?: EscalaRecoveryContext) {
    if (model.busy) return;
    if (action === "reload") {
      model.compareLatest();
      return;
    }
    if (action === "login") {
      window.dispatchEvent(new Event("escalas:unlock-required"));
      return;
    }
    if (action === "generate" && generate && included > 0) {
      model.generate();
      return;
    }
    if (action === "select-plan") {
      focusPeriod();
      return;
    }
    if (action === "team" && !context && unrestricted && editTeam) {
      const registration = model.problem?.diagnostic?.workforce?.registration;
      const matches = registration ? input?.employees.filter(person => person.registration === registration) : undefined;
      if (matches?.length === 1) {
        resolve("team", { employeeId: matches[0].id });
        return;
      }
    }
    resolve(action, context);
  }
  function focusPeriod() {
    setPeriodAction("open");
    setPeriodPanelOpen(true);
    requestAnimationFrame(() => {
      const picker = planPicker.current;
      if (!picker) return;
      picker.scrollIntoView({ block: "start" });
      (picker.querySelector<HTMLElement>("select:not(:disabled), input:not(:disabled)") ?? picker).focus({ preventScroll: true });
    });
  }
  function selectArea(next: Area) {
    if (next === "files") setFilesTab("download");
    setArea(next === "roster" ? lastGradeArea : next);
  }
  function openWorkforceUpdate() {
    setArea("team");
    requestAnimationFrame(() => {
      const target = document.getElementById("escala-workforce-sync");
      target?.scrollIntoView({ block: "start" });
      target?.focus({ preventScroll: true });
    });
  }
  const includedIds = new Set(input?.employees.filter(isEscalaPlanningParticipant).map(person => person.id));
  const included = includedIds.size;
  const latestModel = useRef(model);
  latestModel.current = model;
  function refreshCurrentDraft() {
    const latest = latestModel.current;
    if (
      workspace?.status === "DRAFT" &&
      latest.workspace?.status === "DRAFT" &&
      latest.workspace.id === workspace.id &&
      latest.resetKey === model.resetKey &&
      latest.isCurrentRevision(workspace) &&
      !latest.busy &&
      !latest.dirty &&
      !latest.generated &&
      !latest.recovery &&
      !latest.conflict &&
      !latest.pendingOpen &&
      latest.saveState === "saved"
    )
      latest.open(workspace.id);
  }
  function confirmDiscard() {
    const current = latestModel.current;
    if (
      !discardTarget ||
      current.workspace?.id !== discardTarget.id ||
      current.workspace.revision !== discardTarget.revision ||
      !current.dirty ||
      current.busy ||
      current.saveState === "saving"
    )
      return;
    setDiscardTarget(null);
    current.discard();
  }
  const swapEmployee = input?.employees.find(person => person.id === swap?.id && !isAdministrativeEscalaSector(person.sector));
  const swapEditor = (employee: EscalaEmployee, done: () => void, initialDate?: string) =>
    workspace && (
      <ShiftSwap
        key={`${workspace.id}:${workspace.revision}:${employee.id}:${initialDate ?? ""}`}
        workspace={workspace}
        employee={employee}
        initialDate={initialDate}
        disabled={swapDisabled}
        onClose={done}
        onApplied={(saved, date) => {
          if (!latestModel.current.acceptShiftSwap(workspace, saved)) {
            throw new Error(
              `O horário foi salvo na revisão ${saved.revision}. A tela mudou durante a gravação. Confira a revisão salva antes de tentar novamente.`,
            );
          }
          done();
          setHoursConsultation({ workspaceId: workspace.id, date });
        }}
      />
    );
  const shiftEditor = canSwapShift && swapEmployee && swap && swapEditor(swapEmployee, () => setSwap(null), swap.date);
  const administrativeIds = new Set(input?.employees.filter(person => isAdministrativeEscalaSector(person.sector)).map(person => person.id));
  const hasRoster = Boolean(visibleAssignments?.some(day => !administrativeIds.has(day.employeeId)));
  const reportBlockedReason = reportSaveBlockReason({
    saveState: model.saveState,
    busy: Boolean(model.busy),
    dirty: model.dirty,
    recovery: Boolean(model.recovery),
    canSaveDraft,
  });
  const vacationReportBlockedReason = needsWorkforceSync
    ? canSaveDraft
      ? "Use “Atualizar somente o necessário” para liberar o PDF da equipe."
      : WORKFORCE_UPDATE_REQUIRES_ACCESS
    : (reportBlockedReason ?? (!hasRoster || referencesOnly ? "Monte e salve a grade de folgas para liberar o PDF da equipe." : undefined));
  const catalogDisabled = Boolean(model.busy || model.dirty || model.recovery || model.generated || (workspace && model.saveState !== "saved"));
  const canImportWorkbook =
    workspace?.status === "DRAFT" &&
    workspace.canEdit &&
    can("import.schedule.xlsx") &&
    can("workspace.save") &&
    can("schedule.apply") &&
    can("shift.manage") &&
    can("employee.manage");
  const exportInProgress = [...activeExports.values()].includes(workspace?.id ?? "");
  const onExportStateChange = (request: symbol, active: boolean) =>
    setActiveExports(previous => {
      const next = new Map(previous);
      if (active && workspace) next.set(request, workspace.id);
      else next.delete(request);
      return next;
    });
  // Com uma só filial e a equipe dela já editável na lista, a base separada seria a mesma tela duas vezes.
  const branchTeamAlreadyListed =
    readable && globalTeam && editTeam && Boolean(input?.employees.length) && workforceBranches.length === 1 && workforceBranches[0] === input?.branchCode;
  const importButton = canImportCompany ? (
    <a className={buttonClass} href="/admin/escalas">
      Importar arquivo da empresa
    </a>
  ) : undefined;
  function onBaseChanged() {
    setWorkforceRefresh(previous => previous + 1);
    refreshCurrentDraft();
  }
  return (
    <div className={`${layoutStyles.workspace} ui-workspace`}>
      <header className={headerStyles.moduleHeader}>
        <div className={headerStyles.brand}>
          <CalendarDays className={headerStyles.brandIcon} aria-hidden="true" />
          <div>
            <h1 className={textStyles.title}>Escalas 5×2</h1>
            {!readable && <p className={textStyles.muted}>Selecione sua filial e o período para começar.</p>}
          </div>
        </div>
        {access?.roleLabel && access.channel !== "USERNAME" && <span className={headerStyles.workflowTag}>{access.roleLabel}</span>}
      </header>
      {trainingStatus && <TrainingStatusNotice status={trainingStatus} onClose={() => setTrainingStatus(undefined)} />}

      {readable && workspace && input && (
        <PlanningBar
          model={model}
          input={input}
          workspace={workspace}
          can={can}
          unrestricted={unrestricted}
          scenarioTitle={scenarioTitle}
          periodTrigger={periodTrigger}
          showPeriodPanel={showPeriodPanel}
          confirmingSwitch={confirmingSwitch}
          onTogglePeriodPanel={() => setPeriodPanelOpen(open => !open)}
        />
      )}
      <WorkspacePlanPicker
        model={model}
        plans={allowedPlans}
        currentId={workspace?.id}
        picker={planPicker}
        show={showPeriodPanel}
        canClose={readable}
        canCreate={canCreate}
        canSaveDraft={canSaveDraft}
        unrestricted={unrestricted}
        showEmptySelection={showEmptySelection}
        action={currentPeriodAction}
        onAction={setPeriodAction}
        onRequest={id => {
          requestedPlan.current = id;
        }}
        onClose={() => {
          setPeriodPanelOpen(false);
          periodTrigger.current?.focus();
        }}
      />
      {readable && <StepNavigation steps={steps} selectedArea={selectedArea} visited={visited} selectArea={selectArea} />}
      {readable && <DraftNotices model={model} canSaveDraft={canSaveDraft} needsWorkforceSync={needsWorkforceSync} />}
      <div ref={errorRef} tabIndex={-1} className={feedbackStyles.feedbackFocus}>
        {(!workspace || readable) && (
          <EscalasStatus
            hasWorkspace={Boolean(workspace)}
            busy={model.busy}
            notice={model.notice}
            error={model.error}
            problem={model.problem}
            onAction={recover}
            failed={Boolean(model.error)}
            cancellable={model.cancellable}
            onCancel={model.cancelAnalysis}
            cancelLabel={model.cancelLabel}
            administrator={unrestricted}
            canManageRules={manageSettings}
            context={workspace && input ? { branch: input.branchCode, revision: workspace.revision } : undefined}
          />
        )}
        <WorkforcePendingPeople pending={model.workforcePending} workspaceId={readable ? workspace?.id : undefined} onClose={model.dismissWorkforcePending} />
        {workspace && canSwapShift && (
          <MissingClockPanel
            key={`${workspace.id}:${clockPromptEpoch}`}
            workspace={workspace}
            clock={model.problem?.diagnostic?.restOnlyClock}
            superseded={Boolean(model.generated || (model.problem && !model.problem.diagnostic?.restOnlyClock))}
            allowed={canSwapShift}
            disabled={swapDisabled || Boolean(model.busy)}
            onApplied={saved => latestModel.current.acceptShiftSwap(workspace, saved)}
            onContinue={() => {
              setClockPromptEpoch(value => value + 1);
              model.generate();
            }}
          />
        )}
      </div>
      {readable && model.generated?.automatic && !rosterActive && (
        <AutomaticPreviewActions busy={Boolean(model.busy)} onShow={() => setArea(hoursOnly ? "hours" : "roster")} onDismiss={model.dismissProposals} />
      )}

      {input && workspace && can("workspace.read") && (
        <div key={workspace.id} className={layoutStyles.stack}>
          {needsWorkforceSync && area !== "team" && <WorkforceSyncReminder canSaveDraft={canSaveDraft} onOpen={openWorkforceUpdate} />}
          {needsWorkforceSync && (
            <WorkforceSyncPanel
              model={model}
              input={input}
              area={area}
              canSaveDraft={canSaveDraft}
              workforceReviewHeading={workforceReviewHeading}
              workforceUpdateButton={workforceUpdateButton}
            />
          )}
          {!input.periodMode && canUpgradePlanningCalendar(input) && unrestricted && workspace.canEdit && model.canCreate && (
            <CalendarUpgradePanel
              needsCivilMonth={needsCivilMonth}
              disabled={!model.canEdit || model.saveState === "saving"}
              onUpgrade={model.upgradeCalendar}
            />
          )}
          <GenerateArea
            model={model}
            input={input}
            workspace={workspace}
            area={area}
            setArea={setArea}
            can={can}
            canDefineShifts={catalog.canDefine}
            canSaveDraft={canSaveDraft}
            manageSettings={manageSettings}
            approvalRevoked={approvalRevoked}
            canImportCompany={canImportCompany}
            generate={generate}
            included={included}
            hasRoster={hasRoster}
            emptyTeamHelp={emptyTeamHelp}
            officialFpre136EmployeeIds={officialFpre136EmployeeIds}
            generateTitle={generateTitle}
            generateAction={generateAction}
            onSelectImportedRest={() => {
              focusAfterModeSelection.current = true;
            }}
            resolve={resolve}
            discardTarget={discardTarget}
            setDiscardTarget={setDiscardTarget}
            discardButton={discardButton}
            confirmDiscard={confirmDiscard}
          />

          {visited.has("team") && (
            <TeamArea
              model={model}
              input={input}
              workspace={workspace}
              area={area}
              can={can}
              unrestricted={unrestricted}
              manageSettings={manageSettings}
              importTeam={importTeam}
              editTeam={editTeam}
              globalTeam={globalTeam}
              needsWorkforceSync={needsWorkforceSync}
              canImportCompany={canImportCompany}
              canSwapShift={canSwapShift}
              swapDisabled={swapDisabled}
              included={included}
              emptyTeamHelp={emptyTeamHelp}
              importButton={importButton}
              reviewContext={reviewContext}
              teamRefresh={teamRefresh}
              trainingStatus={trainingStatus}
              onTrainingStatus={setTrainingStatus}
              onBaseChanged={onBaseChanged}
              swapEditor={swapEditor}
              resolve={resolve}
            />
          )}

          {(visited.has("roster") || visited.has("hours")) && (
            <RosterArea
              model={model}
              input={input}
              workspace={workspace}
              area={area}
              setArea={setArea}
              onImportWorkbook={() => {
                setFilesTab("import");
                setArea("files");
              }}
              can={can}
              unrestricted={unrestricted}
              globalTeam={globalTeam}
              editRoster={editRoster}
              editTeam={editTeam}
              needsWorkforceSync={needsWorkforceSync}
              canImportWorkbook={canImportWorkbook}
              canImportTeam={canImportTeam}
              canAddApprovedEmployee={canAddApprovedEmployee}
              canSwapShift={canSwapShift}
              swapDisabled={swapDisabled}
              catalogDisabled={catalogDisabled}
              hasRoster={hasRoster}
              included={included}
              emptyTeamHelp={emptyTeamHelp}
              order={order}
              setOrder={setOrder}
              reviewContext={reviewContext}
              resolve={resolve}
              trainingStatus={trainingStatus}
              onTrainingStatus={status => {
                setTrainingStatus(status);
                if (status.phase === "success") refreshCurrentDraft();
              }}
              hoursConsultation={hoursConsultation}
              setHoursConsultation={setHoursConsultation}
              shiftEditor={shiftEditor}
              onSwap={(person, date) => setSwap({ id: person.id, date })}
              onGlobalAbsenceChanged={() => {
                setWorkforceRefresh(previous => previous + 1);
                setTeamRefresh(previous => previous + 1);
                refreshCurrentDraft();
              }}
            />
          )}

          {visited.has("files") && (
            <FilesSection
              model={model}
              input={input}
              workspace={workspace}
              area={area}
              setArea={setArea}
              filesTab={filesTab}
              setFilesTab={setFilesTab}
              can={can}
              plans={allowedPlans}
              order={order}
              hasRoster={hasRoster}
              approvalRevoked={approvalRevoked}
              canReadReports={canReadReports}
              canSaveDraft={canSaveDraft}
              canImportWorkbook={canImportWorkbook}
              editRoster={editRoster}
              generate={generate}
              reportBlockedReason={reportBlockedReason}
              vacationReportBlockedReason={vacationReportBlockedReason}
              exportInProgress={exportInProgress}
              onExportStateChange={onExportStateChange}
              onWorkbookImported={saved => latestModel.current.acceptWorkbookImport(workspace, saved)}
            />
          )}

          {(visited.has("review") || visited.has("coverage")) && (
            <ReviewArea
              model={model}
              input={input}
              workspace={workspace}
              area={area}
              setArea={setArea}
              can={can}
              manageSettings={manageSettings}
              canReadReports={canReadReports}
              canSaveDraft={canSaveDraft}
              needsWorkforceSync={needsWorkforceSync}
              approvalRevoked={approvalRevoked}
              generate={generate}
              hasRoster={hasRoster}
              order={order}
              exportInProgress={exportInProgress}
              reviewSection={reviewSection}
              setReviewSection={setReviewSection}
              reviewContext={reviewContext}
              coverageVisited={coverageVisited}
              onCoverageVisited={() => setCoverageVisited(true)}
              resolve={resolve}
              onHolidaysApplied={(before, saved) => {
                const latest = latestModel.current;
                return (
                  latest.resetKey === model.resetKey &&
                  !latest.conflict &&
                  !latest.pendingOpen &&
                  latest.isCurrentRevision(before) &&
                  latest.acceptHolidayUpdate(before, saved)
                );
              }}
            />
          )}

          {manageSettings && visited.has("adjustments") && (
            <AdjustmentsArea
              model={model}
              input={input}
              workspace={workspace}
              area={area}
              unrestricted={unrestricted}
              canReadReports={canReadReports}
              referencesOnly={referencesOnly}
              adjustments={adjustments}
              shownAdjustment={shownAdjustment}
              setAdjustment={setAdjustment}
              reviewContext={reviewContext}
            />
          )}
        </div>
      )}
      {!unrestricted && workforceBranches.length > 0 && !branchTeamAlreadyListed && (
        <BranchWorkforce
          branches={workforceBranches}
          selected={effectiveWorkforceBranch}
          onBranchChange={setWorkforceBranch}
          open={workforceOpen}
          onOpenChange={setWorkforceOpen}
          hidden={readable && area !== "team"}
          trainingStatus={trainingStatus}
          onTrainingStatus={setTrainingStatus}
          refreshKey={workforceRefresh}
          onChanged={() => {
            setTeamRefresh(previous => previous + 1);
            refreshCurrentDraft();
          }}
        />
      )}
    </div>
  );
}
