import type { EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import type { EscalaWorkspaceAccessMetadata } from "@/lib/escalas/access/access-contracts";
import { canUpgradePlanningCalendar } from "@/lib/escalas/calendar/calendar-upgrade";
import { parseSavedWorkspace, sameDraft } from "../plan/draft-persistence";
import { canDisplayEscalaAction, isEscalaAdministrator } from "../access-context";
import { loadWorkspaceSnapshot, requestWorkspaceJson } from "./workspace-client";
import { EscalaRequestError, generationBlockReason, toEscalaProblem } from "./workspace-feedback-model";
import { pendingNavigation, sameWorkspacePeriod, type WorkspacePeriod } from "./workspace-navigation";
import { prepareOpenedPlanning, type StoredPreview } from "./workspace-opening";
import type { WorkspaceActionContext } from "./workspace-action-context";

export function workspaceNavigationActions({
  canCreate,
  conflict,
  setPendingOpen,
  setNotice,
  setProblem,
  setError,
  setBusy,
  setConflict,
  setGenerated,
  setWorkspace,
  setDirty,
  latestWorkspace,
  latestAccess,
  latestDirty,
  latestInput,
  unresolvedRecovery,
  accessLocked,
  automaticPreviews,
  generatedReference,
  working,
  selectionEpoch,
  post,
  run,
  acceptWorkspace,
  flushDraft,
  refreshIndex,
  clearRecovery,
  saveQueue,
  previewSaved,
}: Pick<
  WorkspaceActionContext,
  | "canCreate"
  | "conflict"
  | "setPendingOpen"
  | "setNotice"
  | "setProblem"
  | "setError"
  | "setBusy"
  | "setConflict"
  | "setGenerated"
  | "setWorkspace"
  | "setDirty"
  | "latestWorkspace"
  | "latestAccess"
  | "latestDirty"
  | "latestInput"
  | "unresolvedRecovery"
  | "accessLocked"
  | "automaticPreviews"
  | "generatedReference"
  | "working"
  | "selectionEpoch"
  | "post"
  | "run"
  | "acceptWorkspace"
  | "flushDraft"
  | "refreshIndex"
  | "clearRecovery"
  | "saveQueue"
> & {
  previewSaved: (
    saved: EscalaWorkspace,
    signal: AbortSignal,
    isCurrent: () => boolean,
    previous: StoredPreview | null,
    automatic?: boolean,
    apply?: boolean,
  ) => Promise<void>;
}) {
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

  return {
    acceptOpenedWorkspace,
    open,
    compareLatest,
    acceptServerRevision,
    rebaseDraft,
    saveAndOpen,
    create,
    upgradeCalendar,
  };
}
