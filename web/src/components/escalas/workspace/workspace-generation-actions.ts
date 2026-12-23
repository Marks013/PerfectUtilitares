import type { EscalaWorkspace } from "@/lib/escalas/types";
import { sameDraft } from "../plan/draft-persistence";
import { canDisplayEscalaAction } from "../access-context";
import { GenerationOperation, generationCancellationNotice } from "./generation-operation";
import { EscalaRequestError, generationSuccessNotice, pendingAutomaticClock, toEscalaProblem } from "./workspace-feedback-model";
import { type PreviewContext, previewSavedPlanning, saveProposal, type StoredPreview } from "./workspace-opening";
import type { WorkspaceActionContext } from "./workspace-action-context";

export function workspaceGenerationActions({
  access,
  workspace,
  input,
  dirty,
  generated,
  canGenerate,
  cancellable,
  recovery,
  sessionLocked,
  selectionEpoch,
  generationOperation,
  generatedReference,
  latestWorkspace,
  latestDirty,
  latestInput,
  latestAccess,
  working,
  unresolvedRecovery,
  accessLocked,
  requestVersion,
  controller,
  cancellationRunning,
  mounted,
  setBusy,
  setCancellable,
  setCancelLabel,
  setGenerated,
  setNotice,
  setProblem,
  setError,
  setValidation,
  setInput,
  setOutdated,
  post,
  run,
  flushDraft,
  acceptWorkspace,
  update,
  saveQueue,
}: Pick<
  WorkspaceActionContext,
  | "access"
  | "workspace"
  | "input"
  | "dirty"
  | "generated"
  | "canGenerate"
  | "cancellable"
  | "recovery"
  | "sessionLocked"
  | "selectionEpoch"
  | "generationOperation"
  | "generatedReference"
  | "latestWorkspace"
  | "latestDirty"
  | "latestInput"
  | "latestAccess"
  | "working"
  | "unresolvedRecovery"
  | "accessLocked"
  | "requestVersion"
  | "controller"
  | "cancellationRunning"
  | "mounted"
  | "setBusy"
  | "setCancellable"
  | "setCancelLabel"
  | "setGenerated"
  | "setNotice"
  | "setProblem"
  | "setError"
  | "setValidation"
  | "setInput"
  | "setOutdated"
  | "post"
  | "run"
  | "flushDraft"
  | "acceptWorkspace"
  | "update"
  | "saveQueue"
>) {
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

  return {
    previewSaved,
    generate,
    applyGenerated,
    cancelAnalysis,
  };
}
