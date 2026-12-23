"use client";

import { isAdministrativeEscalaSector, isEscalaPlanningParticipant } from "@/lib/escalas/eligibility";
import { fpre136ClockPolicy } from "@/lib/escalas/imports/fpre136-clock-policy";
import { CalendarDays } from "lucide-react";
import styles from "./escalas.module.css";
import { useEffect, useRef, useState } from "react";
import { operationalDates } from "@/lib/escalas/dates";
import { isHoursReferenceOnly } from "@/lib/escalas/hours-reference";
import { canUpgradePlanningCalendar } from "@/lib/escalas/calendar-upgrade";
import { isCivilMonthPeriod } from "@/lib/escalas/planning-calendar";
import type { EscalaEmployee } from "@/lib/escalas/types";
import { BranchWorkforce } from "./areas/branch-workforce";
import { DraftNotices } from "./areas/draft-notices";
import { GenerateArea } from "./areas/generate-area";
import { PlanningBar } from "./areas/planning-bar";
import { StepNavigation } from "./areas/step-navigation";
import { TeamArea } from "./areas/team-area";
import type { Adjustment, Area } from "./areas/types";
import { WorkforceSyncPanel } from "./areas/workforce-sync-panel";
import type { FilesTab } from "./reports/files-area";
import { AdjustmentsArea, FilesSection, ReviewArea, RosterArea, ShiftSwap } from "./shared/lazy-areas";
import { LAZY_PANEL_LOADING_ID } from "./shared/lazy-panels";
import { buttonClass, panelClass } from "./controls";
import { recoveryArea, revealRecoveryTarget, type EscalaRecoveryContext, type EscalaRecoveryRequest } from "./workspace/recovery-navigation";
import type { ReviewSection } from "./review/results";
import { WorkspacePlanPicker } from "./plan/workspace-plan-picker";
import type { WorkforceTrainingStatus } from "./workforce/workforce-training-preview";
import { useEscalasWorkspace } from "./workspace/use-escalas-workspace";
import type { ReviewTarget } from "./review/validation-guidance";
import { EscalasStatus } from "./workspace/escalas-status";
import { MissingClockPanel } from "./roster/missing-clock-prompt";
import { WORKFORCE_UPDATE_REQUIRES_ACCESS, reportSaveBlockReason, type EscalaRecoveryAction } from "./workspace/workspace-feedback-model";
import { canDisplayEscalaAction, canReadEscalaCoverage, isEscalaAdministrator, useEscalaClientAccess } from "./access-context";
import { escalaCatalogActions, type EscalaWorkspaceAccessMetadata } from "@/lib/escalas/access/access-contracts";
import type { EscalaDisplayOrder } from "@/lib/escalas/order";
import { WorkforcePendingPeople } from "./workforce/workforce-skipped-people";

