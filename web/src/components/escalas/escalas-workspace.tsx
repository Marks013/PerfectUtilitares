"use client";

import { isAdministrativeEscalaSector, isEscalaPlanningParticipant } from "@/lib/escalas/eligibility";
import { fpre136ClockPolicy } from "@/lib/escalas/fpre136-clock-policy";
import { CalendarDays, ChevronDown, SlidersHorizontal } from "lucide-react";
import styles from "./escalas.module.css";
import { useEffect, useRef, useState } from "react";
import { operationalDates } from "@/lib/escalas/dates";
import { isHoursReferenceOnly } from "@/lib/escalas/hours-reference";
import { canUpgradePlanningCalendar } from "@/lib/escalas/calendar-upgrade";
import { isCivilMonthPeriod, isDecember2026Cutover, planningWeekStartsOn } from "@/lib/escalas/planning-calendar";
import { usesFixedWeekendProfile } from "@/lib/escalas/rest-configuration";
import type { EscalaEmployee, WeeklyHours } from "@/lib/escalas/types";
import { AbsenceImport } from "./absence-import";
import { FilesArea, type FilesTab } from "./files-area";
import filesStyles from "./files-area.module.css";
import { AbsencesSyncPanel } from "./absences-sync-panel";
import { ManualAbsences } from "./manual-absences";
import { Rules, Shifts } from "./configuration";
import { buttonClass, controlClass, Field, panelClass, primaryClass } from "./controls";
import { CoverageTimeline } from "./coverage-timeline";
import { Coverage, ImportEmployees } from "./coverage-import";
import { DraftHolidayUpdate } from "./draft-holiday-update";
import { SAVE_LABEL } from "./draft-persistence";
import { Employees } from "./employees";
import { TeamEmployees } from "./employees-with-base";
import { recoveryArea, revealRecoveryTarget, type EscalaRecoveryContext, type EscalaRecoveryRequest } from "./recovery-navigation";
import { GenerationModeOption, hasHourReferences } from "./generation-mode-option";
import { HoursReferencePreview } from "./hours-reference-preview";
import { ContinuousWorkOption, HoursProposal } from "./hours-proposal";
import { Mixed42Option } from "./mixed-42-option";
import { StoreClosingOption } from "./store-closing-option";
import { Proposals, Publication, ValidationResults, type ReviewSection } from "./results";
import { WorkspacePlanPicker } from "./workspace-plan-picker";
import { Roster } from "./roster";
import { RestDistributionSummary } from "./rest-distribution-summary";
import { TrainingRosterNotice } from "./training-roster-notice";
import type { WorkforceTrainingStatus } from "./workforce-training-preview";
import { ShiftSwap } from "./shift-catalog/shift-swap";
import { CatalogScope } from "./shift-catalog/use-catalog-task";
import { AreaContent } from "./view-activity";
import { useEscalasWorkspace } from "./use-escalas-workspace";
import type { ReviewTarget } from "./validation-guidance";
import { WorkspaceFeedback } from "./workspace-feedback";
import { MissingClockPanel } from "./missing-clock-prompt";
import { WORKFORCE_UPDATE_REQUIRES_ACCESS, reportSaveBlockReason, type EscalaProblem, type EscalaRecoveryAction } from "./workspace-feedback-model";
import { changeBranchWeeklyHours, clock, displayDate, pruneMixed42Sectors, weeklyHoursOptions } from "./workspace-model";
import { canDisplayEscalaAction, canReadEscalaCoverage, isEscalaAdministrator, useEscalaClientAccess } from "./access-context";
import { escalaCatalogActions, type EscalaWorkspaceAccessMetadata } from "@/lib/escalas/access-contracts";
import { ApprovedEmployeeForm } from "./approved-forms";
import { MUNICIPAL_HOLIDAYS_ID, MunicipalHolidaySettingsPanel } from "./municipal-holiday-settings";
import { COMPANY_IMPORTS_ID, EscalaCompanyImports, EscalaWorkforcePanel } from "./workforce-panel";
import type { EscalaDisplayOrder } from "@/lib/escalas/order";
import { WorkforceEmploymentChanges } from "./workforce-employment-changes";
import { WorkforcePendingPeople, WorkforceSkippedPeople } from "./workforce-skipped-people";
import { ApprovalAdministration, CatalogManagement, DeletePlan, OperationalReports, OperatorAdministration, PeriodReport, RevisionHistory, ScheduleReports, ScheduleWorkbookImport, VacationReportDownload } from "./lazy-panels";

type Area = "team" | "generate" | "roster" | "hours" | "files" | "coverage" | "review" | "adjustments" | "company";
const AREAS: { id: Area; label: string }[] = [
  { id: "team", label: "Equipe" },
  { id: "generate", label: "Montar escala" },
  { id: "roster", label: "Grade" },
  { id: "review", label: "Conferência" },
  { id: "files", label: "Arquivos" },
];

export function EscalasStatus({ busy, notice, cancellable, onCancel, cancelLabel = "Cancelar análise", failed = false, error = "", problem, onAction, hasWorkspace = false, administrator, canManageRules, context }: {
  busy: string; notice: string; cancellable: boolean; onCancel: () => void; cancelLabel?: string; failed?: boolean;
  error?: string; problem?: EscalaProblem | null; hasWorkspace?: boolean; onAction?: (action: EscalaRecoveryAction, context?: EscalaRecoveryContext) => void;
  administrator?: boolean; canManageRules?: boolean; context?: { branch: string; revision: number };
}) {
  // A janela pode ser ocultada para continuar navegando; vale só até o trabalho atual terminar.
  const [hidden, setHidden] = useState(false);
  if (!busy && hidden) setHidden(false);
  if (hasWorkspace && !busy && !notice && !error && !problem && !failed) return null;
  const stage = busy ? /cancelamento|Cancelando/.test(busy) ? "Cancelando" : "Processando" : notice.startsWith("Cálculo cancelado.") ? "Cancelado" : problem?.outcome === "not-generated" ? "Proposta não gerada" : failed || error || problem?.tone === "error" ? "Falha" : problem?.tone === "warning" || /avisos|alterado|cancelada|pendências/i.test(notice) ? "Concluído com avisos" : notice ? "Concluído" : "Pronto";
  const body = <>
    {!(stage === "Falha" && (error || problem?.message)) && <p className={busy ? "sr-only" : styles.muted}><strong>{stage}.</strong>{!busy && !notice && !error && !problem && <span> Selecione a filial e o mês para planejar.</span>}</p>}
    <WorkspaceFeedback busy={busy} notice={notice} error={error} problem={problem} onAction={onAction} administrator={administrator} canManageRules={canManageRules} context={context}
      noticeTone={stage === "Concluído com avisos" ? "warning" : stage === "Cancelado" ? "info" : "success"} />
    {busy && (cancellable || !hidden) && <div className={styles.actions}>
      {!hidden && <button type="button" className={buttonClass} onClick={() => setHidden(true)}>Ocultar janela</button>}
      {cancellable && <button type="button" className={buttonClass} onClick={onCancel}>{cancelLabel}</button>}
    </div>}
  </>;
  return busy && !hidden ? <div className={styles.floatingStatus}><div className={styles.floatingCard}>{body}</div></div> : <div className={styles.stackSmall}>{body}</div>;
}

