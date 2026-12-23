import type { EscalaInput, EscalaValidation, EscalaWorkspace } from "@/lib/escalas/types";
import { isCurrentRosterChange } from "../roster/roster-model";
import { canDisplayEscalaAction } from "../access-context";
import { hasOutdatedResults } from "./workspace-model";
import { EscalaRequestError } from "./workspace-feedback-model";
import { requestWorkspaceJson } from "./workspace-client";
import type { WorkspaceActionContext } from "./workspace-action-context";

export function workspaceDraftActions({
  access,
  workspace,
  input,
  validation,
  dirty,
  outdated,
  saveState,
  recovery,
  saver,
  saveQueue,
  latestWorkspace,
  latestInput,
  latestDirty,
  latestAccess,
  generatedReference,
  working,
  accessLocked,
  setGenerated,
  setNotice,
  setInput,
  setDirty,
  setValidation,
  setOutdated,
  setRecovery,
  setResetKey,
  setLocalBackup,
  setWorkspaces,
  setWorkspace,
  setPendingOpen,
  saveRecovery,
  clearRecovery,
  post,
  run,
  flushDraft,
  acceptWorkspace,
  acceptOpenedWorkspace,
}: Pick<
  WorkspaceActionContext,
  | "access"
  | "workspace"
  | "input"
  | "validation"
  | "dirty"
  | "outdated"
  | "saveState"
  | "recovery"
  | "saver"
  | "saveQueue"
  | "latestWorkspace"
  | "latestInput"
  | "latestDirty"
  | "latestAccess"
  | "generatedReference"
  | "working"
  | "accessLocked"
  | "setGenerated"
  | "setNotice"
  | "setInput"
  | "setDirty"
  | "setValidation"
  | "setOutdated"
  | "setRecovery"
  | "setResetKey"
  | "setLocalBackup"
  | "setWorkspaces"
  | "setWorkspace"
  | "setPendingOpen"
  | "saveRecovery"
  | "clearRecovery"
  | "post"
  | "run"
  | "flushDraft"
  | "acceptWorkspace"
> & {
  acceptOpenedWorkspace: (result: EscalaWorkspace, signal: AbortSignal, isCurrent: () => boolean) => Promise<boolean>;
}) {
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

  return {
    save,
    recoverDraft,
    ignoreRecovery,
    validate,
    undoRoster,
    publish,
    deleteWorkspace,
    discard,
  };
}
