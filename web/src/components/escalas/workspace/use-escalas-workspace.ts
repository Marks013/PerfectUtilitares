"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { type DraftSaveQueue, parseSavedWorkspace, type SaveState, sameDraft } from "../plan/draft-persistence";
import { recoveryFor, type RecoverableDraft } from "../plan/draft-recovery";
import type { EscalaInput, EscalaValidation, EscalaWorkspace } from "@/lib/escalas/types";
import { coverageDefinitionChanged, hasOutdatedResults, isCurrentResponse, scenarioDefinitionChanged } from "./workspace-model";
import { onlyIndividualSundayExceptionsChanged } from "@/lib/escalas/policy/operational-input-policy";
import type { GeneratedProposal } from "./mass-generation";
import type { GenerationOperation } from "./generation-operation";
import { EscalaRequestError, generationBlockReason, invalidatesCandidate, toEscalaProblem, type EscalaProblem } from "./workspace-feedback-model";
import { canDisplayEscalaAction, isEscalaAdministrator, useEscalaClientAccess } from "../access-context";
import { postWorkspaceCommand } from "./workspace-client";
import { loadWorkspaceIndex } from "./workspace-index";
import type { EscalaWorkspaceAccessMetadata } from "@/lib/escalas/access/access-contracts";
import { workspaceImportAction } from "./workspace-import-action";
import { workspaceTeamActions } from "./workspace-team-actions";
import { sameWorkforceTarget, useWorkforceSyncActions, type BoundWorkforcePreview } from "./workspace-workforce-actions";
import { missingClosedHolidayAssignments } from "@/lib/escalas/calendar/closed-holiday-assignments";
import type { StoredPreview } from "./workspace-opening";
import { createWorkspaceDraftSaver } from "./workspace-draft-saver";
import { workspaceActionTargets } from "./workspace-action-targets";
import { workspaceGenerationActions } from "./workspace-generation-actions";
import { workspaceNavigationActions } from "./workspace-navigation-actions";
import { workspaceDraftActions } from "./workspace-draft-actions";

export type WorkspaceSummary = Pick<EscalaWorkspace, "id" | "revision" | "status" | "updatedAt"> & {
  input: Pick<EscalaInput, "branchCode" | "branchName" | "startDate" | "endDate" | "periodMode" | "visibleMonth" | "planningWeekStartsOn">;
};

