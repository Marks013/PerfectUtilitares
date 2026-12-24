import { useEffect, useRef, useState } from "react";
import { operationalDates } from "@/lib/escalas/dates";
import { isHoursReferenceOnly } from "@/lib/escalas/hours/hours-reference";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import type { EscalaDisplayOrder } from "@/lib/escalas/presentation/order";
import { canDisplayEscalaAction } from "../access-context";
import type { FilesTab } from "../reports/files-area";
import { LAZY_PANEL_LOADING_ID } from "../shared/lazy-panels";
import type { ReviewSection } from "../review/results";
import type { ReviewTarget } from "../review/validation-guidance";
import type { WorkforceTrainingStatus } from "../workforce/workforce-training-preview";
import { recoveryArea, revealRecoveryTarget, type EscalaRecoveryContext, type EscalaRecoveryRequest } from "../workspace/recovery-navigation";
import type { useEscalasWorkspace } from "../workspace/use-escalas-workspace";
import type { Adjustment, Area } from "./types";

const AREAS: { id: Area; label: string }[] = [
  { id: "team", label: "Equipe" },
  { id: "generate", label: "Montar escala" },
  { id: "roster", label: "Grade" },
  { id: "review", label: "Conferência" },
  { id: "files", label: "Arquivos" },
];
// Só para quem pode mudar as regras deste planejamento.
const ADJUSTMENTS_AREA = { id: "adjustments" as const, label: "Ajustes desta escala" };

/** View state of the planning screen: open area, panels, review navigation and the choices tied to the open planning. */
export function useWorkspaceScreen({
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
}: {
  model: ReturnType<typeof useEscalasWorkspace>;
  access: EscalaClientAccess | null;
  editTeam: boolean;
  unrestricted: boolean;
  workforceBranches: string[];
  allowedPlans: ReturnType<typeof useEscalasWorkspace>["workspaces"];
  readable: boolean;
  importedHoursOnly: boolean;
  manageSettings: boolean;
  canReadReports: boolean;
}) {
  const { input, workspace } = model;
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

  return {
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
  };
}
