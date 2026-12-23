import { canDisplayEscalaAction, isEscalaAdministrator } from "../access-context";
import type { WorkforceUpdateScope } from "./workspace-workforce-actions";
import type { WorkspaceActionContext } from "./workspace-action-context";

/** Which saved planning each delegated action may still change, checked again when the action asks. */
export function workspaceActionTargets({
  latestWorkspace,
  latestDirty,
  latestAccess,
  unresolvedRecovery,
  generatedReference,
  accessLocked,
  sessionRequests,
  mounted,
  working,
  workspace,
  dirty,
  generated,
  recovery,
  conflict,
  pendingOpen,
  saveState,
}: Pick<
  WorkspaceActionContext,
  | "latestWorkspace"
  | "latestDirty"
  | "latestAccess"
  | "unresolvedRecovery"
  | "generatedReference"
  | "accessLocked"
  | "sessionRequests"
  | "mounted"
  | "working"
  | "workspace"
  | "dirty"
  | "generated"
  | "recovery"
  | "conflict"
  | "pendingOpen"
  | "saveState"
>) {
  function eligibleTarget(scope: WorkforceUpdateScope) {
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
  }

  return {
    eligibleTarget,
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
  };
}