export function useEscalasWorkspace() {
  const access = useEscalaClientAccess();
  // OperationalAccess remounts the workspace on every change of identity.
  const [{ readRecovery, saveRecovery, clearRecovery }] = useState(() => recoveryFor(access?.recoveryScope));
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [indexFailed, setIndexFailed] = useState(false);
  const [deferredRecovery, setDeferredRecovery] = useState(false);
  const [canCreate, setCanCreate] = useState(false);
  const [workspace, setWorkspace] = useState<EscalaWorkspace | null>(null);
  const [input, setInput] = useState<EscalaInput | null>(null);
  const [validation, setValidation] = useState<EscalaValidation | null>(null);
  const [dirty, setDirty] = useState(false);
  const [outdated, setOutdated] = useState(false);
  const [busy, setBusy] = useState("Carregando planejamentos…");
  const [cancellable, setCancellable] = useState(false);
  const [cancelLabel, setCancelLabel] = useState("Cancelar análise");
  const [error, setError] = useState("");
  const [problem, setProblem] = useState<EscalaProblem | null>(null);
  const [notice, setNotice] = useState("");
  const [generated, setGenerated] = useState<GeneratedProposal | null>(null);
  const generatedReference = useRef<StoredPreview | null>(null);
  const automaticPreviews = useRef(new Map<string, number>());
  const [pendingOpen, setPendingOpen] = useState<string | null>(null);
  const [workforcePreview, setWorkforcePreview] = useState<BoundWorkforcePreview | null>(null);
  const [resetKey, setResetKey] = useState(0);
  const working = useRef(false);
  const mounted = useRef(true);
  const requestVersion = useRef(0);
  const selectionEpoch = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const generationOperation = useRef<GenerationOperation | null>(null);
  const cancellationRunning = useRef(false);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [recovery, setRecovery] = useState<RecoverableDraft | null>(null);
  const [sessionLocked, setSessionLocked] = useState(false);
  const accessLocked = useRef(false);
  const indexVersion = useRef(0);
  const [localBackup, setLocalBackup] = useState(true);
  const [conflict, setConflict] = useState<EscalaWorkspace | null>(null);
  const unresolvedRecovery = useRef(recovery);
  unresolvedRecovery.current = recovery;
  const latestWorkspace = useRef(workspace);
  const latestAccess = useRef(access);
  latestAccess.current = access;
  const latestInput = useRef(input);
  const latestDirty = useRef(dirty);
  latestWorkspace.current = workspace;
  latestInput.current = input;
  latestDirty.current = dirty;
  const saver = useRef<DraftSaveQueue | null>(null);
  const sessionRequests = useRef(new AbortController());
  if (!saver.current)
    if (!saver.current)
      saver.current = createWorkspaceDraftSaver({
        sessionRequests,
        mounted,
        setSaveState,
        generatedReference,
        setGenerated,
        latestWorkspace,
        latestInput,
        latestDirty,
        setWorkspace,
        setInput,
        setDirty,
        setValidation,
        clearRecovery,
        setLocalBackup,
        saveRecovery,
        setWorkspaces,
        setOutdated,
        setError,
        setProblem,
      });

  const saveQueue = saver.current;
  useEffect(() => {
    if (!dirty || !input || !workspace?.canEdit || recovery || busy || !canDisplayEscalaAction(access, "workspace.save", input.branchCode)) return;
    const recoveryTimer = setTimeout(() => {
      if (
        mounted.current &&
        !accessLocked.current &&
        !unresolvedRecovery.current &&
        saveQueue.hasChanges &&
        latestWorkspace.current === workspace &&
        latestInput.current === input
      )
        setLocalBackup(saveRecovery(workspace, input));
    }, 250);
    const timer = setTimeout(() => {
      if (!working.current && !recovery && !sessionLocked && saveState === "pending")
        void saveQueue.flush().catch(cause => {
          if (mounted.current) {
            const next = toEscalaProblem(cause, "Salvar rascunho");
            setProblem(next);
            setError(next.message);
          }
        });
    }, 850);
    return () => {
      clearTimeout(timer);
      clearTimeout(recoveryTimer);
    };
  }, [access, dirty, input, workspace, saveState, recovery, sessionLocked, saveQueue, busy, saveRecovery]);

  useEffect(() => {
    const preserve = (event: BeforeUnloadEvent) => {
      if (unresolvedRecovery.current || !latestDirty.current || !latestWorkspace.current || !latestInput.current) return;
      saveRecovery(latestWorkspace.current, latestInput.current);
      event.preventDefault();
      // Obsoleto, mas é o que faz Chrome e Edge anteriores ao 119 (ainda aceitos pelo Next) avisarem antes de sair.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", preserve);
    return () => window.removeEventListener("beforeunload", preserve);
  }, [saveRecovery]);

  async function flushDraft() {
    if (
      latestDirty.current &&
      (!latestWorkspace.current?.canEdit || !latestInput.current || !canDisplayEscalaAction(access, "workspace.save", latestInput.current.branchCode))
    ) {
      throw new EscalaRequestError(
        "ESCALA_PROTECTED_INPUT",
        403,
        "Esta edição precisa de permissão para salvar. Peça acesso ao administrador ou descarte as alterações.",
      );
    }
    if (recovery) throw new EscalaRequestError("ESCALA_UNSAVED_CHANGES", 0, "Confira o rascunho recuperável antes de continuar.");
    do {
      await saveQueue.flush();
    } while (saveQueue.hasChanges);
    return latestWorkspace.current;
  }

  const refreshIndex = useCallback(async (signal: AbortSignal) => {
    const version = ++indexVersion.current;
    try {
      const result = await loadWorkspaceIndex(signal);
      if (!mounted.current || signal.aborted || version !== indexVersion.current) return;
      setIndexFailed(false);
      setWorkspaces(result.workspaces);
      setCanCreate(result.canCreate);
      return result.workspaces;
    } catch (cause) {
      if (!mounted.current || signal.aborted || version !== indexVersion.current) return;
      if (cause instanceof EscalaRequestError && (cause.status === 401 || cause.status === 403)) {
        setCanCreate(false);
        setWorkspaces([]);
        window.dispatchEvent(new Event("escalas:unlock-required"));
      } else setIndexFailed(true);
      throw cause;
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    if (sessionRequests.current.signal.aborted) sessionRequests.current = new AbortController();
    const initial = new AbortController();
    const loadSignal = AbortSignal.any([initial.signal, sessionRequests.current.signal]);
    void refreshIndex(loadSignal)
      .catch(cause => {
        if (!loadSignal.aborted) {
          const next = toEscalaProblem(cause, "Listar planejamentos");
          setProblem(next);
          setError(next.message);
        }
      })
      .finally(() => {
        if (!loadSignal.aborted && !working.current) setBusy("");
      });
    const stopGeneration = () => {
      void generationOperation.current?.cancel().catch(() => undefined);
      controller.current?.abort();
    };
    window.addEventListener("pagehide", stopGeneration);
    return () => {
      if (latestDirty.current && latestWorkspace.current && latestInput.current) saveRecovery(latestWorkspace.current, latestInput.current);
      mounted.current = false;
      sessionRequests.current.abort();
      initial.abort();
      window.removeEventListener("pagehide", stopGeneration);
      stopGeneration();
    };
  }, [refreshIndex, saveRecovery]);

  const acceptWorkspace = useCallback(
    (value: EscalaWorkspace, preserveOutdated = false) => {
      const next = parseSavedWorkspace(value);
      selectionEpoch.current += 1;
      setConflict(null);
      setWorkforcePreview(null);
      setProblem(null);
      setError("");
      latestWorkspace.current = next;
      latestInput.current = next.input;
      latestDirty.current = false;
      saveQueue.select(next);
      const ownCopy = readRecovery(next);
      const recoverable =
        next.status === "DRAFT" &&
        next.canEdit &&
        !next.workforce?.needsSync &&
        canDisplayEscalaAction(latestAccess.current, "workspace.save", next.input.branchCode)
          ? ownCopy
          : null;
      setDeferredRecovery(Boolean(ownCopy && !recoverable));
      unresolvedRecovery.current = recoverable;
      setRecovery(recoverable);
      setWorkspace(next);
      setInput(next.input);
      setValidation(next.validation);
      setOutdated(previous => (preserveOutdated && previous) || hasOutdatedResults(next.input, next.validation));
      setDirty(false);
      setResetKey(previous => previous + 1);
      generatedReference.current = null;
      setGenerated(null);
      setWorkspaces(previous => [next, ...previous.filter(item => item.id !== next.id)]);
    },
    [saveQueue, readRecovery],
  );

  const run = useCallback(async (label: string, operation: (signal: AbortSignal, isCurrent: () => boolean) => Promise<void>, canCancel = false) => {
    if (working.current || sessionRequests.current.signal.aborted) return;
    working.current = true;
    const version = ++requestVersion.current;
    const abort = new AbortController();
    controller.current = abort;
    const isCurrent = () => mounted.current && isCurrentResponse(abort.signal, version, requestVersion.current);
    setBusy(label);
    setCancellable(canCancel);
    setCancelLabel("Cancelar análise");
    setError("");
    setProblem(null);
    setNotice("");
    try {
      await operation(abort.signal, isCurrent);
    } catch (cause) {
      if (isCurrent()) {
        if (invalidatesCandidate(cause)) {
          generatedReference.current = null;
          setGenerated(null);
        }
        const next = toEscalaProblem(cause, label);
        setProblem(next);
        setError(next.message);
      }
    } finally {
      if (mounted.current && version === requestVersion.current) {
        if (generationOperation.current?.cancellationPending) {
          setBusy("O cancelamento ainda não foi confirmado. Confira sua conexão e use Conferir cancelamento. Sua escala foi preservada.");
          setCancellable(true);
          setCancelLabel("Conferir cancelamento");
        } else {
          working.current = false;
          setBusy("");
          setCancellable(false);
          generationOperation.current = null;
          controller.current = null;
        }
      }
    }
  }, []);

  const update = useCallback(
    (next: EscalaInput) => {
      if (
        working.current ||
        unresolvedRecovery.current ||
        accessLocked.current ||
        sessionRequests.current.signal.aborted ||
        latestWorkspace.current?.status !== "DRAFT" ||
        !latestWorkspace.current.canEdit ||
        !canDisplayEscalaAction(access, "workspace.save", next.branchCode)
      )
        return;
      const recheckSunday = Boolean(input && onlyIndividualSundayExceptionsChanged(input, next));
      const changed = Boolean(input && !recheckSunday && scenarioDefinitionChanged(input, next));
      let draft = next;
      // Scoped edits leave protected planning metadata for the server to derive.
      if (isEscalaAdministrator(access)) {
        if (changed && input?.assignments.length && !next.needsRegeneration) draft = { ...draft, needsRegeneration: true };
        if (input && !recheckSunday && coverageDefinitionChanged(input, next) && next.policy.coverageReview === "CONFIRMED") {
          draft = { ...draft, policy: { ...draft.policy, coverageReview: "SUGGESTED" } };
        }
      }
      // Opening no longer writes closed-holiday marks; the first ordinary edit carries them (server: closedHolidayCompletionBaseline).
      const holidays = canDisplayEscalaAction(access, "schedule.apply", draft.branchCode) ? missingClosedHolidayAssignments(draft) : [];
      if (holidays.length) draft = { ...draft, assignments: [...draft.assignments, ...holidays] };
      latestInput.current = draft;
      latestDirty.current = true;
      saveQueue.edit(draft);
      setInput(draft);
      if (changed) setOutdated(true);
      setDirty(true);
      setValidation(null);
      generatedReference.current = null;
      setGenerated(null);
      setNotice(
        changed
          ? "Cenário alterado. Gere novamente para atualizar horários, folgas e cobertura."
          : "Alteração aplicada ao rascunho. O salvamento automático atualizará a revisão.",
      );
      setError("");
      setProblem(null);
    },
    [access, input, saveQueue],
  );

  function post<T>(body: Record<string, unknown>, signal: AbortSignal) {
    return postWorkspaceCommand<T>(body, signal, sessionRequests.current.signal);
  }

  const approval = workspace as Partial<EscalaWorkspaceAccessMetadata> | null;
  const canGenerateForBranch = Boolean(input && canDisplayEscalaAction(access, "schedule.generate", input.branchCode));
  const readOnlyDraft = Boolean(workspace?.status === "DRAFT" && !workspace.canEdit && !workspace.canPublish && !canGenerateForBranch);
  const generationBlockedReason = generationBlockReason(workspace, {
    sessionLocked,
    revoked: Boolean(approval?.approvedPolicyRevoked),
    allowed: canGenerateForBranch,
    busy: Boolean(busy),
    pending: Boolean(recovery || conflict),
    unsavableEdit: Boolean(dirty && (!workspace?.canEdit || !canDisplayEscalaAction(access, "workspace.save", input?.branchCode))),
  });
  const canGenerate = Boolean(workspace && input && !generationBlockedReason);

  const context = {
    access,
    canCreate,
    workspace,
    input,
    validation,
    dirty,
    outdated,
    generated,
    pendingOpen,
    cancellable,
    saveState,
    recovery,
    sessionLocked,
    conflict,
    canGenerate,
    setWorkspaces,
    setWorkspace,
    setInput,
    setValidation,
    setDirty,
    setOutdated,
    setBusy,
    setCancellable,
    setCancelLabel,
    setError,
    setProblem,
    setNotice,
    setGenerated,
    setPendingOpen,
    setResetKey,
    setRecovery,
    setConflict,
    setLocalBackup,
    generatedReference,
    automaticPreviews,
    working,
    mounted,
    requestVersion,
    selectionEpoch,
    controller,
    generationOperation,
    cancellationRunning,
    accessLocked,
    unresolvedRecovery,
    latestWorkspace,
    latestAccess,
    latestInput,
    latestDirty,
    saver,
    sessionRequests,
    saveQueue,
    saveRecovery,
    clearRecovery,
    post,
    run,
    flushDraft,
    refreshIndex,
    acceptWorkspace,
    update,
  };
  const { previewSaved, generate, applyGenerated, cancelAnalysis } = workspaceGenerationActions(context);
  const { acceptOpenedWorkspace, open, compareLatest, acceptServerRevision, rebaseDraft, saveAndOpen, create, upgradeCalendar } = workspaceNavigationActions({
    ...context,
    previewSaved,
  });
  const { save, recoverDraft, ignoreRecovery, validate, undoRoster, publish, deleteWorkspace, discard } = workspaceDraftActions({
    ...context,
    acceptOpenedWorkspace,
  });
  const targets = workspaceActionTargets(context);

  const workforceActions = useWorkforceSyncActions({
    eligibleTarget: targets.eligibleTarget,
    preview: workforcePreview,
    setPreview: setWorkforcePreview,
    post,
    run,
    acceptWorkspace,
    setNotice,
    setProblem,
  });

  const replaceImport = workspaceImportAction({
    administrator: access?.channel === "ACCOUNT" && access.administrator && access.allBranches,
    blocked: () => Boolean(working.current || conflict || recovery || generated),
    latestWorkspace,
    latestDirty,
    sessionRequests,
    run,
    flushDraft,
    acceptWorkspace,
    clearRecovery,
    setNotice,
  });

  const teamActions = workspaceTeamActions({
    workspaceId: workspace?.id,
    canCreate: !dirty && !generated && !recovery,
    canChangeTeam: !generated && !recovery,
    run,
    flushDraft,
    acceptWorkspace,
    acceptOpenedWorkspace,
    setNotice,
    post,
    rebaseTarget: targets.rebaseTarget,
    holidayRestTarget: targets.holidayRestTarget,
    shiftTarget: targets.shiftTarget,
    absenceTarget: targets.absenceTarget,
  });

  useEffect(() => {
    const locked = () => {
      accessLocked.current = true;
      if (latestDirty.current && latestWorkspace.current && latestInput.current) saveRecovery(latestWorkspace.current, latestInput.current);
      // Never infer the principal from a name/label. The boundary remounts a fresh scope on re-entry.
      mounted.current = false;
      requestVersion.current += 1;
      selectionEpoch.current += 1;
      generatedReference.current = null;
      setGenerated(null);
      sessionRequests.current.abort();
      controller.current?.abort();
      const lockedProblem = toEscalaProblem(new EscalaRequestError("ESCALA_ACCESS_REQUIRED", 401, "O acesso expirou. Entre novamente para continuar."));
      setProblem(lockedProblem);
      setError(lockedProblem.message);
      setSessionLocked(true);
    };
    const unlocked = () => {
      // Re-entry after a lock belongs to a new boundary scope, never this aborted instance.
      if (sessionRequests.current.signal.aborted || accessLocked.current) return;
      setSessionLocked(false);
      saveQueue.retry();
      if (latestDirty.current) save();
      else if (latestWorkspace.current) open(latestWorkspace.current.id);
      else
        void run("Atualizando planejamentos…", async signal => {
          await refreshIndex(signal);
        });
    };
    window.addEventListener("escalas:unlocked", unlocked);
    window.addEventListener("escalas:unlock-required", locked);
    return () => {
      window.removeEventListener("escalas:unlocked", unlocked);
      window.removeEventListener("escalas:unlock-required", locked);
    };
  });

  return {
    ...workforceActions,
    workforcePreview: workforcePreview && sameWorkforceTarget(workspace, workforcePreview.target) ? workforcePreview : null,
    saveState,
    conflict,
    compareLatest,
    acceptServerRevision,
    rebaseDraft,
    closeConflict: () => setConflict(null),
    localBackup,
    saveAndOpen,
    isCurrentRevision: (saved: EscalaWorkspace) =>
      latestWorkspace.current?.id === saved.id &&
      latestWorkspace.current.revision === saved.revision &&
      !latestDirty.current &&
      Boolean(latestInput.current && sameDraft(latestInput.current, saved.input)),
    deferredRecovery,
    indexFailed,
    retryIndex: () => {
      if (indexFailed)
        void run("Listar planejamentos", async signal => {
          await refreshIndex(signal);
        });
    },
    recovery,
    recoverDraft,
    ignoreRecovery,
    flushDraft,
    workspaces,
    canCreate,
    workspace,
    input,
    validation,
    dirty,
    outdated,
    busy,
    error,
    problem,
    notice,
    generated,
    pendingOpen,
    setPendingOpen,
    update,
    open,
    create,
    ...teamActions,
    replaceImport,
    upgradeCalendar,
    save,
    validate,
    generate,
    canGenerate,
    generationBlockedReason,
    readOnlyDraft,
    applyGenerated,
    undoRoster,
    publish,
    discard,
    deleteWorkspace,
    resetKey,
    cancellable,
    cancelLabel,
    cancelAnalysis,
    dismissProposals: () => {
      generatedReference.current = null;
      setGenerated(null);
    },
    canEdit: Boolean(workspace?.status === "DRAFT" && workspace.canEdit && !workspace.workforce?.needsSync && !busy && !recovery && !sessionLocked),
  };
}