const AREAS: { id: Area; label: string }[] = [
  { id: "team", label: "Equipe" },
  { id: "generate", label: "Montar escala" },
  { id: "roster", label: "Grade" },
  { id: "review", label: "Conferência" },
  { id: "files", label: "Arquivos" },
];
// Só para quem pode mudar as regras deste planejamento.
const ADJUSTMENTS_AREA = { id: "adjustments" as const, label: "Ajustes desta escala" };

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
  const [workforceBranch, setWorkforceBranch] = useState<string | null>(null);
  const [workforceOpen, setWorkforceOpen] = useState(false);
  const [clockPromptEpoch, setClockPromptEpoch] = useState(0);
  const [workforceRefresh, setWorkforceRefresh] = useState(0);
  const [teamRefresh, setTeamRefresh] = useState(0);
  const desiredWorkforceBranch = workforceBranch ?? (editTeam ? input?.branchCode : undefined);
  const effectiveWorkforceBranch =
    desiredWorkforceBranch !== undefined && workforceBranches.includes(desiredWorkforceBranch) ? desiredWorkforceBranch : (workforceBranches[0] ?? "");
  const fixedBranch = !unrestricted && access?.branches.filter(branch => canDisplayEscalaAction(access, "workspace.read", branch.code)).length === 1;
  const showEmptySelection = fixedBranch && allowedPlans.length === 0 && !model.error;
  const canCreate =
    model.canCreate &&
    (unrestricted ||
      access?.branches.some(
        ({ code }) => canDisplayEscalaAction(access, "workspace.read", code) && canDisplayEscalaAction(access, "workspace.create", code),
      ) === true);
  const [area, setArea] = useState<Area>("team");
  const [filesTab, setFilesTab] = useState<FilesTab>("download");
  const [lastGradeArea, setLastGradeArea] = useState<"roster" | "hours">("roster");
  const [periodPanelOpen, setPeriodPanelOpen] = useState(false);
  const [periodAction, setPeriodAction] = useState<"open" | "create">();
  const [activeExports, setActiveExports] = useState(new Map<symbol, string>());
  const [trainingStatus, setTrainingStatus] = useState<WorkforceTrainingStatus>();
  const [order, setOrder] = useState<EscalaDisplayOrder>("schedule");
  const rosterActive = area === "roster" || area === "hours";
  const [visited, setVisited] = useState<Set<Area>>(() => new Set(["team"]));
  const [adjustment, setAdjustment] = useState<Adjustment>("rules");
  const [swap, setSwap] = useState<{ id: string; date?: string } | null>(null);
  const [hoursConsultation, setHoursConsultation] = useState<{ workspaceId: string; date: string } | null>(null);
  const planPicker = useRef<HTMLElement>(null);
  const periodTrigger = useRef<HTMLButtonElement>(null);
  const scenarioTitle = useRef<HTMLHeadingElement>(null);
  const requestedPlan = useRef<string | null>(null);
  const generateAction = useRef<HTMLButtonElement>(null);
  const generateTitle = useRef<HTMLHeadingElement>(null);
  const focusAfterModeSelection = useRef(false);
  const [discardTarget, setDiscardTarget] = useState<{ id: string; revision: number } | null>(null);
  const discardButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    setVisited(previous => (previous.has(area) ? previous : new Set([...previous, area])));
  }, [area]);
  useEffect(() => {
    if (area === "roster" || area === "hours") setLastGradeArea(area);
  }, [area]);
  useEffect(() => {
    if (importedHoursOnly || !focusAfterModeSelection.current) return;
    focusAfterModeSelection.current = false;
    const button = generateAction.current;
    if (button && !button.disabled) button.focus();
    else generateTitle.current?.focus();
  }, [importedHoursOnly]);
  const [reviewSection, setReviewSection] = useState<ReviewSection>();
  const [coverageVisited, setCoverageVisited] = useState(false);
  const generationMode = input?.generationMode ?? "DAYS_AND_HOURS";
  const hoursOnly = generationMode === "HOURS_ONLY";
  const activeDates = input ? operationalDates(input) : [];
  const scopeDates = input?.scheduleWorkbookDates ? new Set(activeDates) : null;
  const visibleAssignments = input?.assignments.filter(day => !scopeDates || scopeDates.has(day.date));
  const referencesOnly = Boolean(input && isHoursReferenceOnly(input));
  const steps = readable && manageSettings ? [...AREAS, ADJUSTMENTS_AREA] : AREAS;
  const adjustments: { id: Adjustment; label: string }[] = [
    { id: "rules", label: "Regras e calendário" },
    ...(canReadReports && !referencesOnly ? [{ id: "coverage" as const, label: "Cobertura" }] : []),
    { id: "shifts", label: "Turnos desta escala" },
    ...(unrestricted ? [{ id: "approval" as const, label: "Liberar para a filial" }] : []),
  ];
  const shownAdjustment = adjustments.some(item => item.id === adjustment) ? adjustment : "rules";
  const selectedArea = area === "hours" ? "roster" : area === "coverage" ? "review" : area;
  const currentPeriodAction = canCreate ? (periodAction ?? (allowedPlans.length ? "open" : "create")) : "open";
  const confirmingSwitch = readable && Boolean(model.pendingOpen);
  const showPeriodPanel = !readable || periodPanelOpen || confirmingSwitch;
  const [reviewContext, setReviewContext] = useState<EscalaRecoveryRequest | null>(null);
  const [pendingReview, setPendingReview] = useState<EscalaRecoveryRequest | null>(null);
  const reviewSequence = useRef(0);
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (model.error || model.problem) errorRef.current?.focus();
  }, [model.error, model.problem]);
  const openedWorkspace = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (openedWorkspace.current === workspace?.id) return;
    openedWorkspace.current = workspace?.id;
    if (readable && requestedPlan.current === workspace?.id) {
      requestedPlan.current = null;
      scenarioTitle.current?.focus();
    }
    setSwap(null);
    setAdjustment("rules");
    setDiscardTarget(null);
    setReviewContext(null);
    setPendingReview(null);
    setReviewSection(undefined);
    setCoverageVisited(false);
    setPeriodPanelOpen(false);
    setPeriodAction(undefined);
    setOrder("schedule");
    setLastGradeArea(workspace?.input.generationMode === "HOURS_ONLY" ? "hours" : "roster");
    setArea(
      workspace?.input.assignments.length
        ? workspace.input.generationMode === "HOURS_ONLY"
          ? "hours"
          : "roster"
        : workspace?.input.employees.length
          ? "generate"
          : "team",
    );
  }, [readable, workspace?.id, workspace?.input.assignments.length, workspace?.input.employees.length, workspace?.input.generationMode]);
  useEffect(() => {
    if (model.generated && !model.generated.automatic) setArea(hoursOnly ? "hours" : "roster");
  }, [model.generated, hoursOnly]);
  useEffect(() => {
    if (!pendingReview || !visited.has(area) || area !== recoveryArea(pendingReview.target, pendingReview)) return;
    let frame = 0;
    let attempts = 0;
    const reveal = () => {
      if (revealRecoveryTarget(pendingReview.target, document, pendingReview)) {
        setPendingReview(current => (current?.request === pendingReview.request ? null : current));
        // A área ainda está sendo baixada: as tentativas só contam depois que ela aparece.
      } else if (document.getElementById(LAZY_PANEL_LOADING_ID) || ++attempts < 8) frame = window.requestAnimationFrame(reveal);
      // Sem o editor do dia (só consulta, treinamento), a tela ainda vai até a grade filtrada.
      else if (pendingReview.target === "roster") revealRecoveryTarget("roster", document);
    };
    reveal();
    return () => window.cancelAnimationFrame(frame);
  }, [area, pendingReview, visited]);
  function resolve(target: ReviewTarget, context: EscalaRecoveryContext = {}) {
    if (((target === "intervals" || target === "rules") && !manageSettings) || (target === "coverage" && !canReadReports)) {
      setArea("review");
      return;
    }
    const coverageView = target === "coverage" ? (context.coverageView === "minima" && manageSettings && model.canEdit ? "minima" : "timeline") : undefined;
    const review = { ...context, coverageView, target, request: ++reviewSequence.current } satisfies EscalaRecoveryRequest;
    setReviewContext(review);
    setPendingReview(review);
    setAdjustment(target === "coverage" ? "coverage" : "rules");
    setArea(recoveryArea(target, review));
  }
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
    <div className={styles.workspace}>
      <header className={styles.moduleHeader}>
        <div className={styles.brand}>
          <CalendarDays className={styles.brandIcon} aria-hidden="true" />
          <div>
            <h1 className={styles.title}>Escalas 5×2</h1>
            {!readable && <p className={styles.muted}>Selecione sua filial e o período para começar.</p>}
          </div>
        </div>
        {access?.roleLabel && access.channel !== "USERNAME" && <span className={styles.workflowTag}>{access.roleLabel}</span>}
      </header>
      {trainingStatus && (
        <div className={styles.feedback} role={trainingStatus.phase === "error" ? "alert" : "status"}>
          <p>{trainingStatus.message}</p>
          {trainingStatus.phase !== "pending" && (
            <button type="button" className={buttonClass} onClick={() => setTrainingStatus(undefined)}>
              Fechar aviso de treinamento
            </button>
          )}
        </div>
      )}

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
      <div ref={errorRef} tabIndex={-1} className={styles.feedbackFocus}>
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
        <section aria-label="Prévia automática do planejamento" className={styles.nextStep}>
          <button type="button" className={buttonClass} onClick={() => setArea(hoursOnly ? "hours" : "roster")}>
            Ver prévia na Grade
          </button>
          <button type="button" className={buttonClass} disabled={Boolean(model.busy)} onClick={model.dismissProposals}>
            Descartar sugestão
          </button>
        </section>
      )}

      {input && workspace && can("workspace.read") && (
        <div key={workspace.id} className={styles.stack}>
          {needsWorkforceSync && area !== "team" && (
            <div className={styles.nextStep}>
              <p>{canSaveDraft ? "A equipe deste rascunho precisa de atualização." : WORKFORCE_UPDATE_REQUIRES_ACCESS}</p>
              {canSaveDraft && (
                <button type="button" className={buttonClass} onClick={openWorkforceUpdate}>
                  Conferir atualização da equipe
                </button>
              )}
            </div>
          )}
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
            <section className={panelClass} aria-label={needsCivilMonth ? "Limitar escala ao mês" : "Atualizar semana do planejamento"}>
              <p className={styles.muted}>
                {needsCivilMonth
                  ? "Crie um rascunho do dia 1º ao último dia do mês. A escala original, os afastamentos e os bloqueios serão preservados."
                  : "Para usar domingo como primeiro dia da semana, crie um novo rascunho a partir deste. O original, seus afastamentos e bloqueios serão preservados."}
              </p>
              <button type="button" className={buttonClass} disabled={!model.canEdit || model.saveState === "saving"} onClick={model.upgradeCalendar}>
                {needsCivilMonth ? "Criar rascunho só deste mês" : "Usar semana de domingo a sábado"}
              </button>
            </section>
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