export function EscalasWorkspace() {
  const model = useEscalasWorkspace();
  const { input, workspace, conflict, readOnlyDraft } = model;
  const needsCivilMonth = Boolean(!input?.periodMode && input?.visibleMonth && !isCivilMonthPeriod(input));
  const access = useEscalaClientAccess();
  const can = (capability: Parameters<typeof canDisplayEscalaAction>[1]) => canDisplayEscalaAction(access, capability, input?.branchCode);
  const readable = Boolean(input && workspace && can("workspace.read"));
  const needsWorkforceSync = workspace?.status === "DRAFT" && workspace.workforce?.needsSync === true;
  const workforceReviewHeading = useRef<HTMLHeadingElement>(null);
  const workforceUpdateButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (model.workforcePreview) workforceReviewHeading.current?.focus(); }, [model.workforcePreview]);
  const manageSettings = can("settings.manage");
  const importTeam = can("import.manage");
  const canConfigureGeneration = manageSettings || can("schedule.generate") && can("workspace.save");
  const canReadReports = canReadEscalaCoverage(access, input?.branchCode);
  const officialFpre136EmployeeIds = workspace?.status === "DRAFT" && workspace.workforce?.needsSync === false
    ? workspace.workforce.officialFpre136EmployeeIds : undefined;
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
  const canAddApprovedEmployee = editTeam && !globalTeam
    && Boolean((workspace as Partial<EscalaWorkspaceAccessMetadata> | null)?.approvedPolicyVersionId) && !model.generated;
  const emptyTeamHelp = canImportCompany ? "Para preparar a equipe, importe o relatório na Base Global da empresa."
    : canImportTeam ? "Importe a equipe desta filial para o rascunho."
    : canAddApprovedEmployee ? "Cadastre os colaboradores usando um modelo aprovado."
      : "Peça ao administrador para preparar a equipe desta filial.";
  const swapDisabled = !model.canEdit || model.dirty || model.saveState !== "saved" || Boolean(model.generated);
  const allowedPlans = unrestricted ? model.workspaces : model.workspaces.filter(plan => canDisplayEscalaAction(access, "workspace.read", plan.input.branchCode));
  const workforceBranches = [...new Set([...(access?.branches.map(branch => branch.code) ?? []),
    ...allowedPlans.map(plan => plan.input.branchCode)])].filter(code => canDisplayEscalaAction(access, "employee.manage", code)).sort();
  const [workforceBranch, setWorkforceBranch] = useState<string | null>(null);
  const [workforceOpen, setWorkforceOpen] = useState(false);
  const workforceDetails = useRef<HTMLDetailsElement>(null);
  const [catalogVersion, setCatalogVersion] = useState(0);
  const [clockPromptEpoch, setClockPromptEpoch] = useState(0);
  const [workforceRefresh, setWorkforceRefresh] = useState(0);
  const [teamRefresh, setTeamRefresh] = useState(0);
  const desiredWorkforceBranch = workforceBranch ?? (editTeam ? input?.branchCode : undefined);
  const effectiveWorkforceBranch = desiredWorkforceBranch !== undefined && (unrestricted || workforceBranches.includes(desiredWorkforceBranch))
    ? desiredWorkforceBranch : workforceBranches[0] ?? "";
  const fixedBranch = !unrestricted && access?.branches.filter(branch =>
    canDisplayEscalaAction(access, "workspace.read", branch.code)
  ).length === 1;
  const showEmptySelection = fixedBranch && allowedPlans.length === 0 && !model.error;
  const canCreate = model.canCreate && (unrestricted || access?.branches.some(({ code }) =>
    canDisplayEscalaAction(access, "workspace.read", code) && canDisplayEscalaAction(access, "workspace.create", code)) === true);
  const [area, setArea] = useState<Area>("team");
  const [filesTab, setFilesTab] = useState<FilesTab>("download");
  const [lastGradeArea, setLastGradeArea] = useState<"roster" | "hours">("roster");
  const [periodPanelOpen, setPeriodPanelOpen] = useState(false);
  const [periodAction, setPeriodAction] = useState<"open" | "create">();
  const [activeExports, setActiveExports] = useState(new Map<symbol, string>());
  const [trainingStatus, setTrainingStatus] = useState<WorkforceTrainingStatus>();
  const [order, setOrder] = useState<EscalaDisplayOrder>("schedule");
  const rosterActive = area === "roster" || area === "hours";
  const reviewActive = area === "review" || area === "coverage";
  const [visited, setVisited] = useState<Set<Area>>(() => new Set(["team"]));
  const [focusArea, setFocusArea] = useState<"team" | "company" | "holidays" | null>(null);
  const [swap, setSwap] = useState<{ id: string; date?: string } | null>(null);
  const [hoursConsultation, setHoursConsultation] = useState<{ workspaceId: string; date: string } | null>(null);
  const planPicker = useRef<HTMLElement>(null);
  const periodTrigger = useRef<HTMLButtonElement>(null);
  const scenarioTitle = useRef<HTMLHeadingElement>(null);
  const requestedPlan = useRef<string | null>(null);
  const toolsMenu = useRef<HTMLDetailsElement>(null);
  const companyPanel = useRef<HTMLElement>(null);
  const definitions = useRef<HTMLDetailsElement>(null);
  const generateAction = useRef<HTMLButtonElement>(null);
  const generateTitle = useRef<HTMLHeadingElement>(null);
  const focusAfterModeSelection = useRef(false);
  const [definitionTarget, setDefinitionTarget] = useState<string | null>(null);
  const [discardTarget, setDiscardTarget] = useState<{ id: string; revision: number } | null>(null);
  const discardButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { setVisited(previous => previous.has(area) ? previous : new Set([...previous, area])); }, [area]);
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
  const rosterMode = area === "hours" ? "hours" : "rest";
  const fixedWeekend = Boolean(input && usesFixedWeekendProfile(input));
  const fixedWeekendAction = importedClocksActive || generationMode === "REST_ONLY" ? "Montar grade com folgas fixas"
    : hoursOnly ? "Ajustar só a entrada" : "Montar grade e ajustar a entrada";
  const activeDates = input ? operationalDates(input) : [];
  const scopeDates = input?.scheduleWorkbookDates ? new Set(activeDates) : null;
  const visibleAssignments = input?.assignments.filter(day => !scopeDates || scopeDates.has(day.date));
  const referencesOnly = Boolean(input && isHoursReferenceOnly(input));
  const tools: { id: Area; label: string }[] = [];
  if (unrestricted) tools.push({ id: "company", label: "Empresa" });
  if (readable && manageSettings) tools.push({ id: "adjustments", label: "Filial e planejamento" });
  const selectedArea = area === "hours" ? "roster" : area === "coverage" ? "review" : area;
  const currentPeriodAction = canCreate ? periodAction ?? (allowedPlans.length ? "open" : "create") : "open";
  const confirmingSwitch = readable && Boolean(model.pendingOpen);
  const showPeriodPanel = !readable || periodPanelOpen || confirmingSwitch;
  const [reviewContext, setReviewContext] = useState<EscalaRecoveryRequest | null>(null);
  const [pendingReview, setPendingReview] = useState<EscalaRecoveryRequest | null>(null);
  const reviewSequence = useRef(0);
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (model.error || model.problem) errorRef.current?.focus(); }, [model.error, model.problem]);
  const openedWorkspace = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (openedWorkspace.current === workspace?.id) return;
    openedWorkspace.current = workspace?.id;
    if (readable && requestedPlan.current === workspace?.id) {
      requestedPlan.current = null;
      scenarioTitle.current?.focus();
    }
    setSwap(null);
    setDefinitionTarget(null);
    setFocusArea(null);
    setDiscardTarget(null);
    setReviewContext(null);
    setPendingReview(null);
    setReviewSection(undefined);
    setCoverageVisited(false);
    setPeriodPanelOpen(false);
    setPeriodAction(undefined);
    setOrder("schedule");
    setLastGradeArea(workspace?.input.generationMode === "HOURS_ONLY" ? "hours" : "roster");
    setArea(workspace?.input.assignments.length
      ? workspace.input.generationMode === "HOURS_ONLY" ? "hours" : "roster"
      : workspace?.input.employees.length ? "generate" : "team");
  }, [readable, workspace?.id, workspace?.input.assignments.length, workspace?.input.employees.length, workspace?.input.generationMode]);
  useEffect(() => {
    if ((focusArea === "holidays" ? "company" : focusArea) !== area || !visited.has(area)) return;
    if (area === "team") workforceDetails.current?.querySelector("summary")?.focus();
    else {
      const panel = companyPanel.current?.querySelector<HTMLDetailsElement>(`#${focusArea === "holidays" ? MUNICIPAL_HOLIDAYS_ID : COMPANY_IMPORTS_ID}`);
      if (panel) {
        panel.open = true;
        (panel.querySelector<HTMLSelectElement>("select:not(:disabled)") ?? panel.querySelector("summary"))?.focus();
      }
    }
    setFocusArea(null);
  }, [area, focusArea, visited]);
  useEffect(() => {
    if (!definitionTarget) return;
    if (!readable || !manageSettings || definitionTarget !== workspace?.id) { setDefinitionTarget(null); return; }
    if (area !== "adjustments" || !visited.has("adjustments") || !definitions.current) return;
    const target = definitions.current;
    const group = target.parentElement?.closest("details");
    if (group) group.open = true;
    target.open = true;
    const summary = target.querySelector<HTMLElement>("summary");
    if (summary) { summary.scrollIntoView({ block: "center" }); summary.focus({ preventScroll: true }); }
    setDefinitionTarget(null);
  }, [definitionTarget, workspace?.id, readable, manageSettings, area, visited]);
  useEffect(() => { if (model.generated && !model.generated.automatic) setArea(hoursOnly ? "hours" : "roster"); }, [model.generated, hoursOnly]);
  useEffect(() => {
    if (!pendingReview || !visited.has(area) || area !== recoveryArea(pendingReview.target, pendingReview)) return;
    let frame = 0;
    let attempts = 0;
    const reveal = () => {
      if (revealRecoveryTarget(pendingReview.target, document, pendingReview)) {
        setPendingReview(current => current?.request === pendingReview.request ? null : current);
      } else if (++attempts < 8) frame = window.requestAnimationFrame(reveal);
      // Sem o editor do dia (só consulta, treinamento), a tela ainda vai até a grade filtrada.
      else if (pendingReview.target === "roster") revealRecoveryTarget("roster", document);
    };
    reveal();
    return () => window.cancelAnimationFrame(frame);
  }, [area, pendingReview, visited]);
  function resolve(target: ReviewTarget, context: EscalaRecoveryContext = {}) {
    if ((target === "intervals" || target === "rules") && !manageSettings || target === "coverage" && !canReadReports) { setArea("review"); return; }
    const coverageView = target === "coverage"
      ? context.coverageView === "minima" && manageSettings && model.canEdit ? "minima" : "timeline" : undefined;
    const review = { ...context, coverageView, target, request: ++reviewSequence.current } satisfies EscalaRecoveryRequest;
    setReviewContext(review);
    setPendingReview(review);
    setArea(recoveryArea(target, review));
  }
  function recover(action: EscalaRecoveryAction, context?: EscalaRecoveryContext) {
    if (model.busy) return;
    if (action === "reload") { model.compareLatest(); return; }
    if (action === "login") { window.dispatchEvent(new Event("escalas:unlock-required")); return; }
    if (action === "generate" && generate && included > 0) { model.generate(); return; }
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
    closeTools();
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
  function closeTools(restoreFocus = false) {
    const menu = toolsMenu.current;
    if (!menu) return;
    menu.open = false;
    if (restoreFocus) menu.querySelector<HTMLElement>("summary")?.focus();
  }
  function openCompanyImport() {
    setFocusArea("company");
    setArea("company");
  }
  const includedIds = new Set(input?.employees.filter(isEscalaPlanningParticipant).map(person => person.id));
  const included = includedIds.size;
  const latestModel = useRef(model); latestModel.current = model;
  function refreshCurrentDraft() {
    const latest = latestModel.current;
    if (workspace?.status === "DRAFT" && latest.workspace?.status === "DRAFT" && latest.workspace.id === workspace.id
      && latest.resetKey === model.resetKey && latest.isCurrentRevision(workspace)
      && !latest.busy && !latest.dirty && !latest.generated && !latest.recovery && !latest.conflict && !latest.pendingOpen
      && latest.saveState === "saved") latest.open(workspace.id);
  }
  function confirmDiscard() {
    const current = latestModel.current;
    if (!discardTarget || current.workspace?.id !== discardTarget.id || current.workspace.revision !== discardTarget.revision
      || !current.dirty || current.busy || current.saveState === "saving") return;
    setDiscardTarget(null);
    current.discard();
  }
  const swapEmployee = input?.employees.find(person => person.id === swap?.id && !isAdministrativeEscalaSector(person.sector));
  const swapEditor = (employee: EscalaEmployee, done: () => void, initialDate?: string) => workspace && <ShiftSwap
    key={`${workspace.id}:${workspace.revision}:${employee.id}:${initialDate ?? ""}`}
    workspace={workspace} employee={employee} initialDate={initialDate} disabled={swapDisabled}
    onClose={done} onApplied={(saved, date) => {
      if (!latestModel.current.acceptShiftSwap(workspace, saved)) {
        throw new Error(`O horário foi salvo na revisão ${saved.revision}. A tela mudou durante a gravação. Confira a revisão salva antes de tentar novamente.`);
      }
      done();
      setHoursConsultation({ workspaceId: workspace.id, date });
    }} />;
  const shiftEditor = canSwapShift && swapEmployee && swap && swapEditor(swapEmployee, () => setSwap(null), swap.date);
  const administrativeIds = new Set(input?.employees.filter(person => isAdministrativeEscalaSector(person.sector)).map(person => person.id));
  const hasRoster = Boolean(visibleAssignments?.some(day => !administrativeIds.has(day.employeeId)));
  const reportBlockedReason = reportSaveBlockReason({
    saveState: model.saveState, busy: Boolean(model.busy), dirty: model.dirty, recovery: Boolean(model.recovery), canSaveDraft,
  });
  const vacationReportBlockedReason = needsWorkforceSync
    ? (canSaveDraft ? "Use “Atualizar somente o necessário” para liberar o PDF da equipe." : WORKFORCE_UPDATE_REQUIRES_ACCESS)
    : reportBlockedReason ?? (!hasRoster || referencesOnly ? "Monte e salve a grade de folgas para liberar o PDF da equipe." : undefined);
  const catalogDisabled = Boolean(model.busy || model.dirty || model.recovery || model.generated || workspace && model.saveState !== "saved");
  const canImportWorkbook = workspace?.status === "DRAFT" && workspace.canEdit && can("import.schedule.xlsx")
    && can("workspace.save") && can("schedule.apply") && can("shift.manage") && can("employee.manage");
  const exportInProgress = [...activeExports.values()].includes(workspace?.id ?? "");
  const onExportStateChange = (request: symbol, active: boolean) => setActiveExports(previous => {
    const next = new Map(previous);
    if (active && workspace) next.set(request, workspace.id);
    else next.delete(request);
    return next;
  });
  // Com uma só filial e a equipe dela já editável na lista, a base separada seria a mesma tela duas vezes.
  const branchTeamAlreadyListed = !unrestricted && readable && globalTeam && editTeam && Boolean(input?.employees.length)
    && workforceBranches.length === 1 && workforceBranches[0] === input?.branchCode;
  const importButton = canImportCompany
    ? <button type="button" className={buttonClass} aria-controls={visited.has("company") ? COMPANY_IMPORTS_ID : undefined} onClick={openCompanyImport}>Importar arquivo da empresa</button>
    : undefined;
  return <div className={styles.workspace}>
    <header className={styles.moduleHeader}>
      <div className={styles.brand}>
        <CalendarDays className={styles.brandIcon} aria-hidden="true" />
        <div><h1 className={styles.title}>Escalas 5×2</h1>
          {!readable && <p className={styles.muted}>Selecione sua filial e o período para começar.</p>}</div>
      </div>
      {access?.roleLabel && access.channel !== "USERNAME" && <span className={styles.workflowTag}>{access.roleLabel}</span>}
    </header>
    {trainingStatus && <div className={styles.feedback} role={trainingStatus.phase === "error" ? "alert" : "status"}>
      <p>{trainingStatus.message}</p>
      {trainingStatus.phase !== "pending" && <button type="button" className={buttonClass}
        onClick={() => setTrainingStatus(undefined)}>Fechar aviso de treinamento</button>}
    </div>}

    {readable && workspace && input && <section className={styles.planningBar} aria-labelledby="escala-scenario-title">
      <div className={styles.planningContext}>
        <h2 ref={scenarioTitle} id="escala-scenario-title" tabIndex={-1} className={`${styles.scenarioTitle} ${styles.feedbackFocus}`}>Filial {input.branchCode} · {input.branchName}</h2>
        <p className={styles.muted}>{input.periodMode === "PAYROLL_21_20" && "Ciclo 21–20 · "}{input.scheduleWorkbookDates && "Recorte importado · "}{displayDate(activeDates[0] ?? input.startDate)} a {displayDate(activeDates.at(-1) ?? input.endDate)}</p>
      </div>
      <span role="status" className={styles.saveStatus} data-state={model.saveState}>{workspace.status === "PUBLISHED" ? "Publicada" : "Rascunho"} · revisão {workspace.revision} · {SAVE_LABEL[model.saveState]}</span>
      <button type="button" ref={periodTrigger} className={buttonClass} aria-expanded={showPeriodPanel} aria-controls="escala-plan-picker" disabled={confirmingSwitch} onClick={() => setPeriodPanelOpen(open => !open)}>Trocar planejamento</button>
    </section>}
    <WorkspacePlanPicker model={model} plans={allowedPlans} currentId={workspace?.id} picker={planPicker} show={showPeriodPanel}
      canClose={readable} canCreate={canCreate} canSaveDraft={canSaveDraft} unrestricted={unrestricted} showEmptySelection={showEmptySelection}
      action={currentPeriodAction} onAction={setPeriodAction} onRequest={id => { requestedPlan.current = id; }}
      onClose={() => { setPeriodPanelOpen(false); periodTrigger.current?.focus(); }} />
    {(readable || tools.length > 0) && <div className={styles.navigationFrame}>
    {readable && <div className={styles.desktopSectionPicker}><nav aria-label="Etapas do planejamento" className={styles.guidedNavigation}>
      {AREAS.map(item => {
        const panel = item.id === "roster"
          ? visited.has("roster") || visited.has("hours") ? "roster" : undefined
          : visited.has(item.id) || item.id === "review" && visited.has("coverage") || item.id === "generate" ? item.id : undefined;
        return <button key={item.id} type="button" aria-current={selectedArea === item.id ? "step" : undefined} aria-controls={panel && `escala-area-${panel}`} className={styles.guidedStep} onClick={() => selectArea(item.id)}>{item.label}</button>;
      })}
    </nav></div>}
    {readable && <div className={styles.mobileSectionPicker}><Field label="Área do planejamento">{id =>
      <select id={id} className={controlClass} value={AREAS.some(item => item.id === selectedArea) ? selectedArea : ""} onChange={event => {
        const next = AREAS.find(item => item.id === event.target.value);
        if (next) selectArea(next.id);
      }}>
        {!AREAS.some(item => item.id === selectedArea) && <option value="" disabled>Administração de Escalas</option>}
        {AREAS.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select>}
    </Field></div>}
    {tools.length > 0 && <details ref={toolsMenu} className={styles.toolsMenu} onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); closeTools(true); }
    }}>
      <summary className={styles.toolsTrigger}><SlidersHorizontal size={16} aria-hidden="true" />Administração de Escalas<ChevronDown size={14} aria-hidden="true" /></summary>
      <nav aria-label="Áreas do planejamento" className={styles.toolsOptions}>{tools.map(item => <button key={item.id} type="button" aria-pressed={area === item.id}
        aria-controls={visited.has(item.id) ? `escala-area-${item.id}` : undefined} className={styles.toolOption} onClick={() => { setArea(item.id); closeTools(true); }}>{item.label}</button>)}</nav>
    </details>}
    </div>}
    {unrestricted && visited.has("company") && <section ref={companyPanel} hidden={area !== "company"} inert={area !== "company"} id="escala-area-company" className={styles.stackSmall} aria-labelledby="escala-company-title"><AreaContent active={area === "company"}>
      <h2 id="escala-company-title" className={styles.sectionTitle}>Administração da empresa</h2>
      {!readable && <div className={styles.inlineActions}>
        <button type="button" className={buttonClass} aria-controls="escala-workforce" onClick={() => {
          setFocusArea("team");
          setArea("team");
        }}>Voltar para a equipe</button>
      </div>}
      {importTeam && <EscalaCompanyImports onChanged={() => { setWorkforceRefresh(previous => previous + 1); setTeamRefresh(previous => previous + 1); refreshCurrentDraft(); }} />}
      {manageSettings && <details className={panelClass}>
        <summary className={styles.disclosureTrigger}>Códigos de turno da empresa</summary>
        <p className={styles.muted}>Cadastre e organize os códigos reutilizáveis. Para atribuir horários a uma pessoa, use o botão Horário na lista da equipe.</p>
        <CatalogScope allowed={unrestricted}><CatalogManagement disabled={catalogDisabled} onChange={() => setCatalogVersion(version => version + 1)} /></CatalogScope>
      </details>}
      <MunicipalHolidaySettingsPanel />
      <OperatorAdministration /></AreaContent>
    </section>}
    {unrestricted && can("export.integration") && visited.has("company") && <section hidden={area !== "company"} inert={area !== "company"} className={styles.stackSmall} aria-label="Relatórios para a folha">
      <ScheduleReports plans={allowedPlans} disabled={catalogDisabled} />
      <div className={styles.inlineActions}>
        {readable && manageSettings && workspace ? <button type="button" className={buttonClass} onClick={() => { setDefinitionTarget(workspace.id); setArea("adjustments"); }}>Abrir definições deste planejamento</button>
          : <button type="button" className={buttonClass} onClick={focusPeriod}>{canCreate ? "Escolher ou criar planejamento para editar definições" : "Escolher planejamento para editar definições"}</button>}
        <p className={styles.muted}>O cadastro no catálogo exige confirmação explícita.</p>
      </div>
    </section>}
    {readable && <>
    {conflict && input && canDisplayEscalaAction(access, "workspace.read", conflict.input.branchCode) && <section className={panelClass} role="alert" aria-label="Comparar conflito de revisão"><h2 className={styles.sectionTitle}>Escolha como continuar sem sobrescrever em silêncio</h2><p>Servidor: revisão {conflict.revision}, {conflict.input.employees.length} colaboradores, {conflict.input.defaultWeeklyHours}h. Sua edição: {input.employees.length} colaboradores, {input.defaultWeeklyHours}h.</p><p>Usar sua edição substituirá o conteúdo do rascunho salvo na próxima revisão. A versão anterior permanece no histórico; bloqueios continuam protegidos pelo servidor.</p><details><summary className={styles.disclosureTrigger}>Conferir equipe e horários da revisão salva</summary><div className={styles.reviewScroller}><ul>{conflict.input.employees.map(person => <li key={person.id}>{person.registration} · {person.name} · {person.sector} / {person.role} · {person.weeklyHours}h · {person.planningEnabled === false ? "não incluído" : "incluído"}<span className="block">Horários: {person.shiftIds.map(id => conflict?.input.shifts.find(shift => shift.id === id)?.segments.map(segment => `${clock(segment.start)}–${clock(segment.end)}${segment.kind === "BREAK" ? " (intervalo)" : ""}`).join(" / ")).join("; ") || "Sem horário fixo"}. Folgas fixas: {person.fixedOffDays.length ? person.fixedOffDays.map(day => ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"][day]).join(", ") : "nenhuma"}. {conflict.input.assignments.filter(day => day.employeeId === person.id && day.kind === "ABSENCE").length} dias de ausência; {conflict.input.assignments.filter(day => day.employeeId === person.id && day.locked).length} dias bloqueados.</span></li>)}</ul></div></details><div className={styles.actions}><button type="button" className={buttonClass} onClick={model.closeConflict}>Manter edição aberta sem substituir</button><button type="button" className={buttonClass} onClick={model.useServerRevision}>Usar revisão do servidor e descartar edição local</button><button type="button" className={primaryClass} disabled={!conflict.canEdit} onClick={model.rebaseDraft}>Usar minha edição sobre a revisão {conflict.revision}</button></div></section>}
    {!model.localBackup && model.dirty && <p role="alert" className={styles.errorText}>O navegador não conseguiu guardar uma cópia temporária. Não recarregue nem feche esta aba antes da confirmação do salvamento.</p>}
    {model.deferredRecovery && workspace && <p role="status" className={styles.feedback}>
      Uma edição local foi preservada nesta aba. {workspace.status === "PUBLISHED"
        ? "A publicação não será alterada. Para recuperar a edição, reabra o planejamento como rascunho com uma conta autorizada."
        : "Para recuperá-la, confira o acesso de edição e a atualização da equipe e abra o rascunho novamente."}
    </p>}
    {model.recovery && workspace && canSaveDraft && !needsWorkforceSync && <section className={panelClass} role="alert" aria-label="Rascunho recuperável"><h2 className={styles.sectionTitle}>Há um rascunho preservado neste navegador</h2><p>Originado na revisão {model.recovery.baseRevision}; a revisão salva atual é {workspace.revision}. {model.recovery.baseRevision !== workspace.revision ? "Restaurar usará seu rascunho como conteúdo da próxima revisão, substituindo o conteúdo atual após o salvamento. Confira antes de escolher. O histórico será mantido." : "Você pode retomar a edição sem refazer a importação."}</p><div className={styles.actions}><button type="button" className={primaryClass} disabled={Boolean(model.busy)} onClick={model.recoverDraft}>Restaurar meu rascunho sobre a revisão {workspace.revision}</button><button type="button" className={buttonClass} onClick={model.ignoreRecovery}>Manter somente a revisão salva</button></div></section>}
    </>}
    <div ref={errorRef} tabIndex={-1} className={styles.feedbackFocus}>{(!workspace || readable) && <EscalasStatus hasWorkspace={Boolean(workspace)} busy={model.busy} notice={model.notice} error={model.error} problem={model.problem} onAction={recover} failed={Boolean(model.error)} cancellable={model.cancellable} onCancel={model.cancelAnalysis} cancelLabel={model.cancelLabel} administrator={unrestricted} canManageRules={manageSettings} context={workspace && input ? { branch: input.branchCode, revision: workspace.revision } : undefined} />}
    <WorkforcePendingPeople pending={model.workforcePending} workspaceId={readable ? workspace?.id : undefined} onClose={model.dismissWorkforcePending} />
      {workspace && canSwapShift && <MissingClockPanel key={`${workspace.id}:${clockPromptEpoch}`} workspace={workspace}
        clock={model.problem?.diagnostic?.restOnlyClock} superseded={Boolean(model.generated || model.problem && !model.problem.diagnostic?.restOnlyClock)} allowed={canSwapShift} disabled={swapDisabled || Boolean(model.busy)}
        onApplied={saved => latestModel.current.acceptShiftSwap(workspace, saved)} onContinue={() => { setClockPromptEpoch(value => value + 1); model.generate(); }} />}</div>
    {readable && model.generated?.automatic && !rosterActive && <section aria-label="Prévia automática do planejamento" className={styles.nextStep}>
      <button type="button" className={buttonClass} onClick={() => setArea(hoursOnly ? "hours" : "roster")}>Ver prévia na Grade</button>
      <button type="button" className={buttonClass} disabled={Boolean(model.busy)} onClick={model.dismissProposals}>Descartar sugestão</button>
    </section>}

    {input && workspace && can("workspace.read") && <div key={workspace.id} className={styles.stack}>
      {needsWorkforceSync && area !== "team" && <div className={styles.nextStep}>
        <p>{canSaveDraft ? "A equipe deste rascunho precisa de atualização." : WORKFORCE_UPDATE_REQUIRES_ACCESS}</p>
        {canSaveDraft && <button type="button" className={buttonClass} onClick={openWorkforceUpdate}>Conferir atualização da equipe</button>}
      </div>}
      {needsWorkforceSync && <section id="escala-workforce-sync" hidden={area !== "team"} inert={area !== "team"} tabIndex={-1} aria-labelledby="escala-workforce-sync-title" className={panelClass}>
        <h2 id="escala-workforce-sync-title" className={styles.sectionTitle}>Atualização da equipe</h2>
        {canSaveDraft ? <><p className={styles.muted}>A Base Global mudou. Confira o impacto neste rascunho antes de calcular, publicar ou gerar arquivos.</p>
          <div className={styles.actions}><button ref={workforceUpdateButton} type="button" className={buttonClass}
            disabled={Boolean(model.busy || model.dirty || model.recovery || model.generated || model.conflict || model.pendingOpen || model.workforcePreview)} onClick={model.previewWorkforceUpdate}>Atualizar somente o necessário</button>
            <button type="button" className={buttonClass} disabled={Boolean(model.busy || model.dirty || model.recovery || model.generated || model.conflict || model.pendingOpen)}
              onClick={model.keepWorkforceDraft}>Manter equipe do rascunho como está</button></div>
          {model.workforcePreview && model.workforcePreview.scope !== "ABSENCES" && <div className={styles.stackSmall}>
            <h3 ref={workforceReviewHeading} tabIndex={-1} className={styles.sectionTitle}>Confira antes de aplicar</h3>
            <p className={styles.muted}>Um novo horário padrão pode atualizar os dias de trabalho editáveis. Dias protegidos, seleções manuais e datas fora do recorte da planilha mantêm suas marcações. Dias antes da admissão ou depois do desligamento saem do rascunho, mesmo ajustados à mão.</p>
            <ul>
              <li>Equipe · {model.workforcePreview.addedEmployees} inclusões, {model.workforcePreview.removedEmployees} retiradas e {model.workforcePreview.updatedEmployees} atualizações</li>
              <li>Dias de afastamento · {model.workforcePreview.addedAbsences} inclusões e {model.workforcePreview.removedAbsences} retiradas</li>
              <li>Marcações · {model.workforcePreview.changedDays} mudanças e {model.workforcePreview.pendingDays} novas pendências</li>
            </ul>
            <WorkforceEmploymentChanges changes={model.workforcePreview.employmentChanges} people={input.employees} />
            <WorkforceSkippedPeople people={model.workforcePreview.skippedPeople} />
            <div className={styles.actions}>
              <button type="button" className={primaryClass} disabled={Boolean(model.busy || model.dirty || model.recovery || model.generated || model.conflict || model.pendingOpen)}
                onClick={model.applyWorkforceUpdate}>Aplicar atualização</button>
              <button type="button" className={buttonClass} onClick={() => {
                model.dismissWorkforceUpdate();
                requestAnimationFrame(() => workforceUpdateButton.current?.focus());
              }}>Voltar</button>
            </div>
          </div>}
        </> : <p className={styles.muted}>{WORKFORCE_UPDATE_REQUIRES_ACCESS}</p>}
      </section>}
      {!input.periodMode && canUpgradePlanningCalendar(input) && unrestricted && workspace.canEdit && model.canCreate && <section className={panelClass} aria-label={needsCivilMonth ? "Limitar escala ao mês" : "Atualizar semana do planejamento"}>
        <p className={styles.muted}>{needsCivilMonth
          ? "Crie um rascunho do dia 1º ao último dia do mês. A escala original, os afastamentos e os bloqueios serão preservados."
          : "Para usar domingo como primeiro dia da semana, crie um novo rascunho a partir deste. O original, seus afastamentos e bloqueios serão preservados."}</p>
        <button type="button" className={buttonClass} disabled={!model.canEdit || model.saveState === "saving"} onClick={model.upgradeCalendar}>{needsCivilMonth ? "Criar rascunho só deste mês" : "Usar semana de domingo a sábado"}</button>
      </section>}
      <section hidden={area !== "generate"} inert={area !== "generate"} id="escala-area-generate" className={`${panelClass} ${styles.generationPanel}`} aria-labelledby="escala-generate-title"><AreaContent active={area === "generate"}>
        <div><h2 id="escala-generate-title" ref={generateTitle} tabIndex={-1} className={styles.sectionTitle}>Monte uma proposta para conferir</h2></div>
        <p className={styles.muted}>Semana de {planningWeekStartsOn(input) === "SUNDAY" ? "domingo a sábado. O domingo inicia uma nova semana." : "segunda a domingo (planejamento anterior)."}
          {isDecember2026Cutover(input) && activeDates.some(day => day <= "2026-12-05") && " Programe duas folgas entre 1º e 5 de dezembro. A semana seguinte começa no dia 6."}</p>
        <GenerationModeOption input={input} officialFpre136EmployeeIds={officialFpre136EmployeeIds} readOnly={!canConfigureGeneration} disabled={!model.canEdit}
          onChange={model.update} onSelectImportedRest={() => { focusAfterModeSelection.current = true; }} />
        <div className={styles.contextBar}>
          {canConfigureGeneration && <fieldset disabled={!model.canEdit} className={styles.journeyField}>
            <Field label="Jornada semanal">{(id) => <select id={id} value={input.defaultWeeklyHours} className={controlClass} onChange={(event) => model.update(changeBranchWeeklyHours(input, Number(event.target.value) as WeeklyHours))}>{weeklyHoursOptions(input.defaultWeeklyHours).map((hours) => <option key={hours} value={hours}>{hours} horas</option>)}</select>}</Field>
          </fieldset>}
          <p className={styles.muted}>{input.defaultWeeklyHours === 42 && input.mixed42Sectors?.length ? <>Distribuição de 42h: três dias de 8h e dois de 9h nas semanas completas elegíveis.<br />Setores: {input.mixed42Sectors.join(", ")}. Nos dias de 9h, intervalo não trabalhado de 3h. Sem grade, são apenas referências para conferir.</> : <><strong className="text-[color:var(--app-fg)]">{clock(input.defaultWeeklyHours * 12)}</strong> de trabalho por dia no modelo uniforme, em 5 dias.<br />O intervalo fica à parte.</>} Afastamentos, bloqueios e exceções individuais são preservados.</p>
          <div className={styles.mainActions}>
            {model.dirty && canSaveDraft && <button type="button" className={buttonClass} disabled={!model.canEdit || model.saveState === "saving"} onClick={model.save}>{["error", "conflict", "invalid"].includes(model.saveState) ? "Tentar salvar" : "Salvar agora"}</button>}
            {!importedHoursOnly && <button id="escala-generate-action" ref={generateAction} type="button" className={primaryClass} disabled={!generate || included === 0} onClick={model.generate}>{model.busy ? "Processando…" : fixedWeekend ? fixedWeekendAction : importedClocksActive ? "Gerar folgas" : hoursOnly ? referencesOnly ? "Preparar horários da equipe" : "Gerar proposta de horários" : hasRoster ? "Gerar nova proposta" : generationMode === "REST_ONLY" ? "Gerar folgas" : "Gerar escala e horários"}</button>}
          </div>
        </div>
        {model.dirty && !canSaveDraft && <div className={styles.stackSmall}>
          <p role="status" className={styles.muted}>A prévia está bloqueada porque há alterações locais e seu acesso não permite salvá-las. Você pode descartar essas alterações e conferir a última revisão salva.</p>
          <div className={styles.actions}><button ref={discardButton} type="button" className={buttonClass} disabled={Boolean(model.busy) || model.saveState === "saving"} aria-expanded={discardTarget?.id === workspace.id && discardTarget.revision === workspace.revision} aria-controls="escala-confirm-discard" onClick={() => setDiscardTarget({ id: workspace.id, revision: workspace.revision })}>Descartar alterações locais</button></div>
          {discardTarget?.id === workspace.id && discardTarget.revision === workspace.revision && <fieldset id="escala-confirm-discard" className={`${styles.stackSmall} min-w-0 border-0 p-0`}>
            <legend className="sr-only">Confirmar descarte das alterações locais</legend>
            <p>Descartar as alterações locais deste planejamento e carregar a última revisão salva? O descarte não salva o rascunho nem altera a revisão no servidor.</p>
            <div className={styles.actions}>
              <button type="button" className={buttonClass} onClick={() => { setDiscardTarget(null); discardButton.current?.focus(); }}>Manter alterações locais</button>
              <button type="button" className={buttonClass} disabled={Boolean(model.busy) || model.saveState === "saving"} onClick={confirmDiscard}>Confirmar descarte e carregar revisão salva</button>
            </div>
          </fieldset>}
        </div>}
        {!included && <div className={styles.nextStep}><p>{emptyTeamHelp}</p><button type="button" className={buttonClass} onClick={canImportCompany ? openCompanyImport : () => setArea("team")}>{canImportCompany ? "Abrir Base Global" : "Conferir equipe"}</button></div>}
        {canConfigureGeneration && <details className={styles.disclosure}><summary className={styles.disclosureTrigger}>Fechamento da loja e dias de 8h/9h</summary><div className={styles.stackSmall}>
          <StoreClosingOption input={input} disabled={!model.canEdit} onChange={model.update} />
          <Mixed42Option input={input} disabled={!model.canEdit} onChange={model.update} />
          {manageSettings && <><ContinuousWorkOption input={input} disabled={!model.canEdit} onChange={model.update} />
          <button type="button" className={buttonClass} onClick={() => resolve("intervals")}>Simular jornada de mais de 4h até 6h sem pausa de 15 min</button></>}
        </div></details>}
        {catalog.canDefine && input.employees.length > 0 && generationMode !== "REST_ONLY" && !importedClocksActive && <HoursProposal input={input} officialFpre136EmployeeIds={officialFpre136EmployeeIds} disabled={!model.canEdit} onChange={model.update} />}
        {!approvalRevoked && model.generationBlockedReason && <p role="status" className={styles.muted}>{model.generationBlockedReason}</p>}
        {approvalRevoked && <p role="status" className={styles.muted}>A configuração deste rascunho foi revogada. Solicite ao administrador que vincule uma versão vigente para editar ou gerar.</p>}
        {!readOnlyDraft && !approvalRevoked && !workspace.canEdit && !model.dirty && <p className={styles.muted}>{can("schedule.generate")
          ? "Você pode gerar uma proposta para conferir. Aplicar ou salvar alterações exige permissão de edição nesta filial."
          : "Acesso de consulta nesta filial."}</p>}</AreaContent>
      </section>


      {visited.has("team") && <section hidden={area !== "team"} inert={area !== "team"} id="escala-area-team" aria-labelledby="escala-team-title" className={styles.stackSmall}><AreaContent active={area === "team"}>
        <div id="escala-team" tabIndex={-1}><h2 id="escala-team-title" className={styles.sectionTitle}>Equipe da filial</h2><p className={styles.muted}>{included ? `${included} ${included === 1 ? "colaborador incluído" : "colaboradores incluídos"}. Confira os dados antes de montar a escala.` : emptyTeamHelp}</p></div>
        {!input.employees.length && importButton}
        {importTeam && !globalTeam && workspace.status === "DRAFT" && <details className={styles.disclosure} open={!canImportCompany && !included || undefined}><summary className={styles.disclosureTrigger}>Substituir arquivos apenas deste rascunho</summary><div className={styles.stackSmall}>
          <ImportEmployees workspace={workspace} disabled={workspace.status !== "DRAFT" || !workspace.canEdit || Boolean(model.recovery || model.generated || model.conflict)} operationPending={Boolean(model.busy)} pendingSave={model.dirty} onSave={model.save} replaceImport={model.replaceImport} />
          <AbsenceImport workspace={workspace} disabled={workspace.status !== "DRAFT" || !workspace.canEdit || Boolean(model.recovery || model.generated || model.conflict)} operationPending={Boolean(model.busy)} pendingSave={model.dirty} onSave={model.save} replaceImport={model.replaceImport} />
        </div></details>}
        {(!globalTeam || Boolean(workspace.workforce?.legacyAbsenceDays?.length)) && workspace.canEdit && workspace.status === "DRAFT" && can("workspace.save") && can("employee.manage") && <ManualAbsences key={`${workspace.id}:${workspace.revision}`}
          workspace={workspace} administrator={unrestricted} legacyOnly={globalTeam}
          disabled={Boolean(!model.canEdit || model.dirty || model.saveState !== "saved" || model.generated || model.conflict)}
          changeAbsence={model.changeAbsence} />}
        {input.employees.length > 0 && <div id="escala-team-restrictions" className={styles.stackSmall}>
          <div id="escala-team-review" tabIndex={-1} className="scroll-mt-24 rounded-md p-2 focus:outline-2 focus:outline-[color:var(--app-action-blue)]">
            {reviewContext?.target === "team" && <p className={styles.muted}>Confira as folgas fixas e os horários permitidos do colaborador indicado. Dias bloqueados e ausências aparecem na área Escala. Nada será alterado apenas por abrir esta conferência.</p>}
          </div>
          <TeamEmployees linked={globalTeam && can("employee.manage")} refreshKey={teamRefresh}
            onTrainingStatus={setTrainingStatus} trainingWritePending={trainingStatus?.phase === "pending"} onBaseChanged={() => { setWorkforceRefresh(previous => previous + 1); refreshCurrentDraft(); }}
            input={input} disabled={!editTeam} managedTeam={globalTeam} swapDisabled={swapDisabled}
            onStandingHolidayRest={unrestricted && workspace.status === "DRAFT" ? model.changeStandingHolidayRest : undefined}
            onStandingHolidayRestAll={unrestricted && workspace.status === "DRAFT" ? model.changeStandingHolidayRestAll : undefined}
            standingHolidayRestDisabled={Boolean(!model.canEdit || model.dirty || model.saveState !== "saved" || model.generated || model.conflict)}
            renderSwap={canSwapShift ? swapEditor : undefined} onRemoveEmployee={globalTeam ? undefined : model.removeEmployee} onChange={(next) => model.update(manageSettings ? pruneMixed42Sectors(next) : next)} review={reviewContext?.target === "team" ? reviewContext : undefined} headerAction={importButton} />
        </div>}
        {globalTeam && !needsWorkforceSync && workspace.canEdit && workspace.status === "DRAFT" && can("workspace.save") && can("employee.manage") && <AbsencesSyncPanel preview={model.workforcePreview} disabled={Boolean(model.busy || model.dirty || model.recovery || model.generated || model.conflict || model.pendingOpen || model.saveState !== "saved")} onPreview={model.previewAbsencesUpdate} onApply={model.applyWorkforceUpdate} onCancel={model.dismissWorkforceUpdate} />}
        {input.employees.length === 0 && unrestricted && !globalTeam && <Employees input={input} disabled={!editTeam} onChange={model.update} />}
        {!globalTeam && can("employee.manage") && <ApprovedEmployeeForm key={workspace.id} workspace={workspace} disabled={!editTeam || Boolean(model.generated)} add={model.addEmployee} />}
        {included > 0 && <div className={styles.inlineActions}><button type="button" className={primaryClass} onClick={() => resolve("generate")}>Continuar para montar escala</button></div>}</AreaContent>
      </section>}

      {(visited.has("roster") || visited.has("hours")) && <section hidden={!rosterActive} inert={!rosterActive} id="escala-area-roster" className={styles.stackSmall} aria-labelledby="escala-grade-title"><AreaContent active={rosterActive}>
        <header className={styles.areaHeading}>
          <h2 id="escala-grade-title" className={styles.sectionTitle}>Grade de folgas e horários</h2>
          {!referencesOnly && <fieldset className={styles.planningChoices}>
            <legend className="sr-only">Visualização da grade</legend>
            <button type="button" className={buttonClass} aria-pressed={rosterMode === "rest"} onClick={() => setArea("roster")}>Folgas</button>
            <button type="button" className={buttonClass} aria-pressed={rosterMode === "hours"} onClick={() => setArea("hours")}>Horários</button>
          </fieldset>}
          {canImportWorkbook && <button type="button" className={buttonClass} onClick={() => { setFilesTab("import"); setArea("files"); }}>Importar planilha</button>}
        </header>
        {model.outdated && hasRoster && <div role="status" className="app-radius-lg border border-[color:var(--app-border)] bg-[color:var(--app-warning-soft)] p-4 text-sm"><strong>Proposta desatualizada.</strong> Equipe, horários, regras ou calendário mudaram depois da última proposta. A grade salva continua válida para conferência e exportação. Só gere e aplique uma nova proposta se for usar a aprovação interna, que é opcional.</div>}
        <Proposals active={rosterActive} input={input} generated={model.generated} disabled={!editRoster} onGenerated={model.applyGenerated} onDismiss={model.dismissProposals} />
        <TrainingRosterNotice key={`${workspace.id}:${workspace.revision}`} input={input}
          canManage={unrestricted && workspace.status === "DRAFT"}
          disabled={Boolean(catalogDisabled || model.conflict || model.pendingOpen || trainingStatus?.phase === "pending")}
          onTrainingStatus={status => {
            setTrainingStatus(status);
            if (status.phase === "success") refreshCurrentDraft();
          }} />
        <div id="escala-roster" tabIndex={-1} className={styles.stackSmall}>
          {hasRoster && <p className={styles.muted}>Grade atual · revisão salva {workspace.revision}{model.dirty ? " · alterações aguardando salvamento" : ""}{model.generated ? " · a candidata acima ainda não foi aplicada" : ""}.</p>}
          <div className={shiftEditor ? styles.editorColumns : styles.stackSmall}>
          {referencesOnly && hasHourReferences(input) ? <HoursReferencePreview input={input} /> : hasRoster ? <Roster active={rosterActive} mode={rosterMode} order={order} onOrderChange={setOrder} key={`${workspace.id}:${generationMode}`} input={input} managedTeam={globalTeam} published={workspace.status === "PUBLISHED"} openEndedAbsenceEmployeeIds={workspace.workforce?.openEndedAbsenceEmployeeIds} review={reviewContext?.target === "roster" ? reviewContext : undefined} onReviewEmployee={employeeId => resolve("team", { employeeId })} validation={model.validation} disabled={!editRoster}
            workforceSyncRequired={needsWorkforceSync}
            hoursDate={hoursConsultation?.workspaceId === workspace.id ? hoursConsultation.date : ""}
            onHoursDateChange={date => setHoursConsultation({ workspaceId: workspace.id, date })}
            canSetFixedRest={editTeam} canUnlock={can("workspace.unlock")} onUndo={model.undoRoster} onChange={model.update}
            swapDisabled={swapDisabled} onSwap={canSwapShift ? (person, date) => setSwap({ id: person.id, date }) : undefined}
            changeAbsence={model.changeAbsence} legacyAbsenceDays={workspace.workforce?.legacyAbsenceDays}
            workspaceId={workspace.id} revision={workspace.revision}
            changeClosedHolidayRest={model.changeClosedHolidayRest}
            holidayHoursEditDisabled={Boolean(model.dirty || model.saveState !== "saved" || model.generated || model.conflict)}
            absenceEditDisabled={Boolean(!model.canEdit || model.dirty || model.saveState !== "saved" || model.generated || model.conflict)}
            onGlobalAbsenceChanged={() => { setWorkforceRefresh(previous => previous + 1); setTeamRefresh(previous => previous + 1); refreshCurrentDraft(); }} /> : !model.generated && <div className={`${panelClass} ${styles.emptyState}`}><h2 className={styles.sectionTitle}>Seu resultado aparecerá aqui</h2><p className="mt-2 text-sm text-[color:var(--app-muted)]">{included ? "Gere uma proposta com as regras deste planejamento." : emptyTeamHelp}</p>{!included && (canImportTeam || canAddApprovedEmployee) && <button type="button" className={`${buttonClass} mt-4`} onClick={() => setArea("team")}>{canImportTeam ? "Importar equipe" : "Cadastrar colaboradores"}</button>}</div>}
          {shiftEditor}
          </div>
        </div></AreaContent>
      </section>}

      {visited.has("files") && <section hidden={area !== "files"} inert={area !== "files"} id="escala-area-files" className={`${styles.stackSmall} ${filesStyles.section}`} aria-labelledby="escala-files-title"><AreaContent active={area === "files"}>
        <h2 id="escala-files-title" className={styles.sectionTitle}>Arquivos da escala</h2>
        <FilesArea tab={filesTab} onTab={setFilesTab}
          downloads={<>
          {(hasRoster || referencesOnly && hasHourReferences(input) || workspace.status === "PUBLISHED") && !approvalRevoked
            && <Publication view="files" workforceUpdateInWorkspace key={`${workspace.id}:${generationMode}`} workspace={workspace} order={order} validation={model.validation} dirty={model.dirty} outdated={model.outdated} busy={Boolean(model.busy || model.recovery || exportInProgress)} onPublish={model.publish} onRegenerate={generate ? () => setArea("generate") : undefined} onPrepare={model.flushDraft} isCurrent={model.isCurrentRevision} candidatePending={Boolean(model.generated)} canUseCandidate={editRoster && Boolean(model.generated?.validation.valid)} onUseCandidate={model.applyGenerated}
              onExportStateChange={onExportStateChange} />}
          {(can("export.schedule.pdf") || !approvalRevoked && (canReadReports || can("export.schedule.xlsx"))) && <section id="escala-area-reports" aria-labelledby="escala-reports-title" className={styles.stackSmall}>
            <h3 id="escala-reports-title" className={styles.sectionTitle}>Relatórios</h3>
            <div className={filesStyles.reports}>
            {area === "files" && can("export.schedule.pdf") && <VacationReportDownload key={workspace.id} workspace={workspace}
              blockedReason={vacationReportBlockedReason} isCurrent={model.isCurrentRevision} />}
            {canReadReports && !approvalRevoked && <OperationalReports key={`operational:${workspace.id}:${workspace.revision}`} workspace={workspace}
              blockedReason={reportBlockedReason} canUpdateTeam={canSaveDraft} workforceUpdateInWorkspace />}
            {area === "files" && !approvalRevoked && <PeriodReport key={`period:${workspace.id}`} workspace={workspace} plans={allowedPlans}
              disabled={Boolean(reportBlockedReason)} onExportStateChange={onExportStateChange} />}
            </div>
          </section>}
          </>}
          importer={canImportWorkbook && <section aria-label="Importar planilha de escala">
            <ScheduleWorkbookImport key={`${workspace.id}:${workspace.revision}`} workspace={workspace}
              active={area === "files"} catalogVersion={catalogVersion}
              disabled={!editRoster || model.dirty || Boolean(model.generated || model.conflict)}
              onApplied={saved => latestModel.current.acceptWorkbookImport(workspace, saved)} />
          </section>} />
        </AreaContent>
      </section>}

      {(visited.has("review") || visited.has("coverage")) && <section hidden={!reviewActive} inert={!reviewActive} id="escala-area-review" className={styles.stackSmall} aria-labelledby="escala-review-title"><AreaContent active={reviewActive}>
        <h2 id="escala-review-title" className={styles.sectionTitle}>Conferência da escala</h2>
        <div className={styles.sectionList}>
          <ValidationResults active={reviewActive} section={reviewSection} onSectionChange={setReviewSection} input={input} validation={model.validation} onResolve={model.canEdit ? resolve : undefined} onOpenRoster={hasRoster ? resolve : undefined} />
          {(hasRoster || referencesOnly && hasHourReferences(input) || workspace.status === "PUBLISHED") && !approvalRevoked
            && <Publication view="review" key={`${workspace.id}:${generationMode}`} workspace={workspace} order={order} validation={model.validation} dirty={model.dirty} outdated={model.outdated} busy={Boolean(model.busy || model.recovery || exportInProgress)} onPublish={model.publish} onReopen={() => model.publish("REOPEN_PUBLICATION")} onRegenerate={generate ? () => setArea("generate") : undefined} candidatePending={Boolean(model.generated)} />}
          <h3 className={styles.sectionTitle}>Consultas e ferramentas</h3>
          <details className={panelClass}><summary className={styles.disclosureTrigger}>Distribuição das folgas</summary><RestDistributionSummary input={input} /></details>
          {canReadReports && !referencesOnly && <details className={panelClass} id="escala-coverage" open={area === "coverage" || undefined}
            onToggle={event => { if (event.currentTarget.open) setCoverageVisited(true); }}>
            <summary className={styles.disclosureTrigger}>Pessoas por horário</summary>
            {(coverageVisited || area === "coverage") && <CoverageTimeline key={workspace.id} input={input} review={reviewContext?.target === "coverage" ? reviewContext : undefined} />}
            {manageSettings && model.canEdit && <button type="button" className={buttonClass} onClick={() => resolve("coverage", { coverageView: "minima" })}>Ajustar mínimos e prioridades</button>}
          </details>}
          <DraftHolidayUpdate workspace={workspace}
            applyDisabledReason={!canSaveDraft || !can("schedule.apply") ? "Seu acesso permite consultar, mas não atualizar os feriados deste rascunho."
              : needsWorkforceSync ? "Atualize a equipe deste rascunho antes de aplicar os feriados."
              : model.busy || model.dirty || model.recovery || model.generated || model.conflict || model.pendingOpen || model.workforcePreview || model.saveState !== "saved"
                ? "Conclua as alterações ou a revisão em andamento antes de atualizar os feriados." : undefined}
            onApplied={(before, saved) => {
              const latest = latestModel.current;
              return latest.resetKey === model.resetKey && !latest.conflict && !latest.pendingOpen && latest.isCurrentRevision(before)
                && latest.acceptHolidayUpdate(before, saved);
            }} />
          {isEscalaAdministrator(access) && can("workspace.reopen") && <RevisionHistory workspace={workspace} onRestore={model.restoreRevision}
            disabledReason={model.busy || model.dirty || model.recovery || model.generated || model.conflict || model.saveState !== "saved"
              ? "Conclua ou salve as alterações em andamento antes de restaurar uma revisão." : undefined} />}
        </div></AreaContent>
      </section>}

      {manageSettings && visited.has("adjustments") && <section hidden={area !== "adjustments"} inert={area !== "adjustments"} id="escala-area-adjustments" className={styles.stack} aria-label="Configurações administrativas da filial"><AreaContent active={area === "adjustments"}>
        <h2 className={styles.sectionTitle}>Filial e planejamento</h2>
        <ApprovalAdministration key={`${workspace.id}:${workspace.revision}`} workspace={workspace} disabled={Boolean(model.busy || model.dirty || model.recovery || model.generated)} prepare={model.flushDraft} rebase={model.rebaseApproved} />
        {canReadReports && !referencesOnly && <details className={panelClass}>
          <summary className={styles.disclosureTrigger}>Cobertura obrigatória e prioridades</summary>
          <Coverage input={input} disabled={!model.canEdit} onChange={model.update} review={reviewContext?.coverageView === "minima" ? reviewContext : undefined} />
        </details>}
        <details className={panelClass}>
          <summary className={styles.disclosureTrigger}>Calendário da revisão, regras e exceções da filial</summary>
          <div id="escala-rules" tabIndex={-1}><Rules input={input} draft={workspace.status === "DRAFT"} disabled={!model.canEdit} onChange={model.update} onManageHolidays={unrestricted ? () => { setFocusArea("holidays"); setArea("company"); } : undefined} /></div>
          <details ref={definitions} id="escala-advanced" tabIndex={-1} className={styles.disclosure}><summary className={styles.disclosureTrigger}>Turnos específicos</summary><Shifts input={input} disabled={!model.canEdit} onChange={model.update} /></details>
        </details>
        <div className={styles.actions}><button type="button" className={buttonClass} disabled={!model.canEdit} onClick={model.validate}>Conferir dados atuais</button><button type="button" className={buttonClass} disabled={!model.dirty || Boolean(model.busy) || model.saveState === "saving"} onClick={model.discard}>Descartar alterações locais</button></div>
        {unrestricted && can("workspace.delete") && <DeletePlan key={`${workspace.id}:${workspace.revision}`}
          workspace={workspace} dirty={model.dirty} busy={Boolean(model.busy) || model.saveState === "saving"} onDelete={model.deleteWorkspace} />}</AreaContent>
      </section>}
    </div>}
    {(unrestricted || workforceBranches.length > 0) && !branchTeamAlreadyListed && <details ref={workforceDetails} id="escala-workforce" hidden={readable ? area !== "team" : area === "company"} className={styles.secondaryPanel} onToggle={event => {
      setWorkforceOpen(event.currentTarget.open);
    }}>
      <summary className={styles.disclosureTrigger}>{!unrestricted && workforceBranches.length === 1 ? `Base de pessoal da filial ${workforceBranches[0]}` : "Base de pessoal por filial"}</summary>
      {workforceOpen && <div className={styles.stackSmall}>
        {(unrestricted || workforceBranches.length > 1) && <Field label="Filial para consultar">
          {id => unrestricted
            ? <input id={id} className={controlClass} list="escala-workforce-branches" value={effectiveWorkforceBranch} onChange={event => setWorkforceBranch(event.target.value)} />
            : <select id={id} className={controlClass} value={effectiveWorkforceBranch} onChange={event => setWorkforceBranch(event.target.value)}>
              {workforceBranches.map(code => <option key={code} value={code}>{code}</option>)}
            </select>}
        </Field>}
        {unrestricted && <datalist id="escala-workforce-branches">{workforceBranches.map(code => <option key={code} value={code} />)}</datalist>}
        {Boolean(effectiveWorkforceBranch.trim()) && <EscalaWorkforcePanel key={effectiveWorkforceBranch} branchCode={effectiveWorkforceBranch}
          onTrainingStatus={setTrainingStatus} trainingWritePending={trainingStatus?.phase === "pending"}
          canAddBranchShifts={unrestricted || canDisplayEscalaAction(access, "shift.manage", effectiveWorkforceBranch)}
          refreshKey={workforceRefresh} onChanged={() => { setTeamRefresh(previous => previous + 1); refreshCurrentDraft(); }} />}
      </div>}
    </details>}
  </div>;
}
