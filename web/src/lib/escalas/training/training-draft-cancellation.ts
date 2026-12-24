import { dateRange } from "../dates";
import { generationScenarioBasis, matchesGenerationScenarioBasis } from "../hours/hours-reference";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { escalaInputSchema } from "../schema";
import type { TrainingDraft } from "./training-draft-plan";
import type { TrainingPreviewCommand } from "./training-preview";

/** A confirmed placement is only reversible as a matched pair of unpublished snapshots. */
export function cancelTrainingDraftPlan(command: TrainingPreviewCommand, drafts: readonly TrainingDraft[]) {
  const local = drafts.flatMap(draft =>
    (draft.input.trainingTransfers ?? [])
      .filter(
        link =>
          link.registration === command.registration &&
          link.startDate <= command.endDate &&
          link.endDate >= command.startDate &&
          (link.direction === "OUTBOUND"
            ? draft.input.branchCode === command.branchCode && link.peerBranchCode === command.destinationBranchCode
            : draft.input.branchCode === command.destinationBranchCode && link.peerBranchCode === command.branchCode),
      )
      .map(link => ({ draft, link })),
  );
  const ids = new Set(local.map(({ link }) => link.id)),
    [transferId] = ids;
  if (
    ids.size !== 1 ||
    (command.transferId && transferId !== command.transferId) ||
    local.some(({ link, draft }) => draft.status !== "DRAFT" || link.startDate < command.startDate || link.endDate > command.endDate)
  )
    return null;
  const days = dateRange(command.startDate, command.endDate);
  for (const direction of ["OUTBOUND", "INBOUND"] as const) {
    const present = local
      .filter(({ link }) => link.direction === direction)
      .flatMap(({ link }) => link.days.map(day => day.date))
      .sort();
    if (stableEscalaJson(present) !== stableEscalaJson(days)) return null;
  }
  for (const { draft, link } of local) {
    const partner = local.find(({ draft: other, link: reciprocal }) => other.id === link.peerWorkspaceId && reciprocal.peerWorkspaceId === draft.id);
    const withoutLock = link.days.map(({ previousLocked: _, ...day }) => day);
    if (
      !partner ||
      partner.link.direction === link.direction ||
      partner.link.employeeId !== link.employeeId ||
      stableEscalaJson(partner.link.days.map(({ previousLocked: _, ...day }) => day)) !== stableEscalaJson(withoutLock)
    )
      return null;
  }
  const plan = drafts.flatMap(draft => {
    const links = local.filter(row => row.draft.id === draft.id).map(row => row.link);
    if (!links.length) return [];
    const restoring = new Map(
      links
        .filter(link => link.direction === "OUTBOUND")
        .flatMap(link => link.days.map(day => [JSON.stringify([link.employeeId, day.date]), day.previousLocked] as const)),
    );
    const assignments = draft.input.assignments.map(day => {
      const key = JSON.stringify([day.employeeId, day.date]);
      if (!restoring.has(key)) return day;
      const { locked: _, ...rest } = day;
      const locked = restoring.get(key);
      return { ...rest, ...(locked === undefined ? {} : { locked }) };
    });
    const remaining = draft.input.trainingTransfers?.filter(link => link.id !== transferId);
    const input = {
      ...draft.input,
      ...(restoring.size ? { coverageBasis: undefined } : {}),
      trainingTransfers: remaining?.length ? remaining : undefined,
      assignments,
    };
    if (draft.input.generationBasis && matchesGenerationScenarioBasis(draft.input)) input.generationBasis = generationScenarioBasis(input);
    return [{ ...draft, input: escalaInputSchema.parse(input) }];
  });
  return { transferId, plan };
}
