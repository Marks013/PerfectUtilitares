import { DraftSaveQueue } from "../plan/draft-persistence";
import type { SaveState } from "../plan/save-state";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { hasOutdatedResults } from "./workspace-model";
import { loadWorkspaceSnapshot, requestWorkspaceJson } from "./workspace-client";
import type { WorkspaceActionContext } from "./workspace-action-context";

export function createWorkspaceDraftSaver({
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
}: Pick<
  WorkspaceActionContext,
  | "sessionRequests"
  | "mounted"
  | "generatedReference"
  | "setGenerated"
  | "latestWorkspace"
  | "latestInput"
  | "latestDirty"
  | "setWorkspace"
  | "setInput"
  | "setDirty"
  | "setValidation"
  | "clearRecovery"
  | "setLocalBackup"
  | "saveRecovery"
  | "setWorkspaces"
  | "setOutdated"
  | "setError"
  | "setProblem"
> & { setSaveState: (state: SaveState) => void }) {
  return new DraftSaveQueue({
    send: (base, draft) =>
      requestWorkspaceJson<EscalaWorkspace>("/api/escalas/rascunho", {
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
}
