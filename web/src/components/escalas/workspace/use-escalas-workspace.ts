"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { DraftSaveQueue, parseSavedWorkspace, sameDraft, type SaveState } from "../plan/draft-persistence";
import { isCurrentRosterChange } from "../roster/roster-model";
import { recoveryFor, type RecoverableDraft } from "../plan/draft-recovery";
import type { EscalaInput, EscalaValidation, EscalaWorkspace } from "@/lib/escalas/types";
import { coverageDefinitionChanged, hasOutdatedResults, isCurrentResponse, scenarioDefinitionChanged } from "./workspace-model";
import { onlyIndividualSundayExceptionsChanged } from "@/lib/escalas/operational-input-policy";
import type { GeneratedProposal } from "./mass-generation";
import { GenerationOperation, generationCancellationNotice } from "./generation-operation";
import {
  EscalaRequestError,
  generationBlockReason,
  generationSuccessNotice,
  invalidatesCandidate,
  pendingAutomaticClock,
  toEscalaProblem,
  type EscalaProblem,
} from "./workspace-feedback-model";
import { canDisplayEscalaAction, isEscalaAdministrator, useEscalaClientAccess } from "../access-context";
import { loadWorkspaceSnapshot, postWorkspaceCommand, requestWorkspaceJson } from "./workspace-client";
import { loadWorkspaceIndex } from "./workspace-index";
import { pendingNavigation, sameWorkspacePeriod, type WorkspacePeriod } from "./workspace-navigation";
import type { EscalaWorkspaceAccessMetadata } from "@/lib/escalas/access/access-contracts";
import { workspaceImportAction } from "./workspace-import-action";
import { canUpgradePlanningCalendar } from "@/lib/escalas/calendar-upgrade";
import { workspaceTeamActions } from "./workspace-team-actions";
import { sameWorkforceTarget, useWorkforceSyncActions, type BoundWorkforcePreview } from "./workspace-workforce-actions";
import { missingClosedHolidayAssignments } from "@/lib/escalas/closed-holiday-assignments";
import { prepareOpenedPlanning, previewSavedPlanning, saveProposal, type PreviewContext, type StoredPreview } from "./workspace-opening";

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
    saver.current = new DraftSaveQueue({
      send: (base, draft) =>
        requestWorkspaceJson<EscalaWorkspace>("/api/escalas", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "SAVE", id: base.id, expectedRevision: base.revision, input: draft }),
          signal: AbortSignal.any([sessionRequests.current.signal, AbortSignal.timeout(30_000)]),
        }),
      load: id => loadWorkspaceSnapshot(id, AbortSignal.any([sessionRequests.current.signal, AbortSignal.timeout(15_000)])),
      onState: state => {
        if (mounted.current) setSaveState(state);
      },
      onSaved: (saved, draft, pending) => {
        if (!mounted.current) return;
        generatedReference.current = null;
        setGenerated(null);
        latestWorkspace.current = saved;
        latestInput.current = draft;
        latestDirty.current = pending;
        setWorkspace(saved);
        setInput(draft);
        setDirty(pending);
        if (!pending) {
          setValidation(saved.validation);
          clearRecovery(saved.id);
        } else setLocalBackup(saveRecovery(saved, draft));
        setWorkspaces(previous => [saved, ...previous.filter(item => item.id !== saved.id)]);
        setOutdated(previous => previous || hasOutdatedResults(draft, pending ? null : saved.validation));
        setError("");
        setProblem(null);
      },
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

  /** `applySuggestion`: a planning that was just created takes its first proposal without asking. */
  async function acceptOpenedWorkspace(result: EscalaWorkspace, signal: AbortSignal, isCurrent: () => boolean, applySuggestion = false) {
    setPendingOpen(null);
    acceptWorkspace(result);
    const opened = latestWorkspace.current;
    if (!opened || unresolvedRecovery.current || accessLocked.current || (opened as Partial<EscalaWorkspaceAccessMetadata>).approvedPolicyRevoked) return false;
    return prepareOpenedPlanning(opened, {
      signal,
      isCurrent,
      post,
      canFill: ({ input }) =>
        canDisplayEscalaAction(latestAccess.current, "workspace.save", input.branchCode) &&
        canDisplayEscalaAction(latestAccess.current, "schedule.apply", input.branchCode),
      canGenerate: saved =>
        !generationBlockReason(saved, {
          sessionLocked: accessLocked.current,
          revoked: Boolean((saved as Partial<EscalaWorkspaceAccessMetadata>).approvedPolicyRevoked),
          allowed: canDisplayEscalaAction(latestAccess.current, "schedule.generate", saved.input.branchCode),
          busy: false,
          pending: Boolean(unresolvedRecovery.current),
          unsavableEdit: false,
        }) &&
        saved.canEdit &&
        automaticPreviews.current.get(saved.id) !== saved.revision,
      onFilling: () => setBusy("Preenchendo feriados fechados antes da prévia…"),
      onSaved: acceptWorkspace,
      onContinuityProblem: setProblem,
      onPreview: saved => {
        automaticPreviews.current.set(saved.id, saved.revision);
        return previewSaved(saved, signal, isCurrent, null, true, applySuggestion);
      },
      setNotice,
    });
  }

  async function openSavedWorkspace(id: string, signal: AbortSignal, isCurrent: () => boolean, expectedPeriod?: WorkspacePeriod) {
    const result = await loadWorkspaceSnapshot(id, signal);
    if (!isCurrent() || (expectedPeriod && !sameWorkspacePeriod(result.input, expectedPeriod))) return false;
    const prepared = await acceptOpenedWorkspace(result, signal, isCurrent);
    if (expectedPeriod && !prepared && isCurrent()) setNotice("Planejamento existente aberto na última revisão salva.");
    return true;
  }

  function open(id: string, discard = false) {
    if (pendingNavigation(latestDirty.current, Boolean(generatedReference.current), discard)) {
      setPendingOpen(id);
      return;
    }
    setPendingOpen(null);
    void run("Carregando escala…", async (signal, isCurrent) => {
      await openSavedWorkspace(id, signal, isCurrent);
    });
  }

  function compareLatest() {
    const current = latestWorkspace.current;
    if (!current) return;
    void run("Consultando a revisão atual sem descartar seu rascunho…", async (signal, isCurrent) => {
      const saved = parseSavedWorkspace(await requestWorkspaceJson<unknown>(`/api/escalas?id=${encodeURIComponent(current.id)}`, { signal }));
      if (!isCurrent()) return;
      if (latestInput.current && sameDraft(saved.input, latestInput.current)) {
        clearRecovery(saved.id);
        acceptWorkspace(saved);
        setNotice("Seu conteúdo já está confirmado na revisão salva.");
      } else setConflict(saved);
    });
  }

  function acceptServerRevision() {
    if (!conflict) return;
    clearRecovery(conflict.id);
    acceptWorkspace(conflict);
    setNotice("Revisão do servidor escolhida explicitamente. A edição anterior não foi sobrescrita no histórico.");
  }

  function rebaseDraft() {
    if (!conflict?.canEdit || !latestInput.current || working.current) return;
    selectionEpoch.current += 1;
    const draft = latestInput.current;
    saveQueue.select(conflict);
    saveQueue.edit(draft);
    latestWorkspace.current = conflict;
    latestDirty.current = true;
    generatedReference.current = null;
    setGenerated(null);
    setWorkspace(conflict);
    setDirty(true);
    setConflict(null);
    setProblem(null);
    setError("");
    setNotice("Sua edição foi escolhida como conteúdo da próxima revisão. O servidor ainda verificará permissões e dias bloqueados.");
  }

  function saveAndOpen(id: string) {
    saveQueue.retry();
    void run("Salvando antes de abrir outro planejamento…", async (signal, isCurrent) => {
      await flushDraft();
      if (isCurrent()) await openSavedWorkspace(id, signal, isCurrent);
    });
  }

  function post<T>(body: Record<string, unknown>, signal: AbortSignal) {
    return postWorkspaceCommand<T>(body, signal, sessionRequests.current.signal);
  }

  const workforceActions = useWorkforceSyncActions({
    eligibleTarget: scope => {
      const saved = latestWorkspace.current;
      return saved?.status === "DRAFT" &&
        (scope === "ABSENCES" || saved.workforce?.needsSync) &&
        saved.canEdit &&
        !latestDirty.current &&
        !unresolvedRecovery.current &&
        !generatedReference.current &&
        !conflict &&
        !pendingOpen &&
        !accessLocked.current &&
        canDisplayEscalaAction(latestAccess.current, "workspace.save", saved.input.branchCode)
        ? saved
        : null;
    },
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

  function create(next: EscalaInput) {
    if (latestDirty.current || generatedReference.current || unresolvedRecovery.current) {
      const next = toEscalaProblem(new EscalaRequestError("ESCALA_UNSAVED_CHANGES", 0, ""));
      setError(next.message);
      setProblem(next);
      return;
    }
    void run("Criando proposta…", async (signal, isCurrent) => {
      try {
        const result = await post<EscalaWorkspace>({ action: "CREATE", input: next }, signal);
        if (isCurrent() && !(await acceptOpenedWorkspace(result, signal, isCurrent)) && isCurrent()) {
          setNotice("Planejamento pronto. Importe a equipe para começar.");
        }
      } catch (cause) {
        if (!(cause instanceof EscalaRequestError) || cause.status !== 409 || cause.code !== "ESCALA_ALREADY_EXISTS") throw cause;
        if (!isCurrent() || !canDisplayEscalaAction(latestAccess.current, "workspace.read", next.branchCode)) throw cause;
        const plans = await refreshIndex(signal).catch(() => undefined);
        if (!isCurrent()) return;
        const matches = plans?.filter(plan => sameWorkspacePeriod(plan.input, next));
        if (matches?.length !== 1 || !(await openSavedWorkspace(matches[0].id, signal, isCurrent, next))) throw cause;
      }
    });
  }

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
    rebaseTarget: () => (workspace?.status === "DRAFT" && !dirty && !generated && !recovery ? workspace : null),
    holidayRestTarget: () => {
      const target = latestWorkspace.current;
      return isEscalaAdministrator(latestAccess.current) &&
        target?.canEdit &&
        target.status === "DRAFT" &&
        target.id === workspace?.id &&
        target.revision === workspace.revision &&
        !target.workforce?.needsSync &&
        !latestDirty.current &&
        !generatedReference.current &&
        !generated &&
        !unresolvedRecovery.current &&
        !conflict &&
        saveState === "saved" &&
        !accessLocked.current
        ? target
        : null;
    },
    shiftTarget: () =>
      !mounted.current ||
      sessionRequests.current.signal.aborted ||
      working.current ||
      generatedReference.current ||
      unresolvedRecovery.current ||
      latestDirty.current
        ? null
        : latestWorkspace.current,
    absenceTarget: () => {
      const target = latestWorkspace.current;
      return target?.canEdit &&
        target.status === "DRAFT" &&
        target.id === workspace?.id &&
        target.revision === workspace.revision &&
        !latestDirty.current &&
        !generated &&
        !recovery &&
        !conflict &&
        saveState === "saved" &&
        !accessLocked.current &&
        canDisplayEscalaAction(latestAccess.current, "workspace.save", target.input.branchCode) &&
        canDisplayEscalaAction(latestAccess.current, "employee.manage", target.input.branchCode)
        ? target
        : null;
    },
  });

  function upgradeCalendar() {
    const selected = latestWorkspace.current;
    if (!isEscalaAdministrator(latestAccess.current)) return;
    if (!selected?.canEdit || !canCreate || working.current || !latestInput.current || !canUpgradePlanningCalendar(latestInput.current)) return;
    void run("Criando rascunho com semanas de domingo a sábado…", async (signal, isCurrent) => {
      const saved = await flushDraft();
      if (!isCurrent() || !isEscalaAdministrator(latestAccess.current) || latestWorkspace.current?.id !== selected.id || !saved) return;
      const result = await post<EscalaWorkspace>({ action: "UPGRADE_CALENDAR", id: saved.id, expectedRevision: saved.revision }, signal);
      if (isCurrent()) {
        acceptWorkspace(result);
        setNotice("Novo rascunho de domingo a sábado criado. O planejamento original foi preservado. Gere uma proposta para redistribuir as folgas.");
      }
    });
  }
  function save() {
    if (!latestWorkspace.current?.canEdit || !latestInput.current || !canDisplayEscalaAction(access, "workspace.save", latestInput.current.branchCode)) return;
    saveQueue.retry();
    void run("Conferindo e salvando o rascunho…", async () => {
      generatedReference.current = null;
      setGenerated(null);
      await flushDraft();
      setNotice("Rascunho salvo e confirmado no servidor. Nenhuma publicação foi realizada.");
    });
  }

  function recoverDraft() {
    if (
      !recovery ||
      !workspace?.canEdit ||
      workspace.status !== "DRAFT" ||
      workspace.workforce?.needsSync ||
      working.current ||
      accessLocked.current ||
      !canDisplayEscalaAction(latestAccess.current, "workspace.save", workspace.input.branchCode)
    )
      return;
    saveQueue.select(workspace);
    const draft = recovery.input;
    saveQueue.edit(draft);
    latestInput.current = draft;
    latestDirty.current = true;
    generatedReference.current = null;
    setInput(draft);
    setDirty(true);
    setValidation(null);
    setGenerated(null);
    setOutdated(hasOutdatedResults(draft, null));
    setRecovery(null);
    setResetKey(previous => previous + 1);
    setNotice("Rascunho recuperado para edição. A revisão anterior continua no histórico.");
  }

  function ignoreRecovery() {
    if (workspace) clearRecovery(workspace.id);
    setRecovery(null);
  }

  function validate() {
    if (!input || !workspace?.canEdit) return;
    void run("Conferindo jornadas, folgas e cobertura…", async (signal, isCurrent) => {
      const result = await post<EscalaValidation>({ action: "VALIDATE", id: workspace.id, expectedRevision: workspace.revision, input }, signal);
      if (isCurrent()) {
        setValidation(result);
        setNotice("Conferência concluída sobre os dados exibidos. Salve as alterações antes de gerar ou publicar.");
      }
    });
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

  function samePreviewContext(value: PreviewContext) {
    return (
      latestWorkspace.current?.id === value.workspaceId &&
      latestWorkspace.current.revision === value.revision &&
      !latestDirty.current &&
      Boolean(latestInput.current && sameDraft(latestInput.current, value.input))
    );
  }

  async function previewSaved(
    saved: EscalaWorkspace,
    signal: AbortSignal,
    isCurrent: () => boolean,
    previous: StoredPreview | null,
    automatic = false,
    apply = false,
  ) {
    const epoch = selectionEpoch.current;
    const operation = new GenerationOperation(post);
    generationOperation.current = operation;
    setBusy("Preparando o cálculo da filial…");
    setCancellable(true);
    const current = () => isCurrent() && selectionEpoch.current === epoch;
    await previewSavedPlanning({
      saved,
      signal,
      isCurrent: current,
      sameContext: samePreviewContext,
      previous,
      post,
      operation,
      automatic,
      onSolving: () =>
        setBusy(saved.input.generationMode === "HOURS_ONLY" ? "Conferindo os horários da filial…" : "Gerando a prévia de folgas e conferindo a cobertura…"),
      onCandidate: (candidate, restored) => {
        const next = automatic && !restored ? { ...candidate, proposal: { ...candidate.proposal, automatic: true } } : candidate;
        generatedReference.current = next;
        setGenerated(next.proposal);
        if (!restored)
          setNotice(
            generationSuccessNotice(
              candidate.proposal,
              saved.canEdit &&
                (["workspace.save", "schedule.apply"] as const).every(action => canDisplayEscalaAction(latestAccess.current, action, saved.input.branchCode)),
            ),
          );
      },
      onProblem: issue => {
        const shown = (automatic && issue && pendingAutomaticClock(issue)) || issue;
        setProblem(shown);
        setNotice(shown?.message ?? "");
      },
      onApply:
        apply && (["workspace.save", "schedule.apply"] as const).every(action => canDisplayEscalaAction(latestAccess.current, action, saved.input.branchCode))
          ? async proposal => {
              setCancellable(false);
              setBusy("Aplicando e salvando a proposta conferida…");
              await saveProposal({ target: saved, proposal, signal, isCurrent: current, onSaved: acceptWorkspace, setNotice });
            }
          : undefined,
    });
  }

  function generate() {
    if (!canGenerate || !workspace || !input || working.current) return;
    const epoch = selectionEpoch.current;
    const previous = generatedReference.current;
    generatedReference.current = null;
    setGenerated(null);
    void run(dirty ? "Salvando a equipe antes da análise…" : "Preparando o cálculo da filial…", async (signal, isCurrent) => {
      const currentIntent = () => isCurrent() && selectionEpoch.current === epoch && latestWorkspace.current?.id === workspace.id;
      try {
        const saved = latestDirty.current ? await flushDraft() : latestWorkspace.current;
        if (saved && currentIntent()) await previewSaved(saved, signal, currentIntent, previous?.proposal.validation.valid ? previous : null);
      } catch (cause) {
        if (currentIntent()) throw cause;
      }
    });
  }

  function applyGenerated() {
    if (
      !generated ||
      !input ||
      !workspace?.canEdit ||
      working.current ||
      unresolvedRecovery.current ||
      accessLocked.current ||
      sessionLocked ||
      recovery ||
      !canDisplayEscalaAction(access, "workspace.save", input.branchCode) ||
      !canDisplayEscalaAction(access, "schedule.apply", input.branchCode)
    )
      return;
    const { proposalProof } = generated;
    if (proposalProof && workspace) {
      void run("Aplicando e salvando a proposta conferida…", (signal, isCurrent) =>
        saveProposal({ target: workspace, proposal: { ...generated, proposalProof }, signal, isCurrent, onSaved: acceptWorkspace, setNotice }),
      );
      return;
    }
    if (access?.channel !== "ACCOUNT" || !access.administrator || !access.allBranches) {
      const next = toEscalaProblem(new EscalaRequestError("ESCALA_PROPOSAL_INVALID", 409, ""));
      setProblem(next);
      setError(next.message);
      return;
    }
    const next = generated.proposalInput;
    update(next);
    // Applying a completed, independently validated proposal clears the persisted marker.
    const applied = { ...next, needsRegeneration: false };
    latestInput.current = applied;
    saveQueue.edit(applied);
    setInput(applied);
    setValidation(generated.validation);
    setOutdated(false);
    setNotice("Proposta aplicada à grade. O rascunho será salvo automaticamente; nenhuma publicação foi realizada.");
  }

  async function undoRoster(previous: EscalaInput, applied: EscalaInput) {
    let restored = false;
    await run("Desfazendo a alteração e conferindo a revisão salva…", async (_signal, isCurrent) => {
      if (!latestInput.current || !isCurrentRosterChange(applied, latestInput.current))
        throw new EscalaRequestError("ESCALA_UNDO_STALE", 409, "O cenário mudou depois desta alteração. Confira a grade atual antes de desfazer.");
      saver.current?.retry();
      const saved = await flushDraft();
      if (!saved || !isCurrent() || !isCurrentRosterChange(applied, saved.input))
        throw new EscalaRequestError("ESCALA_UNDO_STALE", 409, "A revisão salva mudou. Nenhum desfazer foi aplicado.");
      const before = new Map(previous.assignments.map(day => [`${day.employeeId}:${day.date}`, day]));
      const unlocked = saved.input.assignments.map(day => {
        const original = before.get(`${day.employeeId}:${day.date}`);
        return day.locked && !original?.locked ? { ...day, locked: false } : day;
      });
      const needsUnlock = unlocked.some((day, index) => day !== saved.input.assignments[index]);
      const stage = (draft: EscalaInput) => {
        generatedReference.current = null;
        setGenerated(null);
        latestInput.current = draft;
        latestDirty.current = true;
        setInput(draft);
        setDirty(true);
        saveQueue.edit(draft);
        setLocalBackup(saveRecovery(latestWorkspace.current ?? saved, draft));
      };
      if (needsUnlock) {
        if (!canDisplayEscalaAction(latestAccess.current, "workspace.unlock", saved.input.branchCode))
          throw new EscalaRequestError(
            "ESCALA_UNDO_LOCKED",
            403,
            "Esta decisão já foi preservada. Peça a uma pessoa com permissão para desbloquear este dia; nenhuma proteção foi removida.",
          );
        // The explicit Undo action follows the existing separate-unlock-and-save contract.
        stage({ ...saved.input, assignments: unlocked });
        await flushDraft();
      }
      stage(previous);
      await flushDraft();
      setOutdated(hasOutdatedResults(previous, latestWorkspace.current?.validation ?? null));
      setNotice("Última alteração desfeita e confirmada no servidor. As revisões anteriores foram preservadas.");
      restored = true;
    });
    return restored;
  }

  function publish(action: "PUBLISH" | "REOPEN_PUBLICATION" = "PUBLISH") {
    const reopen = action === "REOPEN_PUBLICATION";
    if (
      !workspace ||
      dirty ||
      working.current ||
      !canDisplayEscalaAction(latestAccess.current, reopen ? "workspace.reopen" : "workspace.publish", workspace.input.branchCode) ||
      (reopen
        ? workspace.status !== "PUBLISHED"
        : workspace.status !== "DRAFT" || !workspace.canPublish || workspace.workforce?.needsSync || outdated || !validation?.readyToPublish)
    )
      return;
    void run(reopen ? "Reabrindo publicação como rascunho…" : "Publicando revisão conferida…", async (signal, isCurrent) => {
      const result = await post<EscalaWorkspace>({ action, id: workspace.id, expectedRevision: workspace.revision }, signal);
      if (isCurrent()) {
        if (reopen) {
          if (!(await acceptOpenedWorkspace(result, signal, isCurrent)) && isCurrent())
            setNotice("Novo rascunho aberto. A revisão publicada anterior foi preservada.");
        } else {
          acceptWorkspace(result);
          setNotice("Escala publicada internamente. Nenhuma mensagem ou lançamento em folha foi enviado.");
        }
      }
    });
  }

  function deleteWorkspace() {
    if (!workspace?.canEdit) return;
    const deleting = workspace;
    void run("Excluindo planejamento…", async (signal, isCurrent) => {
      const result = await requestWorkspaceJson<{ deletedId: string }>("/api/escalas", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: deleting.id, expectedRevision: deleting.revision }),
        signal,
      });
      if (isCurrent()) {
        setWorkspaces(previous => previous.filter(item => item.id !== result.deletedId));
        setWorkspace(null);
        setInput(null);
        setValidation(null);
        setDirty(false);
        setOutdated(false);
        generatedReference.current = null;
        setGenerated(null);
        setPendingOpen(null);
        setResetKey(previous => previous + 1);
        setNotice("Planejamento e revisões excluídos. Os demais períodos foram preservados.");
      }
    });
  }

  function discard() {
    if (!workspace || saveState === "saving") return;
    void run("Conferindo a última revisão salva…", async (signal, isCurrent) => {
      const latest = await requestWorkspaceJson<EscalaWorkspace>(`/api/escalas?id=${encodeURIComponent(workspace.id)}`, { signal });
      if (isCurrent()) {
        clearRecovery(workspace.id);
        acceptWorkspace(latest);
        setNotice("Alterações locais descartadas. Última revisão confirmada no servidor.");
      }
    });
  }

  function cancelAnalysis() {
    if (!cancellable || cancellationRunning.current) return;
    const operation = generationOperation.current;
    requestVersion.current += 1;
    // Invalidate previews immediately, but keep the workspace busy until the server confirms termination.
    const cancelling = operation?.cancel() ?? Promise.resolve(null);
    controller.current?.abort();
    cancellationRunning.current = true;
    setBusy("Cancelando o cálculo. Sua escala salva será mantida…");
    setCancellable(false);
    setGenerated(null);
    setProblem(null);
    setError("");
    setNotice("");
    generatedReference.current = null;
    void cancelling
      .then(status => {
        if (!mounted.current) return;
        generationOperation.current = null;
        controller.current = null;
        working.current = false;
        setBusy("");
        setCancellable(false);
        setNotice(generationCancellationNotice(status));
      })
      .catch(() => {
        if (!mounted.current) return;
        setBusy("O cancelamento ainda não foi confirmado. Confira sua conexão e use Conferir cancelamento. Nenhuma proposta será aplicada.");
        setCancelLabel("Conferir cancelamento");
        setCancellable(true);
      })
      .finally(() => {
        cancellationRunning.current = false;
      });
  }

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
